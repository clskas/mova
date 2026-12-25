import { HttpStatus, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ElectricityOrder, ElectricityOrderStatus, Prisma } from '@prisma/client';
import {
  INTERNAL_API_KEY,
  type ElectricityAgentAlertPayload,
  MOVA_EVENTS,
  MovaErrorCode,
  MovaHttpException,
  RedisService,
  fetchDemoAccountIds,
  formatCdf,
  normalizePhoneRdc,
  serviceUrl,
  validatePhoneRdc,
} from '@mova/shared';
import { runAiVision } from '../common/ai-vision.util';
import { electricityChatOpen } from './electricity-chat.service';
import { fetchServicePaymentStatus, fetchServicePaymentStatuses } from '../common/payment-status.util';
import { sendPlatformSms } from '../common/sms-notify.util';
import { PlatformConfigService } from '../platform/platform-config.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ELECTRICITY_QUICK_AMOUNTS_USD,
  ElectricityConfig,
  electricityAgentShareCdf,
  electricityCityName,
  electricityAmountError,
  electricityHoursLabel,
  electricityQuote,
  enkaRateStale,
  formatUsdCents,
  usdCentsToCdf,
  isElectricityCounterOpen,
  isValidMeterNumber,
  isValidRechargeCode,
  mergeElectricity,
  normalizeMeterNumber,
  normalizeRechargeCode,
} from './electricity-settings';
import { ELECTRICITY_REFERENCE_TYPE, creditAgentShare, refundServiceToWallet, creditPlatformElectricityFee } from './electricity-payment.util';
import { ElectricityVendorService } from './electricity-vendor.service';
import { EnkaVendorClient } from './enka-vendor.client';

export type ElectricityAgent = { id: string; name?: string | null };

/** Origine du code de recharge. */
export type ElectricityVendSource = 'COUNTER' | 'RESELLER' | 'API';

/** « Agent » utilisé pour les recharges faites par la connexion Enka. */
const AUTO_AGENT: ElectricityAgent = { id: 'system:enka-auto', name: 'Recharge automatique' };

export type ElectricityAmountInput = {
  /** Montant de courant en dollars (Enka vend en $). */
  amountUsd?: number | null;
  /** Anciennes versions de l'app (avant 1.0.89) : montant en FC, converti en $ au taux Enka. */
  amountCdf?: number | null;
};

export type CreateElectricityOrderInput = ElectricityAmountInput & {
  meterNumber: string;
  holderName: string;
  phone: string;
  /** Monnaie de paiement choisie par le client (défaut FC). */
  payCurrency?: string | null;
  /** Ville du compteur (zone SENGA) ; absente pour les anciennes versions de l'app. */
  city?: string | null;
};

/** Montant demandé en centimes de $ (0 si absent ou taux inconnu). */
export function requestedUsdCents(c: ElectricityConfig, input: ElectricityAmountInput): number {
  const usd = Number(input.amountUsd);
  if (input.amountUsd != null && Number.isFinite(usd)) return Math.round(usd * 100);
  const cdf = Number(input.amountCdf);
  if (input.amountCdf != null && Number.isFinite(cdf) && c.enkaRateCdfPerUsd > 0) {
    // Montant saisi en FC : dollars entiers, arrondi au dollar inférieur (pas de centimes au guichet).
    return Math.floor(cdf / c.enkaRateCdfPerUsd) * 100;
  }
  return 0;
}

/** Montant d'une commande pour les messages : en $ (nouvelles commandes) ou en FC (anciennes). */
export function orderAmountLabel(o: Pick<ElectricityOrder, 'amountCdf' | 'amountUsdCents'>): string {
  return o.amountUsdCents ? formatUsdCents(o.amountUsdCents) : formatCdf(o.amountCdf);
}

/** Commandes qu'un agent doit encore traiter. */
const OPEN_STATUSES: ElectricityOrderStatus[] = [
  ElectricityOrderStatus.PAID,
  ElectricityOrderStatus.IN_PROGRESS,
  ElectricityOrderStatus.REFUND_PENDING,
];

const STATUS_LABELS: Record<ElectricityOrderStatus, string> = {
  AWAITING_PAYMENT: 'En attente de paiement',
  PAID: 'Payée — en attente de l’agent',
  IN_PROGRESS: 'Agent au guichet',
  COMPLETED: 'Code de recharge envoyé',
  REFUND_PENDING: 'Remboursement en cours',
  REFUNDED: 'Remboursée sur le portefeuille',
  CANCELLED: 'Annulée',
};

/** Au plus N commandes non payées en même temps par client (anti-spam). */
const MAX_UNPAID_PER_USER = 3;
/** Kinshasa = UTC+1, sans heure d'été. */
const KINSHASA_OFFSET_MS = 60 * 60 * 1000;

function fail(message: string, status = HttpStatus.BAD_REQUEST): never {
  throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, status, message);
}

/** Bornes UTC d'une journée de Kinshasa (YYYY-MM-DD, défaut : aujourd'hui). */
export function kinshasaDayBounds(day?: string, now = new Date()): { start: Date; end: Date; day: string } {
  const key =
    day && /^\d{4}-\d{2}-\d{2}$/.test(day)
      ? day
      : new Date(now.getTime() + KINSHASA_OFFSET_MS).toISOString().slice(0, 10);
  const start = new Date(new Date(`${key}T00:00:00.000Z`).getTime() - KINSHASA_OFFSET_MS);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000), day: key };
}

@Injectable()
export class ElectricityService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ElectricityService.name);

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private platformConfig: PlatformConfigService,
    private vendor: ElectricityVendorService,
    private enkaClient: EnkaVendorClient,
  ) {}

  /** Au démarrage (payment-service prêt) : rattrape les frais pas encore versés à la trésorerie. */
  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => {
      void this.backfillPlatformFees().catch((e) => this.logger.warn(`backfill frais courant : ${(e as Error).message}`));
    }, 60_000).unref();
  }

  config(): ElectricityConfig {
    return mergeElectricity(this.platformConfig.get().electricity);
  }

  // ─── Client ────────────────────────────────────────────────────────────────

  /** Ce que l'app affiche avant la commande. */
  publicConfig() {
    const c = this.config();
    const counterOpen = isElectricityCounterOpen(c);
    const rate = c.enkaRateCdfPerUsd;
    return {
      // Sans taux Enka, impossible de chiffrer une commande : le service reste fermé.
      enabled: c.enabled && rate > 0,
      tilePlacement: c.tilePlacement,
      providerName: c.providerName,
      currency: 'USD',
      enkaRateCdfPerUsd: rate,
      enkaRateUpdatedAt: c.enkaRateUpdatedAt,
      feeMode: c.feeMode,
      feeFixedUsd: c.feeFixedUsd,
      feePercent: c.feePercent,
      minAmountUsd: c.minAmountUsd,
      maxAmountUsd: c.maxAmountUsd,
      quickAmountsUsd: ELECTRICITY_QUICK_AMOUNTS_USD.filter((a) => a >= c.minAmountUsd && a <= c.maxAmountUsd),
      payCurrencies: ['CDF', 'USD'],
      // Villes servies : le client choisit celle de son compteur (la commande va à l'agent de cette ville).
      cities: c.cities.map((id) => ({ id, name: electricityCityName(id) })),
      // Versions 1.0.86–1.0.88 de l'app : bornes et frais affichés en FC.
      feeFixedCdf: usdCentsToCdf(Math.round(c.feeFixedUsd * 100), rate),
      minAmountCdf: Math.ceil(c.minAmountUsd * rate),
      maxAmountCdf: Math.floor(c.maxAmountUsd * rate),
      hoursMode: c.hoursMode,
      hoursLabel: electricityHoursLabel(c),
      counterOpen,
      notice: this.hoursNotice(c, counterOpen),
    };
  }

  private hoursNotice(c: ElectricityConfig, counterOpen: boolean): string | null {
    if (counterOpen) return null;
    const hours = electricityHoursLabel(c);
    return c.hoursMode === 'BLOCK_OUTSIDE'
      ? `Le guichet ${c.providerName} est fermé. Commandes possibles ${hours}.`
      : `Le guichet ${c.providerName} est fermé : votre commande sera traitée à l’ouverture (${hours}).`;
  }

  /** Ville du compteur : une des villes servies ; absente (anciennes apps) = toutes les villes. */
  private orderCity(c: ElectricityConfig, raw: string | null | undefined): string | null {
    const id = String(raw ?? '').trim().toLowerCase();
    if (!id) return null;
    if (c.cities.length > 0 && !c.cities.includes(id)) {
      const names = c.cities.map((x) => electricityCityName(x)).join(', ');
      fail(`${c.providerName} ne sert pas encore cette ville. Villes servies : ${names}.`);
    }
    return id;
  }

  private assertRateSet(c: ElectricityConfig) {
    if (!(c.enkaRateCdfPerUsd > 0)) {
      fail(`L’achat de courant ${c.providerName} n’est pas disponible pour le moment (taux ${c.providerName} non réglé).`);
    }
  }

  estimate(input: ElectricityAmountInput) {
    const c = this.config();
    this.assertRateSet(c);
    const cents = requestedUsdCents(c, input);
    const error = electricityAmountError(c, cents);
    if (error) fail(error);
    const q = electricityQuote(c, cents);
    const counterOpen = isElectricityCounterOpen(c);
    return {
      ...q,
      amountUsd: q.amountUsdCents / 100,
      feeUsd: q.feeUsdCents / 100,
      totalUsd: q.totalUsdCents / 100,
      formattedTotal: formatCdf(q.totalCdf),
      formattedTotalUsd: formatUsdCents(q.totalUsdCents),
      counterOpen,
      notice: this.hoursNotice(c, counterOpen),
    };
  }

  /**
   * Comptes démo des stores (+2439000000xx, code 123456) : ils servent à la revue Apple / Google,
   * pas à acheter du vrai courant. Leurs commandes sont cachées aux agents.
   */
  async demoUserIds(): Promise<string[]> {
    return [...(await fetchDemoAccountIds())];
  }

  /** Filtre Prisma qui écarte les commandes des comptes démo. */
  private async realCustomersOnly(): Promise<Prisma.ElectricityOrderWhereInput> {
    const ids = await this.demoUserIds();
    return ids.length ? { userId: { notIn: ids } } : {};
  }

  async create(userId: string, input: CreateElectricityOrderInput) {
    const c = this.config();
    if (!c.enabled) fail(`L’achat de courant ${c.providerName} n’est pas disponible pour le moment.`);
    this.assertRateSet(c);
    if ((await this.demoUserIds()).includes(userId)) {
      fail('Compte de démonstration : l’achat de vrai courant n’est pas possible avec ce compte.');
    }
    const amountUsdCents = requestedUsdCents(c, input);
    const amountError = electricityAmountError(c, amountUsdCents);
    if (amountError) fail(amountError);
    const payCurrency = String(input.payCurrency ?? '').toUpperCase() === 'USD' ? 'USD' : 'CDF';
    const meterNumber = normalizeMeterNumber(input.meterNumber);
    if (!isValidMeterNumber(meterNumber)) {
      fail('Numéro de compteur invalide : 6 à 20 chiffres, tel qu’il est écrit sur votre compteur ou votre carte.');
    }
    const holderName = String(input.holderName ?? '').trim().replace(/\s+/g, ' ');
    if (holderName.length < 2 || holderName.length > 80) fail('Indiquez le nom du titulaire du compteur.');
    const phone = normalizePhoneRdc(String(input.phone ?? ''));
    if (!validatePhoneRdc(phone)) fail('Numéro de téléphone invalide (ex. 0812345678).');

    const city = this.orderCity(c, input.city);

    const counterOpen = isElectricityCounterOpen(c);
    if (!counterOpen && c.hoursMode === 'BLOCK_OUTSIDE') {
      fail(this.hoursNotice(c, false) ?? 'Guichet fermé.');
    }
    const unpaid = await this.prisma.electricityOrder.count({
      where: {
        userId,
        status: ElectricityOrderStatus.AWAITING_PAYMENT,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (unpaid >= MAX_UNPAID_PER_USER) {
      fail('Vous avez déjà des commandes de courant non payées : payez-les ou annulez-les d’abord.');
    }

    // Taux figé à la commande : le client paie ce qu'il a vu, l'agent achète le montant en $ indiqué.
    const q = electricityQuote(c, amountUsdCents);
    const order = await this.prisma.electricityOrder.create({
      data: {
        userId,
        provider: c.providerName.toUpperCase(),
        meterNumber,
        holderName,
        city,
        phone,
        amountCdf: q.amountCdf,
        feeCdf: q.feeCdf,
        totalCdf: q.totalCdf,
        amountUsdCents: q.amountUsdCents,
        feeUsdCents: q.feeUsdCents,
        totalUsdCents: q.totalUsdCents,
        rateCdfPerUsd: q.rateCdfPerUsd,
        payCurrency,
        outsideHours: !counterOpen,
      },
    });
    void this.touchHomeCity(userId, electricityCityName(city));
    return { ...this.formatForClient(order), notice: this.hoursNotice(c, counterOpen) };
  }

  /** Ville habituelle du client (fiche auth) = ville de sa commande, comme pour les courses. Ne bloque jamais. */
  private async touchHomeCity(userId: string, city: string | null) {
    if (!city) return;
    try {
      await fetch(serviceUrl('auth', `/internal/users/${userId}/home-city`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
        body: JSON.stringify({ city }),
      });
    } catch {
      /* ignore */
    }
  }

  async listMine(userId: string) {
    const rows = await this.prisma.electricityOrder.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const synced = await this.syncPaid(rows);
    return synced.map((o) => this.formatForClient(o));
  }

  async getMine(userId: string, id: string) {
    const order = await this.prisma.electricityOrder.findUnique({ where: { id } });
    if (!order || order.userId !== userId) fail('Commande introuvable.', HttpStatus.NOT_FOUND);
    const [synced] = await this.syncPaid([order]);
    if (synced.status === ElectricityOrderStatus.COMPLETED && synced.rechargeCode && !synced.codeViewedAt) {
      // Preuve pour l'agent : le client a ouvert sa commande avec le code dans l'app.
      await this.prisma.electricityOrder
        .updateMany({ where: { id: synced.id, codeViewedAt: null }, data: { codeViewedAt: new Date() } })
        .catch((e) => this.logger.warn(`code viewed ${synced.id}: ${(e as Error).message}`));
    }
    return this.formatForClient(synced);
  }

  /** Annulation par le client : seulement avant paiement. */
  async cancelMine(userId: string, id: string) {
    const order = await this.prisma.electricityOrder.findUnique({ where: { id } });
    if (!order || order.userId !== userId) fail('Commande introuvable.', HttpStatus.NOT_FOUND);
    if (order.status === ElectricityOrderStatus.CANCELLED) return this.formatForClient(order);
    if (order.status !== ElectricityOrderStatus.AWAITING_PAYMENT) {
      fail('Commande déjà payée : elle ne peut plus être annulée. L’agent la traite ou vous rembourse.');
    }
    const pay = await fetchServicePaymentStatus(ELECTRICITY_REFERENCE_TYPE, id);
    if (pay.isPaid) {
      await this.markPaid(id);
      fail('Le paiement vient d’être reçu : la commande ne peut plus être annulée.');
    }
    if ((pay.paymentStatus ?? '').toUpperCase() === 'PENDING') {
      fail('Un paiement Mobile Money est en cours : attendez sa fin avant d’annuler.');
    }
    await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.AWAITING_PAYMENT },
      data: { status: ElectricityOrderStatus.CANCELLED, cancelledAt: new Date() },
    });
    const updated = await this.prisma.electricityOrder.findUniqueOrThrow({ where: { id } });
    return this.formatForClient(updated);
  }

  formatForClient(o: ElectricityOrder) {
    return {
      id: o.id,
      provider: o.provider,
      status: o.status,
      statusLabel: STATUS_LABELS[o.status],
      meterNumber: o.meterNumber,
      holderName: o.holderName,
      phone: o.phone,
      city: o.city,
      cityName: electricityCityName(o.city),
      amountCdf: o.amountCdf,
      feeCdf: o.feeCdf,
      totalCdf: o.totalCdf,
      amountUsd: o.amountUsdCents != null ? o.amountUsdCents / 100 : null,
      feeUsd: o.feeUsdCents != null ? o.feeUsdCents / 100 : null,
      totalUsd: o.totalUsdCents != null ? o.totalUsdCents / 100 : null,
      rateCdfPerUsd: o.rateCdfPerUsd,
      payCurrency: o.payCurrency,
      amountLabel: orderAmountLabel(o),
      paymentReady: o.status === ElectricityOrderStatus.AWAITING_PAYMENT,
      outsideHours: o.outsideHours,
      rechargeCode: o.status === ElectricityOrderStatus.COMPLETED ? o.rechargeCode : null,
      receiptPhotoUrl: o.status === ElectricityOrderStatus.COMPLETED ? o.receiptPhotoUrl : null,
      failureReason:
        o.status === ElectricityOrderStatus.REFUNDED || o.status === ElectricityOrderStatus.REFUND_PENDING
          ? o.failureReason
          : null,
      paidAt: o.paidAt,
      completedAt: o.completedAt,
      refundedAt: o.refundedAt,
      createdAt: o.createdAt,
      /** Chat avec l'agent SENGA : du paiement à 48 h après la fin. */
      chatOpen: electricityChatOpen(o),
    };
  }

  // ─── Paiement ──────────────────────────────────────────────────────────────

  /** Utilisé par payment-service (GET /internal/services/ELECTRICITY/:id/payment-info). */
  async paymentInfo(id: string) {
    const o = await this.prisma.electricityOrder.findUnique({ where: { id } });
    if (!o) throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    return {
      referenceType: ELECTRICITY_REFERENCE_TYPE,
      referenceId: o.id,
      userId: o.userId,
      amountCdf: o.totalCdf,
      // Payé en dollars : Mobile Money USD ; amountCdf reste l'équivalent FC (remboursement au même taux).
      ...(o.payCurrency === 'USD' && o.totalUsdCents ? { currency: 'USD', amountUsd: o.totalUsdCents / 100 } : {}),
      status: o.status,
      paymentReady: o.status === ElectricityOrderStatus.AWAITING_PAYMENT,
      driverId: null,
      title: `Sombela nga Courant (${this.config().providerName}) — compteur ${o.meterNumber}`,
      // Prépayé : l'agent achète au guichet avec l'argent déjà encaissé.
      cashAllowed: false,
    };
  }

  /** Paiement confirmé (événement payment.completed ou vérification à la lecture). */
  async onPaymentCompleted(id: string) {
    const order = await this.prisma.electricityOrder.findUnique({ where: { id } });
    if (!order) return;
    if (order.status === ElectricityOrderStatus.AWAITING_PAYMENT) {
      await this.markPaid(id);
      return;
    }
    if (order.status === ElectricityOrderStatus.CANCELLED) {
      // Paiement arrivé après une annulation : l'argent retourne sur le wallet SENGA.
      await refundServiceToWallet(id, 'Paiement reçu après annulation — courant prépayé').catch((e) =>
        this.logger.warn(`late payment refund ${id}: ${(e as Error).message}`),
      );
    }
  }

  private async markPaid(id: string) {
    const res = await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.AWAITING_PAYMENT },
      data: { status: ElectricityOrderStatus.PAID, paidAt: new Date() },
    });
    if (res.count === 1) {
      this.logger.log(`Electricity order ${id} paid`);
      void this.tryAutoVend(id)
        .catch((e) => {
          this.logger.warn(`auto vend ${id}: ${(e as Error).message}`);
          return false;
        })
        .then((sold) => (sold ? undefined : this.alertAgents(id, 'PAID')));
    }
  }

  /** Notification aux agents Enka, même page fermée. N'arrête jamais une commande. */
  async alertAgents(id: string, kind: ElectricityAgentAlertPayload['kind'], agentUserId?: string | null) {
    try {
      const order = await this.prisma.electricityOrder.findUnique({ where: { id } });
      if (!order) return;
      if (kind === 'PAID' && order.status !== ElectricityOrderStatus.PAID) return;
      const cities = this.config().agentCities;
      const taker = order.agentUserId === AUTO_AGENT.id ? null : order.agentUserId;
      await this.redis.publish(MOVA_EVENTS.ELECTRICITY_AGENT_ALERT, {
        kind,
        orderId: id,
        amountLabel: orderAmountLabel(order),
        cityName: electricityCityName(order.city),
        agentUserId: agentUserId ?? (kind === 'CHAT' ? taker : null),
        // Même règle que la file : un agent attaché à une ville ne voit pas les autres.
        excludeUserIds: order.city ? Object.keys(cities).filter((a) => cities[a] && cities[a] !== order.city) : [],
      } satisfies ElectricityAgentAlertPayload);
    } catch (e) {
      this.logger.warn(`agent alert ${id}: ${(e as Error).message}`);
    }
  }

  /** La recharge automatique (mode « API ») est-elle utilisable maintenant ? */
  private autoVendReady(c = this.config()) {
    return c.resellerEnabled && c.resellerMode === 'API' && this.enkaClient.isConnected();
  }

  /**
   * Mode automatique : le code est demandé à Enka et payé sur le solde SENGA.
   * Au moindre problème (solde insuffisant, connexion en panne), la commande revient
   * dans la file des agents, comme aujourd'hui.
   */
  async tryAutoVend(id: string): Promise<boolean> {
    const c = this.config();
    if (!this.autoVendReady(c)) return false;
    const claimed = await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.PAID, agentUserId: null },
      data: {
        status: ElectricityOrderStatus.IN_PROGRESS,
        agentUserId: AUTO_AGENT.id,
        agentName: AUTO_AGENT.name,
        takenAt: new Date(),
      },
    });
    if (claimed.count !== 1) return false;
    const order = await this.loadForAgent(id);
    const backToAgents = () =>
      this.prisma.electricityOrder.updateMany({
        where: { id, status: ElectricityOrderStatus.IN_PROGRESS, agentUserId: AUTO_AGENT.id },
        data: { status: ElectricityOrderStatus.PAID, agentUserId: null, agentName: null, takenAt: null },
      });

    const reserve = await this.vendor.reserveSale(c.providerName, id, order.amountCdf, c.resellerLowThresholdCdf);
    if (!reserve.reserved) {
      this.logger.warn(`auto vend ${id}: solde revendeur insuffisant (${reserve.balanceCdf} FC) → agents`);
      await backToAgents();
      return false;
    }
    let rechargeCode: string;
    try {
      const result = await this.enkaClient.vend({
        orderId: id,
        meterNumber: order.meterNumber,
        amountCdf: order.amountCdf,
        phone: order.phone,
      });
      rechargeCode = normalizeRechargeCode(result.rechargeCode);
      if (!isValidRechargeCode(rechargeCode)) throw new Error('code de recharge invalide renvoyé par Enka');
    } catch (e) {
      const why = (e as Error).message;
      this.logger.warn(`auto vend ${id}: ${why} → agents`);
      await this.vendor.reverseSale(c.providerName, id, `Échec recharge automatique : ${why}`);
      await backToAgents();
      return false;
    }
    const done = await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.IN_PROGRESS, agentUserId: AUTO_AGENT.id },
      data: {
        status: ElectricityOrderStatus.COMPLETED,
        rechargeCode,
        vendSource: 'API',
        agentShareCdf: 0,
        completedAt: new Date(),
      },
    });
    if (done.count !== 1) {
      // Ne devrait pas arriver (la commande était réservée) : le code est payé, on le signale.
      this.logger.error(`auto vend ${id}: code obtenu mais commande modifiée entre-temps`);
      return false;
    }
    const completed = await this.loadForAgent(id);
    await this.creditFee(completed);
    const smsSent = await this.notifyClient(
      completed,
      `Votre courant ${c.providerName} est prêt. Code de recharge : ${rechargeCode}.`,
      this.codeMessage(completed),
      'electricity_code',
    );
    await this.saveSmsResult(id, smsSent);
    return true;
  }

  /** Les commandes en attente de paiement peuvent avoir été payées entre-temps (événement manqué). */
  private async syncPaid(orders: ElectricityOrder[]): Promise<ElectricityOrder[]> {
    const pending = orders.filter((o) => o.status === ElectricityOrderStatus.AWAITING_PAYMENT);
    if (pending.length === 0) return orders;
    const statuses = await fetchServicePaymentStatuses(
      ELECTRICITY_REFERENCE_TYPE,
      pending.map((o) => o.id),
    );
    const paidIds = pending.filter((o) => statuses[o.id]?.isPaid).map((o) => o.id);
    if (paidIds.length === 0) return orders;
    await Promise.all(paidIds.map((id) => this.markPaid(id)));
    const fresh = await this.prisma.electricityOrder.findMany({ where: { id: { in: paidIds } } });
    const byId = new Map(fresh.map((o) => [o.id, o]));
    return orders.map((o) => byId.get(o.id) ?? o);
  }

  // ─── Agent Enka ────────────────────────────────────────────────────────────

  async agentList(
    filter: string | undefined,
    agent: ElectricityAgent,
    day?: string,
    onlyIds?: string[],
    toDay?: string,
  ) {
    const recentUnpaid = await this.prisma.electricityOrder.findMany({
      where: {
        status: ElectricityOrderStatus.AWAITING_PAYMENT,
        createdAt: { gte: new Date(Date.now() - 48 * 60 * 60 * 1000) },
      },
      take: 200,
    });
    await this.syncPaid(recentUnpaid);

    let where: Prisma.ElectricityOrderWhereInput;
    let orderBy: Prisma.ElectricityOrderOrderByWithRelationInput = { createdAt: 'desc' };
    switch (filter) {
      case 'mine':
        where = { agentUserId: agent.id, status: { in: OPEN_STATUSES } };
        orderBy = { paidAt: 'asc' };
        break;
      case 'done': {
        const { start, end } = kinshasaDayBounds(day);
        where = {
          status: { in: [ElectricityOrderStatus.COMPLETED, ElectricityOrderStatus.REFUNDED] },
          updatedAt: { gte: start, lt: end },
        };
        break;
      }
      case 'history': {
        // Commandes passées (terminées ou remboursées) entre deux jours de Kinshasa ; 30 derniers jours par défaut.
        const end = kinshasaDayBounds(toDay).end;
        const start = day
          ? kinshasaDayBounds(day).start
          : kinshasaDayBounds(undefined, new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000)).start;
        where = {
          OR: [
            { status: ElectricityOrderStatus.COMPLETED, completedAt: { gte: start, lt: end } },
            { status: ElectricityOrderStatus.REFUNDED, refundedAt: { gte: start, lt: end } },
          ],
        };
        orderBy = { updatedAt: 'desc' };
        break;
      }
      case 'unpaid':
        where = { status: ElectricityOrderStatus.AWAITING_PAYMENT };
        break;
      case 'messages':
        // Commandes où le client attend une réponse dans le chat.
        where = { id: { in: onlyIds ?? [] } };
        orderBy = { updatedAt: 'desc' };
        break;
      case 'all':
        where = {};
        break;
      default:
        // File d'attente : la plus ancienne commande payée en premier.
        where = { status: { in: OPEN_STATUSES } };
        orderBy = { paidAt: 'asc' };
    }
    const c = this.config();
    // Agent rattaché à une ville : seulement les commandes de sa ville (et celles sans ville,
    // passées depuis une ancienne version de l'app). Sans ville : toutes les commandes.
    const agentCity = c.agentCities[agent.id] ?? null;
    const rows = await this.prisma.electricityOrder.findMany({
      where: {
        AND: [
          where,
          await this.realCustomersOnly(),
          // + les commandes qu'on lui a transférées depuis une autre ville.
          ...(agentCity ? [{ OR: [{ city: agentCity }, { city: null }, { agentUserId: agent.id }] }] : []),
        ],
      },
      orderBy,
      take: 200,
    });
    return {
      agentsMode: c.agentsMode,
      agentCity,
      agentCityName: electricityCityName(agentCity),
      /** Taux Enka utilisé pour les nouvelles commandes (l'agent le vérifie au guichet). */
      enkaRate: {
        cdfPerUsd: c.enkaRateCdfPerUsd,
        updatedAt: c.enkaRateUpdatedAt,
        stale: enkaRateStale(c),
      },
      reseller: await this.resellerStatus(),
      orders: rows.map((o) => this.formatForAgent(o, agent)),
    };
  }

  formatForAgent(o: ElectricityOrder, agent?: ElectricityAgent) {
    return {
      ...this.formatForClient(o),
      userId: o.userId,
      rechargeCode: o.rechargeCode,
      receiptPhotoUrl: o.receiptPhotoUrl,
      failureReason: o.failureReason,
      agentUserId: o.agentUserId,
      agentName: o.agentName,
      takenAt: o.takenAt,
      takenByMe: !!agent && o.agentUserId === agent.id,
      agentShareCdf: o.agentShareCdf,
      vendSource: o.vendSource,
      codeSmsSent: o.codeSmsSent,
      codeSmsAt: o.codeSmsAt,
      codeSmsCount: o.codeSmsCount,
      codeViewedAt: o.codeViewedAt,
      /** Message prêt à envoyer par WhatsApp si le SMS n'est pas parti. */
      codeMessage: o.status === ElectricityOrderStatus.COMPLETED && o.rechargeCode ? this.codeMessage(o) : null,
      updatedAt: o.updatedAt,
    };
  }

  private async loadForAgent(id: string) {
    const order = await this.prisma.electricityOrder.findUnique({ where: { id } });
    if (!order) fail('Commande introuvable.', HttpStatus.NOT_FOUND);
    return order;
  }

  /** En mode « plusieurs agents », une commande prise par un collègue lui reste réservée. */
  private assertNotOtherAgent(order: ElectricityOrder, agent: ElectricityAgent, override: boolean) {
    if (override || this.config().agentsMode === 'SINGLE') return;
    if (order.agentUserId && order.agentUserId !== agent.id) {
      fail(`Cette commande est déjà prise par ${order.agentName ?? 'un autre agent'}.`, HttpStatus.CONFLICT);
    }
  }

  async take(id: string, agent: ElectricityAgent) {
    const order = await this.loadForAgent(id);
    if (order.status === ElectricityOrderStatus.IN_PROGRESS && order.agentUserId === agent.id) {
      return this.formatForAgent(order, agent);
    }
    if (order.status !== ElectricityOrderStatus.PAID) {
      if (order.status === ElectricityOrderStatus.IN_PROGRESS) {
        fail(`Cette commande est déjà prise par ${order.agentName ?? 'un autre agent'}.`, HttpStatus.CONFLICT);
      }
      fail(`Commande non disponible (${STATUS_LABELS[order.status]}).`, HttpStatus.CONFLICT);
    }
    const res = await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.PAID },
      data: {
        status: ElectricityOrderStatus.IN_PROGRESS,
        agentUserId: agent.id,
        agentName: agent.name ?? null,
        takenAt: new Date(),
      },
    });
    if (res.count !== 1) fail('Un autre agent vient de prendre cette commande.', HttpStatus.CONFLICT);
    return this.formatForAgent(await this.loadForAgent(id), agent);
  }

  /**
   * Réglages (super admin, admin) : donner une commande payée ou prise à un agent précis,
   * de n'importe quelle ville (agent absent, ville sans agent disponible).
   */
  async transfer(id: string, target: ElectricityAgent) {
    if (!target.id) fail('Choisissez l’agent qui reçoit la commande.');
    const order = await this.loadForAgent(id);
    if (order.status !== ElectricityOrderStatus.PAID && order.status !== ElectricityOrderStatus.IN_PROGRESS) {
      fail(`Commande non transférable (${STATUS_LABELS[order.status]}).`, HttpStatus.CONFLICT);
    }
    if (order.status === ElectricityOrderStatus.IN_PROGRESS && order.agentUserId === target.id) {
      return this.formatForAgent(order, target);
    }
    const res = await this.prisma.electricityOrder.updateMany({
      where: { id, status: { in: [ElectricityOrderStatus.PAID, ElectricityOrderStatus.IN_PROGRESS] } },
      data: {
        status: ElectricityOrderStatus.IN_PROGRESS,
        agentUserId: target.id,
        agentName: target.name ?? null,
        takenAt: new Date(),
      },
    });
    if (res.count !== 1) fail('La commande vient de changer : rechargez la page.', HttpStatus.CONFLICT);
    void this.alertAgents(id, 'TRANSFER', target.id);
    return this.formatForAgent(await this.loadForAgent(id), target);
  }

  /** Rendre une commande prise (elle retourne dans la file). */
  async release(id: string, agent: ElectricityAgent, override = false) {
    const order = await this.loadForAgent(id);
    if (order.status !== ElectricityOrderStatus.IN_PROGRESS) return this.formatForAgent(order, agent);
    if (!override && order.agentUserId !== agent.id) {
      fail(`Seul ${order.agentName ?? 'l’agent qui l’a prise'} peut rendre cette commande.`, HttpStatus.CONFLICT);
    }
    await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.IN_PROGRESS },
      data: { status: ElectricityOrderStatus.PAID, agentUserId: null, agentName: null, takenAt: null },
    });
    return this.formatForAgent(await this.loadForAgent(id), agent);
  }

  /** « Acheté » : le code de recharge (et la photo de la facture) part au client. */
  async complete(
    id: string,
    agent: ElectricityAgent,
    input: { rechargeCode: string; receiptPhotoUrl?: string | null; source?: string | null },
    override = false,
  ) {
    const c = this.config();
    // Sans accord revendeur actif, tout code vient du guichet (circuit actuel).
    const vendSource: ElectricityVendSource = c.resellerEnabled && input.source === 'RESELLER' ? 'RESELLER' : 'COUNTER';
    const rechargeCode = normalizeRechargeCode(input.rechargeCode);
    if (!isValidRechargeCode(rechargeCode)) {
      fail('Saisissez le code de recharge tel qu’il figure sur le reçu Enka.');
    }
    const receiptPhotoUrl = this.cleanPhotoUrl(input.receiptPhotoUrl);
    const order = await this.loadForAgent(id);
    if (order.status === ElectricityOrderStatus.COMPLETED) fail('Commande déjà traitée.', HttpStatus.CONFLICT);
    if (order.status !== ElectricityOrderStatus.PAID && order.status !== ElectricityOrderStatus.IN_PROGRESS) {
      fail(`Commande non disponible (${STATUS_LABELS[order.status]}).`, HttpStatus.CONFLICT);
    }
    this.assertNotOtherAgent(order, agent, override);

    const shareCdf = electricityAgentShareCdf(this.config(), order.feeCdf);
    const keepAgent = override && order.agentUserId && order.agentUserId !== agent.id;
    const res = await this.prisma.electricityOrder.updateMany({
      where: {
        id,
        status: { in: [ElectricityOrderStatus.PAID, ElectricityOrderStatus.IN_PROGRESS] },
      },
      data: {
        status: ElectricityOrderStatus.COMPLETED,
        rechargeCode,
        receiptPhotoUrl,
        completedAt: new Date(),
        agentShareCdf: shareCdf,
        vendSource,
        ...(keepAgent
          ? {}
          : { agentUserId: agent.id, agentName: agent.name ?? null, takenAt: order.takenAt ?? new Date() }),
      },
    });
    if (res.count !== 1) fail('Commande déjà traitée par un autre agent.', HttpStatus.CONFLICT);
    const done = await this.loadForAgent(id);

    if (vendSource === 'RESELLER') {
      // Idempotent (une vente par commande) ; une erreur ici n'empêche pas d'envoyer le code payé.
      await this.vendor
        .recordSale(c.providerName, id, done.amountCdf, { userId: agent.id, name: agent.name }, c.resellerLowThresholdCdf)
        .catch((e) => this.logger.error(`vendor sale ${id}: ${(e as Error).message}`));
    }
    await this.creditFee(done);
    if (shareCdf > 0 && done.agentUserId) {
      await creditAgentShare(done.agentUserId, shareCdf, id).catch((e) =>
        this.logger.warn(`agent share ${id}: ${(e as Error).message}`),
      );
    }
    const smsSent = await this.notifyClient(
      done,
      `Votre courant ${this.config().providerName} est prêt. Code de recharge : ${rechargeCode}` +
        (receiptPhotoUrl ? ' — photo du reçu dans l’app.' : '.'),
      this.codeMessage(done),
      'electricity_code',
    );
    await this.saveSmsResult(id, smsSent);
    return this.formatForAgent(await this.loadForAgent(id), agent);
  }

  /** Ajouter / remplacer la photo de la facture après coup. */
  async setReceiptPhoto(id: string, agent: ElectricityAgent, url: string, override = false) {
    const receiptPhotoUrl = this.cleanPhotoUrl(url);
    if (!receiptPhotoUrl) fail('Photo manquante.');
    const order = await this.loadForAgent(id);
    if (order.status !== ElectricityOrderStatus.COMPLETED) {
      fail('Envoyez d’abord le code de recharge (bouton « Acheté »).');
    }
    this.assertNotOtherAgent(order, agent, override);
    const updated = await this.prisma.electricityOrder.update({
      where: { id },
      data: { receiptPhotoUrl },
    });
    await this.notifyClient(
      updated,
      `La photo du reçu ${this.config().providerName} de votre commande de courant est disponible dans l’app.`,
    );
    return this.formatForAgent(updated, agent);
  }

  /** « Impossible » : remboursement automatique sur le wallet SENGA du client. */
  async markImpossible(id: string, agent: ElectricityAgent, reason: string, override = false) {
    const why = String(reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (why.length < 3) fail('Indiquez pourquoi l’achat est impossible (ex. compteur inconnu chez Enka).');
    const order = await this.loadForAgent(id);
    if (order.status === ElectricityOrderStatus.REFUNDED) return this.formatForAgent(order, agent);
    const allowed: ElectricityOrderStatus[] = [...OPEN_STATUSES];
    if (!allowed.includes(order.status)) {
      fail(`Commande non remboursable (${STATUS_LABELS[order.status]}).`, HttpStatus.CONFLICT);
    }
    this.assertNotOtherAgent(order, agent, override);

    const keepAgent = order.agentUserId && order.agentUserId !== agent.id;
    const claimed = await this.prisma.electricityOrder.updateMany({
      where: { id, status: { in: OPEN_STATUSES } },
      data: {
        status: ElectricityOrderStatus.REFUND_PENDING,
        failureReason: why,
        ...(keepAgent ? {} : { agentUserId: agent.id, agentName: agent.name ?? null }),
      },
    });
    if (claimed.count !== 1) fail('Commande déjà traitée par un autre agent.', HttpStatus.CONFLICT);

    // Idempotent : si l'appel échoue, la commande reste « remboursement en cours » et l'agent réessaie.
    await refundServiceToWallet(id, `Remboursement courant prépayé — ${why}`);
    await this.prisma.electricityOrder.updateMany({
      where: { id, status: ElectricityOrderStatus.REFUND_PENDING },
      data: { status: ElectricityOrderStatus.REFUNDED, refundedAt: new Date() },
    });
    const done = await this.loadForAgent(id);
    // Payé en $ : remboursé en FC au taux de la commande (le portefeuille SENGA est en francs).
    const refunded =
      done.payCurrency === 'USD' && done.totalUsdCents
        ? `${formatCdf(done.totalCdf)} (${formatUsdCents(done.totalUsdCents)} au taux de votre commande)`
        : formatCdf(done.totalCdf);
    await this.notifyClient(
      done,
      `Achat de courant impossible (${why}). ${refunded} ont été remboursés sur votre portefeuille SENGA.`,
      `SENGA: achat de courant impossible pour le compteur ${done.meterNumber} (${why}). ` +
        `${refunded} remboursés sur votre portefeuille SENGA.`,
    );
    return this.formatForAgent(done, agent);
  }

  /** Renvoyer le SMS du code (crédit SMS rechargé, mauvais numéro corrigé…). */
  async resendCodeSms(id: string, agent: ElectricityAgent, override = false) {
    const order = await this.loadForAgent(id);
    if (order.status !== ElectricityOrderStatus.COMPLETED || !order.rechargeCode) {
      fail('Le code n’a pas encore été envoyé : utilisez d’abord « Acheté ».');
    }
    this.assertNotOtherAgent(order, agent, override);
    const res = await sendPlatformSms(order.phone, this.codeMessage(order), 'electricity_code');
    await this.saveSmsResult(id, res.sent);
    if (!res.sent) {
      fail('Le SMS n’est toujours pas parti (crédit SMS épuisé ?). Envoyez le code par WhatsApp ou appelez le client.');
    }
    return this.formatForAgent(await this.loadForAgent(id), agent);
  }

  /**
   * Lit le code de recharge sur la photo du reçu (IA). Ne remplace jamais la vérification
   * de l'agent : le code est seulement pré-rempli, avec des alertes si le reçu ne colle pas.
   */
  async readReceipt(id: string, url: string) {
    const photoUrl = this.cleanPhotoUrl(url);
    if (!photoUrl || !photoUrl.startsWith('/api/uploads/electricity/')) fail('Téléversez la photo du reçu depuis cette page.');
    const order = await this.loadForAgent(id);
    const answer = await runAiVision('ENKA_RECEIPT', [photoUrl], { meterNumber: order.meterNumber });
    if (!answer.available || !answer.result) {
      return { available: false, rechargeCode: null, warnings: [answer.message ?? 'Lecture automatique indisponible : saisissez le code.'] };
    }
    const r = answer.result as {
      isReceipt?: boolean;
      readable?: boolean;
      rechargeCode?: string | null;
      meterNumber?: string | null;
      amountCdf?: number | null;
      amountUsd?: number | null;
      notes?: string;
    };
    const warnings: string[] = [];
    if (r.isReceipt === false) warnings.push('La photo ne ressemble pas à un reçu de courant.');
    const code = r.rechargeCode ? normalizeRechargeCode(r.rechargeCode) : '';
    const usable = r.readable !== false && isValidRechargeCode(code);
    if (!usable) warnings.push('Code illisible sur la photo : saisissez-le à la main.');
    const readMeter = r.meterNumber ? normalizeMeterNumber(r.meterNumber) : '';
    if (readMeter && readMeter !== order.meterNumber) {
      warnings.push(`Le compteur du reçu (${readMeter}) n’est pas celui de la commande (${order.meterNumber}).`);
    }
    if (order.amountUsdCents) {
      // Enka imprime le montant en dollars (« Montant encaissé : 20,00 $ »).
      if (typeof r.amountUsd === 'number' && r.amountUsd > 0) {
        const readCents = Math.round(r.amountUsd * 100);
        if (Math.abs(readCents - order.amountUsdCents) > Math.max(50, Math.round(order.amountUsdCents * 0.02))) {
          warnings.push(
            `Montant du reçu (${formatUsdCents(readCents)}) différent de la commande (${formatUsdCents(order.amountUsdCents)}).`,
          );
        }
      }
    } else if (typeof r.amountCdf === 'number' && r.amountCdf > 0 && Math.abs(r.amountCdf - order.amountCdf) > Math.max(100, order.amountCdf * 0.02)) {
      warnings.push(`Montant du reçu (${formatCdf(r.amountCdf)}) différent de la commande (${formatCdf(order.amountCdf)}).`);
    }
    return { available: true, rechargeCode: usable ? code : null, warnings, notes: r.notes ?? null };
  }

  private cleanPhotoUrl(url?: string | null): string | null {
    const v = String(url ?? '').trim();
    if (!v) return null;
    if (!/^\/api\/uploads\/electricity\/[a-zA-Z0-9._-]+$/.test(v) && !/^https:\/\/\S+$/.test(v)) {
      fail('Photo du reçu invalide : téléversez-la depuis cette page.');
    }
    return v.slice(0, 500);
  }

  /** Frais SENGA de la commande → trésorerie (comme une commission). Une erreur n'arrête pas la livraison du code. */
  private async creditFee(order: Pick<ElectricityOrder, 'id' | 'feeCdf'>) {
    await creditPlatformElectricityFee(order.id, order.feeCdf).catch((e) =>
      this.logger.warn(`platform fee ${order.id}: ${(e as Error).message}`),
    );
  }

  /**
   * Rattrapage : verse dans la trésorerie les frais des commandes terminées avant ce versement
   * automatique (ou dont le versement a échoué). Idempotent : une seule fois par commande.
   */
  async backfillPlatformFees(): Promise<{ orders: number }> {
    const done = await this.prisma.electricityOrder.findMany({
      where: { ...(await this.realCustomersOnly()), status: ElectricityOrderStatus.COMPLETED },
      select: { id: true, feeCdf: true },
      orderBy: { completedAt: 'asc' },
      take: 5000,
    });
    const withFee = done.filter((o) => o.feeCdf > 0);
    for (const o of withFee) await this.creditFee(o);
    if (withFee.length) this.logger.log(`Frais courant : ${withFee.length} commande(s) vérifiée(s) pour la trésorerie`);
    return { orders: withFee.length };
  }

  private async notifyClient(
    order: ElectricityOrder,
    message: string,
    sms?: string,
    /** `electricity_code` : SMS du code de recharge, toujours envoyé (c'est ce que le client a payé). */
    smsPurpose: 'electricity' | 'electricity_code' = 'electricity',
  ): Promise<boolean | null> {
    await this.redis
      .publish(MOVA_EVENTS.SERVICE_STATUS_UPDATED, {
        serviceType: 'ELECTRICITY',
        referenceId: order.id,
        userId: order.userId,
        status: order.status,
        message,
      })
      .catch((e: unknown) => this.logger.warn(`notify ${order.id}: ${(e as Error).message}`));
    if (!sms) return null;
    const res = await sendPlatformSms(order.phone, sms, smsPurpose);
    if (!res.sent) this.logger.warn(`SMS courant non envoyé pour ${order.id}`);
    return res.sent;
  }

  /** Texte du SMS contenant le code de recharge (réutilisé pour WhatsApp). */
  codeMessage(order: Pick<ElectricityOrder, 'amountCdf' | 'amountUsdCents' | 'meterNumber' | 'rechargeCode'>) {
    return (
      `SENGA: courant ${this.config().providerName} ${orderAmountLabel(order)} pour le compteur ${order.meterNumber}. ` +
      `Code de recharge : ${order.rechargeCode ?? ''}`
    );
  }

  private async saveSmsResult(id: string, sent: boolean | null) {
    if (sent === null) return;
    await this.prisma.electricityOrder
      .update({
        where: { id },
        data: sent ? { codeSmsSent: true, codeSmsAt: new Date(), codeSmsCount: { increment: 1 } } : { codeSmsSent: false },
      })
      .catch((e) => this.logger.warn(`sms flag ${id}: ${(e as Error).message}`));
  }

  // ─── Point de caisse / administration ──────────────────────────────────────

  async daySummary(day?: string) {
    const c = this.config();
    const { start, end, day: key } = kinshasaDayBounds(day);
    const real = await this.realCustomersOnly();
    const [completed, refunded, open] = await Promise.all([
      this.prisma.electricityOrder.findMany({
        where: { ...real, status: ElectricityOrderStatus.COMPLETED, completedAt: { gte: start, lt: end } },
        select: {
          amountCdf: true,
          amountUsdCents: true,
          feeCdf: true,
          agentShareCdf: true,
          agentUserId: true,
          agentName: true,
          vendSource: true,
        },
      }),
      this.prisma.electricityOrder.count({
        where: { ...real, status: ElectricityOrderStatus.REFUNDED, refundedAt: { gte: start, lt: end } },
      }),
      this.prisma.electricityOrder.count({ where: { ...real, status: { in: OPEN_STATUSES } } }),
    ]);
    // Seuls les achats au guichet sortent de la caisse de l'agent ; le reste est payé sur le solde SENGA chez Enka.
    const atCounter = completed.filter((o) => !o.vendSource || o.vendSource === 'COUNTER');
    const fromReseller = completed.filter((o) => o.vendSource === 'RESELLER' || o.vendSource === 'API');
    const boughtCdf = atCounter.reduce((s, o) => s + o.amountCdf, 0);
    // Enka encaisse en dollars : ce que l'agent a acheté au guichet, en $ (commandes en $ seulement).
    const boughtUsdCents = atCounter.reduce((s, o) => s + (o.amountUsdCents ?? 0), 0);
    const resellerSoldCdf = fromReseller.reduce((s, o) => s + o.amountCdf, 0);
    const feesCdf = completed.reduce((s, o) => s + o.feeCdf, 0);
    const agentSharesCdf = completed.reduce((s, o) => s + (o.agentShareCdf ?? 0), 0);
    const perAgent = new Map<string, { agentUserId: string; agentName: string | null; count: number; boughtCdf: number }>();
    for (const o of completed) {
      const id = o.agentUserId ?? 'inconnu';
      const row = perAgent.get(id) ?? { agentUserId: id, agentName: o.agentName, count: 0, boughtCdf: 0 };
      row.count += 1;
      if (!o.vendSource || o.vendSource === 'COUNTER') row.boughtCdf += o.amountCdf;
      perAgent.set(id, row);
    }
    return {
      day: key,
      completedCount: completed.length,
      refundedCount: refunded,
      openCount: open,
      boughtCdf,
      boughtUsd: boughtUsdCents / 100,
      feesCdf,
      agentSharesCdf,
      resellerSoldCdf,
      resellerCount: fromReseller.length,
      cashFloatMode: c.cashFloatMode,
      dailyAdvanceCdf: c.dailyAdvanceCdf,
      /** Avance : reste théorique en caisse. Remboursement : ce que SENGA doit à l'agent. */
      advanceLeftCdf: c.cashFloatMode === 'ADVANCE' ? c.dailyAdvanceCdf - boughtCdf : null,
      owedToAgentCdf: c.cashFloatMode === 'REIMBURSE' ? boughtCdf : null,
      perAgent: [...perAgent.values()],
    };
  }

  /**
   * Ce que chaque ville rapporte sur une période (jours de Kinshasa, ce mois par défaut) :
   * commandes terminées et remboursées, courant vendu, frais SENGA, part des agents, gain net.
   */
  async cityStats(from?: string, to?: string) {
    const end = kinshasaDayBounds(to).end;
    const today = kinshasaDayBounds(to).day;
    const start = kinshasaDayBounds(from ?? `${today.slice(0, 8)}01`).start;
    if (start >= end) fail('La date de début doit être avant la date de fin.');
    const real = await this.realCustomersOnly();
    const [completed, refunded] = await Promise.all([
      this.prisma.electricityOrder.findMany({
        where: { ...real, status: ElectricityOrderStatus.COMPLETED, completedAt: { gte: start, lt: end } },
        select: { city: true, amountCdf: true, amountUsdCents: true, feeCdf: true, agentShareCdf: true },
      }),
      this.prisma.electricityOrder.findMany({
        where: { ...real, status: ElectricityOrderStatus.REFUNDED, refundedAt: { gte: start, lt: end } },
        select: { city: true },
      }),
    ]);
    type Row = {
      city: string | null;
      cityName: string;
      completedCount: number;
      refundedCount: number;
      soldCdf: number;
      soldUsd: number;
      feesCdf: number;
      agentSharesCdf: number;
      netCdf: number;
    };
    const rows = new Map<string, Row>();
    const row = (city: string | null) => {
      const key = city ?? '';
      let r = rows.get(key);
      if (!r) {
        r = {
          city,
          cityName: electricityCityName(city) ?? 'Ville inconnue (ancienne app)',
          completedCount: 0,
          refundedCount: 0,
          soldCdf: 0,
          soldUsd: 0,
          feesCdf: 0,
          agentSharesCdf: 0,
          netCdf: 0,
        };
        rows.set(key, r);
      }
      return r;
    };
    for (const o of completed) {
      const r = row(o.city);
      r.completedCount += 1;
      r.soldCdf += o.amountCdf;
      r.soldUsd += (o.amountUsdCents ?? 0) / 100;
      r.feesCdf += o.feeCdf;
      r.agentSharesCdf += o.agentShareCdf ?? 0;
      r.netCdf = r.feesCdf - r.agentSharesCdf;
    }
    for (const o of refunded) row(o.city).refundedCount += 1;
    const cities = [...rows.values()]
      .map((r) => ({ ...r, soldUsd: Math.round(r.soldUsd * 100) / 100 }))
      .sort((a, b) => b.netCdf - a.netCdf || b.completedCount - a.completedCount);
    const sum = (k: keyof Row) => cities.reduce((s, r) => s + (r[k] as number), 0);
    return {
      from: kinshasaDayBounds(undefined, start).day,
      to: today,
      cities,
      totals: {
        completedCount: sum('completedCount'),
        refundedCount: sum('refundedCount'),
        soldCdf: sum('soldCdf'),
        soldUsd: Math.round(sum('soldUsd') * 100) / 100,
        feesCdf: sum('feesCdf'),
        agentSharesCdf: sum('agentSharesCdf'),
        netCdf: sum('netCdf'),
      },
    };
  }

  getSettings() {
    return {
      settings: this.config(),
      rateStale: enkaRateStale(this.config()),
      hoursLabel: electricityHoursLabel(this.config()),
      counterOpen: isElectricityCounterOpen(this.config()),
      vendorConnected: this.enkaClient.isConnected(),
    };
  }

  // ─── Recharge par SENGA (compte revendeur Enka) ────────────────────────────

  /** Ce que l'agent voit en haut de sa file : faut-il utiliser le portail revendeur ? */
  async resellerStatus() {
    const c = this.config();
    if (!c.resellerEnabled) return { enabled: false as const };
    const balanceCdf = await this.vendor.balance(c.providerName);
    return {
      enabled: true as const,
      mode: c.resellerMode,
      autoConnected: this.enkaClient.isConnected(),
      balanceCdf,
      lowThresholdCdf: c.resellerLowThresholdCdf,
      low: balanceCdf < c.resellerLowThresholdCdf,
    };
  }

  async vendorStatement(query?: { month?: string; take?: number }) {
    const c = this.config();
    return {
      ...(await this.vendor.statement(c.providerName, c.resellerLowThresholdCdf, query)),
      resellerEnabled: c.resellerEnabled,
      resellerMode: c.resellerMode,
      autoConnected: this.enkaClient.isConnected(),
    };
  }

  vendorTopup(
    input: { amountCdf: number; note?: string; receiptUrl?: string; requestId?: string },
    actor: { userId?: string | null; name?: string | null },
  ) {
    return this.vendor.topup(this.config().providerName, input, actor);
  }

  vendorAdjust(
    input: { amountCdf: number; note: string; requestId?: string },
    actor: { userId?: string | null; name?: string | null },
  ) {
    return this.vendor.adjust(this.config().providerName, input, actor);
  }

  /** Après un achat de crédit : relance la recharge automatique des commandes payées en attente. */
  async retryAutoVendPending(limit = 20) {
    if (!this.autoVendReady()) return { tried: 0, done: 0 };
    const rows = await this.prisma.electricityOrder.findMany({
      where: { status: ElectricityOrderStatus.PAID, agentUserId: null },
      orderBy: { paidAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    let done = 0;
    for (const r of rows) if (await this.tryAutoVend(r.id).catch(() => false)) done += 1;
    return { tried: rows.length, done };
  }

  async updateSettings(patch: Partial<ElectricityConfig>) {
    // La date du taux est posée ici, jamais par le formulaire.
    const { enkaRateUpdatedAt: _ignored, ...rest } = patch ?? {};
    const next: Partial<ElectricityConfig> = { ...rest };
    if (rest.enkaRateCdfPerUsd !== undefined) {
      const rate = Math.round(Number(rest.enkaRateCdfPerUsd) * 100) / 100;
      if (Number.isFinite(rate) && rate !== this.config().enkaRateCdfPerUsd) {
        next.enkaRateUpdatedAt = new Date().toISOString();
      }
    }
    await this.platformConfig.update({ electricity: next });
    return this.getSettings();
  }
}
