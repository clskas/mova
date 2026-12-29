import { HttpStatus, Injectable } from '@nestjs/common';
import { awaitingPickupCode, partnerCanConfirmPickup, withoutReceiptPin } from '../deliveries/delivery-guarantee.util';
import { DeliveryStatus, DeliveryType, PartnerKycStatus, Prisma } from '@prisma/client';
import { parseDayBoundary,
  INTERNAL_API_KEY,
  MOVA_EVENTS,
  MovaErrorCode,
  MovaHttpException,
  normalizePhoneRdc,
  serviceUrl,
  UserRole,
} from '@mova/shared';
import { RedisService } from '@mova/shared';
import { fetchAuthUserBrief } from '../common/internal-lookup.util';
import {
  fetchPartnerWallet,
  fetchPartnerCashVirtual,
  filterPartnerTransactions,
  startOfDay,
  startOfMonth,
  sumTransactionAmounts,
} from '../common/partner-wallet.util';
import { PrismaService } from '../prisma/prisma.service';
import { cleanScannedMenu, runAiText, runAiVision } from '../common/ai-vision.util';
import { formatParcelDelivery } from '../deliveries/parcel.util';
import { DeliveriesService } from '../deliveries/deliveries.service';
import { UploadsService } from '../uploads/uploads.service';
import { PartnerKycService } from '../partner-kyc/partner-kyc.service';
import { UpdateRestaurantLocationDto, UpdateRestaurantMenuDto } from './restaurant-portal.dto';
import {
  assertRestaurantProfileComplete,
  parseCommerceType,
  restaurantNeedsProfileSetup,
} from './restaurant-profile.util';
import { fetchServicePaymentStatuses } from '../common/payment-status.util';
import { refundEscrow } from '../common/escrow.util';
import { PartnerBillingService } from '../billing/partner-billing.service';
import { computeRestaurantPartnerDisplay } from '../billing/partner-display.util';
import { parseOrderPlacedMetadata } from '../deliveries/food-delivery-settlement.util';
import { normalizeMenuCatalogInput, parseMenuCatalog, prepareUsdPricesForSave, withUsdRate } from './menu-catalog.util';
import { ClientAppsConfigService } from '../platform/client-apps-config.service';
import { isDualCurrencyEnabled } from '@mova/shared';
import { effectiveUsdRate, parsePartnerUsdRate, partnerUsdRate } from '../common/partner-usd-rate';
import { resolvePartnerPeriod } from '../common/partner-period.util';
import { getPartnerEntityId } from '../common/partner-entity.context';
import { isRestaurantOpenNow, type OpeningHoursJson } from '../common/restaurant-hours.util';
import { flattenMenuItems } from './menu-catalog.util';

@Injectable()
export class RestaurantPortalService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private uploads: UploadsService,
    private partnerBilling: PartnerBillingService,
    private deliveries: DeliveriesService,
    private partnerKyc: PartnerKycService,
    private clientApps?: ClientAppsConfigService,
  ) {}

  async getEarningsReport(
    ownerUserId: string,
    query?: { from?: string; to?: string; q?: string; skip?: number; take?: number },
  ) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    return this.partnerBilling.getPartnerEarningsReport(ownerUserId, 'restaurant', restaurant.name, query);
  }

  async getEarningsReportCsv(ownerUserId: string, query?: { from?: string; to?: string; q?: string }) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const report = await this.partnerBilling.getPartnerEarningsReport(ownerUserId, 'restaurant', restaurant.name, {
      ...query,
      take: 500,
    });
    return this.partnerBilling.buildPartnerStatementCsv('restaurant', restaurant.name, report);
  }

  async getEarningsReportPdf(ownerUserId: string, query?: { from?: string; to?: string; q?: string }) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const { buffer, filename } = await this.partnerBilling.getPartnerStatementPdf(
      ownerUserId,
      'restaurant',
      restaurant.name,
      query,
    );
    return { buffer, filename };
  }

  /**
   * Avance SENGA chez ce partenaire (payment-service). Le partenaire voit le même solde
   * que SENGA ; rien n'est renvoyé s'il n'a pas d'avance.
   */
  async getAdvance(ownerUserId: string, month?: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const q = month && /^\d{4}-\d{2}$/.test(month) ? `?month=${month}` : '';
    try {
      const res = await fetch(serviceUrl('payment', `/internal/partner-advances/${restaurant.id}${q}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return { account: null, entries: [], month: null };
      const data = (await res.json()) as {
        account: { enabled: boolean; balanceCdf: number; lowThresholdCdf: number; low: boolean; owedToPartnerCdf: number } | null;
        month: unknown;
        entries: Array<Record<string, unknown>>;
        pendingDeposits?: Array<Record<string, unknown>>;
      };
      if (!data.account) return { account: null, entries: [], month: null };
      return {
        account: {
          enabled: data.account.enabled,
          balanceCdf: data.account.balanceCdf,
          low: data.account.low,
          owedToPartnerCdf: data.account.owedToPartnerCdf,
        },
        month: data.month,
        pendingDeposits: data.pendingDeposits ?? [],
        // Pas les noms du staff SENGA côté partenaire.
        entries: data.entries.map(({ createdByName: _n, ...e }) => e),
      };
    } catch {
      return { account: null, entries: [], month: null };
    }
  }

  /** « J'ai reçu » / contestation d'un dépôt SENGA par le partenaire. */
  async respondAdvanceDeposit(ownerUserId: string, entryId: string, body: { action?: string; note?: string }) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    if (!/^[A-Za-z0-9-]{1,64}$/.test(entryId)) {
      throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND, 'Dépôt introuvable.');
    }
    const action = body?.action === 'DISPUTE' ? 'DISPUTE' : 'CONFIRM';
    const res = await fetch(
      serviceUrl('payment', `/internal/partner-advances/${restaurant.id}/entries/${entryId}/respond`),
      {
        method: 'POST',
        headers: { 'x-internal-api-key': INTERNAL_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, note: body?.note ? String(body.note).slice(0, 300) : undefined }),
      },
    );
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) {
      throw new MovaHttpException(
        res.status === 404 ? MovaErrorCode.NOT_FOUND : MovaErrorCode.VALIDATION_ERROR,
        res.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST,
        data.message ?? 'Réponse impossible, réessayez.',
      );
    }
    return data;
  }

  async getRestaurantForOwner(ownerUserId: string, entityId?: string | null) {
    const id = entityId?.trim() || getPartnerEntityId();
    if (id) {
      const found = await this.prisma.restaurant.findFirst({ where: { id, ownerUserId } });
      if (found) return found;
    }
    return this.ensureRestaurantForOwner(ownerUserId);
  }

  private assertRestaurantKycApproved(restaurant: { kycStatus?: string | null }) {
    if (restaurant.kycStatus !== PartnerKycStatus.APPROVED) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Votre compte doit être validé avant de publier le menu.',
      );
    }
  }

  async ensureRestaurantForOwner(ownerUserId: string, name?: string) {
    return this.deliveries.ensureRestaurantForOwner(ownerUserId, name);
  }

  async getProfile(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const dossier = await this.partnerKyc.getRestaurantDossier(ownerUserId);
    const owner = await fetchAuthUserBrief(ownerUserId);
    return {
      id: restaurant.id,
      name: restaurant.name,
      cuisine: restaurant.cuisine,
      address: restaurant.address,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      isAcceptingOrders: restaurant.isAcceptingOrders && dossier.canOperate,
      prepTimeMin: restaurant.prepTimeMin,
      promotionLabel: restaurant.promotionLabel,
      usdRate: this.usdRateOf(restaurant),
      menuItems: restaurant.menuItems ?? [],
      courierMode: restaurant.courierMode ?? 'PLATFORM',
      allowInternalCouriers: (restaurant.courierMode ?? 'PLATFORM') !== 'PLATFORM',
      commerceType: restaurant.commerceType ?? 'RESTAURANT',
      kycStatus: restaurant.kycStatus,
      canOperate: dossier.canOperate,
      documentsRequiredForJobs: dossier.documentsRequiredForJobs,
      documentsJobsGateOk: dossier.documentsJobsGateOk,
      documentsReminder: dossier.documentsReminder,
      needsProfileSetup: restaurantNeedsProfileSetup(restaurant),
      /** Identifiants compte partenaire (affichage portail / livreurs). */
      ownerPhone: owner?.phone ?? null,
      ownerEmail: owner?.email ?? null,
    };
  }

  private deliveryIncludesRestaurant(items: unknown, restaurantId: string): boolean {
    if (!Array.isArray(items)) return false;
    return items.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const row = entry as { restaurantId?: string };
      return row.restaurantId === restaurantId;
    });
  }

  private orderItemsForRestaurant(items: unknown, restaurantId: string) {
    if (!Array.isArray(items)) return items;
    const multi = this.deliveryIncludesRestaurant(items, restaurantId);
    if (!multi) return items;
    const block = items.find(
      (entry) => entry && typeof entry === 'object' && (entry as { restaurantId?: string }).restaurantId === restaurantId,
    ) as { items?: unknown } | undefined;
    return block?.items ?? items;
  }

  async listOrders(
    ownerUserId: string,
    query?: { status?: string; from?: string; to?: string; q?: string; skip?: number; take?: number },
  ) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const statusParam = query?.status;
    const statuses = statusParam
      ? statusParam.split(',').map((s) => s.trim()).filter(Boolean)
      : [
          DeliveryStatus.PENDING,
          DeliveryStatus.RESTAURANT_CONFIRMED,
          DeliveryStatus.READY_FOR_PICKUP,
          DeliveryStatus.PICKED_UP,
          DeliveryStatus.IN_TRANSIT,
        ];
    const from = parseDayBoundary(query?.from, 'start');
    const to = parseDayBoundary(query?.to, 'end');
    const q = query?.q?.trim().toLowerCase();
    const skip = Math.max(query?.skip ?? 0, 0);
    const take = Math.min(Math.max(query?.take ?? 50, 1), 100);

    const rows = await this.prisma.delivery.findMany({
      where: {
        type: DeliveryType.FOOD,
        status: { in: statuses as DeliveryStatus[] },
        OR: [{ restaurantId: restaurant.id }, { restaurantId: null }],
        ...(from || to
          ? {
              createdAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    let scoped = rows.filter(
      (d) => d.restaurantId === restaurant.id || this.deliveryIncludesRestaurant(d.items, restaurant.id),
    );
    if (q) {
      scoped = scoped.filter((d) => {
        const hay = `${d.id} ${d.deliveryAddress ?? ''} ${JSON.stringify(d.items ?? '')}`.toLowerCase();
        return hay.includes(q);
      });
    }
    const total = scoped.length;
    const page = scoped.slice(skip, skip + take);
    const paymentStatuses = await fetchServicePaymentStatuses(
      'DELIVERY',
      page.map((d) => d.id),
    );
    const driverIds = [...new Set(page.map((d) => d.driverId).filter(Boolean))] as string[];
    const driverBriefs = new Map<string, { name?: string; phone?: string; email?: string }>();
    await Promise.all(
      driverIds.map(async (id) => {
        const brief = await fetchAuthUserBrief(id);
        if (brief) {
          driverBriefs.set(id, {
            name: brief.name,
            phone: brief.phone,
            email: brief.email,
          });
        }
      }),
    );
    const owner = await fetchAuthUserBrief(ownerUserId);
    const partnerIdentity = {
      partnerName: restaurant.name,
      partnerPhone: owner?.phone ?? null,
      partnerEmail: owner?.email ?? null,
    };
    return {
      restaurant: {
        id: restaurant.id,
        name: restaurant.name,
        phone: partnerIdentity.partnerPhone,
        email: partnerIdentity.partnerEmail,
      },
      orders: page.map((d) =>
        this.formatOrder(
          d,
          restaurant.id,
          paymentStatuses[d.id],
          d.driverId ? driverBriefs.get(d.driverId) : undefined,
          partnerIdentity,
        ),
      ),
      pagination: { skip, take, total },
    };
  }

  private paymentStatusLabel(
    status: DeliveryStatus,
    payment?: { isPaid?: boolean; paymentStatus?: string | null; paymentMethod?: string | null },
    opts?: { guaranteed?: boolean; escrowReady?: boolean },
  ): string | null {
    const method = String(payment?.paymentMethod ?? '').trim().toUpperCase();
    const isCash =
      opts?.guaranteed === false ||
      method === 'CASH' ||
      method === 'COD' ||
      method === 'ESPECES' ||
      method === 'ESPÈCES';

    if (payment?.isPaid || opts?.escrowReady) {
      return isCash ? 'Espèces confirmées' : 'Séquestrée — paiement garanti';
    }

    // COD / cash : paiement à la remise — le resto peut préparer tout de suite.
    if (isCash) {
      if (status === DeliveryStatus.DELIVERED) {
        return payment?.paymentStatus === 'PENDING' ? 'Espèces en attente (à la remise)' : 'Espèces à régulariser';
      }
      return 'Espèces à la livraison';
    }

    if (status === DeliveryStatus.PENDING) return 'Non payée — acceptez pour demander le paiement';
    if (status === DeliveryStatus.RESTAURANT_CONFIRMED) return 'En attente du paiement client';
    if (status !== DeliveryStatus.DELIVERED) return 'En attente de paiement client';
    return 'En attente de paiement';
  }

  private formatOrder(
    d: {
    id: string;
    status: DeliveryStatus;
    items: unknown;
    deliveryAddress: string | null;
    estimatedPriceCdf: number;
    discountCdf?: number | null;
    promoCode?: string | null;
    createdAt: Date;
    driverId: string | null;
    restaurantId?: string | null;
    guaranteed?: boolean;
    escrowReady?: boolean;
    pickupCode?: string | null;
    pickupConfirmedBy?: string | null;
    pickedUpAt?: Date | null;
    events?: { event: string; metadata: unknown }[];
  },
    restaurantId?: string,
    payment?: { isPaid?: boolean; paymentStatus?: string | null; paymentMethod?: string | null },
    driver?: { name?: string; phone?: string; email?: string } | null,
    partner?: { partnerName?: string; partnerPhone?: string | null; partnerEmail?: string | null } | null,
  ) {
    const items = restaurantId ? this.orderItemsForRestaurant(d.items, restaurantId) : d.items;
    const amounts = computeRestaurantPartnerDisplay({
      items: d.items,
      restaurantId,
      events: d.events,
      deliveryDiscountCdf: d.discountCdf,
      deliveryPromoCode: d.promoCode,
    });
    const guaranteed = Boolean(d.guaranteed);
    const escrowReady = Boolean(d.escrowReady);
    const isPaid = payment?.isPaid ?? escrowReady;
    const canPrepare = !guaranteed || isPaid || escrowReady;
    const canReassignDriver =
      Boolean(d.driverId) &&
      (d.status === DeliveryStatus.READY_FOR_PICKUP || d.status === DeliveryStatus.PICKED_UP);
    return {
      id: d.id,
      status: d.status,
      statusLabel: awaitingPickupCode(d)
        ? 'Prête — livreur en route vers vous'
        : d.status === DeliveryStatus.PICKED_UP && d.pickupConfirmedBy
          ? 'Remise au livreur'
          : this.statusLabel(d.status, { guaranteed, escrowReady }),
      // The code itself never leaves for the partner: he must get it from the courier.
      pickupCodeRequired: partnerCanConfirmPickup(d),
      pickupConfirmedBy: d.pickupConfirmedBy ?? null,
      pickedUpAt: d.pickupConfirmedBy ? d.pickedUpAt?.toISOString() ?? null : null,
      items,
      deliveryAddress: d.deliveryAddress,
      estimatedPriceCdf: d.estimatedPriceCdf,
      itemsSubtotalCdf: amounts.itemsSubtotalCdf,
      partnerNetCdf: amounts.partnerNetCdf,
      partnerDiscountCdf: amounts.partnerDiscountCdf,
      promoCode: amounts.promoCode,
      createdAt: d.createdAt.toISOString(),
      partnerName: partner?.partnerName ?? null,
      partnerPhone: partner?.partnerPhone ?? null,
      partnerEmail: partner?.partnerEmail ?? null,
      driverAssigned: Boolean(d.driverId),
      driverId: d.driverId,
      driverName: driver?.name ?? null,
      driverPhone: driver?.phone ?? null,
      driverEmail: driver?.email ?? null,
      canReassignDriver,
      multiRestaurant: Boolean(restaurantId && !d.restaurantId && this.deliveryIncludesRestaurant(d.items, restaurantId)),
      isPaid,
      paymentStatus: payment?.paymentStatus ?? null,
      paymentMethod: payment?.paymentMethod ?? null,
      paymentStatusLabel: this.paymentStatusLabel(d.status, payment, {
        guaranteed,
        escrowReady,
      }),
      guaranteed,
      escrowReady,
      canPrepare,
    };
  }

  private statusLabel(status: DeliveryStatus, opts?: { guaranteed?: boolean; escrowReady?: boolean }): string {
    if (status === DeliveryStatus.PENDING) return 'Nouvelle commande';
    if (status === DeliveryStatus.RESTAURANT_CONFIRMED) {
      if (opts?.guaranteed && !opts.escrowReady) return 'Acceptée — en attente paiement';
      return 'En préparation';
    }
    return (
      {
        [DeliveryStatus.READY_FOR_PICKUP]: 'Prête pour livreur',
        [DeliveryStatus.PICKED_UP]: 'Livreur assigné',
        [DeliveryStatus.IN_TRANSIT]: 'En livraison',
        [DeliveryStatus.DELIVERED]: 'Livrée',
        [DeliveryStatus.CANCELLED]: 'Annulée',
      }[status] ?? status
    );
  }

  private async assertOrderAccess(deliveryId: string, ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!delivery || delivery.type !== DeliveryType.FOOD) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    const ownsOrder =
      delivery.restaurantId === restaurant.id || this.deliveryIncludesRestaurant(delivery.items, restaurant.id);
    if (!ownsOrder) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    return { delivery, restaurant };
  }

  async confirmOrder(deliveryId: string, ownerUserId: string) {
    const { delivery, restaurant } = await this.assertOrderAccess(deliveryId, ownerUserId);
    this.assertRestaurantKycApproved(restaurant);
    if (delivery.status !== DeliveryStatus.PENDING) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    return this.transition(delivery.id, DeliveryStatus.RESTAURANT_CONFIRMED, ownerUserId, 'RESTAURANT_CONFIRMED');
  }

  async markReady(
    deliveryId: string,
    ownerUserId: string,
    opts?: { notifyAllDrivers?: boolean },
  ) {
    const { delivery, restaurant } = await this.assertOrderAccess(deliveryId, ownerUserId);
    this.assertRestaurantKycApproved(restaurant);
    if (delivery.status !== DeliveryStatus.RESTAURANT_CONFIRMED) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    if (delivery.guaranteed && !delivery.escrowReady) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_ESCROW_REQUIRED,
        HttpStatus.CONFLICT,
        'Attendez le paiement du client avant de préparer et marquer la commande prête.',
      );
    }
    const mode = (restaurant.courierMode ?? 'PLATFORM').toUpperCase();
    const hasInternalFleet = mode === 'OWN' || mode === 'HYBRID';
    // Flotte interne : défaut = pas d'alerte à toute la flotte (assignation manuelle du livreur).
    // Case cochée notifyAllDrivers → alerte tous les livreurs internes.
    const notifyAllDrivers = hasInternalFleet ? opts?.notifyAllDrivers === true : undefined;
    return this.transition(
      delivery.id,
      DeliveryStatus.READY_FOR_PICKUP,
      ownerUserId,
      'READY_FOR_PICKUP',
      { notifyAllDrivers },
    );
  }

  /** Handover: the partner types the code shown on the courier's phone. */
  async confirmPickup(deliveryId: string, ownerUserId: string, code: string) {
    await this.assertOrderAccess(deliveryId, ownerUserId);
    return this.deliveries.confirmPickupByPartner(deliveryId, code, ownerUserId);
  }

  async rejectOrder(deliveryId: string, ownerUserId: string, reason?: string) {
    const { delivery } = await this.assertOrderAccess(deliveryId, ownerUserId);
    if (delivery.status !== DeliveryStatus.PENDING && delivery.status !== DeliveryStatus.RESTAURANT_CONFIRMED) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    // Only if still PENDING / CONFIRMED at this very moment (double click, courier just took it):
    // never cancel — and refund — an order that moved on meanwhile.
    const changed = await this.prisma.delivery.updateMany({
      where: { id: deliveryId, status: { in: [DeliveryStatus.PENDING, DeliveryStatus.RESTAURANT_CONFIRMED] } },
      data: { status: DeliveryStatus.CANCELLED, cancelledAt: new Date() },
    });
    if (changed.count === 0) throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    const updated = await this.prisma.delivery.findUniqueOrThrow({
      where: { id: deliveryId },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId,
        event: 'CANCELLED',
        metadata: { updatedBy: ownerUserId, reason: reason ?? 'Refus restaurant' } as Prisma.InputJsonValue,
      },
    });
    if (delivery.guaranteed && delivery.escrowReady) {
      await refundEscrow('DELIVERY', deliveryId, 'Refus restaurant — remboursement intégral avant enlèvement.').catch(
        () => undefined,
      );
    }
    await this.publishStatus(updated, DeliveryStatus.CANCELLED, reason?.trim() || 'Refus du partenaire');
    return { order: this.formatOrder(updated), delivery: withoutReceiptPin(formatParcelDelivery(updated)) };
  }

  async getDashboard(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const todayStart = startOfDay();
    const monthStart = startOfMonth();
    const [pendingOrders, activeOrders, deliveredToday, wallet] = await Promise.all([
      this.prisma.delivery.count({
        where: {
          type: DeliveryType.FOOD,
          status: DeliveryStatus.PENDING,
          AND: [{ OR: [{ restaurantId: restaurant.id }, { restaurantId: null }] }],
        },
      }),
      this.prisma.delivery.count({
        where: {
          type: DeliveryType.FOOD,
          status: {
            in: [
              DeliveryStatus.RESTAURANT_CONFIRMED,
              DeliveryStatus.READY_FOR_PICKUP,
              DeliveryStatus.PICKED_UP,
              DeliveryStatus.IN_TRANSIT,
            ],
          },
          AND: [{ OR: [{ restaurantId: restaurant.id }, { restaurantId: null }] }],
        },
      }),
      this.prisma.delivery.findMany({
        where: {
          type: DeliveryType.FOOD,
          status: DeliveryStatus.DELIVERED,
          restaurantId: restaurant.id,
          createdAt: { gte: todayStart },
        },
        select: { id: true, finalPriceCdf: true, estimatedPriceCdf: true },
      }),
      fetchPartnerWallet(ownerUserId),
    ]);
    // Cash orders: the money is handed over in cash (never credited to the wallet), so the
    // wallet-based revenue missed them — shown apart.
    const [cashVirtual, monthDelivered] = await Promise.all([
      fetchPartnerCashVirtual(ownerUserId).catch(() => null),
      this.prisma.delivery.findMany({
        where: {
          type: DeliveryType.FOOD,
          status: DeliveryStatus.DELIVERED,
          restaurantId: restaurant.id,
          createdAt: { gte: monthStart },
        },
        select: { id: true, createdAt: true, finalPriceCdf: true, estimatedPriceCdf: true },
        take: 2000,
      }),
    ]);
    const pays = await fetchServicePaymentStatuses('DELIVERY', monthDelivered.map((d) => d.id)).catch(
      () => ({}) as Record<string, { paymentMethod?: string | null; isPaid?: boolean }>,
    );
    const isCash = (id: string) => String(pays[id]?.paymentMethod ?? '').toUpperCase() === 'CASH';
    const grossOf = (d: { finalPriceCdf: number | null; estimatedPriceCdf: number | null }) =>
      d.finalPriceCdf ?? d.estimatedPriceCdf ?? 0;
    const cashMonth = monthDelivered.filter((d) => isCash(d.id));
    const cashToday = cashMonth.filter((d) => d.createdAt >= todayStart);
    const foodCredits = filterPartnerTransactions(wallet.transactions, 'Vente repas');
    const revenueTodayCdf = sumTransactionAmounts(
      filterPartnerTransactions(wallet.transactions, 'Vente repas', { from: todayStart }),
    );
    const revenueMonthCdf = sumTransactionAmounts(
      filterPartnerTransactions(wallet.transactions, 'Vente repas', { from: monthStart }),
    );
    const recent = await this.listOrders(ownerUserId, { take: 5 });
    return {
      restaurant: {
        id: restaurant.id,
        name: restaurant.name,
        isAcceptingOrders: restaurant.isAcceptingOrders,
        prepTimeMin: restaurant.prepTimeMin,
        commerceType: restaurant.commerceType ?? 'RESTAURANT',
      },
      kpis: {
        pendingOrders,
        activeOrders,
        deliveredTodayCount: deliveredToday.length,
        deliveredTodayGrossCdf: deliveredToday.reduce(
          (s, d) => s + (d.finalPriceCdf ?? d.estimatedPriceCdf ?? 0),
          0,
        ),
        balanceCdf: wallet.balanceCdf,
        formattedBalance: wallet.formattedBalance,
        walletAvailable: wallet.available,
        walletMessage: wallet.unavailableReason,
        revenueTodayCdf,
        revenueMonthCdf,
        totalSalesCount: foodCredits.length,
        cashTodayCdf: cashToday.reduce((s, d) => s + grossOf(d), 0),
        cashTodayCount: cashToday.length,
        cashMonthCdf: cashMonth.reduce((s, d) => s + grossOf(d), 0),
        cashMonthCount: cashMonth.length,
        cashEarningsCdf: cashVirtual?.cashEarningsCdf ?? 0,
      },
      recentOrders: recent.orders,
    };
  }

  async getEarnings(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const [wallet, cashVirtual, delivered] = await Promise.all([
      fetchPartnerWallet(ownerUserId),
      fetchPartnerCashVirtual(ownerUserId),
      this.prisma.delivery.findMany({
        where: {
          type: DeliveryType.FOOD,
          status: DeliveryStatus.DELIVERED,
          restaurantId: restaurant.id,
        },
        include: { events: { orderBy: { createdAt: 'asc' } } },
        take: 500,
        orderBy: { deliveredAt: 'desc' },
      }),
    ]);
    const foodCredits = filterPartnerTransactions(wallet.transactions, 'Vente repas');

    let salesNetCdf = 0;
    let deliveryFeeCdf = 0;
    for (const d of delivered) {
      const amounts = computeRestaurantPartnerDisplay({
        items: d.items,
        restaurantId: restaurant.id,
        events: d.events,
        deliveryDiscountCdf: d.discountCdf,
        deliveryPromoCode: d.promoCode,
      });
      salesNetCdf += amounts.partnerNetCdf;
      const meta = parseOrderPlacedMetadata(d.events);
      deliveryFeeCdf += Math.round(meta?.deliveryFeeCdf ?? 0);
    }

    return {
      restaurant: { id: restaurant.id, name: restaurant.name },
      balanceCdf: wallet.balanceCdf,
      formattedBalance: wallet.formattedBalance,
      walletAvailable: wallet.available,
      walletMessage: wallet.unavailableReason,
      withdrawableCdf: cashVirtual.withdrawableCdf ?? wallet.balanceCdf,
      cashEarningsCdf: cashVirtual.cashEarningsCdf,
      salesNetCdf,
      deliveryFeeCdf,
      recentFoodSales: foodCredits.slice(0, 20).map((tx) => ({
        id: tx.id,
        amountCdf: tx.amountCdf,
        description: tx.description,
        reference: tx.reference,
        createdAt: tx.createdAt,
      })),
    };
  }

  async getMenu(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const stored = parseMenuCatalog(restaurant.menuItems);
    const catalog = { ...stored, items: withUsdRate(stored.items, this.usdRateOf(restaurant).effective) };
    return {
      restaurantId: restaurant.id,
      categories: catalog.categories,
      menuItems: catalog.items,
      catalog,
    };
  }

  /** Claude reads photographed menus; the partner reviews the lines before saving them. */
  async scanMenuPhotos(ownerUserId: string, photoUrls: string[]) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    this.assertRestaurantKycApproved(restaurant);
    const urls = (Array.isArray(photoUrls) ? photoUrls : []).filter((u) => typeof u === 'string' && u.trim()).slice(0, 3);
    if (urls.length === 0) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Ajoutez au moins une photo du menu.');
    }
    const answer = await runAiVision('MENU', urls);
    if (!answer.available || !answer.result) {
      return { available: false, items: [], message: answer.message ?? 'Lecture automatique indisponible — saisissez le menu à la main.' };
    }
    const items = cleanScannedMenu(answer.result);
    return {
      available: true,
      isMenu: answer.result.isMenu !== false,
      items,
      notes: typeof answer.result.notes === 'string' ? answer.result.notes : '',
    };
  }

  /** Draft reply to a customer review; the partner edits it and sends it with POST reviews/:id/reply. */
  async draftReviewReply(ownerUserId: string, reviewId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const rating = await this.prisma.deliveryRating.findFirst({
      where: { id: reviewId, delivery: { restaurantId: restaurant.id } },
    });
    if (!rating) throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND, 'Avis introuvable.');
    const answer = await runAiText('REPLY_DRAFT', {
      kind: 'Avis client sur une commande',
      subject: `note restaurant ${rating.restaurantScore ?? '?'}/5`,
      message: rating.comment?.trim() || `(note ${rating.restaurantScore ?? '?'}/5 sans commentaire)`,
      signature: restaurant.name,
    });
    const reply = answer.result && typeof answer.result.reply === 'string' ? answer.result.reply : null;
    if (!answer.available || !reply) {
      return { available: false, message: answer.message ?? 'Brouillon indisponible pour le moment.' };
    }
    return { available: true, reply, internalNote: answer.result?.internalNote ?? '' };
  }

  async uploadMenuPhoto(ownerUserId: string, imageBase64: string, mimeType?: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    this.assertRestaurantKycApproved(restaurant);
    return this.uploads.uploadMenuPhoto(imageBase64, mimeType);
  }

  async updateLocation(ownerUserId: string, dto: UpdateRestaurantLocationDto) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    let payload: {
      name?: string;
      cuisine?: string;
      address?: string;
      lat?: number;
      lng?: number;
      commerceType?: ReturnType<typeof parseCommerceType>;
    };

    if (dto.completeSetup) {
      try {
        payload = assertRestaurantProfileComplete({
          name: dto.name ?? restaurant.name,
          cuisine: dto.cuisine ?? restaurant.cuisine,
          address: dto.address ?? restaurant.address,
          lat: dto.lat ?? restaurant.lat,
          lng: dto.lng ?? restaurant.lng,
        });
      } catch (err) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          err instanceof Error ? err.message : 'Informations magasin incomplètes.',
        );
      }
      if (dto.commerceType != null) {
        payload.commerceType = parseCommerceType(dto.commerceType);
      } else if (!restaurant.commerceType) {
        payload.commerceType = 'RESTAURANT';
      }
    } else {
      if (dto.lat != null && (dto.lat < -90 || dto.lat > 90)) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Latitude invalide.');
      }
      if (dto.lng != null && (dto.lng < -180 || dto.lng > 180)) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Longitude invalide.');
      }
      payload = {
        ...(dto.name !== undefined ? { name: dto.name.trim() || restaurant.name } : {}),
        ...(dto.cuisine !== undefined ? { cuisine: dto.cuisine.trim() || restaurant.cuisine } : {}),
        ...(dto.address !== undefined ? { address: dto.address.trim() || restaurant.address } : {}),
        ...(dto.lat != null ? { lat: dto.lat } : {}),
        ...(dto.lng != null ? { lng: dto.lng } : {}),
        ...(dto.commerceType != null ? { commerceType: parseCommerceType(dto.commerceType) } : {}),
      };
    }

    const updated = await this.prisma.restaurant.update({
      where: { id: restaurant.id },
      data: payload,
    });
    return {
      id: updated.id,
      name: updated.name,
      cuisine: updated.cuisine,
      address: updated.address,
      lat: updated.lat,
      lng: updated.lng,
      commerceType: updated.commerceType ?? 'RESTAURANT',
      needsProfileSetup: restaurantNeedsProfileSetup(updated),
    };
  }

  private usdRateOf(restaurant: { usdToCdfRate?: number | null }) {
    const cfg = this.clientApps?.get();
    return partnerUsdRate(
      restaurant.usdToCdfRate,
      cfg?.currency.usdToCdfRate ?? 0,
      cfg ? isDualCurrencyEnabled(cfg, 'resto') : false,
    );
  }

  /** The shop's own dollar rate (null = SENGA rate). New orders use it; past orders keep theirs. */
  async setUsdRate(ownerUserId: string, rate: unknown) {
    const next = parsePartnerUsdRate(rate);
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const updated = await this.prisma.restaurant.update({
      where: { id: restaurant.id },
      data: { usdToCdfRate: next },
    });
    return this.usdRateOf(updated);
  }

  async updateMenu(ownerUserId: string, dto: UpdateRestaurantMenuDto) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    if (
      dto.menuItems != null ||
      dto.categories != null ||
      dto.isAcceptingOrders === true ||
      dto.promotionLabel !== undefined ||
      dto.prepTimeMin !== undefined
    ) {
      this.assertRestaurantKycApproved(restaurant);
    }
    if (dto.isAcceptingOrders === true) {
      const dossier = await this.partnerKyc.getRestaurantDossier(ownerUserId);
      if (!dossier.canOperate) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Documents requis par SENGA : déposez et faites valider les justificatifs pour accepter des commandes.',
        );
      }
    }
    let menuItems: Prisma.InputJsonValue | undefined;
    let catalog = parseMenuCatalog(restaurant.menuItems);
    if (dto.menuItems != null || dto.categories != null) {
      try {
        const normalized = normalizeMenuCatalogInput({
          menuItems: dto.menuItems,
          categories: dto.categories,
        });
        const cfg = this.clientApps?.get();
        const items = prepareUsdPricesForSave(normalized.items, {
          usdAllowed: cfg ? isDualCurrencyEnabled(cfg, 'resto') : false,
          usdToCdfRate: effectiveUsdRate(restaurant.usdToCdfRate, cfg?.currency.usdToCdfRate ?? 0),
        });
        const stored = Array.isArray(normalized.stored)
          ? items
          : { ...normalized.stored, items };
        menuItems = stored as unknown as Prisma.InputJsonValue;
        catalog = { categories: normalized.categories, items };
      } catch (err) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          err instanceof Error ? err.message : 'Catalogue invalide.',
        );
      }
    }
    const updated = await this.prisma.restaurant.update({
      where: { id: restaurant.id },
      data: {
        ...(menuItems != null ? { menuItems } : {}),
        ...(dto.promotionLabel !== undefined ? { promotionLabel: dto.promotionLabel } : {}),
        ...(dto.isAcceptingOrders !== undefined ? { isAcceptingOrders: dto.isAcceptingOrders } : {}),
        ...(dto.prepTimeMin !== undefined ? { prepTimeMin: dto.prepTimeMin } : {}),
      },
    });
    const saved = menuItems != null ? catalog : parseMenuCatalog(updated.menuItems);
    return {
      id: updated.id,
      categories: saved.categories,
      menuItems: saved.items,
      catalog: saved,
      promotionLabel: updated.promotionLabel,
      isAcceptingOrders: updated.isAcceptingOrders,
      prepTimeMin: updated.prepTimeMin,
    };
  }

  private async transition(
    deliveryId: string,
    status: DeliveryStatus,
    ownerUserId: string,
    event: string,
    opts?: { notifyAllDrivers?: boolean },
  ) {
    const updated = await this.prisma.delivery.update({
      where: { id: deliveryId },
      data: { status },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId,
        event,
        metadata: {
          updatedBy: ownerUserId,
          ...(opts?.notifyAllDrivers != null ? { notifyAllDrivers: opts.notifyAllDrivers } : {}),
        } as Prisma.InputJsonValue,
      },
    });
    await this.publishStatus(updated, status);
    const canDispatch = !updated.guaranteed || updated.escrowReady;
    if (status === DeliveryStatus.READY_FOR_PICKUP && !updated.driverId && canDispatch) {
      await this.deliveries.dispatchDeliveryOffer(updated.id, {
        notifyAllDrivers: opts?.notifyAllDrivers,
      });
    }
    return { order: this.formatOrder(updated), delivery: withoutReceiptPin(formatParcelDelivery(updated)) };
  }

  private assertInternalFleetAllowed(restaurant: { courierMode?: string | null }) {
    const mode = (restaurant.courierMode ?? 'PLATFORM').toUpperCase();
    if (mode === 'PLATFORM') {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'La flotte de livreurs internes n\'est pas activée pour votre compte. Contactez le support SENGA / SuperAdmin.',
      );
    }
  }

  /** Mode livreurs : seul le SuperAdmin (via admin) peut l'activer. Le partenaire ne peut pas s'auto-accorder OWN/HYBRID. */
  async updateCourierMode(_ownerUserId: string, _courierMode: 'PLATFORM' | 'OWN' | 'HYBRID') {
    throw new MovaHttpException(
      MovaErrorCode.AUTH_FORBIDDEN,
      HttpStatus.FORBIDDEN,
      'Seul le SuperAdmin peut activer ou modifier le mode livreurs internes pour un partenaire.',
    );
  }

  async listDrivers(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const mode = restaurant.courierMode ?? 'PLATFORM';
    if (mode === 'PLATFORM') {
      return {
        restaurantId: restaurant.id,
        courierMode: 'PLATFORM' as const,
        allowInternalCouriers: false,
        drivers: [] as {
          id: string;
          driverUserId: string;
          isActive: boolean;
          phone?: string;
          email?: string;
          name?: string;
        }[],
      };
    }
    const rows = await this.prisma.restaurantDriver.findMany({
      where: { restaurantId: restaurant.id },
      orderBy: { createdAt: 'asc' },
    });
    const drivers = await Promise.all(
      rows.map(async (r) => {
        const brief = await fetchAuthUserBrief(r.driverUserId);
        return {
          id: r.id,
          driverUserId: r.driverUserId,
          isActive: r.isActive,
          phone: brief?.phone,
          email: brief?.email,
          name: brief?.name,
        };
      }),
    );
    return {
      restaurantId: restaurant.id,
      courierMode: mode,
      allowInternalCouriers: true,
      drivers,
    };
  }

  async addDriver(ownerUserId: string, dto: { driverUserId?: string; phone?: string; email?: string }) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    this.assertInternalFleetAllowed(restaurant);
    this.assertRestaurantKycApproved(restaurant);
    const driver = await this.resolveSengaDriverAccount(dto);
    if (!driver) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Aucun livreur SENGA pour ce téléphone ou e-mail. La personne doit déjà avoir un compte livreur dans l\'application SENGA.',
      );
    }
    const row = await this.prisma.restaurantDriver.upsert({
      where: { restaurantId_driverUserId: { restaurantId: restaurant.id, driverUserId: driver.id } },
      create: { restaurantId: restaurant.id, driverUserId: driver.id, isActive: true },
      update: { isActive: true },
    });
    return {
      id: row.id,
      driverUserId: row.driverUserId,
      isActive: row.isActive,
      phone: driver.phone,
      email: driver.email,
      name: driver.name,
    };
  }

  private async resolveSengaDriverAccount(dto: {
    driverUserId?: string;
    phone?: string;
    email?: string;
  }) {
    const directId = dto.driverUserId?.trim();
    if (directId) {
      return this.loadSengaDriverAccount(directId);
    }
    const rawEmail = dto.email?.trim().toLowerCase();
    const rawPhone = dto.phone?.trim();
    const query = rawEmail || rawPhone;
    if (!query) return null;
    const normalizedPhone = rawPhone ? normalizePhoneRdc(rawPhone) : '';
    try {
      const res = await fetch(
        serviceUrl(
          'auth',
          `/internal/users?search=${encodeURIComponent(rawEmail || normalizedPhone || rawPhone || '')}&take=8`,
        ),
        { headers: { 'x-internal-api-key': INTERNAL_API_KEY } },
      );
      const body = (await res.json()) as {
        data?: {
          id: string;
          role?: string;
          phone?: string;
          email?: string;
          firstName?: string;
          lastName?: string;
        }[];
      };
      const rows = body.data ?? [];
      const match = rawEmail
        ? rows.find((u) => (u.email ?? '').trim().toLowerCase() === rawEmail) ??
          rows.find((u) => u.role === UserRole.DRIVER && (u.email ?? '').toLowerCase().includes(rawEmail)) ??
          rows.find((u) => u.role === UserRole.DRIVER) ??
          rows[0]
        : rows.find((u) => normalizePhoneRdc(u.phone ?? '') === normalizedPhone) ??
          rows.find((u) => u.role === UserRole.DRIVER) ??
          rows[0];
      if (!match?.id) return null;
      return this.loadSengaDriverAccount(match.id, match);
    } catch {
      return null;
    }
  }

  private async loadSengaDriverAccount(
    userId: string,
    hint?: { role?: string; phone?: string; email?: string; firstName?: string; lastName?: string },
  ) {
    let role = hint?.role;
    let phone = hint?.phone;
    let email = hint?.email;
    let firstName = hint?.firstName;
    let lastName = hint?.lastName;
    if (!role || (!phone && !email)) {
      try {
        const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
          headers: { 'x-internal-api-key': INTERNAL_API_KEY },
        });
        if (!res.ok) return null;
        const user = (await res.json()) as {
          role?: string;
          phone?: string;
          email?: string;
          firstName?: string;
          lastName?: string;
        };
        role = user.role ?? role;
        phone = user.phone ?? phone;
        email = user.email ?? email;
        firstName = user.firstName ?? firstName;
        lastName = user.lastName ?? lastName;
      } catch {
        return null;
      }
    }
    if (role !== UserRole.DRIVER) return null;
    const name = [firstName, lastName].filter(Boolean).join(' ').trim();
    return { id: userId, phone, email, name: name || undefined };
  }

  async removeDriver(ownerUserId: string, driverUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    this.assertInternalFleetAllowed(restaurant);
    await this.prisma.restaurantDriver.deleteMany({
      where: { restaurantId: restaurant.id, driverUserId },
    });
    return { removed: true };
  }

  async assignOwnDriver(deliveryId: string, ownerUserId: string, driverUserId: string) {
    const { delivery, restaurant } = await this.assertOrderAccess(deliveryId, ownerUserId);
    this.assertInternalFleetAllowed(restaurant);
    this.assertRestaurantKycApproved(restaurant);
    if (delivery.guaranteed && !delivery.escrowReady) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_ESCROW_REQUIRED);
    }
    const fleet = await this.prisma.restaurantDriver.findUnique({
      where: { restaurantId_driverUserId: { restaurantId: restaurant.id, driverUserId } },
    });
    if (!fleet?.isActive) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Ce livreur n\'est pas dans votre flotte. Ajoutez-le dans Paramètres.',
      );
    }
    if (!delivery.driverId) {
      return this.deliveries.acceptDelivery(deliveryId, driverUserId);
    }
    return this.reassignOwnDriver(delivery, ownerUserId, driverUserId);
  }

  /**
   * Remplace le livreur interne tant que la course n'est pas en transit
   * (cas typique : le livreur désigné tarde à prendre en charge).
   */
  private async reassignOwnDriver(
    delivery: {
      id: string;
      userId: string;
      type: DeliveryType;
      status: DeliveryStatus;
      driverId: string | null;
      pickupAddress?: string | null;
      dropoffAddress?: string | null;
      deliveryAddress?: string | null;
      pickedUpAt?: Date | null;
      pickupCode?: string | null;
      guaranteed?: boolean;
    },
    ownerUserId: string,
    driverUserId: string,
  ) {
    if (
      delivery.status !== DeliveryStatus.READY_FOR_PICKUP &&
      delivery.status !== DeliveryStatus.PICKED_UP
    ) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        undefined,
        'Réassignation impossible : la livraison est déjà en cours ou terminée.',
      );
    }
    if (delivery.driverId === driverUserId) {
      const current = await this.prisma.delivery.findUnique({
        where: { id: delivery.id },
        include: { events: { orderBy: { createdAt: 'asc' } } },
      });
      if (!current) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
      return {
        order: this.formatOrder(current),
        delivery: withoutReceiptPin(formatParcelDelivery(current)),
        success: true,
        reassigned: false,
      };
    }
    const previousDriverId = delivery.driverId;
    const updated = await this.prisma.delivery.update({
      where: { id: delivery.id },
      data: {
        driverId: driverUserId,
        status: DeliveryStatus.PICKED_UP,
        pickedUpAt: delivery.pickedUpAt ?? new Date(),
        courierSource: 'RESTAURANT',
        // The first courier's code dies with his mission.
        ...(awaitingPickupCode(delivery) ? { pickupCode: null } : {}),
      },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    if (awaitingPickupCode(delivery)) {
      await this.deliveries.creditRestaurantAtPickup(delivery.id, delivery.type, delivery.guaranteed);
    }
    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId: delivery.id,
        event: 'REASSIGNED',
        metadata: {
          previousDriverId,
          driverUserId,
          by: ownerUserId,
        } as Prisma.InputJsonValue,
      },
    });
    await this.redis.publish(MOVA_EVENTS.SERVICE_ASSIGNED, {
      serviceType: 'DELIVERY',
      referenceId: delivery.id,
      driverId: driverUserId,
      passengerId: delivery.userId,
      summary: `Livraison ${delivery.type} réassignée`,
      pickupAddress: delivery.pickupAddress ?? undefined,
      dropoffAddress: delivery.dropoffAddress ?? delivery.deliveryAddress ?? undefined,
    });
    await this.publishStatus(updated, updated.status);
    const driver = await fetchAuthUserBrief(driverUserId);
    return {
      order: this.formatOrder(updated, undefined, undefined, {
        name: driver?.name,
        phone: driver?.phone,
        email: driver?.email,
      }),
      delivery: withoutReceiptPin(formatParcelDelivery(updated)),
      success: true,
      reassigned: true,
    };
  }

  private async publishStatus(
    delivery: { id: string; userId: string; type: DeliveryType; restaurant?: { name: string; ownerUserId?: string | null } | null },
    status: DeliveryStatus,
    reason?: string,
  ) {
    await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
      deliveryId: delivery.id,
      userId: delivery.userId,
      type: delivery.type,
      status,
      reason,
      restaurantName: delivery.restaurant?.name,
      restaurantOwnerUserId: delivery.restaurant?.ownerUserId ?? undefined,
    });
  }

  async listEstablishments(ownerUserId: string) {
    const rows = await this.prisma.restaurant.findMany({
      where: { ownerUserId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        commerceType: true,
        address: true,
        isAcceptingOrders: true,
        kycStatus: true,
      },
    });
    return { establishments: rows };
  }

  async getAnalytics(
    ownerUserId: string,
    query?: { days?: number; from?: string; to?: string },
    entityId?: string | null,
  ) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId, entityId);
    const period = resolvePartnerPeriod(query);
    const deliveries = await this.prisma.delivery.findMany({
      where: {
        type: DeliveryType.FOOD,
        restaurantId: restaurant.id,
        createdAt: { gte: period.from, lte: period.to },
      },
      include: { events: { orderBy: { createdAt: 'asc' } }, ratings: true },
    });
    let accepted = 0;
    let rejected = 0;
    let cancelled = 0;
    let delivered = 0;
    let revenueCdf = 0;
    let prepSumMin = 0;
    let prepCount = 0;
    const itemCounts = new Map<string, { name: string; qty: number; revenueCdf: number }>();
    for (const d of deliveries) {
      const st = d.status;
      if (st === DeliveryStatus.CANCELLED) cancelled += 1;
      if (st === DeliveryStatus.DELIVERED) {
        delivered += 1;
        revenueCdf += d.finalPriceCdf ?? d.estimatedPriceCdf ?? 0;
      }
      const confirmed = d.events.find((e) => e.event === 'RESTAURANT_CONFIRMED' || e.event === 'CONFIRMED');
      const rejectedEv = d.events.find((e) => e.event === 'RESTAURANT_REJECTED' || e.event === 'REJECTED');
      if (confirmed) accepted += 1;
      if (rejectedEv) rejected += 1;
      const ready = d.events.find((e) => e.event === 'READY_FOR_PICKUP');
      if (confirmed && ready) {
        const mins = (ready.createdAt.getTime() - confirmed.createdAt.getTime()) / 60_000;
        if (mins > 0 && mins < 24 * 60) {
          prepSumMin += mins;
          prepCount += 1;
        }
      }
      const items = Array.isArray(d.items) ? d.items : [];
      for (const raw of items) {
        const it = raw as { name?: string; qty?: number; unitPriceCdf?: number };
        const name = String(it.name ?? 'Article');
        const qty = Number(it.qty ?? 1) || 1;
        const cur = itemCounts.get(name) ?? { name, qty: 0, revenueCdf: 0 };
        cur.qty += qty;
        cur.revenueCdf += qty * (Number(it.unitPriceCdf) || 0);
        itemCounts.set(name, cur);
      }
    }
    const decided = accepted + rejected;
    const acceptanceRate = decided > 0 ? Math.round((accepted / decided) * 1000) / 10 : null;
    const cancelRate = deliveries.length > 0 ? Math.round((cancelled / deliveries.length) * 1000) / 10 : 0;
    const avgPrepMin = prepCount > 0 ? Math.round((prepSumMin / prepCount) * 10) / 10 : null;
    const ratings = deliveries.flatMap((d) => d.ratings);
    const avgRating =
      ratings.length > 0
        ? Math.round((ratings.reduce((s, r) => s + r.restaurantScore, 0) / ratings.length) * 10) / 10
        : restaurant.rating;
    const open = isRestaurantOpenNow(restaurant);
    const alerts: string[] = [];
    if (acceptanceRate != null && acceptanceRate < 70) alerts.push(`Taux d'acceptation bas (${acceptanceRate}%)`);
    if (cancelRate > 25) alerts.push(`Annulations élevées (${cancelRate}%)`);
    if (avgRating != null && avgRating < 3.5) alerts.push(`Note basse (${avgRating})`);
    if (avgPrepMin != null && restaurant.prepTimeMin && avgPrepMin > restaurant.prepTimeMin * 1.5) {
      alerts.push(`Préparation lente (${avgPrepMin} min vs cible ${restaurant.prepTimeMin})`);
    }
    if (!open.open) alerts.push(open.reason ?? 'Commerce fermé');
    return {
      period: { from: period.fromYmd, to: period.toYmd, days: period.days },
      restaurant: { id: restaurant.id, name: restaurant.name, rating: restaurant.rating, prepTimeMin: restaurant.prepTimeMin },
      open,
      kpis: {
        orders: deliveries.length,
        delivered,
        cancelled,
        accepted,
        rejected,
        acceptanceRate,
        cancelRate,
        revenueCdf,
        avgTicketCdf: delivered > 0 ? Math.round(revenueCdf / delivered) : 0,
        avgPrepMin,
        avgRating,
        reviewsCount: ratings.length,
      },
      topItems: [...itemCounts.values()].sort((a, b) => b.qty - a.qty).slice(0, 8),
      alerts,
    };
  }

  async getInbox(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const dossier = await this.partnerKyc.getRestaurantDossier(ownerUserId);
    const items: Array<{ id: string; kind: string; priority: number; title: string; href: string; meta?: string }> = [];
    if (restaurant.kycStatus === PartnerKycStatus.REJECTED) {
      items.push({
        id: 'kyc-rejected',
        kind: 'KYC',
        priority: 1,
        title: 'Dossier rejeté — à corriger',
        href: '/dossier',
        meta: restaurant.kycNotes ?? undefined,
      });
    } else if (!dossier.canOperate) {
      items.push({
        id: 'kyc-pending',
        kind: 'KYC',
        priority: 2,
        title: 'Dossier incomplet ou en validation',
        href: '/dossier',
      });
    }
    const pendingOrders = await this.prisma.delivery.count({
      where: { type: DeliveryType.FOOD, restaurantId: restaurant.id, status: DeliveryStatus.PENDING },
    });
    if (pendingOrders > 0) {
      items.push({
        id: 'orders-pending',
        kind: 'ORDERS',
        priority: 1,
        title: `${pendingOrders} commande(s) en attente`,
        href: '/?status=PENDING',
      });
    }
    const threshold = restaurant.stockAlertThreshold ?? 5;
    const catalog = flattenMenuItems(restaurant.menuItems);
    const lowStock = catalog.filter((i) => i.stockQty != null && i.stockQty <= threshold && i.isAvailable !== false);
    if (lowStock.length > 0) {
      items.push({
        id: 'stock-low',
        kind: 'STOCK',
        priority: 2,
        title: `${lowStock.length} article(s) en stock bas`,
        href: '/stock',
        meta: lowStock
          .slice(0, 3)
          .map((i) => i.name)
          .join(', '),
      });
    }
    const unreplied = await this.prisma.deliveryRating.count({
      where: {
        partnerReply: null,
        delivery: { restaurantId: restaurant.id, type: DeliveryType.FOOD },
      },
    });
    if (unreplied > 0) {
      items.push({
        id: 'reviews',
        kind: 'REVIEWS',
        priority: 3,
        title: `${unreplied} avis sans réponse`,
        href: '/avis',
      });
    }
    items.sort((a, b) => a.priority - b.priority);
    return { counts: { total: items.length }, items };
  }

  async getLowStock(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const threshold = restaurant.stockAlertThreshold ?? 5;
    const catalog = flattenMenuItems(restaurant.menuItems);
    const items = catalog
      .filter((i) => i.stockQty != null && i.stockQty <= threshold)
      .map((i) => ({
        id: i.id,
        name: i.name,
        stockQty: i.stockQty,
        threshold,
        suggestion: (i.stockQty ?? 0) <= 0 ? 'Réassort urgent' : 'Prévoir réassort',
      }))
      .sort((a, b) => (a.stockQty ?? 0) - (b.stockQty ?? 0));
    return { threshold, items };
  }

  async updateHoursAndPause(
    ownerUserId: string,
    data: {
      openingHours?: OpeningHoursJson | null;
      pausedUntil?: string | null;
      pauseMinutes?: number | null;
      stockAlertThreshold?: number;
      isAcceptingOrders?: boolean;
    },
  ) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    let pausedUntil: Date | null | undefined = undefined;
    if (data.pauseMinutes != null && data.pauseMinutes > 0) {
      pausedUntil = new Date(Date.now() + data.pauseMinutes * 60_000);
    } else if (data.pausedUntil === null) {
      pausedUntil = null;
    } else if (typeof data.pausedUntil === 'string' && data.pausedUntil.trim()) {
      pausedUntil = new Date(data.pausedUntil);
    }
    const updated = await this.prisma.restaurant.update({
      where: { id: restaurant.id },
      data: {
        ...(data.openingHours !== undefined
          ? { openingHours: data.openingHours === null ? Prisma.JsonNull : (data.openingHours as Prisma.InputJsonValue) }
          : {}),
        ...(pausedUntil !== undefined ? { pausedUntil } : {}),
        ...(data.stockAlertThreshold !== undefined ? { stockAlertThreshold: Math.max(0, data.stockAlertThreshold) } : {}),
        ...(data.isAcceptingOrders !== undefined ? { isAcceptingOrders: data.isAcceptingOrders } : {}),
      },
    });
    return {
      id: updated.id,
      openingHours: updated.openingHours,
      pausedUntil: updated.pausedUntil,
      stockAlertThreshold: updated.stockAlertThreshold,
      isAcceptingOrders: updated.isAcceptingOrders,
      open: isRestaurantOpenNow(updated),
    };
  }

  async listReviews(ownerUserId: string, query?: { skip?: number; take?: number }) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const take = Math.min(100, Math.max(1, query?.take ?? 30));
    const skip = Math.max(0, query?.skip ?? 0);
    const where = { delivery: { restaurantId: restaurant.id, type: DeliveryType.FOOD } };
    const [total, rows] = await Promise.all([
      this.prisma.deliveryRating.count({ where }),
      this.prisma.deliveryRating.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: { delivery: { select: { id: true, createdAt: true, finalPriceCdf: true } } },
      }),
    ]);
    return {
      total,
      reviews: rows.map((r) => ({
        id: r.id,
        deliveryId: r.deliveryId,
        restaurantScore: r.restaurantScore,
        courierScore: r.courierScore,
        comment: r.comment,
        partnerReply: r.partnerReply,
        partnerRepliedAt: r.partnerRepliedAt,
        createdAt: r.createdAt,
        orderAt: r.delivery.createdAt,
      })),
    };
  }

  async replyToReview(ownerUserId: string, reviewId: string, reply: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const text = reply.trim();
    if (!text || text.length > 1000) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Réponse requise (max 1000 caractères).');
    }
    const rating = await this.prisma.deliveryRating.findFirst({
      where: { id: reviewId, delivery: { restaurantId: restaurant.id } },
    });
    if (!rating) throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND, 'Avis introuvable.');
    const updated = await this.prisma.deliveryRating.update({
      where: { id: reviewId },
      data: { partnerReply: text, partnerRepliedAt: new Date() },
    });
    return { id: updated.id, partnerReply: updated.partnerReply, partnerRepliedAt: updated.partnerRepliedAt };
  }

  async getFleetMap(ownerUserId: string) {
    const restaurant = await this.getRestaurantForOwner(ownerUserId);
    const mode = restaurant.courierMode ?? 'PLATFORM';
    if (mode === 'PLATFORM') {
      return { enabled: false, reason: 'Mode plateforme — flotte propre non activée', drivers: [], recent: [] };
    }
    const links = await this.prisma.restaurantDriver.findMany({
      where: { restaurantId: restaurant.id, isActive: true },
    });
    const drivers = [];
    for (const link of links) {
      const brief = await fetchAuthUserBrief(link.driverUserId);
      let lat: number | null = null;
      let lng: number | null = null;
      let isAvailable: boolean | null = null;
      try {
        const res = await fetch(serviceUrl('driver', `/internal/drivers/${link.driverUserId}/detail`), {
          headers: { 'x-internal-api-key': INTERNAL_API_KEY },
        });
        if (res.ok) {
          const detail = (await res.json()) as { currentLat?: number; currentLng?: number; isAvailable?: boolean };
          lat = detail.currentLat ?? null;
          lng = detail.currentLng ?? null;
          isAvailable = detail.isAvailable ?? null;
        }
      } catch {
        /* ignore */
      }
      drivers.push({
        id: link.id,
        driverUserId: link.driverUserId,
        name: brief?.name,
        phone: brief?.phone,
        lat,
        lng,
        isAvailable,
      });
    }
    const driverIds = new Set(links.map((l) => l.driverUserId));
    const recentRaw = await this.prisma.delivery.findMany({
      where: {
        restaurantId: restaurant.id,
        type: DeliveryType.FOOD,
        createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
        OR: [{ courierSource: 'RESTAURANT' }, { driverId: { in: [...driverIds] } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        status: true,
        driverId: true,
        createdAt: true,
        deliveredAt: true,
        finalPriceCdf: true,
        courierSource: true,
      },
    });
    return { enabled: true, courierMode: mode, drivers, recent: recentRaw };
  }
}
