import { errandDriverNetCdf } from '../common/ride-driver-gross.util';
import { assertNotOwnRequest } from '../common/driver-eligibility.util';
import { receiptVerdict, runAiVision } from '../common/ai-vision.util';
import { HttpStatus, Injectable } from '@nestjs/common';
import { CommissionServiceType, ErrandCategory, ErrandOrder, ErrandOrderStatus, Prisma, TrackingReferenceType, VehicleType } from '@prisma/client';
import { dayRangeFilter, INTERNAL_API_KEY, MovaErrorCode, MovaHttpException, MOVA_EVENTS, canCancelErrand, estimateTripDurationMin, resolveCityFromCoords, serviceUrl } from '@mova/shared';
import { RedisService } from '@mova/shared';
import { DEFAULT_PICKUP } from '../common/address.util';
import { fetchServicePaymentStatus } from '../common/payment-status.util';
import {
  assertDriverCanReceiveJobs,
  driverAcceptsDeliveries,
  driverCanReceiveJobs,
  fetchDriverProfileSnapshot,
} from '../common/driver-eligibility.util';
import { fetchDriverDebtStatus } from '../common/driver-debt.util';
import { tripDistanceKm } from '../common/geo.util';
import { fetchAuthUserBrief } from '../common/internal-lookup.util';
import {
  notifyNearbyDrivers,
  publishDriverJobStop,
  DELIVERY_ALERT_VEHICLE_TYPES,
} from '../common/driver-job-alert.util';
import { holdWalletFunds, releaseWalletHold } from '../common/wallet-hold.util';
import { recordWalletEscrow, refundEscrow, releaseEscrowPayout, settleEscrowPartial, freezeEscrow } from '../common/escrow.util';
import {
  assertEscrowAllowsDispatch,
  assertPinMatches,
  cancelPhase,
  isPinTimeoutDue,
  receiptPinLocked,
  RECEIPT_PIN_LOCKED_MESSAGE,
  settleGuaranteedCancel,
  withoutReceiptPin,
} from '../deliveries/delivery-guarantee.util';
import { deliveryPinSms, sendPlatformSms } from '../common/sms-notify.util';
import { buildErrandTimeline, enrichErrandTrackingFields } from '../deliveries/parcel.util';
import { MatchingService } from '../matching/matching.service';
import { PrismaService } from '../prisma/prisma.service';
import { PricingService } from '../rides/pricing.service';
import { CommissionService } from '../rides/commission.service';
import { TrackingService } from '../tracking/tracking.service';
import { TripShareService } from '../share/trip-share.service';
import { CreateErrandOrderDto } from './errands.dto';
import { ErrandCategoryEstimateService } from './errand-category-estimate.service';
import { applyPromoCode } from '../common/promo-apply.util';
import { PromoService } from '../rides/surcharge.service';
import { GeoService } from '../geo/geo.service';
import { RoutingService } from '../geo/routing.service';
import { PlatformConfigService } from '../platform/platform-config.service';
import { TrackingGateway } from '../websocket/tracking.gateway';
import { offersDriverDebtStatus, offersDriverProfile } from '../common/offers-lookup-cache';
import { sharedOffersQuery } from '../common/shared-offers-cache';

export type ErrandItemRow = { label: string; qty?: number; estimatedCdf?: number };

@Injectable()
export class ErrandsService {
  constructor(
    private prisma: PrismaService,
    private pricing: PricingService,
    private commission: CommissionService,
    private redis: RedisService,
    private trackingService: TrackingService,
    private tripShare: TripShareService,
    private matching: MatchingService,
    private promo: PromoService,
    private routing: RoutingService,
    private geo: GeoService,
    private errandCategories: ErrandCategoryEstimateService,
    private platformConfig: PlatformConfigService,
    private trackingGateway: TrackingGateway,
  ) {}

  private async errandFees() {
    const rule = await this.commission.get(CommissionServiceType.ERRAND);
    return {
      baseCdf: rule.fixedFeeCdf ?? 2500,
      itemCdf: rule.perItemFeeCdf ?? 1500,
    };
  }

  private parseMobileItems(rawItems: string[], budgetCdf?: number): { items: ErrandItemRow[]; description: string; budget: number | null } {
    const items = rawItems
      .filter((line) => !/^Budget max:/i.test(line.trim()))
      .map((label) => ({ label: label.trim(), qty: 1 }));
    const description = items.map((i) => i.label).join(', ') || 'Course';
    const budget = budgetCdf && budgetCdf > 0 ? budgetCdf : null;
    return { items, description, budget };
  }

  private itemsFromOrder(order: ErrandOrder): ErrandItemRow[] {
    if (order.items && Array.isArray(order.items)) {
      return order.items as ErrandItemRow[];
    }
    return order.description.split(', ').filter(Boolean).map((label) => ({ label, qty: 1 }));
  }

  async estimate(dto: CreateErrandOrderDto, itemCount = 0, category?: ErrandCategory, redeemPromo = false) {
    const { baseCdf } = await this.errandFees();
    const route = await this.routing.resolveRoadDistance(dto.pickupLat, dto.pickupLng, dto.dropoffLat, dto.dropoffLng);
    const distanceKm = route.distanceKm;
    const durationMin = route.durationMin ?? estimateTripDurationMin(distanceKm, this.platformConfig.get().trip.averageSpeedKmh.errand);
    const fare = await this.pricing.estimateFare(VehicleType.STANDARD, distanceKm, durationMin);
    const { itemCdf } = await this.errandFees();
    const itemsFee = itemCount * itemCdf;
    const resolvedCategory =
      category ?? (await this.errandCategories.inferCategory(dto.pickupAddress, dto.description.split(', ')));
    const estimatedPurchaseCdf = await this.errandCategories.estimatePurchase(resolvedCategory, itemCount);
    const serviceFeeCdf = Math.ceil(fare.estimatedFareCdf + baseCdf + itemsFee);
    const city =
      dto.pickupLat != null && dto.pickupLng != null
        ? resolveCityFromCoords(dto.pickupLat, dto.pickupLng)
        : undefined;
    const promoApplied = await applyPromoCode(this.promo, serviceFeeCdf, dto.promoCode, redeemPromo, {
      context: { serviceType: 'ERRAND', city: city ?? undefined },
    });
    return {
      estimatedPriceCdf: promoApplied.estimatedPriceCdf,
      formatted: `${promoApplied.estimatedPriceCdf.toLocaleString('fr-CD')} FC`,
      distanceKm,
      durationMin,
      errandFeeCdf: baseCdf,
      itemsFeeCdf: itemsFee,
      budgetCdf: dto.budgetCdf,
      estimatedPurchaseCdf,
      minimumBudgetCdf: estimatedPurchaseCdf,
      budgetRequired: true,
      category: resolvedCategory,
      categoryLabel: await this.errandCategories.categoryLabel(resolvedCategory),
      discountCdf: promoApplied.discountCdf,
      promoCode: promoApplied.promoCode,
    };
  }

  private async resolvePickup(pickupAddress?: string, pickupLat?: number, pickupLng?: number) {
    if (pickupLat != null && pickupLng != null) {
      return {
        label: pickupAddress?.trim() || 'Point de retrait',
        lat: pickupLat,
        lng: pickupLng,
      };
    }
    const label = pickupAddress?.trim();
    if (label) {
      const coords = await this.geo.forwardGeocode(label);
      return { label, lat: coords.lat, lng: coords.lng };
    }
    return { label: DEFAULT_PICKUP.label, lat: DEFAULT_PICKUP.lat, lng: DEFAULT_PICKUP.lng };
  }

  private async resolveDropoff(
    deliveryAddress: string,
    deliveryLat?: number,
    deliveryLng?: number,
    near?: { lat: number; lng: number },
  ) {
    if (deliveryLat != null && deliveryLng != null) {
      return { lat: deliveryLat, lng: deliveryLng };
    }
    return this.geo.forwardGeocode(deliveryAddress, {
      nearLat: near?.lat,
      nearLng: near?.lng,
      city: near ? undefined : undefined,
    });
  }

  /** Compatibilité mobile: { deliveryAddress, items[], pickupAddress?, pickupLat?, pickupLng?, budgetCdf? } */
  async estimateMobile(
    deliveryAddress: string,
    items: string[],
    pickupAddress?: string,
    budgetCdf?: number,
    pickupLat?: number,
    pickupLng?: number,
    promoCode?: string,
    deliveryLat?: number,
    deliveryLng?: number,
  ) {
    const parsed = this.parseMobileItems(items, budgetCdf);
    const pickup = await this.resolvePickup(pickupAddress, pickupLat, pickupLng);
    const dropoff = await this.resolveDropoff(deliveryAddress, deliveryLat, deliveryLng, pickup);
    const category = await this.errandCategories.inferCategory(pickup.label, parsed.items.map((i) => i.label));
    const dto: CreateErrandOrderDto = {
      description: parsed.description,
      pickupAddress: pickup.label,
      pickupLat: pickup.lat,
      pickupLng: pickup.lng,
      dropoffAddress: deliveryAddress,
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng,
      budgetCdf: parsed.budget ?? undefined,
      promoCode,
    };
    const estimate = await this.estimate(dto, parsed.items.length, category);
    return { ...estimate, currency: 'CDF', items: parsed.items };
  }

  private async alertErrandOffer(order: ErrandOrder) {
    await notifyNearbyDrivers(this.redis, this.matching, {
      jobKind: 'DELIVERY_OFFER',
      referenceId: order.id,
      pickupLat: order.pickupLat,
      pickupLng: order.pickupLng,
      pickupAddress: order.pickupAddress,
      title: 'Nouvelle course & commissions',
      body: `Retrait · ${order.pickupAddress}`,
      vehicleTypes: DELIVERY_ALERT_VEHICLE_TYPES,
      data: { deliveryType: 'ERRAND', category: order.category },
    }).catch(() => undefined);
  }

  private async maybeHoldBudget(userId: string, orderId: string, budgetCdf: number, deliveryFeeCdf = 0) {
    const total = budgetCdf + Math.max(0, deliveryFeeCdf);
    if (budgetCdf <= 0) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Budget achats max obligatoire pour les courses & commissions.',
      );
    }
    await holdWalletFunds(
      userId,
      total,
      'ERRAND',
      orderId,
      `Séquestre course ${orderId} (budget ${budgetCdf} + frais ${deliveryFeeCdf})`,
    );
    return total;
  }

  private assertErrandBudget(budgetCdf: number | undefined | null, estimatedPurchaseCdf: number) {
    if (budgetCdf == null || budgetCdf <= 0) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Budget achats max obligatoire. Rechargez votre wallet SENGA pour bloquer ce montant.',
      );
    }
    if (budgetCdf < estimatedPurchaseCdf) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        `Budget insuffisant : minimum ${estimatedPurchaseCdf.toLocaleString('fr-CD')} FC (achats estimés).`,
      );
    }
  }

  async create(userId: string, dto: CreateErrandOrderDto, structuredItems?: ErrandItemRow[]) {
    const itemCount = structuredItems?.length ?? 0;
    const category = await this.errandCategories.inferCategory(dto.pickupAddress, dto.description.split(', '));
    const estimate = await this.estimate(dto, itemCount, category, true);
    this.assertErrandBudget(dto.budgetCdf, estimate.estimatedPurchaseCdf);
    const order = await this.prisma.errandOrder.create({
      data: {
        userId,
        status: ErrandOrderStatus.PENDING,
        category,
        description: dto.description,
        items: structuredItems?.length ? structuredItems : undefined,
        budgetCdf: dto.budgetCdf,
        estimatedPurchaseCdf: estimate.estimatedPurchaseCdf,
        pickupAddress: dto.pickupAddress,
        pickupLat: dto.pickupLat,
        pickupLng: dto.pickupLng,
        dropoffAddress: dto.dropoffAddress,
        dropoffLat: dto.dropoffLat,
        dropoffLng: dto.dropoffLng,
        estimatedPriceCdf: estimate.estimatedPriceCdf,
        promoCode: estimate.promoCode,
        discountCdf: estimate.discountCdf || undefined,
        distanceKm: estimate.distanceKm,
        durationMin: estimate.durationMin,
        guaranteed: true,
        escrowReady: false,
        escrowAmountCdf: (dto.budgetCdf ?? 0) + estimate.estimatedPriceCdf,
      },
    });
    const walletHoldCdf = await this.maybeHoldBudget(userId, order.id, dto.budgetCdf, estimate.estimatedPriceCdf).catch((err) => {
      void this.prisma.errandOrder.delete({ where: { id: order.id } }).catch(() => undefined);
      throw err;
    });
    await recordWalletEscrow({
      referenceType: 'ERRAND',
      referenceId: order.id,
      userId,
      amountCdf: walletHoldCdf,
    }).catch(() => undefined);
    await this.prisma.errandOrder.update({
      where: { id: order.id },
      data: { walletHoldCdf, escrowReady: true, escrowAmountCdf: walletHoldCdf, guaranteed: true },
    });
    const finalOrder = await this.prisma.errandOrder.findUniqueOrThrow({ where: { id: order.id } });
    await this.alertErrandOffer(finalOrder);
    await this.redis.publish(MOVA_EVENTS.ERRAND_CREATED, {
      errandId: finalOrder.id,
      userId,
      pickupAddress: finalOrder.pickupAddress,
      pickupLat: finalOrder.pickupLat,
      pickupLng: finalOrder.pickupLng,
      estimatedPriceCdf: finalOrder.estimatedPriceCdf,
    });
    return { order: finalOrder, estimate };
  }

  async createMobile(
    userId: string,
    deliveryAddress: string,
    items: string[],
    deliveryLat?: number,
    deliveryLng?: number,
    pickupAddress?: string,
    budgetCdf?: number,
    pickupLat?: number,
    pickupLng?: number,
    promoCode?: string,
  ) {
    const parsed = this.parseMobileItems(items, budgetCdf);
    const pickup = await this.resolvePickup(pickupAddress, pickupLat, pickupLng);
    const dropoff = await this.resolveDropoff(deliveryAddress, deliveryLat, deliveryLng, pickup);
    const dto: CreateErrandOrderDto = {
      description: parsed.description,
      pickupAddress: pickup.label,
      pickupLat: pickup.lat,
      pickupLng: pickup.lng,
      dropoffAddress: deliveryAddress,
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng,
      budgetCdf: parsed.budget ?? undefined,
      promoCode,
    };
    const { order, estimate } = await this.create(userId, dto, parsed.items);
    return {
      errand: {
        id: order.id,
        status: order.status,
        type: 'ERRAND',
        category: order.category,
        deliveryAddress,
        pickupAddress: order.pickupAddress,
        pickupLat: order.pickupLat,
        pickupLng: order.pickupLng,
        dropoffLat: order.dropoffLat,
        dropoffLng: order.dropoffLng,
        deliveryLat: order.dropoffLat,
        deliveryLng: order.dropoffLng,
        items: parsed.items.map((i) => i.label),
        structuredItems: parsed.items,
        budgetCdf: order.budgetCdf,
        walletHoldCdf: order.walletHoldCdf,
        estimatedPurchaseCdf: order.estimatedPurchaseCdf,
        priceCdf: estimate.estimatedPriceCdf,
        estimatedPriceCdf: estimate.estimatedPriceCdf,
        createdAt: order.createdAt.toISOString(),
      },
    };
  }

  async list(userId: string) {
    return this.prisma.errandOrder.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async listMobile(userId: string) {
    const rows = await this.list(userId);
    return rows.map((o) => ({
      id: o.id,
      type: 'ERRAND',
      deliveryAddress: o.dropoffAddress,
      items: o.description.split(', ').filter(Boolean),
      status: o.status,
      priceCdf: o.estimatedPriceCdf,
      createdAt: o.createdAt.toISOString(),
    }));
  }

  private async enrichErrandPayment<T extends { paymentReady?: boolean }>(formatted: T, errandId: string, rated = false) {
    const payment = await fetchServicePaymentStatus('ERRAND', errandId);
    return {
      ...formatted,
      isPaid: payment.isPaid,
      paymentStatus: payment.paymentStatus,
      paymentMethod: payment.paymentMethod ?? null,
      cashDisputed: payment.cashDisputed === true,
      passengerClaimedPaid: payment.passengerClaimedPaid === true,
      paymentReady: Boolean(formatted.paymentReady) && !payment.isPaid,
      rated,
    };
  }

  private async fetchCourierProfile(userId: string) {
    const profile = await fetchDriverProfileSnapshot(userId);
    if (!profile) return null;
    const user = await fetchAuthUserBrief(userId);
    return {
      userId,
      name: user?.name ?? `Livreur ${userId.slice(0, 6)}`,
      phone: user?.phone ?? '',
      rating: profile.ratingAvg ?? 4.5,
      lat: profile.currentLat,
      lng: profile.currentLng,
    };
  }

  private async enrichErrandWithTracking<T extends Record<string, unknown>>(order: ErrandOrder, formatted: T) {
    const courier = order.driverId ? await this.fetchCourierProfile(order.driverId) : null;
    return enrichErrandTrackingFields(order, formatted, courier) as unknown as T;
  }

  /** What the courier sees: never the customer's receipt code (it releases the payment). */
  private formatErrandForDriver(order: ErrandOrder) {
    return withoutReceiptPin(this.formatErrand(order));
  }

  private formatErrand(order: ErrandOrder, extra?: Record<string, unknown>) {
    const structuredItems = this.itemsFromOrder(order);
    const timeline = buildErrandTimeline(order.status, order.completedAt);
    const serviceFeeCdf = order.finalPriceCdf ?? order.estimatedPriceCdf;
    const purchaseCdf = order.purchaseTotalCdf ?? 0;
    const totalPriceCdf = serviceFeeCdf + purchaseCdf;
    return {
      id: order.id,
      type: 'ERRAND',
      status: order.status,
      userId: order.userId,
      driverId: order.driverId,
      description: order.description,
      items: structuredItems.map((i) => i.label),
      structuredItems,
      budgetCdf: order.budgetCdf,
      walletHoldCdf: order.walletHoldCdf,
      estimatedPurchaseCdf: order.estimatedPurchaseCdf,
      category: order.category,
      purchaseTotalCdf: order.purchaseTotalCdf,
      finalPriceCdf: serviceFeeCdf,
      serviceFeeCdf,
      totalPriceCdf,
      completionPin: order.completionPin,
      proofPhotoUrl: order.proofPhotoUrl,
      receiptCheck: order.receiptCheck ?? null,
      pickupAddress: order.pickupAddress,
      pickupLat: order.pickupLat,
      pickupLng: order.pickupLng,
      dropoffAddress: order.dropoffAddress,
      deliveryAddress: order.dropoffAddress,
      dropoffLat: order.dropoffLat,
      dropoffLng: order.dropoffLng,
      estimatedPriceCdf: order.estimatedPriceCdf,
      priceCdf: totalPriceCdf,
      distanceKm: order.distanceKm,
      durationMin: order.durationMin,
      createdAt: order.createdAt.toISOString(),
      timeline,
      tracking: timeline,
      guaranteed: order.guaranteed,
      escrowReady: order.escrowReady,
      escrowAmountCdf: order.escrowAmountCdf ?? (order.walletHoldCdf ?? 0),
      fundsFrozen: Boolean(order.fundsFrozenAt),
      payoutReleased: Boolean(order.payoutReleasedAt),
      paymentReady: order.guaranteed
        ? false
        : order.status === ErrandOrderStatus.COMPLETED,
      currency: 'CDF',
      city:
        order.pickupLat != null && order.pickupLng != null
          ? resolveCityFromCoords(order.pickupLat, order.pickupLng)
          : 'RDC',
      ...canCancelErrand({ status: order.status }),
      ...extra,
    };
  }

  async getActiveErrand(passengerId: string) {
    const activeOrder = await this.prisma.errandOrder.findFirst({
      where: {
        userId: passengerId,
        status: {
          in: [ErrandOrderStatus.PENDING, ErrandOrderStatus.ASSIGNED, ErrandOrderStatus.IN_PROGRESS],
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const order =
      activeOrder ??
      (await this.prisma.errandOrder.findFirst({
        where: { userId: passengerId, status: ErrandOrderStatus.COMPLETED },
        orderBy: { completedAt: 'desc' },
      }));
    if (!order) return { errand: null };
    const rated = !!(await this.prisma.errandRating.findUnique({
      where: { errandId_fromUserId: { errandId: order.id, fromUserId: passengerId } },
    }));
    const formatted = await this.enrichErrandPayment(
      await this.enrichErrandWithTracking(order, this.formatErrand(order)),
      order.id,
      rated,
    );
    const isActive =
      order.status === ErrandOrderStatus.PENDING ||
      order.status === ErrandOrderStatus.ASSIGNED ||
      order.status === ErrandOrderStatus.IN_PROGRESS;
    if (!isActive && (formatted.isPaid || !formatted.paymentReady)) {
      return { errand: null };
    }
    return { errand: formatted };
  }

  async rejectErrand(errandId: string, driverUserId: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id: errandId } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.driverId) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    if (order.status !== ErrandOrderStatus.PENDING) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    return { success: true, errandId, driverUserId };
  }

  async rateErrand(id: string, userId: string, courierScore: number, comment?: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.userId !== userId) throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    if (order.status !== ErrandOrderStatus.COMPLETED) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    const existing = await this.prisma.errandRating.findUnique({
      where: { errandId_fromUserId: { errandId: id, fromUserId: userId } },
    });
    if (existing) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Course déjà notée.');
    }
    const rating = await this.prisma.errandRating.create({
      data: {
        errandId: id,
        fromUserId: userId,
        courierScore,
        comment,
      },
    });
    if (order.driverId) {
      await fetch(serviceUrl('driver', `/internal/drivers/${order.driverId}/rating`), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
        body: JSON.stringify({ ratingAvg: courierScore }),
      }).catch(() => undefined);
    }
    return rating;
  }

  async get(id: string, userId: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.userId !== userId && order.driverId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const rated = !!(await this.prisma.errandRating.findUnique({
      where: { errandId_fromUserId: { errandId: id, fromUserId: order.userId } },
    }));
    const formatted = await this.enrichErrandPayment(
      await this.enrichErrandWithTracking(order, this.formatErrand(order)),
      id,
      rated,
    );
    let enriched: typeof formatted & { driverGrossCdf?: number; driverNetCdf?: number } = formatted;
    if (order.driverId === userId) {
      const errandRule = await this.commission.get(CommissionServiceType.ERRAND);
      const fee = order.finalPriceCdf ?? order.estimatedPriceCdf;
      const gross = fee + (order.purchaseTotalCdf ?? 0);
      enriched = {
        ...formatted,
        driverGrossCdf: gross,
        driverNetCdf: errandDriverNetCdf(fee, order.purchaseTotalCdf, errandRule.platformPercent),
        completionPin: null,
      };
    }
    return {
      ...enriched,
      errand: enriched,
      order,
      gpsTrace: await this.trackingService.getTrace(TrackingReferenceType.ERRAND, id),
    };
  }

  async getDriverOffers(driverUserId: string) {
    const profile = await offersDriverProfile(driverUserId);
    const debtStatus = await offersDriverDebtStatus(driverUserId);
    if (debtStatus.debtBlocked || debtStatus.walletBlocked || debtStatus.offersBlocked) {
      return {
        offers: [] as Record<string, unknown>[],
        debtBlocked: debtStatus.debtBlocked === true,
        walletBlocked: debtStatus.walletBlocked === true,
        openDebtCdf: debtStatus.openDebtCdf,
        debtThresholdCdf: debtStatus.debtThresholdCdf,
        walletBalanceCdf: debtStatus.walletBalanceCdf,
      };
    }
    if (!profile?.isAvailable || !driverCanReceiveJobs(profile)) {
      return { offers: [] as Record<string, unknown>[] };
    }
    if (!driverAcceptsDeliveries(profile)) {
      return { offers: [] as Record<string, unknown>[], rideOnly: true };
    }
    const hasGps = profile.currentLat != null && profile.currentLng != null;

    const [pendingErrands, assignedErrands] = await Promise.all([
      // Same pending errands for every driver: read once, shared (2 s).
      sharedOffersQuery('errands:open', () =>
        this.prisma.errandOrder.findMany({
          where: {
            status: ErrandOrderStatus.PENDING,
            driverId: null,
            fundsFrozenAt: null,
            OR: [{ guaranteed: false }, { escrowReady: true }],
          },
          orderBy: { createdAt: 'desc' },
          take: 30,
        }),
      ),
      this.prisma.errandOrder.findMany({
        where: {
          driverId: driverUserId,
          status: { in: [ErrandOrderStatus.ASSIGNED, ErrandOrderStatus.IN_PROGRESS] },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    const radiusKm = this.platformConfig.get().matching.maxRadiusKm;
    const errandRule = await this.commission.get(CommissionServiceType.ERRAND);
    const assignedOffers = assignedErrands.map((order) => {
      const tripKm = tripDistanceKm(
        order.pickupLat,
        order.pickupLng,
        order.dropoffLat,
        order.dropoffLng,
        order.distanceKm,
      );
      const distanceToPickupKm = hasGps
        ? tripDistanceKm(profile.currentLat!, profile.currentLng!, order.pickupLat, order.pickupLng)
        : 0;
      const driverNetCdf = errandDriverNetCdf(order.finalPriceCdf ?? order.estimatedPriceCdf, order.purchaseTotalCdf, errandRule.platformPercent);
      return {
        ...this.formatErrandForDriver(order),
        offerType: 'ERRAND',
        alreadyAssigned: true,
        tripDistanceKm: tripKm,
        distanceToPickupKm,
        driverNetCdf,
      };
    });

    if (!hasGps) {
      return { offers: assignedOffers };
    }

    const openOffers = pendingErrands
      .map((order) => {
        const tripKm = tripDistanceKm(
          order.pickupLat,
          order.pickupLng,
          order.dropoffLat,
          order.dropoffLng,
          order.distanceKm,
        );
        const distanceToPickupKm = tripDistanceKm(
          profile.currentLat!,
          profile.currentLng!,
          order.pickupLat,
          order.pickupLng,
        );
        const driverNetCdf = errandDriverNetCdf(order.finalPriceCdf ?? order.estimatedPriceCdf, order.purchaseTotalCdf, errandRule.platformPercent);
        return {
          ...this.formatErrandForDriver(order),
          offerType: 'ERRAND',
          tripDistanceKm: tripKm,
          distanceToPickupKm,
          driverNetCdf,
          _withinRadius: distanceToPickupKm <= radiusKm,
        };
      })
      .filter((o) => o._withinRadius)
      .map(({ _withinRadius: _, ...offer }) => offer)
      .sort((a, b) => (a.distanceToPickupKm as number) - (b.distanceToPickupKm as number));

    return { offers: [...assignedOffers, ...openOffers] };
  }

  async listForDriver(driverUserId: string) {
    const rows = await this.prisma.errandOrder.findMany({
      where: {
        driverId: driverUserId,
        status: { notIn: [ErrandOrderStatus.COMPLETED, ErrandOrderStatus.CANCELLED] },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return {
      data: rows.map((order) => ({
        ...this.formatErrandForDriver(order),
        type: 'ERRAND',
        label: 'Courses & commissions',
      })),
    };
  }

  async acceptErrand(errandId: string, driverUserId: string) {
    await assertDriverCanReceiveJobs(driverUserId);
    const eligibility = await fetchDriverProfileSnapshot(driverUserId);
    if (!driverAcceptsDeliveries(eligibility)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.FORBIDDEN,
        'Ce compte est configuré courses uniquement (pas de livraisons).',
      );
    }
    const order = await this.prisma.errandOrder.findUnique({ where: { id: errandId } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.status !== ErrandOrderStatus.PENDING || order.driverId) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    assertNotOwnRequest(order.userId, driverUserId);
    assertEscrowAllowsDispatch(order);
    const pin = order.completionPin ?? this.tripShare.generateCompletionPin();
    // Conditional claim: concurrent accepts must not both assign.
    const updated = await this.prisma.errandOrder
      .update({
        where: { id: errandId, driverId: null, status: ErrandOrderStatus.PENDING },
        data: { driverId: driverUserId, status: ErrandOrderStatus.ASSIGNED, completionPin: pin },
      })
      .catch((e: unknown) => {
        if ((e as { code?: string })?.code === 'P2025') {
          throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS, HttpStatus.CONFLICT);
        }
        throw e;
      });
    const requester = await fetchAuthUserBrief(updated.userId);
    await sendPlatformSms(requester?.phone, deliveryPinSms(pin, 'course'), 'delivery_pin');
    const formatted = this.formatErrandForDriver(updated);
    await this.redis.publish(MOVA_EVENTS.SERVICE_ASSIGNED, {
      serviceType: 'ERRAND',
      referenceId: updated.id,
      driverId: driverUserId,
      passengerId: updated.userId,
      summary: `Courses ${updated.pickupAddress} → ${updated.dropoffAddress}`,
      pickupAddress: updated.pickupAddress,
      dropoffAddress: updated.dropoffAddress,
    });
    await this.redis.publish(MOVA_EVENTS.SERVICE_STATUS_UPDATED, {
      serviceType: 'ERRAND',
      referenceId: updated.id,
      userId: updated.userId,
      status: updated.status,
    });
    this.trackingGateway.broadcastOfferTaken('delivery:taken', {
      deliveryId: errandId,
      driverId: driverUserId,
      type: 'ERRAND',
    });
    await publishDriverJobStop(this.redis, {
      jobKind: 'DELIVERY_OFFER',
      referenceId: errandId,
      reason: 'taken',
      excludeUserIds: [driverUserId],
    }).catch(() => undefined);
    return { errand: formatted, delivery: formatted, success: true };
  }

  async listDriverHistory(driverUserId: string) {
    const rows = await this.prisma.errandOrder.findMany({
      where: { driverId: driverUserId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((o) => this.formatErrandForDriver(o));
  }

  async updateStatusByDriver(
    id: string,
    driverId: string,
    status: ErrandOrderStatus,
    purchaseTotalCdf?: number,
    proofPhotoUrl?: string,
    completionPin?: string,
  ) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.driverId !== driverId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const allowed: Record<ErrandOrderStatus, ErrandOrderStatus[]> = {
      [ErrandOrderStatus.PENDING]: [ErrandOrderStatus.IN_PROGRESS],
      [ErrandOrderStatus.ASSIGNED]: [ErrandOrderStatus.IN_PROGRESS],
      [ErrandOrderStatus.IN_PROGRESS]: [ErrandOrderStatus.COMPLETED],
      [ErrandOrderStatus.COMPLETED]: [],
      [ErrandOrderStatus.CANCELLED]: [],
    };
    // Step already recorded (sent again after a network cut): same answer, nothing changed.
    if (order.status === status && status !== ErrandOrderStatus.CANCELLED) {
      const formatted = this.formatErrandForDriver(order);
      return {
        errand: formatted,
        delivery: formatted,
        timeline: formatted.timeline,
        paymentReady: status === ErrandOrderStatus.COMPLETED,
      };
    }
    if (!allowed[order.status]?.includes(status)) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    if (status === ErrandOrderStatus.IN_PROGRESS) {
      await assertDriverCanReceiveJobs(driverId);
    }
    if (status === ErrandOrderStatus.IN_PROGRESS) {
      assertEscrowAllowsDispatch(order);
    }
    if (status === ErrandOrderStatus.COMPLETED) {
      if (order.fundsFrozenAt) {
        throw new MovaHttpException(MovaErrorCode.DELIVERY_FUNDS_FROZEN);
      }
      const proof = proofPhotoUrl?.trim() || order.proofPhotoUrl;
      if (!proof) {
        throw new MovaHttpException(
          MovaErrorCode.ERRAND_INVALID_STATUS,
          HttpStatus.BAD_REQUEST,
          'Photo preuve d\'achat obligatoire avant complétion.',
        );
      }
      if (order.guaranteed && receiptPinLocked(order.pinAttemptCount)) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.FORBIDDEN, RECEIPT_PIN_LOCKED_MESSAGE);
      }
      // The courier is paid fee + purchases: purchases above the budget the customer paid
      // would be paid by SENGA.
      if (
        purchaseTotalCdf != null &&
        order.budgetCdf != null &&
        order.budgetCdf > 0 &&
        Math.round(purchaseTotalCdf) > order.budgetCdf
      ) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          `Le total des achats dépasse le budget du client (${order.budgetCdf} FC). Appelez le client avant d'acheter plus.`,
        );
      }
      if (order.guaranteed && !assertPinMatches(order.completionPin, completionPin)) {
        await this.prisma.errandOrder.update({
          where: { id },
          data: { pinAttemptCount: { increment: 1 } },
        });
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Code PIN de réception incorrect. Le tap « Terminé » seul ne paie pas le livreur.',
        );
      }
    }
    const updates: Record<string, unknown> = { status };
    if (status === ErrandOrderStatus.COMPLETED) {
      updates.completedAt = new Date();
      updates.finalPriceCdf = order.finalPriceCdf ?? order.estimatedPriceCdf;
      if (purchaseTotalCdf != null && purchaseTotalCdf >= 0) {
        updates.purchaseTotalCdf = Math.round(purchaseTotalCdf);
      }
      if (proofPhotoUrl?.trim()) updates.proofPhotoUrl = proofPhotoUrl.trim();
      if (order.guaranteed) {
        updates.receiptConfirmedAt = new Date();
        updates.receiptConfirmedBy = 'PIN';
      }
    }
    const updated = await this.prisma.errandOrder.update({ where: { id }, data: updates });
    if (status === ErrandOrderStatus.COMPLETED && updated.proofPhotoUrl) this.scheduleReceiptCheck(updated.id);
    if (status === ErrandOrderStatus.COMPLETED && updated.guaranteed && !updated.payoutReleasedAt) {
      await releaseEscrowPayout('ERRAND', id).catch(() => undefined);
      await this.prisma.errandOrder.update({ where: { id }, data: { payoutReleasedAt: new Date() } });
    }
    const formatted = this.formatErrandForDriver(updated);
    await this.redis.publish(MOVA_EVENTS.SERVICE_STATUS_UPDATED, {
      serviceType: 'ERRAND',
      referenceId: updated.id,
      userId: updated.userId,
      status: updated.status,
    });
    return {
      errand: formatted,
      delivery: formatted,
      timeline: formatted.timeline,
      paymentReady: status === ErrandOrderStatus.COMPLETED,
    };
  }

  async uploadProofPhoto(id: string, driverId: string, proofPhotoUrl: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.driverId !== driverId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const updated = await this.prisma.errandOrder.update({
      where: { id },
      data: { proofPhotoUrl: proofPhotoUrl.trim() },
    });
    this.scheduleReceiptCheck(updated.id);
    return this.formatErrandForDriver(updated);
  }

  /** Claude reads the receipt photo; the verdict helps the client and the admin, it never blocks payment. */
  scheduleReceiptCheck(id: string): void {
    void this.checkReceipt(id).catch(() => undefined);
  }

  async checkReceipt(id: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order?.proofPhotoUrl) return null;
    const answer = await runAiVision('RECEIPT', [order.proofPhotoUrl], { expectedItems: order.description });
    if (!answer.available) return null;
    const { verdict, reasons } = receiptVerdict(answer.result, order.purchaseTotalCdf, order.budgetCdf);
    const receiptCheck = { ...(answer.result ?? {}), verdict, reasons, checkedAt: new Date().toISOString() };
    await this.prisma.errandOrder.update({ where: { id }, data: { receiptCheck: receiptCheck as Prisma.InputJsonValue } });
    return receiptCheck;
  }

  async listForAdmin(opts: {
    status?: string;
    from?: string;
    to?: string;
    search?: string;
    skip?: number;
    take?: number;
  } = {}) {
    const where: Prisma.ErrandOrderWhereInput = {};
    if (opts.status) {
      // A delivery-only status (RESTAURANT_CONFIRMED, DELIVERED…) matches no errand.
      if (!(Object.values(ErrandOrderStatus) as string[]).includes(opts.status)) return [];
      where.status = opts.status as ErrandOrderStatus;
    }
    const createdAt = dayRangeFilter(opts.from, opts.to);
    if (createdAt) where.createdAt = createdAt;
    const search = opts.search?.trim();
    if (search) {
      where.OR = [
        { pickupAddress: { contains: search, mode: 'insensitive' } },
        { dropoffAddress: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { id: { contains: search, mode: 'insensitive' } },
        { driverId: { contains: search, mode: 'insensitive' } },
        { userId: { contains: search, mode: 'insensitive' } },
      ];
    }
    const take = Math.min(opts.take ?? 50, 200);
    const rows = await this.prisma.errandOrder.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: opts.skip ?? 0,
      take,
    });
    return Promise.all(
      rows.map(async (o) => {
        const passenger = await fetchAuthUserBrief(o.userId);
        const driver = o.driverId ? await fetchAuthUserBrief(o.driverId) : null;
        return {
          id: o.id,
          type: 'ERRAND',
          status: o.status,
          pickupAddress: o.pickupAddress,
          dropoffAddress: o.dropoffAddress,
          description: o.description,
          restaurantName: o.description,
          priceCdf: o.estimatedPriceCdf,
          userId: o.userId,
          driverId: o.driverId,
          passengerName: passenger?.name,
          passengerPhone: passenger?.phone,
          driverName: driver?.name,
          driverPhone: driver?.phone,
          createdAt: o.createdAt.toISOString(),
        };
      }),
    );
  }

  /** Client choisit espèces : retire la garantie séquestre si pas encore encaissée. */
  async switchToCashCod(id: string, userId?: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (userId && order.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (order.escrowReady || order.fundsFrozenAt || order.payoutReleasedAt) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Le paiement séquestre est déjà en cours — les espèces ne sont plus disponibles.',
      );
    }
    if (!order.guaranteed) {
      return { success: true, guaranteed: false, errandId: id };
    }
    await this.prisma.errandOrder.update({
      where: { id },
      data: { guaranteed: false, escrowReady: false },
    });
    return { success: true, guaranteed: false, errandId: id };
  }

  async getAdmin(id: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    const passenger = await fetchAuthUserBrief(order.userId);
    const driver = order.driverId ? await fetchAuthUserBrief(order.driverId) : null;
    return {
      ...this.formatErrand(order),
      userId: order.userId,
      driverId: order.driverId,
      passengerName: passenger?.name,
      passengerPhone: passenger?.phone,
      driverName: driver?.name,
      driverPhone: driver?.phone,
      pickupLat: order.pickupLat,
      pickupLng: order.pickupLng,
      dropoffLat: order.dropoffLat,
      dropoffLng: order.dropoffLng,
      gpsTrace: await this.trackingService.getTrace(TrackingReferenceType.ERRAND, id),
    };
  }

  async adminUpdateStatus(id: string, status: ErrandOrderStatus) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    const updates: Record<string, unknown> = { status };
    if (status === ErrandOrderStatus.COMPLETED) updates.completedAt = new Date();
    if (status === ErrandOrderStatus.CANCELLED) updates.cancelledAt = new Date();
    const updated = await this.prisma.errandOrder.update({ where: { id }, data: updates });
    return this.formatErrand(updated);
  }

  async adminCancel(id: string, reason?: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.status === ErrandOrderStatus.COMPLETED || order.status === ErrandOrderStatus.CANCELLED) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    const updated = await this.prisma.errandOrder.update({
      where: { id },
      data: { status: ErrandOrderStatus.CANCELLED, cancelledAt: new Date() },
    });
    return { ...this.formatErrand(updated), cancelReason: reason };
  }

  async adminAssignDriver(id: string, driverId: string) {
    if (!driverId?.trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Chauffeur requis.');
    }
    await assertDriverCanReceiveJobs(driverId.trim());
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.status === ErrandOrderStatus.COMPLETED || order.status === ErrandOrderStatus.CANCELLED) {
      throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS);
    }
    const updated = await this.prisma.errandOrder.update({
      where: { id },
      data: {
        driverId: driverId.trim(),
        status: order.status === ErrandOrderStatus.PENDING ? ErrandOrderStatus.ASSIGNED : order.status,
        completionPin: order.completionPin ?? this.tripShare.generateCompletionPin(),
      },
    });
    const driver = await fetchAuthUserBrief(updated.driverId!);
    await this.redis.publish(MOVA_EVENTS.SERVICE_ASSIGNED, {
      serviceType: 'ERRAND',
      referenceId: updated.id,
      driverId: updated.driverId!,
      passengerId: updated.userId,
      summary: `Courses & commissions ${updated.pickupAddress ?? ''} → ${updated.dropoffAddress}`,
      pickupAddress: updated.pickupAddress ?? undefined,
      dropoffAddress: updated.dropoffAddress,
    });
    if (updated.status !== order.status) {
      await this.redis.publish(MOVA_EVENTS.SERVICE_STATUS_UPDATED, {
        serviceType: 'ERRAND',
        referenceId: updated.id,
        userId: updated.userId,
        status: updated.status,
      });
    }
    return { ...this.formatErrand(updated), driverName: driver?.name, driverPhone: driver?.phone };
  }

  async cancel(id: string, userId: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const cancelEligibility = canCancelErrand({ status: order.status });
    if (!cancelEligibility.canCancel) {
      throw new MovaHttpException(
        MovaErrorCode.ERRAND_INVALID_STATUS,
        undefined,
        cancelEligibility.cancelBlockReason,
      );
    }
    // Conditional: a cancel racing the courier's « Terminé » must not refund AND pay.
    const updated = await this.prisma.errandOrder
      .update({
        where: { id, status: order.status },
        data: { status: ErrandOrderStatus.CANCELLED, cancelledAt: new Date() },
      })
      .catch((e: unknown) => {
        if ((e as { code?: string })?.code === 'P2025') {
          throw new MovaHttpException(MovaErrorCode.ERRAND_INVALID_STATUS, HttpStatus.CONFLICT, 'La course vient de changer d’étape. Actualisez l’écran.');
        }
        throw e;
      });
    if (order.guaranteed) {
      const phase = cancelPhase(order.status);
      const settlement = settleGuaranteedCancel({
        phase,
        escrowAmountCdf: order.escrowAmountCdf ?? order.walletHoldCdf ?? 0,
        deliveryFeeCdf: order.estimatedPriceCdf,
      });
      if (settlement.action === 'REFUND') {
        await refundEscrow('ERRAND', id, settlement.reason).catch(() =>
          releaseWalletHold('ERRAND', id).catch(() => undefined),
        );
      } else if (settlement.action === 'PARTIAL') {
        await settleEscrowPartial({
          referenceType: 'ERRAND',
          referenceId: id,
          courierFeeCdf: settlement.courierFeeCdf,
          refundCdf: settlement.refundCdf,
          reason: settlement.reason,
        }).catch(() => undefined);
      }
    } else if (updated.walletHoldCdf) {
      await releaseWalletHold('ERRAND', updated.id).catch(() => undefined);
    }
    if (!order.driverId) {
      await publishDriverJobStop(this.redis, {
        jobKind: 'DELIVERY_OFFER',
        referenceId: id,
        reason: 'cancelled',
      }).catch(() => undefined);
    }
    return { success: true, errand: this.formatErrand(updated) };
  }

  async updateStatus(id: string, userId: string, status: ErrandOrderStatus) {
    await this.get(id, userId);
    if (status !== ErrandOrderStatus.CANCELLED) {
      throw new MovaHttpException(
        MovaErrorCode.ERRAND_INVALID_STATUS,
        HttpStatus.FORBIDDEN,
        'Seul l\'annulation est autorisée depuis l\'application passager.',
      );
    }
    return this.cancel(id, userId);
  }

  async confirmReceipt(id: string, userId: string) {
    const order = await this.prisma.errandOrder.findUnique({ where: { id } });
    if (!order) throw new MovaHttpException(MovaErrorCode.ERRAND_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (order.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (order.status === ErrandOrderStatus.COMPLETED && order.payoutReleasedAt) {
      return { success: true, already: true, errand: this.formatErrand(order) };
    }
    if (order.status !== ErrandOrderStatus.IN_PROGRESS && order.status !== ErrandOrderStatus.COMPLETED) {
      throw new MovaHttpException(
        MovaErrorCode.ERRAND_INVALID_STATUS,
        undefined,
        'Confirmez la réception une fois la course effectuée.',
      );
    }
    const updated = await this.prisma.errandOrder.update({
      where: { id },
      data: {
        status: ErrandOrderStatus.COMPLETED,
        completedAt: order.completedAt ?? new Date(),
        receiptConfirmedAt: new Date(),
        receiptConfirmedBy: 'REQUESTER',
      },
    });
    if (updated.guaranteed && !updated.payoutReleasedAt) {
      await releaseEscrowPayout('ERRAND', id).catch(() => undefined);
      await this.prisma.errandOrder.update({ where: { id }, data: { payoutReleasedAt: new Date() } });
    }
    return { success: true, errand: this.formatErrand(updated) };
  }

  async freezeOverduePins() {
    const candidates = await this.prisma.errandOrder.findMany({
      where: {
        guaranteed: true,
        payoutReleasedAt: null,
        fundsFrozenAt: null,
        status: { in: [ErrandOrderStatus.IN_PROGRESS, ErrandOrderStatus.COMPLETED] },
      },
      take: 50,
    });
    let frozen = 0;
    for (const o of candidates) {
      if (
        !isPinTimeoutDue({
          type: 'ERRAND',
          status: 'COMPLETED',
          inTransitSince: o.completedAt ?? o.updatedAt,
        }) &&
        o.status === ErrandOrderStatus.IN_PROGRESS
      ) {
        continue;
      }
      if (
        o.status === ErrandOrderStatus.COMPLETED &&
        !isPinTimeoutDue({
          type: 'ERRAND',
          status: 'COMPLETED',
          inTransitSince: o.completedAt ?? o.updatedAt,
        })
      ) {
        continue;
      }
      if (o.status === ErrandOrderStatus.IN_PROGRESS) continue;
      await freezeEscrow('ERRAND', o.id, 'Délai PIN course dépassé — fonds gelés.').catch(() => undefined);
      await this.prisma.errandOrder.update({ where: { id: o.id }, data: { fundsFrozenAt: new Date() } });
      frozen += 1;
    }
    return frozen;
  }
}
