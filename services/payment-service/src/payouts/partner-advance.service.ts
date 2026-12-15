import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { PartnerAdvanceEntryKind, Prisma } from '@prisma/client';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';

/** Qui a fait l'opération (affiché dans l'historique). */
export type AdvanceActor = { userId?: string | null; name?: string | null };

export type AdvanceSettingsPatch = {
  restaurantName?: string;
  enabled?: boolean;
  lowThresholdCdf?: number;
  negativeLimitCdf?: number;
};

const MAX_AMOUNT_CDF = 1_000_000_000;

/** Réponse du partenaire à un dépôt. */
export const DEPOSIT_PENDING = 'PENDING';
export const DEPOSIT_CONFIRMED = 'CONFIRMED';
export const DEPOSIT_DISPUTED = 'DISPUTED';

/** Référence d'un achat déduit de l'avance (une par commande et par partenaire). */
export function advancePurchaseReference(deliveryId: string, restaurantId: string) {
  return `ADVANCE_PURCHASE:${deliveryId}:${restaurantId}`;
}

/**
 * Avance SENGA chez un partenaire : SENGA dépose de l'argent, chaque commande livrée
 * de ce partenaire est payée sur ce solde au lieu d'être versée sur son wallet.
 */
@Injectable()
export class PartnerAdvanceService {
  private readonly logger = new Logger(PartnerAdvanceService.name);

  constructor(private prisma: PrismaService) {}

  private bad(message: string): never {
    throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, message);
  }

  private amount(value: unknown, label = 'Montant'): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) this.bad(`${label} invalide.`);
    if (n > MAX_AMOUNT_CDF) this.bad(`${label} trop élevé.`);
    return n;
  }

  private nonNegative(value: unknown, label: string): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT_CDF) this.bad(`${label} invalide.`);
    return n;
  }

  private format(a: {
    restaurantId: string;
    restaurantName: string;
    enabled: boolean;
    balanceCdf: number;
    lowThresholdCdf: number;
    negativeLimitCdf: number;
    updatedAt: Date;
  }) {
    return {
      restaurantId: a.restaurantId,
      restaurantName: a.restaurantName,
      enabled: a.enabled,
      balanceCdf: a.balanceCdf,
      lowThresholdCdf: a.lowThresholdCdf,
      negativeLimitCdf: a.negativeLimitCdf,
      low: a.balanceCdf < a.lowThresholdCdf,
      /** SENGA doit de l'argent au partenaire (solde négatif). */
      owedToPartnerCdf: a.balanceCdf < 0 ? -a.balanceCdf : 0,
      updatedAt: a.updatedAt.toISOString(),
    };
  }

  async list() {
    const rows = await this.prisma.partnerAdvance.findMany({ orderBy: { restaurantName: 'asc' } });
    const pending = await this.prisma.partnerAdvanceEntry.groupBy({
      by: ['restaurantId', 'partnerStatus'],
      where: { partnerStatus: { in: [DEPOSIT_PENDING, DEPOSIT_DISPUTED] } },
      _count: { _all: true },
    });
    const countOf = (id: string, status: string) =>
      pending.find((p) => p.restaurantId === id && p.partnerStatus === status)?._count._all ?? 0;
    const accounts = rows.map((r) => ({
      ...this.format(r),
      /** Dépôts pas encore confirmés par le partenaire. */
      unconfirmedDeposits: countOf(r.restaurantId, DEPOSIT_PENDING),
      /** Dépôts contestés par le partenaire. */
      disputedDeposits: countOf(r.restaurantId, DEPOSIT_DISPUTED),
    }));
    return {
      accounts,
      totals: {
        balanceCdf: accounts.reduce((s, a) => s + Math.max(0, a.balanceCdf), 0),
        owedToPartnersCdf: accounts.reduce((s, a) => s + a.owedToPartnerCdf, 0),
        lowCount: accounts.filter((a) => a.enabled && a.low).length,
        disputedCount: accounts.reduce((s, a) => s + a.disputedDeposits, 0),
      },
    };
  }

  /** Solde + historique (filtré par mois « AAAA-MM » pour le relevé). */
  async detail(restaurantId: string, query?: { month?: string; take?: number }) {
    const account = await this.prisma.partnerAdvance.findUnique({ where: { restaurantId } });
    if (!account) return { account: null, entries: [], month: null, pendingDeposits: [] };
    const where: Prisma.PartnerAdvanceEntryWhereInput = { restaurantId };
    let month: { key: string; inCdf: number; outCdf: number; openingCdf: number; closingCdf: number } | null = null;
    if (query?.month && /^\d{4}-\d{2}$/.test(query.month)) {
      const [y, m] = query.month.split('-').map(Number);
      // Mois de Kinshasa (UTC+1).
      const start = new Date(Date.UTC(y, m - 1, 1) - 3_600_000);
      const end = new Date(Date.UTC(y, m, 1) - 3_600_000);
      where.createdAt = { gte: start, lt: end };
      const before = await this.prisma.partnerAdvanceEntry.findFirst({
        where: { restaurantId, createdAt: { lt: start } },
        orderBy: { createdAt: 'desc' },
      });
      month = { key: query.month, inCdf: 0, outCdf: 0, openingCdf: before?.balanceAfterCdf ?? 0, closingCdf: 0 };
    }
    const take = Math.min(Math.max(Number(query?.take) || 200, 1), 1000);
    const entries = await this.prisma.partnerAdvanceEntry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
    });
    if (month) {
      for (const e of entries) {
        if (e.amountCdf > 0) month.inCdf += e.amountCdf;
        else month.outCdf += -e.amountCdf;
      }
      month.closingCdf = entries[0]?.balanceAfterCdf ?? month.openingCdf;
    }
    // Dépôts que le partenaire n'a pas encore confirmés (tous mois confondus).
    const pendingDeposits = await this.prisma.partnerAdvanceEntry.findMany({
      where: { restaurantId, partnerStatus: { in: [DEPOSIT_PENDING, DEPOSIT_DISPUTED] } },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    return {
      account: this.format(account),
      month,
      pendingDeposits: pendingDeposits.map((e) => ({
        id: e.id,
        amountCdf: e.amountCdf,
        method: e.method,
        note: e.note,
        partnerStatus: e.partnerStatus,
        partnerResponseNote: e.partnerResponseNote,
        createdAt: e.createdAt.toISOString(),
      })),
      entries: entries.map((e) => ({
        id: e.id,
        kind: e.kind,
        amountCdf: e.amountCdf,
        balanceAfterCdf: e.balanceAfterCdf,
        deliveryId: e.deliveryId,
        method: e.method,
        note: e.note,
        receiptUrl: e.receiptUrl,
        createdByName: e.createdByName,
        partnerStatus: e.partnerStatus,
        partnerRespondedAt: e.partnerRespondedAt?.toISOString() ?? null,
        partnerResponseNote: e.partnerResponseNote,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  /** Ouvre l'avance d'un partenaire ou change ses réglages. */
  async upsertSettings(restaurantId: string, patch: AdvanceSettingsPatch) {
    const id = String(restaurantId ?? '').trim();
    if (!id) this.bad('Partenaire manquant.');
    const data: Prisma.PartnerAdvanceUpdateInput = {};
    if (patch.restaurantName !== undefined) {
      const name = String(patch.restaurantName).trim().slice(0, 120);
      if (!name) this.bad('Nom du partenaire manquant.');
      data.restaurantName = name;
    }
    if (patch.enabled !== undefined) data.enabled = patch.enabled === true;
    if (patch.lowThresholdCdf !== undefined) data.lowThresholdCdf = this.nonNegative(patch.lowThresholdCdf, 'Seuil d’alerte');
    if (patch.negativeLimitCdf !== undefined) data.negativeLimitCdf = this.nonNegative(patch.negativeLimitCdf, 'Limite de solde négatif');
    const existing = await this.prisma.partnerAdvance.findUnique({ where: { restaurantId: id } });
    if (!existing && !data.restaurantName) this.bad('Nom du partenaire manquant.');
    const row = existing
      ? await this.prisma.partnerAdvance.update({ where: { restaurantId: id }, data })
      : await this.prisma.partnerAdvance.create({
          data: {
            restaurantId: id,
            restaurantName: data.restaurantName as string,
            enabled: (data.enabled as boolean | undefined) ?? true,
            lowThresholdCdf: (data.lowThresholdCdf as number | undefined) ?? 50000,
            negativeLimitCdf: (data.negativeLimitCdf as number | undefined) ?? 0,
          },
        });
    return this.format(row);
  }

  /** Écrit un mouvement et met à jour le solde, dans une seule transaction. */
  private async move(
    restaurantId: string,
    input: {
      kind: PartnerAdvanceEntryKind;
      amountCdf: number;
      reference: string;
      deliveryId?: string;
      method?: string | null;
      note?: string | null;
      receiptUrl?: string | null;
      actor?: AdvanceActor;
    },
  ) {
    try {
      return await this.moveTx(restaurantId, input);
    } catch (e) {
      // Même formulaire envoyé deux fois (double clic) : le premier envoi suffit.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const account = await this.requireAccount(restaurantId);
        return { account: this.format(account), entryId: null, duplicate: true };
      }
      throw e;
    }
  }

  private moveTx(
    restaurantId: string,
    input: {
      kind: PartnerAdvanceEntryKind;
      amountCdf: number;
      reference: string;
      deliveryId?: string;
      method?: string | null;
      note?: string | null;
      receiptUrl?: string | null;
      actor?: AdvanceActor;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const account = await tx.partnerAdvance.update({
        where: { restaurantId },
        data: { balanceCdf: { increment: input.amountCdf } },
      });
      const entry = await tx.partnerAdvanceEntry.create({
        data: {
          restaurantId,
          kind: input.kind,
          amountCdf: input.amountCdf,
          balanceAfterCdf: account.balanceCdf,
          reference: input.reference,
          deliveryId: input.deliveryId ?? null,
          method: input.method?.slice(0, 40) ?? null,
          note: input.note?.slice(0, 500) ?? null,
          receiptUrl: input.receiptUrl ?? null,
          createdByUserId: input.actor?.userId ?? null,
          createdByName: input.actor?.name?.slice(0, 120) ?? null,
          partnerStatus: input.kind === PartnerAdvanceEntryKind.DEPOSIT ? DEPOSIT_PENDING : null,
        },
      });
      return { account: this.format(account), entryId: entry.id as string | null, duplicate: false };
    });
  }

  private async requireAccount(restaurantId: string) {
    const account = await this.prisma.partnerAdvance.findUnique({ where: { restaurantId } });
    if (!account) this.bad('Aucune avance ouverte chez ce partenaire.');
    return account;
  }

  private receipt(url?: string | null) {
    if (!url) return null;
    const u = String(url).trim();
    if (/^\/api\/uploads\/advance\/[A-Za-z0-9._-]+$/.test(u) || /^https:\/\/\S+$/.test(u)) return u.slice(0, 500);
    this.bad('Photo du reçu invalide.');
  }

  /** Dépôt d'argent chez le partenaire. */
  async deposit(
    restaurantId: string,
    input: { amountCdf: number; method?: string; note?: string; receiptUrl?: string; requestId?: string },
    actor?: AdvanceActor,
  ) {
    await this.requireAccount(restaurantId);
    const amount = this.amount(input.amountCdf);
    return this.move(restaurantId, {
      kind: PartnerAdvanceEntryKind.DEPOSIT,
      amountCdf: amount,
      reference: `ADVANCE_DEPOSIT:${restaurantId}:${this.requestKey(input.requestId)}`,
      method: input.method,
      note: input.note,
      receiptUrl: this.receipt(input.receiptUrl),
      actor,
    });
  }

  /** Argent repris chez le partenaire (fin de partenariat, trop déposé…). */
  async withdraw(
    restaurantId: string,
    input: { amountCdf: number; note?: string; receiptUrl?: string; requestId?: string },
    actor?: AdvanceActor,
  ) {
    const account = await this.requireAccount(restaurantId);
    const amount = this.amount(input.amountCdf);
    if (amount > Math.max(0, account.balanceCdf)) this.bad('Montant supérieur au solde disponible.');
    return this.move(restaurantId, {
      kind: PartnerAdvanceEntryKind.WITHDRAWAL,
      amountCdf: -amount,
      reference: `ADVANCE_WITHDRAWAL:${restaurantId}:${this.requestKey(input.requestId)}`,
      note: input.note,
      receiptUrl: this.receipt(input.receiptUrl),
      actor,
    });
  }

  /** Correction (+ ou −), motif obligatoire. */
  async adjust(
    restaurantId: string,
    input: { amountCdf: number; note: string; deliveryId?: string; requestId?: string },
    actor?: AdvanceActor,
  ) {
    await this.requireAccount(restaurantId);
    const n = Math.round(Number(input.amountCdf));
    if (!Number.isFinite(n) || n === 0 || Math.abs(n) > MAX_AMOUNT_CDF) this.bad('Montant de correction invalide.');
    const note = String(input.note ?? '').trim();
    if (note.length < 3) this.bad('Indiquez le motif de la correction.');
    return this.move(restaurantId, {
      kind: PartnerAdvanceEntryKind.ADJUSTMENT,
      amountCdf: n,
      reference: `ADVANCE_ADJUST:${restaurantId}:${this.requestKey(input.requestId)}`,
      deliveryId: input.deliveryId?.trim() || undefined,
      note,
      actor,
    });
  }

  /** Clé d'idempotence d'un formulaire (double clic) ; sinon une clé unique. */
  private requestKey(requestId?: string) {
    const key = String(requestId ?? '').trim();
    if (/^[A-Za-z0-9-]{8,64}$/.test(key)) return key;
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /**
   * Paie la part d'un partenaire sur l'avance, si elle est ouverte et que le solde
   * (avec la limite négative) le permet. Idempotent par commande : un 2e appel renvoie
   * le même résultat sans redéduire.
   */
  async tryConsume(
    restaurantId: string,
    deliveryId: string,
    amountCdf: number,
  ): Promise<{ used: boolean; amountCdf?: number; balanceCdf?: number; reason?: string }> {
    const amount = Math.round(amountCdf);
    if (!restaurantId || amount <= 0) return { used: false, reason: 'zero_amount' };
    const reference = advancePurchaseReference(deliveryId, restaurantId);
    const existing = await this.prisma.partnerAdvanceEntry.findUnique({ where: { reference } });
    if (existing) return { used: true, amountCdf: -existing.amountCdf, balanceCdf: existing.balanceAfterCdf };
    const account = await this.prisma.partnerAdvance.findUnique({ where: { restaurantId } });
    if (!account || !account.enabled) return { used: false, reason: 'no_advance' };
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Déduction conditionnelle : le solde ne descend jamais sous la limite négative,
        // même si deux commandes arrivent en même temps.
        const updated = await tx.partnerAdvance.updateMany({
          where: { restaurantId, enabled: true, balanceCdf: { gte: amount - account.negativeLimitCdf } },
          data: { balanceCdf: { decrement: amount } },
        });
        if (updated.count === 0) return { used: false, reason: 'insufficient' };
        const after = await tx.partnerAdvance.findUniqueOrThrow({ where: { restaurantId } });
        await tx.partnerAdvanceEntry.create({
          data: {
            restaurantId,
            kind: PartnerAdvanceEntryKind.PURCHASE,
            amountCdf: -amount,
            balanceAfterCdf: after.balanceCdf,
            reference,
            deliveryId,
            note: `Commande ${deliveryId.slice(0, 8)}`,
          },
        });
        if (after.balanceCdf < after.lowThresholdCdf && after.balanceCdf + amount >= after.lowThresholdCdf) {
          this.logger.warn(`Avance ${after.restaurantName} sous le seuil : ${after.balanceCdf} FC`);
        }
        return { used: true, amountCdf: amount, balanceCdf: after.balanceCdf };
      });
    } catch (e) {
      // Course entre deux appels pour la même commande : l'autre a déjà déduit.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const again = await this.prisma.partnerAdvanceEntry.findUnique({ where: { reference } });
        if (again) return { used: true, amountCdf: -again.amountCdf, balanceCdf: again.balanceAfterCdf };
      }
      throw e;
    }
  }

  /**
   * Le partenaire confirme (« J'ai reçu ») ou conteste un dépôt depuis son portail.
   * Une contestation peut ensuite être confirmée ; une confirmation est définitive.
   */
  async respondToDeposit(
    restaurantId: string,
    entryId: string,
    input: { action: 'CONFIRM' | 'DISPUTE'; note?: string },
  ) {
    const entry = await this.prisma.partnerAdvanceEntry.findUnique({ where: { id: entryId } });
    if (!entry || entry.restaurantId !== restaurantId || entry.kind !== PartnerAdvanceEntryKind.DEPOSIT) {
      throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND, 'Dépôt introuvable.');
    }
    if (input.action === 'CONFIRM') {
      if (entry.partnerStatus === DEPOSIT_CONFIRMED) return this.depositView(entry);
      await this.prisma.partnerAdvanceEntry.updateMany({
        where: { id: entryId, partnerStatus: { in: [DEPOSIT_PENDING, DEPOSIT_DISPUTED] } },
        data: { partnerStatus: DEPOSIT_CONFIRMED, partnerRespondedAt: new Date() },
      });
    } else if (input.action === 'DISPUTE') {
      const note = String(input.note ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
      if (note.length < 3) this.bad('Expliquez le problème (ex. « j’ai reçu 400 000 FC, pas 500 000 »).');
      if (entry.partnerStatus === DEPOSIT_CONFIRMED) this.bad('Ce dépôt est déjà confirmé : contactez SENGA.');
      await this.prisma.partnerAdvanceEntry.updateMany({
        where: { id: entryId, partnerStatus: { in: [DEPOSIT_PENDING, DEPOSIT_DISPUTED] } },
        data: { partnerStatus: DEPOSIT_DISPUTED, partnerRespondedAt: new Date(), partnerResponseNote: note },
      });
      this.logger.warn(`Dépôt contesté par le partenaire ${restaurantId} (${entryId}) : ${note}`);
    } else {
      this.bad('Action inconnue.');
    }
    return this.depositView(await this.prisma.partnerAdvanceEntry.findUniqueOrThrow({ where: { id: entryId } }));
  }

  private depositView(e: {
    id: string;
    amountCdf: number;
    partnerStatus: string | null;
    partnerRespondedAt: Date | null;
    partnerResponseNote: string | null;
  }) {
    return {
      id: e.id,
      amountCdf: e.amountCdf,
      partnerStatus: e.partnerStatus,
      partnerRespondedAt: e.partnerRespondedAt?.toISOString() ?? null,
      partnerResponseNote: e.partnerResponseNote,
    };
  }

  /** Total déduit de l'avance pour une commande (contrôle de l'argent). */
  async purchasedForDelivery(deliveryId: string) {
    const rows = await this.prisma.partnerAdvanceEntry.findMany({
      where: { deliveryId, kind: PartnerAdvanceEntryKind.PURCHASE },
      select: { amountCdf: true },
    });
    return rows.reduce((s, r) => s - r.amountCdf, 0);
  }
}
