import { effectiveUsdRate } from '../common/partner-usd-rate';
import { publicShop } from '../common/public-shop.util';
import { HttpStatus, Injectable } from '@nestjs/common';
import { DeliveryStatus, DeliveryType, PartnerKycStatus, PartnerKycSubject, Prisma, SurchargeType, TrackingReferenceType, VehicleType, WeightCategory, CommissionServiceType } from '@prisma/client';
import { dayRangeFilter, driverEligibleForParcelWeight, driverFitsParcelVehicle, isParcelVehicleAllowed, parcelVehicleOptions, recommendedParcelVehicle, PARCEL_VEHICLE_LABELS, PARCEL_VEHICLE_FALLBACK_FACTOR, type ParcelVehicleType, INTERNAL_API_KEY, MOVA_EVENTS, MovaErrorCode, MovaHttpException, canCancelDelivery, estimateTripDurationMin, formatCdf, normalizeVehicleType, resolveCityFromCoords, serviceUrl, VehicleTypeValue, checklistSatisfiesJobsGate, JOBS_GATE_RESTAURANT_KYC_TYPES } from '@mova/shared';
import { RedisService } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { PricingService } from '../rides/pricing.service';
import { PromoService, SurchargeService } from '../rides/surcharge.service';
import { CreateFoodDeliveryDto, CreateFoodMultiDeliveryDto, CreateParcelDeliveryDto, RateDeliveryDto } from './deliveries.dto';
import { assertServiceAreaPair } from '../common/address.util';
import { tripDistanceKm } from '../common/geo.util';
import { fetchAuthUserBrief } from '../common/internal-lookup.util';
import { fetchServicePaymentStatus, isHardUnpaidBlock } from '../common/payment-status.util';
import {
  assertEscrowAllowsDispatch,
  assertPinMatches,
  UNREACHABLE_ATTEMPTS_BEFORE_RETURN,
  UNREACHABLE_MAX_DISTANCE_KM,
  receiptPinLocked,
  RECEIPT_PIN_LOCKED_MESSAGE,
  withoutReceiptPin,
  awaitingPickupCode,
  cancelPhase,
  deliveryCancelPhase,
  partnerCanConfirmPickup,
  PICKUP_CODE_LOCKED_MESSAGE,
  driverEligibleForFoodOffer,
  isDeliveryPrepaidRequired,
  isFoodAcceptTimeoutDue,
  isFoodPaymentTimeoutDue,
  isPinTimeoutDue,
  resolveCourierSource,
  settleGuaranteedCancel,
  shouldReturnToSender,
} from './delivery-guarantee.util';
import {
  buildParcelTimeline,
  detectCommune,
  foodClientStatusLabel,
  formatParcelDelivery,
  generateDeliveryPin,
} from './parcel.util';
import { activeVehicleTypes, assertNotOwnRequest, assertDriverCanReceiveJobs, assertDriverEligibleForParcel, driverAcceptsDeliveries, driverApprovedVehicleTypes, driverCanReceiveJobs, fetchDriverProfileSnapshot } from '../common/driver-eligibility.util';
import { fetchDriverDebtStatus } from '../common/driver-debt.util';
import { isCommerceType, stubRestaurantCreateData } from '../restaurant/restaurant-profile.util';
import { isRestaurantOpenNow } from '../common/restaurant-hours.util';
import {
  assertOrderCatalogConstraints,
  decrementMenuStock,
  flattenMenuItems,
  publicCatalogItems,
  type MenuCatalogItem,
} from '../restaurant/menu-catalog.util';
import { TrackingService } from '../tracking/tracking.service';
import { MatchingService } from '../matching/matching.service';
import { CommissionService } from '../rides/commission.service';
import { deliveryDriverGross } from './delivery-driver-gross.util';
import { parseFoodItemShares, parseOrderPlacedMetadata } from './food-delivery-settlement.util';
import {
  applyMarkupToMenuCatalog,
  customerPriceFromPartner,
} from '../billing/food-catalog-markup.util';
import { applyPromoCode, formatPromoValidation } from '../common/promo-apply.util';
import {
  creditRestaurantEscrow,
  cancelPendingCashService,
  freezeEscrow,
  refundEscrow,
  releaseEscrowPayout,
  settleEscrowPartial,
} from '../common/escrow.util';
import {
  notifyNearbyDrivers,
  publishDriverJobAlert,
  publishDriverJobStop,
  DELIVERY_ALERT_VEHICLE_TYPES,
} from '../common/driver-job-alert.util';
import { deliveryPinSms, sendPlatformSms } from '../common/sms-notify.util';
import { RoutingService } from '../geo/routing.service';
import { PlatformConfigService } from '../platform/platform-config.service';
import { ClientAppsConfigService } from '../platform/client-apps-config.service';
import { ParcelWeightBandService } from '../platform/parcel-weight-band.service';
import { TrackingGateway } from '../websocket/tracking.gateway';
import { offersDriverDebtStatus, offersDriverProfile } from '../common/offers-lookup-cache';
import { OWNER_BRIEF_TTL_MS, sharedOffersQuery } from '../common/shared-offers-cache';

type MenuSize = { label?: string; name?: string; priceCdf?: number; unitPriceCdf?: number };
type MenuOption = { label?: string; name?: string; priceCdf?: number; unitPriceCdf?: number };
type MenuItem = MenuCatalogItem & {
  priceCdf?: number;
  sizes?: MenuSize[];
  options?: MenuOption[];
};

/** What a shop's prices depend on. The rate is required: a query that forgets it must not compile. */
type ShopMenu = { menuItems: unknown; usdToCdfRate: number | null };

@Injectable()
export class DeliveriesService {
  constructor(
    private prisma: PrismaService,
    private pricing: PricingService,
    private surcharges: SurchargeService,
    private promo: PromoService,
    private redis: RedisService,
    private trackingService: TrackingService,
    private matching: MatchingService,
    private commission: CommissionService,
    private routing: RoutingService,
    private platformConfig: PlatformConfigService,
    private parcelWeightBands: ParcelWeightBandService,
    private trackingGateway: TrackingGateway,
    private clientApps?: ClientAppsConfigService,
  ) {}

  /** FC for 1 dollar (0 = not set): the shop's own rate, else the SENGA one. */
  private usdToCdfRate(shop: ShopMenu): number {
    return effectiveUsdRate(shop.usdToCdfRate, this.clientApps?.usdToCdfRate() ?? 0);
  }

  private deliveryCfg() {
    return this.platformConfig.get().delivery;
  }

  private tripSpeedDelivery() {
    return this.platformConfig.get().trip.averageSpeedKmh.delivery;
  }

  private async alertDeliveryOffer(
    delivery: {
      id: string;
      type: DeliveryType;
      restaurantId?: string | null;
      pickupLat?: number | null;
      pickupLng?: number | null;
      pickupAddress?: string | null;
      vehicleType?: VehicleType | null;
      restaurant?: { name?: string | null; lat?: number | null; lng?: number | null; address?: string | null } | null;
    },
    opts?: { notifyAllDrivers?: boolean },
  ) {
    const pickupLat = delivery.pickupLat ?? delivery.restaurant?.lat;
    const pickupLng = delivery.pickupLng ?? delivery.restaurant?.lng;
    if (pickupLat == null || pickupLng == null) return;
    const pickup = delivery.pickupAddress?.trim() || delivery.restaurant?.address?.trim() || delivery.restaurant?.name?.trim() || 'près de vous';
    const label =
      delivery.type === DeliveryType.FOOD ? 'Repas' : delivery.type === DeliveryType.EXPRESS ? 'Express' : 'Colis';
    const payload = {
      jobKind: 'DELIVERY_OFFER' as const,
      referenceId: delivery.id,
      pickupLat,
      pickupLng,
      pickupAddress: pickup,
      title: 'Nouvelle livraison SENGA',
      body: `${label} · ${pickup}`,
      // A parcel booked for one vehicle is offered to that vehicle only.
      vehicleTypes: delivery.vehicleType
        ? [delivery.vehicleType as unknown as (typeof DELIVERY_ALERT_VEHICLE_TYPES)[number]]
        : DELIVERY_ALERT_VEHICLE_TYPES,
      data: { deliveryType: delivery.type, ...(delivery.vehicleType ? { vehicleType: delivery.vehicleType } : {}) },
    };
    if (delivery.type === DeliveryType.FOOD && delivery.restaurantId) {
      const restaurant = await this.prisma.restaurant.findUnique({
        where: { id: delivery.restaurantId },
        select: { courierMode: true, drivers: { where: { isActive: true }, select: { driverUserId: true } } },
      });
      const fleetIds = restaurant?.drivers.map((d) => d.driverUserId) ?? [];
      const mode = restaurant?.courierMode ?? 'PLATFORM';
      // notifyAllDrivers === false : flotte interne non alertée (partenaire assignera un livreur).
      // undefined / true : comportement historique (alerte toute la flotte OWN/HYBRID).
      if ((mode === 'OWN' || mode === 'HYBRID') && opts?.notifyAllDrivers !== false && fleetIds.length > 0) {
        await publishDriverJobAlert(this.redis, {
          ...payload,
          driverUserIds: fleetIds,
        }).catch(() => undefined);
      }
      if (mode === 'OWN') return;
    }
    await notifyNearbyDrivers(this.redis, this.matching, payload).catch(() => undefined);
  }

  private validateParcelDto(dto: CreateParcelDeliveryDto) {
    assertServiceAreaPair(dto.pickupLat, dto.pickupLng, dto.dropoffLat, dto.dropoffLng);
    if (!dto.pickupAddress?.trim() || !dto.dropoffAddress?.trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Les adresses d\'enlèvement et de livraison sont obligatoires.');
    }
  }

  private async resolveWeightCategory(dto: CreateParcelDeliveryDto): Promise<WeightCategory> {
    if (dto.weightKg != null) {
      const resolved = await this.parcelWeightBands.resolve(dto.weightKg);
      return resolved.category;
    }
    return dto.weightCategory;
  }

  private async weightMultiplier(category: WeightCategory, _weightKg?: number): Promise<number> {
    return this.parcelWeightBands.getMultiplier(category);
  }

  private guaranteeFlags(paymentMethod?: string) {
    const method = String(paymentMethod ?? '').trim().toUpperCase();
    // Cash / COD : pas de séquestre — le client paie à la livraison.
    if (method === 'CASH' || method === 'COD' || method === 'ESPECES' || method === 'ESPÈCES') {
      return { guaranteed: false, escrowReady: false };
    }
    const guaranteed = isDeliveryPrepaidRequired();
    return { guaranteed, escrowReady: false };
  }

  /** A 4-digit handover code, never the customer's receipt code. */
  private newPickupCode(deliveryPin?: string | null): string {
    let code = generateDeliveryPin();
    while (code === deliveryPin) code = generateDeliveryPin();
    return code;
  }

  /**
   * The partner types the code shown on the courier's phone: proof of the handover.
   * This is when he is credited (guaranteed orders).
   */
  async confirmPickupByPartner(deliveryId: string, code: string, partnerUserId: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id: deliveryId }, include: { restaurant: true } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (!partnerCanConfirmPickup(delivery)) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        undefined,
        'Aucune remise à confirmer pour cette commande. Actualisez la page.',
      );
    }
    if (receiptPinLocked(delivery.pickupAttemptCount)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.FORBIDDEN, PICKUP_CODE_LOCKED_MESSAGE);
    }
    if (!assertPinMatches(delivery.pickupCode, code)) {
      await this.prisma.delivery.update({
        where: { id: deliveryId },
        data: { pickupAttemptCount: { increment: 1 } },
      });
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Code de retrait incorrect. Demandez au livreur le code affiché dans son application.',
      );
    }
    const late = delivery.status === DeliveryStatus.IN_TRANSIT;
    // Only if nothing moved since the read above (double click, courier changed, cancel).
    const changed = await this.prisma.delivery.updateMany({
      where: {
        id: deliveryId,
        status: delivery.status,
        driverId: delivery.driverId,
        pickupCode: delivery.pickupCode,
        pickupConfirmedBy: delivery.pickupConfirmedBy,
      },
      data: {
        pickupConfirmedBy: 'PARTNER',
        ...(late ? {} : { status: DeliveryStatus.PICKED_UP, pickedUpAt: new Date() }),
      },
    });
    if (changed.count === 0) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        HttpStatus.CONFLICT,
        'La livraison vient de changer d’étape. Actualisez l’écran.',
      );
    }
    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId,
        event: late ? 'PICKUP_CONFIRMED_LATE' : DeliveryStatus.PICKED_UP,
        metadata: { confirmedBy: 'PARTNER', partnerUserId, driverUserId: delivery.driverId },
      },
    });
    await this.creditRestaurantAtPickup(deliveryId, delivery.type, delivery.guaranteed);
    if (!late) {
      await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
        deliveryId,
        userId: delivery.userId,
        type: delivery.type,
        status: DeliveryStatus.PICKED_UP,
        restaurantName: delivery.restaurant?.name,
        restaurantOwnerUserId: delivery.restaurant?.ownerUserId ?? undefined,
      });
    }
    return { success: true, deliveryId, status: late ? delivery.status : DeliveryStatus.PICKED_UP };
  }

  async creditRestaurantAtPickup(deliveryId: string, type: DeliveryType, guaranteed?: boolean | null) {
    if (type !== DeliveryType.FOOD || !guaranteed) return false;
    try {
      await creditRestaurantEscrow('DELIVERY', deliveryId);
      await this.prisma.delivery.update({
        where: { id: deliveryId },
        data: { restaurantCreditedAt: new Date() },
      });
      await this.prisma.deliveryEvent.create({ data: { deliveryId, event: 'RESTAURANT_CREDITED' } });
      return true;
    } catch (e) {
      // idempotent / payment-service down — retry via PIN release
      return false;
    }
  }

  private async sendDeliveryPinToRequester(
    userId: string,
    pin: string | null | undefined,
    kind: 'colis' | 'repas' | 'express',
  ) {
    if (!pin) return;
    const user = await fetchAuthUserBrief(userId);
    await sendPlatformSms(user?.phone, deliveryPinSms(pin, kind), 'delivery_pin');
  }

  private deliveryFeeCdf(delivery: {
    type: DeliveryType;
    estimatedPriceCdf: number;
    finalPriceCdf?: number | null;
    escrowAmountCdf?: number | null;
    items?: unknown;
    events?: { event: string; metadata: unknown }[];
  }) {
    if (delivery.type === DeliveryType.FOOD) {
      const meta = parseOrderPlacedMetadata(delivery.events);
      if (meta.deliveryFeeCdf != null) return meta.deliveryFeeCdf;
      const shares = parseFoodItemShares(delivery.items);
      const items = shares.reduce((sum, s) => sum + s.itemsGrossCdf, 0);
      return Math.max(0, (delivery.finalPriceCdf ?? delivery.estimatedPriceCdf) - items);
    }
    return delivery.finalPriceCdf ?? delivery.estimatedPriceCdf;
  }

  private async settleGuaranteedDelivery(
    delivery: {
      id: string;
      guaranteed: boolean;
      status: DeliveryStatus;
      type: DeliveryType;
      estimatedPriceCdf: number;
      finalPriceCdf?: number | null;
      escrowAmountCdf?: number | null;
      restaurantCreditedAt?: Date | null;
      pickupCode?: string | null;
      courierSource?: string | null;
      items?: unknown;
      events?: { event: string; metadata: unknown }[];
    },
    phase: ReturnType<typeof cancelPhase> | 'RETURN_TO_SENDER' | 'PIN_TIMEOUT',
  ) {
    if (!delivery.guaranteed) return;
    // Order cooked (and maybe already with the courier) but the code was never typed: the partner
    // keeps his share, exactly as when he was credited at the courier's acceptance.
    if (
      delivery.pickupCode &&
      !delivery.restaurantCreditedAt &&
      (phase === 'AFTER_PICKUP' || phase === 'RETURN_TO_SENDER') &&
      (await this.creditRestaurantAtPickup(delivery.id, delivery.type, delivery.guaranteed))
    ) {
      delivery = { ...delivery, restaurantCreditedAt: new Date() };
    }
    const escrow = delivery.escrowAmountCdf ?? delivery.finalPriceCdf ?? delivery.estimatedPriceCdf;
    const deliveryFee = this.deliveryFeeCdf(delivery);
    const ownCourier = delivery.courierSource === 'RESTAURANT';
    const itemsGross = parseFoodItemShares(delivery.items).reduce((sum, s) => sum + s.itemsGrossCdf, 0);
    const restaurantAlreadyCreditedCdf = delivery.restaurantCreditedAt
      ? ownCourier
        ? itemsGross + deliveryFee
        : itemsGross || Math.max(0, escrow - deliveryFee)
      : 0;
    const settlement = settleGuaranteedCancel({
      phase,
      escrowAmountCdf: escrow,
      deliveryFeeCdf: ownCourier ? 0 : deliveryFee,
      restaurantAlreadyCreditedCdf,
    });
    if (settlement.action === 'FREEZE') {
      await freezeEscrow('DELIVERY', delivery.id, settlement.reason).catch(() => undefined);
      return settlement;
    }
    if (settlement.action === 'REFUND') {
      await refundEscrow('DELIVERY', delivery.id, settlement.reason).catch(() => undefined);
      return settlement;
    }
    await settleEscrowPartial({
      referenceType: 'DELIVERY',
      referenceId: delivery.id,
      courierFeeCdf: settlement.courierFeeCdf,
      refundCdf: settlement.refundCdf,
      reason: settlement.reason,
    }).catch(() => undefined);
    return settlement;
  }

  async estimateParcel(dto: CreateParcelDeliveryDto, redeemPromo = false) {
    this.validateParcelDto(dto);
    const { pickupArea, dropoffArea, isInterCity } = assertServiceAreaPair(
      dto.pickupLat,
      dto.pickupLng,
      dto.dropoffLat,
      dto.dropoffLng,
    );
    const weightCategory = await this.resolveWeightCategory(dto);
    if (dto.vehicleType && !isParcelVehicleAllowed(dto.vehicleType, weightCategory, dto.weightKg)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Ce véhicule est trop petit pour ce colis. Choisissez un véhicule proposé.',
      );
    }
    const route = await this.routing.resolveRoadDistance(dto.pickupLat, dto.pickupLng, dto.dropoffLat, dto.dropoffLng);
    const distanceKm = route.distanceKm;
    const durationMin = route.durationMin ?? estimateTripDurationMin(distanceKm, this.tripSpeedDelivery());
    const multiplier = await this.weightMultiplier(weightCategory, dto.weightKg);
    const promoContext = { context: { serviceType: 'PARCEL' as const, city: pickupArea.name } };
    // Without a chosen vehicle (older apps) the price stays the car price, as before.
    const fare = await this.parcelFare(dto.vehicleType ?? 'STANDARD', distanceKm, durationMin, pickupArea.name);
    const withInterCity = this.pricing.withInterCitySurcharge(fare, isInterCity, distanceKm);
    const beforePromo = Math.ceil(withInterCity.estimatedFareCdf * multiplier);
    const promoApplied = await applyPromoCode(this.promo, beforePromo, dto.promoCode, redeemPromo, promoContext);
    // Every vehicle that fits, with its price: the app shows the recommended one first.
    const vehicleOptions = await Promise.all(
      parcelVehicleOptions(weightCategory, dto.weightKg).map(async (option) => {
        const optionFare = this.pricing.withInterCitySurcharge(
          await this.parcelFare(option.vehicleType, distanceKm, durationMin, pickupArea.name),
          isInterCity,
          distanceKm,
        );
        const optionBefore = Math.ceil(optionFare.estimatedFareCdf * multiplier);
        const optionPrice = (await applyPromoCode(this.promo, optionBefore, dto.promoCode, false, promoContext))
          .estimatedPriceCdf;
        return {
          vehicleType: option.vehicleType,
          label: PARCEL_VEHICLE_LABELS[option.vehicleType],
          recommended: option.recommended,
          estimatedPriceCdf: optionPrice,
          formatted: formatCdf(optionPrice),
        };
      }),
    );
    const estimatedPriceCdf = promoApplied.estimatedPriceCdf;
    const pickupCommune = detectCommune(dto.pickupLat, dto.pickupLng, dto.pickupAddress);
    const dropoffCommune = detectCommune(dto.dropoffLat, dto.dropoffLng, dto.dropoffAddress);
    return {
      ...withInterCity,
      weightCategory,
      weightKg: dto.weightKg,
      weightMultiplier: multiplier,
      vehicleType: dto.vehicleType ?? null,
      recommendedVehicleType: recommendedParcelVehicle(weightCategory, dto.weightKg),
      vehicleOptions,
      estimatedPriceCdf,
      priceCdf: estimatedPriceCdf,
      formatted: formatCdf(estimatedPriceCdf),
      formattedPrice: formatCdf(estimatedPriceCdf),
      discountCdf: promoApplied.discountCdf,
      promoCode: promoApplied.promoCode,
      currency: 'CDF',
      city: pickupArea.name,
      pickupCity: pickupArea.name,
      dropoffCity: dropoffArea.name,
      isInterCity,
      pickupCommune,
      dropoffCommune,
      priceBreakdown: {
        baseFareCdf: withInterCity.baseFareCdf,
        distanceFareCdf: withInterCity.distanceFareCdf,
        durationFareCdf: withInterCity.durationFareCdf,
        weightSurchargeCdf: Math.max(0, estimatedPriceCdf - withInterCity.estimatedFareCdf),
        totalCdf: estimatedPriceCdf,
      },
      distanceKm,
      durationMin,
    };
  }

  /**
   * Fare of one vehicle from the admin tariffs (Tarifs page). A goods vehicle without a tariff
   * yet costs the car fare × a default factor, so the parcel can still be booked.
   */
  private async parcelFare(vehicleType: string, distanceKm: number, durationMin: number, city: string) {
    try {
      return await this.pricing.estimateFare(vehicleType as VehicleType, distanceKm, durationMin, city);
    } catch (e) {
      if (vehicleType === 'STANDARD') throw e;
      const car = await this.pricing.estimateFare(VehicleType.STANDARD, distanceKm, durationMin, city);
      const factor = PARCEL_VEHICLE_FALLBACK_FACTOR[vehicleType as ParcelVehicleType] ?? 1;
      const scale = (n: number) => Math.ceil(n * factor);
      const total = scale(car.totalCdf);
      return {
        ...car,
        baseFareCdf: scale(car.baseFareCdf),
        distanceFareCdf: scale(car.distanceFareCdf),
        durationFareCdf: scale(car.durationFareCdf),
        surchargeCdf: scale(car.surchargeCdf),
        totalCdf: total,
        estimatedFareCdf: total,
        estimatedPriceCdf: total,
        formatted: formatCdf(total),
        totalFormatted: formatCdf(total),
      };
    }
  }

  async createParcel(userId: string, dto: CreateParcelDeliveryDto) {
    await this.assertNoUnpaidCompletedDelivery(userId);
    const estimate = await this.estimateParcel(dto, true);
    const weightCategory = await this.resolveWeightCategory(dto);
    const flags = this.guaranteeFlags(dto.paymentMethod);
    const delivery = await this.prisma.delivery.create({
      data: {
        userId,
        type: DeliveryType.PARCEL,
        status: DeliveryStatus.PENDING,
        deliveryPin: generateDeliveryPin(),
        guaranteed: flags.guaranteed,
        escrowReady: flags.escrowReady,
        escrowAmountCdf: estimate.estimatedPriceCdf,
        pickupLat: dto.pickupLat,
        pickupLng: dto.pickupLng,
        pickupAddress: dto.pickupAddress.trim(),
        dropoffLat: dto.dropoffLat,
        dropoffLng: dto.dropoffLng,
        dropoffAddress: dto.dropoffAddress.trim(),
        photoUrl: dto.photoUrl,
        weightCategory,
        vehicleType: (dto.vehicleType as VehicleType | undefined) ?? null,
        estimatedPriceCdf: estimate.estimatedPriceCdf,
        promoCode: estimate.promoCode,
        discountCdf: estimate.discountCdf || undefined,
        distanceKm: estimate.distanceKm,
        durationMin: estimate.durationMin,
      },
      include: { events: true },
    });
    await this.prisma.deliveryEvent.create({ data: { deliveryId: delivery.id, event: 'CREATED' } });
    if (!flags.guaranteed) {
      await this.alertDeliveryOffer(delivery);
    }
    void this.touchPassengerHomeCity(userId, estimate.pickupCity);
    const formatted = formatParcelDelivery({ ...delivery, events: [{ id: '1', deliveryId: delivery.id, event: 'CREATED', metadata: null, createdAt: new Date() }] });
    return { delivery: formatted, estimate, needsEscrow: flags.guaranteed };
  }

  private async applyFoodPromo(
    itemsSubtotalCdf: number,
    deliveryFeeCdf: number,
    promoCode?: string,
    redeem = false,
    restaurantId?: string,
    city?: string,
  ) {
    return applyPromoCode(this.promo, itemsSubtotalCdf + deliveryFeeCdf, promoCode, redeem, {
      context: { serviceType: 'FOOD', restaurantId, city },
      parts: { itemsSubtotalCdf, deliveryFeeCdf },
    });
  }

  async validatePromoCode(code: string, restaurantId?: string, city?: string) {
    const promo = await this.promo.peek(code, {
      serviceType: 'FOOD',
      restaurantId,
      city: city?.trim() || undefined,
    });
    return formatPromoValidation(promo);
  }

  private computeFoodItemUnitPriceCdf(menuItem: MenuItem, size?: string, options?: string[]): number {
    const base = menuItem.unitPriceCdf ?? menuItem.priceCdf ?? 0;
    let total = base;

    if (size != null && size.trim().length > 0 && Array.isArray(menuItem.sizes)) {
      const s = menuItem.sizes.find((x) => (x.label ?? x.name)?.toString() === size);
      const sPrice = s?.priceCdf ?? s?.unitPriceCdf;
      if (sPrice != null && sPrice > 0) total = sPrice;
    }

    if (options != null && options.length > 0 && Array.isArray(menuItem.options)) {
      for (const opt of options) {
        const o = menuItem.options.find((x) => (x.label ?? x.name)?.toString() === opt);
        const oPrice = o?.priceCdf ?? o?.unitPriceCdf ?? 0;
        total += oPrice;
      }
    }
    return Math.max(0, total);
  }

  private resolveFoodItemsSubtotalCdf(shop: ShopMenu, items: CreateFoodDeliveryDto['items']) {
    const rate = this.usdToCdfRate(shop);
    const menu = flattenMenuItems(shop.menuItems, rate) as MenuItem[];
    let subtotal = 0;
    const normalized = items.map((it) => {
      const menuItem = menu.find((m) => (m.name ?? '').toString() === it.name);
      if (!menuItem) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, `Plat introuvable: ${it.name}`);
      }
      if (menuItem.isAvailable === false) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, `Produit indisponible: ${it.name}`);
      }
      const unitPriceCdf = this.computeFoodItemUnitPriceCdf(menuItem, it.size, it.options);
      subtotal += unitPriceCdf * it.quantity;
      return {
        ...it,
        unitPriceCdf,
        // Dollar-priced item: keep the $ price and the rate used, for receipts and accounts.
        ...(menuItem.priceUsd != null && rate > 0 ? { priceUsd: menuItem.priceUsd, usdToCdfRate: rate } : {}),
        ...(menuItem.requiresPrescription ? { requiresPrescription: true } : {}),
        ...(menuItem.ageRestricted ? { ageRestricted: true } : {}),
      };
    });
    return { subtotalCdf: subtotal, normalizedItems: normalized };
  }

  /** Prix catalogue → prix client (markup FOOD) + totaux. */
  private async resolveFoodItemsWithMarkup(
    shop: ShopMenu,
    items: CreateFoodDeliveryDto['items'],
  ) {
    const { subtotalCdf: itemsPartnerSubtotalCdf, normalizedItems: partnerItems } =
      this.resolveFoodItemsSubtotalCdf(shop, items);
    const foodRule = await this.commission.get(CommissionServiceType.FOOD);
    const foodMarkupPercent = foodRule.platformPercent;
    const normalizedItems = partnerItems.map((it) => {
      const partnerUnitPriceCdf = it.unitPriceCdf;
      const unitPriceCdf = customerPriceFromPartner(partnerUnitPriceCdf, foodMarkupPercent);
      return { ...it, partnerUnitPriceCdf, unitPriceCdf };
    });
    const itemsSubtotalCdf = normalizedItems.reduce(
      (sum, it) => sum + it.unitPriceCdf * it.quantity,
      0,
    );
    const itemsMarkupCdf = Math.max(0, itemsSubtotalCdf - itemsPartnerSubtotalCdf);
    return {
      itemsPartnerSubtotalCdf,
      itemsMarkupCdf,
      itemsSubtotalCdf,
      foodMarkupPercent,
      normalizedItems,
    };
  }

  private async foodMarkupPercent(): Promise<number> {
    const rule = await this.commission.get(CommissionServiceType.FOOD);
    return rule.platformPercent;
  }

  private assertFoodCatalogConstraints(restaurantMenu: unknown, items: CreateFoodDeliveryDto['items']) {
    try {
      assertOrderCatalogConstraints(
        restaurantMenu,
        items.map((it) => ({
          name: it.name,
          quantity: it.quantity,
          prescriptionAcknowledged: it.prescriptionAcknowledged === true,
        })),
      );
    } catch (err) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        err instanceof Error ? err.message : 'Catalogue invalide pour cette commande.',
      );
    }
  }

  private async persistMenuStockDecrement(
    restaurantId: string,
    restaurantMenu: unknown,
    items: CreateFoodDeliveryDto['items'],
  ) {
    const next = decrementMenuStock(
      restaurantMenu,
      items.map((it) => ({ name: it.name, quantity: it.quantity })),
    );
    try {
      await this.prisma.restaurant.update({
        where: { id: restaurantId },
        data: { menuItems: next as unknown as Prisma.InputJsonValue },
      });
    } catch (err) {
      // Stock must not block order placement, but failures must be visible in logs.
      // eslint-disable-next-line no-console
      console.warn(`menu stock decrement failed for restaurant ${restaurantId}`, err);
    }
  }

  /** Frais et distance livraison repas — distance routière (inter-villes autorisée). */
  private async computeFoodDeliveryQuote(
    restaurantLat: number,
    restaurantLng: number,
    deliveryLat: number,
    deliveryLng: number,
  ) {
    assertServiceAreaPair(restaurantLat, restaurantLng, deliveryLat, deliveryLng);
    const distanceKm = await this.routing.roadDistanceKm(restaurantLat, restaurantLng, deliveryLat, deliveryLng);
    const restaurantCity = resolveCityFromCoords(restaurantLat, restaurantLng).toLowerCase();
    const deliveryCity = resolveCityFromCoords(deliveryLat, deliveryLng).toLowerCase();
    const isInterCity = restaurantCity !== deliveryCity;
    const deliveryCfg = this.deliveryCfg();
    const maxKm = isInterCity ? deliveryCfg.maxFoodInterCityDistanceKm : deliveryCfg.maxFoodDeliveryDistanceKm;
    if (distanceKm > maxKm) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        `Livraison hors zone (${maxKm} km max depuis le restaurant).`,
      );
    }
    const durationMin = estimateTripDurationMin(distanceKm, this.tripSpeedDelivery());
    const foodSurcharge = await this.surcharges.get(SurchargeType.DELIVERY_FOOD);
    const fare = await this.pricing.estimateFare(VehicleType.MOTO_TAXI, distanceKm, durationMin);
    const rawFee = Math.max(
      foodSurcharge.baseFeeCdf || 3000,
      Math.ceil(fare.estimatedFareCdf * foodSurcharge.multiplier),
    );
    const cap = deliveryCfg.maxFoodDeliveryFeeCdf;
    return { distanceKm, durationMin, deliveryFeeCdf: Math.min(rawFee, cap) };
  }

  async estimateFood(dto: CreateFoodDeliveryDto) {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id: dto.restaurantId } });
    if (!restaurant || !restaurant.isActive) throw new MovaHttpException(MovaErrorCode.RESTAURANT_NOT_FOUND, HttpStatus.NOT_FOUND);
    this.assertRestaurantCanOperate(restaurant);
    const priced = await this.resolveFoodItemsWithMarkup(restaurant, dto.items);
    const { distanceKm, durationMin, deliveryFeeCdf } = await this.computeFoodDeliveryQuote(
      restaurant.lat,
      restaurant.lng,
      dto.deliveryLat,
      dto.deliveryLng,
    );
    const promoApplied = await this.applyFoodPromo(
      priced.itemsSubtotalCdf,
      deliveryFeeCdf,
      dto.promoCode,
      false,
      dto.restaurantId,
      resolveCityFromCoords(restaurant.lat, restaurant.lng),
    );
    return {
      restaurant: { id: restaurant.id, name: restaurant.name },
      itemsPartnerSubtotalCdf: priced.itemsPartnerSubtotalCdf,
      itemsMarkupCdf: priced.itemsMarkupCdf,
      foodMarkupPercent: priced.foodMarkupPercent,
      itemsSubtotalCdf: priced.itemsSubtotalCdf,
      deliveryFeeCdf,
      discountCdf: promoApplied.discountCdf,
      promoCode: promoApplied.promoCode,
      estimatedPriceCdf: promoApplied.estimatedPriceCdf,
      formatted: `${promoApplied.estimatedPriceCdf.toLocaleString('fr-CD')} FC`,
      distanceKm,
      durationMin,
    };
  }

  async createFood(userId: string, dto: CreateFoodDeliveryDto) {
    await this.assertNoUnpaidCompletedDelivery(userId);
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id: dto.restaurantId } });
    if (!restaurant || !restaurant.isActive) throw new MovaHttpException(MovaErrorCode.RESTAURANT_NOT_FOUND, HttpStatus.NOT_FOUND);
    this.assertRestaurantCanOperate(restaurant);
    if (!dto.items.length) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR);
    this.assertFoodCatalogConstraints(restaurant.menuItems, dto.items);
    const priced = await this.resolveFoodItemsWithMarkup(restaurant, dto.items);
    const estimate = await this.estimateFood({ ...dto, items: priced.normalizedItems });
    const promoApplied = await this.applyFoodPromo(
      priced.itemsSubtotalCdf,
      estimate.deliveryFeeCdf,
      dto.promoCode,
      true,
      dto.restaurantId,
      resolveCityFromCoords(restaurant.lat, restaurant.lng),
    );
    const flags = this.guaranteeFlags(dto.paymentMethod);
    const delivery = await this.prisma.delivery.create({
      data: {
        userId,
        type: DeliveryType.FOOD,
        status: DeliveryStatus.PENDING,
        deliveryPin: generateDeliveryPin(),
        guaranteed: flags.guaranteed,
        escrowReady: flags.escrowReady,
        escrowAmountCdf: promoApplied.estimatedPriceCdf,
        restaurantId: dto.restaurantId,
        items: priced.normalizedItems as unknown as Prisma.InputJsonValue,
        deliveryAddress: dto.deliveryAddress,
        deliveryLat: dto.deliveryLat,
        deliveryLng: dto.deliveryLng,
        pickupLat: restaurant.lat,
        pickupLng: restaurant.lng,
        pickupAddress: restaurant.address,
        estimatedPriceCdf: promoApplied.estimatedPriceCdf,
        promoCode: promoApplied.promoCode,
        discountCdf: promoApplied.discountCdf || undefined,
        distanceKm: estimate.distanceKm,
        durationMin: estimate.durationMin,
      },
      include: { restaurant: true, events: true },
    });
    await this.persistMenuStockDecrement(restaurant.id, restaurant.menuItems, priced.normalizedItems);
    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId: delivery.id,
        event: 'ORDER_PLACED',
        metadata: {
          items: priced.normalizedItems,
          itemsSubtotalCdf: estimate.itemsSubtotalCdf,
          itemsPartnerSubtotalCdf: estimate.itemsPartnerSubtotalCdf,
          itemsMarkupCdf: estimate.itemsMarkupCdf,
          foodMarkupPercent: estimate.foodMarkupPercent,
          deliveryFeeCdf: estimate.deliveryFeeCdf,
          promoCode: promoApplied.promoCode,
          discountCdf: promoApplied.discountCdf,
          absorbedBy: promoApplied.settlement?.absorbedBy,
          partnerDiscountCdf: promoApplied.settlement?.partnerDiscountCdf,
          platformDiscountCdf: promoApplied.settlement?.platformDiscountCdf,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await this.redis.publish(MOVA_EVENTS.DELIVERY_CREATED, {
      deliveryId: delivery.id,
      userId,
      type: delivery.type,
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
      restaurantOwnerUserId: restaurant.ownerUserId ?? undefined,
      estimatedPriceCdf: delivery.estimatedPriceCdf,
    });
    void this.touchPassengerHomeCity(userId, resolveCityFromCoords(restaurant.lat, restaurant.lng));
    const withEvents = { ...delivery, events: [{ id: '1', deliveryId: delivery.id, event: 'ORDER_PLACED', metadata: null, createdAt: new Date() }] };
    return {
      delivery: formatParcelDelivery(withEvents),
      estimate: { ...estimate, estimatedPriceCdf: promoApplied.estimatedPriceCdf, discountCdf: promoApplied.discountCdf },
      needsEscrow: flags.guaranteed,
      /** Food: pay after restaurant accept (not at create). */
      payAfterAccept: flags.guaranteed,
    };
  }

  async estimateFoodMulti(dto: CreateFoodMultiDeliveryDto) {
    if (!dto.orders?.length) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Ajoutez au moins un restaurant.');

    const restaurants = await this.prisma.restaurant.findMany({
      where: { id: { in: dto.orders.map((o) => o.restaurantId) }, isActive: true },
    });
    if (restaurants.length !== dto.orders.length) {
      throw new MovaHttpException(MovaErrorCode.RESTAURANT_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    for (const r of restaurants) this.assertRestaurantCanOperate(r);

    const foodSurcharge = await this.surcharges.get(SurchargeType.DELIVERY_FOOD);
    let itemsPartnerSubtotalCdf = 0;
    let itemsSubtotalCdf = 0;
    let itemsMarkupCdf = 0;
    let foodMarkupPercent = 12;
    let maxDistanceKm = 0;
    let maxDurationMin = 0;
    let deliveryFeeCdf = foodSurcharge.baseFeeCdf || 3000;

    for (const order of dto.orders) {
      const r = restaurants.find((x) => x.id === order.restaurantId)!;
      const priced = await this.resolveFoodItemsWithMarkup(
        r,
        order.items as CreateFoodDeliveryDto['items'],
      );
      itemsPartnerSubtotalCdf += priced.itemsPartnerSubtotalCdf;
      itemsSubtotalCdf += priced.itemsSubtotalCdf;
      itemsMarkupCdf += priced.itemsMarkupCdf;
      foodMarkupPercent = priced.foodMarkupPercent;
      const quote = await this.computeFoodDeliveryQuote(r.lat, r.lng, dto.deliveryLat, dto.deliveryLng);
      if (quote.distanceKm > maxDistanceKm) maxDistanceKm = quote.distanceKm;
      if (quote.durationMin > maxDurationMin) maxDurationMin = quote.durationMin;
      deliveryFeeCdf = Math.max(deliveryFeeCdf, quote.deliveryFeeCdf);
    }

    const firstRestaurant = restaurants[0];
    const promoApplied = await this.applyFoodPromo(
      itemsSubtotalCdf,
      deliveryFeeCdf,
      dto.promoCode,
      false,
      undefined,
      firstRestaurant
        ? resolveCityFromCoords(firstRestaurant.lat, firstRestaurant.lng)
        : undefined,
    );

    return {
      restaurants: restaurants.map((r) => ({ id: r.id, name: r.name })),
      itemsPartnerSubtotalCdf,
      itemsMarkupCdf,
      foodMarkupPercent,
      itemsSubtotalCdf,
      deliveryFeeCdf,
      discountCdf: promoApplied.discountCdf,
      promoCode: promoApplied.promoCode,
      estimatedPriceCdf: promoApplied.estimatedPriceCdf,
      formatted: `${promoApplied.estimatedPriceCdf.toLocaleString('fr-CD')} FC`,
      distanceKm: maxDistanceKm,
      durationMin: maxDurationMin,
    };
  }

  async createFoodMulti(userId: string, dto: CreateFoodMultiDeliveryDto) {
    await this.assertNoUnpaidCompletedDelivery(userId);
    if (!dto.orders?.length) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Ajoutez au moins un restaurant.');

    const restaurants = await this.prisma.restaurant.findMany({
      where: { id: { in: dto.orders.map((o) => o.restaurantId) }, isActive: true },
    });
    if (restaurants.length !== dto.orders.length) {
      throw new MovaHttpException(MovaErrorCode.RESTAURANT_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    for (const r of restaurants) this.assertRestaurantCanOperate(r);

    const normalizedOrders = await Promise.all(
      dto.orders.map(async (o) => {
        const r = restaurants.find((x) => x.id === o.restaurantId)!;
        this.assertFoodCatalogConstraints(r.menuItems, o.items as CreateFoodDeliveryDto['items']);
        const priced = await this.resolveFoodItemsWithMarkup(
          r,
          o.items as CreateFoodDeliveryDto['items'],
        );
        return {
          restaurant: r,
          items: priced.normalizedItems,
          itemsPartnerSubtotalCdf: priced.itemsPartnerSubtotalCdf,
          itemsSubtotalCdf: priced.itemsSubtotalCdf,
          itemsMarkupCdf: priced.itemsMarkupCdf,
          foodMarkupPercent: priced.foodMarkupPercent,
        };
      }),
    );
    const itemsSubtotalCdf = normalizedOrders.reduce((sum, o) => sum + o.itemsSubtotalCdf, 0);
    const itemsPartnerSubtotalCdf = normalizedOrders.reduce((sum, o) => sum + o.itemsPartnerSubtotalCdf, 0);
    const itemsMarkupCdf = normalizedOrders.reduce((sum, o) => sum + o.itemsMarkupCdf, 0);
    const foodMarkupPercent = normalizedOrders[0]?.foodMarkupPercent ?? 12;
    const estimate = await this.estimateFoodMulti({
      ...dto,
      orders: normalizedOrders.map((o) => ({ restaurantId: o.restaurant.id, items: o.items })),
    });
    // Pickup uses first restaurant for now (single delivery entity)
    const first = normalizedOrders[0].restaurant;
    const promoApplied = await this.applyFoodPromo(
      itemsSubtotalCdf,
      estimate.deliveryFeeCdf,
      dto.promoCode,
      true,
      undefined,
      resolveCityFromCoords(first.lat, first.lng),
    );
    const flags = this.guaranteeFlags(dto.paymentMethod);
    const delivery = await this.prisma.delivery.create({
      data: {
        userId,
        type: DeliveryType.FOOD,
        status: DeliveryStatus.PENDING,
        deliveryPin: generateDeliveryPin(),
        guaranteed: flags.guaranteed,
        escrowReady: flags.escrowReady,
        escrowAmountCdf: promoApplied.estimatedPriceCdf,
        restaurantId: null,
        items: normalizedOrders.map((o) => ({
          restaurantId: o.restaurant.id,
          restaurantName: o.restaurant.name,
          items: o.items,
        })) as unknown as Prisma.InputJsonValue,
        deliveryAddress: dto.deliveryAddress,
        deliveryLat: dto.deliveryLat,
        deliveryLng: dto.deliveryLng,
        pickupLat: first.lat,
        pickupLng: first.lng,
        pickupAddress: first.address,
        estimatedPriceCdf: promoApplied.estimatedPriceCdf,
        promoCode: promoApplied.promoCode,
        discountCdf: promoApplied.discountCdf || undefined,
        distanceKm: estimate.distanceKm,
        durationMin: estimate.durationMin,
      },
      include: { events: true },
    });

    await Promise.all(
      normalizedOrders.map((o) => this.persistMenuStockDecrement(o.restaurant.id, o.restaurant.menuItems, o.items)),
    );

    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId: delivery.id,
        event: 'ORDER_PLACED',
        metadata: {
          orders: normalizedOrders.map((o) => ({
            restaurantId: o.restaurant.id,
            restaurantName: o.restaurant.name,
            items: o.items,
          })),
          itemsSubtotalCdf,
          itemsPartnerSubtotalCdf,
          itemsMarkupCdf,
          foodMarkupPercent,
          deliveryFeeCdf: estimate.deliveryFeeCdf,
          promoCode: promoApplied.promoCode,
          discountCdf: promoApplied.discountCdf,
          absorbedBy: promoApplied.settlement?.absorbedBy,
          partnerDiscountCdf: promoApplied.settlement?.partnerDiscountCdf,
          platformDiscountCdf: promoApplied.settlement?.platformDiscountCdf,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    await this.redis.publish(MOVA_EVENTS.DELIVERY_CREATED, {
      deliveryId: delivery.id,
      userId,
      type: delivery.type,
      restaurantName: 'Multi-restaurants',
      estimatedPriceCdf: delivery.estimatedPriceCdf,
    });

    const withEvents = { ...delivery, events: [{ id: '1', deliveryId: delivery.id, event: 'ORDER_PLACED', metadata: null, createdAt: new Date() }] };
    return {
      delivery: formatParcelDelivery(withEvents),
      estimate: {
        ...estimate,
        itemsSubtotalCdf,
        itemsPartnerSubtotalCdf,
        itemsMarkupCdf,
        foodMarkupPercent,
        estimatedPriceCdf: promoApplied.estimatedPriceCdf,
        discountCdf: promoApplied.discountCdf,
      },
      needsEscrow: flags.guaranteed,
      payAfterAccept: flags.guaranteed,
    };
  }

  async estimateExpress(dto: CreateParcelDeliveryDto, redeemPromo = false) {
    const parcel = await this.estimateParcel({ ...dto, promoCode: undefined });
    const express = await this.surcharges.get(SurchargeType.DELIVERY_EXPRESS);
    const beforePromo = Math.ceil(parcel.estimatedPriceCdf * express.multiplier + express.baseFeeCdf);
    const promoApplied = await applyPromoCode(this.promo, beforePromo, dto.promoCode, redeemPromo, {
      context: { serviceType: 'EXPRESS', city: parcel.pickupCity ?? parcel.city },
    });
    const estimatedPriceCdf = promoApplied.estimatedPriceCdf;
    return {
      ...parcel,
      type: 'EXPRESS',
      estimatedPriceCdf,
      priceCdf: estimatedPriceCdf,
      formatted: formatCdf(estimatedPriceCdf),
      formattedPrice: formatCdf(estimatedPriceCdf),
      discountCdf: promoApplied.discountCdf,
      promoCode: promoApplied.promoCode,
      expressSurchargeCdf: beforePromo - parcel.estimatedPriceCdf,
      etaMin: Math.max(15, Math.ceil((parcel.durationMin ?? 30) * 0.6)),
    };
  }

  async createExpress(userId: string, dto: CreateParcelDeliveryDto) {
    await this.assertNoUnpaidCompletedDelivery(userId);
    const estimate = await this.estimateExpress(dto, true);
    const weightCategory = await this.resolveWeightCategory(dto);
    const flags = this.guaranteeFlags(dto.paymentMethod);
    const delivery = await this.prisma.delivery.create({
      data: {
        userId,
        type: DeliveryType.EXPRESS,
        status: DeliveryStatus.PENDING,
        deliveryPin: generateDeliveryPin(),
        guaranteed: flags.guaranteed,
        escrowReady: flags.escrowReady,
        escrowAmountCdf: estimate.estimatedPriceCdf,
        pickupLat: dto.pickupLat,
        pickupLng: dto.pickupLng,
        pickupAddress: dto.pickupAddress.trim(),
        dropoffLat: dto.dropoffLat,
        dropoffLng: dto.dropoffLng,
        dropoffAddress: dto.dropoffAddress.trim(),
        photoUrl: dto.photoUrl,
        weightCategory,
        estimatedPriceCdf: estimate.estimatedPriceCdf,
        promoCode: estimate.promoCode,
        discountCdf: estimate.discountCdf || undefined,
        distanceKm: estimate.distanceKm,
        durationMin: estimate.durationMin,
      },
      include: { events: true },
    });
    await this.prisma.deliveryEvent.create({ data: { deliveryId: delivery.id, event: 'EXPRESS_CREATED' } });
    if (!flags.guaranteed) {
      await this.alertDeliveryOffer(delivery);
    }
    void this.touchPassengerHomeCity(userId, estimate.pickupCity);
    const formatted = formatParcelDelivery({ ...delivery, events: [{ id: '1', deliveryId: delivery.id, event: 'EXPRESS_CREATED', metadata: null, createdAt: new Date() }] });
    return { delivery: formatted, estimate, needsEscrow: flags.guaranteed };
  }

  async cancelDelivery(id: string, userId: string) {
    return this.updateStatus(id, DeliveryStatus.CANCELLED, userId);
  }

  private async enrichDeliveryPayment<T extends { paymentReady?: boolean }>(formatted: T, deliveryId: string) {
    const payment = await fetchServicePaymentStatus('DELIVERY', deliveryId);
    return {
      ...formatted,
      isPaid: payment.isPaid,
      paymentStatus: payment.paymentStatus,
      paymentMethod: payment.paymentMethod ?? null,
      cashDisputed: payment.cashDisputed === true,
      passengerClaimedPaid: payment.passengerClaimedPaid === true,
      paymentReady: Boolean(formatted.paymentReady) && !payment.isPaid,
      escrowHeld: payment.escrowHeld ?? false,
      payoutReleased: payment.payoutReleased ?? false,
    };
  }

  /** Décomposition prix passager + revenu net livreur (style Glovo/Uber). */
  private enrichPassengerPricingFields(
    delivery: {
      type: DeliveryType;
      items: unknown;
      finalPriceCdf: number | null;
      estimatedPriceCdf: number | null;
      discountCdf: number | null;
      events?: { event: string; metadata: unknown }[];
    },
    formatted: Record<string, unknown>,
  ) {
    const totalCdf = delivery.finalPriceCdf ?? delivery.estimatedPriceCdf ?? 0;
    const enriched: Record<string, unknown> = {
      ...formatted,
      passengerTotalCdf: totalCdf,
    };
    if (delivery.type === DeliveryType.FOOD) {
      const meta = parseOrderPlacedMetadata(delivery.events);
      const shares = parseFoodItemShares(delivery.items);
      const itemsGross = shares.reduce((sum, share) => sum + share.itemsGrossCdf, 0);
      const itemsSubtotalCdf = meta.itemsSubtotalCdf ?? itemsGross;
      const discountCdf = delivery.discountCdf ?? 0;
      const deliveryFeeCdf =
        meta.deliveryFeeCdf ?? Math.max(0, totalCdf + discountCdf - itemsSubtotalCdf);
      enriched.itemsSubtotalCdf = itemsSubtotalCdf;
      enriched.deliveryFeeCdf = deliveryFeeCdf;
      enriched.discountCdf = discountCdf;
    }
    return enriched;
  }

  private async enrichDeliveryForViewer(
    delivery: {
      type: DeliveryType;
      driverId: string | null;
      items: unknown;
      finalPriceCdf: number | null;
      estimatedPriceCdf: number | null;
      discountCdf: number | null;
      status?: DeliveryStatus;
      pickupCode?: string | null;
      pickupConfirmedBy?: string | null;
      events?: { event: string; metadata: unknown }[];
    },
    formatted: Record<string, unknown>,
    viewerUserId?: string,
  ) {
    let result = this.enrichPassengerPricingFields(delivery, formatted);
    if (viewerUserId && delivery.driverId === viewerUserId) {
      const driverGross = deliveryDriverGross(delivery);
      const rule = await this.commission.get(CommissionServiceType.DELIVERY);
      result = {
        ...result,
        driverGrossCdf: driverGross,
        driverNetCdf: Math.round(this.commission.splitGross(driverGross, rule.platformPercent).driverNetCdf),
        deliveryPin: null,
        // Only the courier sees it; he gives it to the partner once he holds the order.
        ...(delivery.status && partnerCanConfirmPickup({ ...delivery, status: delivery.status })
          ? { pickupCode: delivery.pickupCode, pickupConfirmedBy: delivery.pickupConfirmedBy ?? null }
          : {}),
      };
    }
    return result;
  }

  private static readonly ACTIVE_PASSENGER_STATUSES: DeliveryStatus[] = [
    DeliveryStatus.PENDING,
    DeliveryStatus.RESTAURANT_CONFIRMED,
    DeliveryStatus.READY_FOR_PICKUP,
    DeliveryStatus.PICKED_UP,
    DeliveryStatus.IN_TRANSIT,
  ];

  /** Bloque si litige cash ou paiement non-espèces encore dû — soft cash PENDING sans litige autorisé. */
  private async assertNoUnpaidCompletedDelivery(userId: string) {
    const delivered = (await this.prisma.delivery.findMany({
      where: { userId, status: DeliveryStatus.DELIVERED },
      orderBy: { deliveredAt: 'desc' },
      take: 5,
      select: { id: true },
    })) as Array<{ id: string }> | null;
    for (const row of delivered ?? []) {
      const payment = await fetchServicePaymentStatus('DELIVERY', row.id);
      if (isHardUnpaidBlock(payment)) {
        throw new MovaHttpException(MovaErrorCode.DELIVERY_UNPAID_PENDING, HttpStatus.CONFLICT);
      }
    }
  }

  /** Livraison active du passager pour reprise après fermeture de l'app. */
  async getActiveDelivery(passengerId: string) {
    const delivery = await this.prisma.delivery.findFirst({
      where: {
        userId: passengerId,
        status: { in: DeliveriesService.ACTIVE_PASSENGER_STATUSES },
      },
      orderBy: { createdAt: 'desc' },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!delivery) return { delivery: null };
    const courier = delivery.driverId ? await this.fetchCourierProfile(delivery.driverId) : null;
    const formatted = await this.enrichDeliveryPayment(
      await this.enrichDeliveryForViewer(
        delivery,
        formatParcelDelivery(delivery, courier),
        passengerId,
      ),
      delivery.id,
    );
    return { delivery: formatted };
  }

  async rejectDelivery(deliveryId: string, driverUserId: string, reason: string = 'explicit') {
    const delivery = await this.prisma.delivery.findUnique({ where: { id: deliveryId } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.driverId) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    const rejectable =
      (delivery.type !== DeliveryType.FOOD && delivery.status === DeliveryStatus.PENDING) ||
      (delivery.type === DeliveryType.FOOD && delivery.status === DeliveryStatus.READY_FOR_PICKUP);
    if (!rejectable) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    await this.prisma.deliveryEvent.create({
      data: {
        deliveryId,
        event: 'DRIVER_REJECTED',
        metadata: { driverUserId, reason: reason === 'timeout' ? 'timeout' : 'explicit' },
      },
    });
    return { success: true, deliveryId };
  }

  async getRestaurant(id: string) {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id } });
    if (!restaurant || !restaurant.isActive) throw new MovaHttpException(MovaErrorCode.RESTAURANT_NOT_FOUND, HttpStatus.NOT_FOUND);
    this.assertRestaurantCanOperate(restaurant);
    const menu = await this.publicMenuItemsMarkedUp(restaurant);
    const foodMarkupPercent = await this.foodMarkupPercent();
    return {
      ...publicShop(restaurant),
      menuItems: menu,
      menu,
      foodMarkupPercent,
    };
  }

  private publicMenuItems(shop: ShopMenu) {
    return publicCatalogItems(shop.menuItems, this.usdToCdfRate(shop));
  }

  private async publicMenuItemsMarkedUp(shop: ShopMenu) {
    const pct = await this.foodMarkupPercent();
    return applyMarkupToMenuCatalog(this.publicMenuItems(shop) as unknown[], pct);
  }

  async getDelivery(id: string, userId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.userId !== userId && delivery.driverId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const courier = delivery.driverId ? await this.fetchCourierProfile(delivery.driverId) : null;
    const partnerContact = await this.restaurantPartnerContact(delivery.restaurant);
    const formatted = await this.enrichDeliveryPayment(
      await this.enrichDeliveryForViewer(
        delivery,
        { ...formatParcelDelivery(delivery, courier), ...partnerContact },
        userId,
      ),
      id,
    );
    const gpsTrace = await this.trackingService.getTrace(TrackingReferenceType.DELIVERY, id);
    return {
      delivery: formatted,
      tracking: formatted.timeline,
      courierLocation: formatted.courierLocation,
      courier: formatted.courier,
      etaMinutes: formatted.etaMinutes,
      deliveryPin: formatted.deliveryPin,
      paymentReady: formatted.paymentReady,
      isPaid: formatted.isPaid,
      paymentStatus: formatted.paymentStatus,
      paymentMethod: formatted.paymentMethod,
      gpsTrace,
      rated: await this.prisma.deliveryRating.findUnique({
        where: { deliveryId_fromUserId: { deliveryId: id, fromUserId: userId } },
      }).then((r) => r != null),
    };
  }

  async rateDelivery(id: string, userId: string, dto: RateDeliveryDto) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id }, include: { restaurant: true } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.userId !== userId) throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    if (delivery.type !== DeliveryType.FOOD) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR);
    if (delivery.status !== DeliveryStatus.DELIVERED) throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    const existing = await this.prisma.deliveryRating.findUnique({
      where: { deliveryId_fromUserId: { deliveryId: id, fromUserId: userId } },
    });
    if (existing) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Commande déjà notée.');
    const rating = await this.prisma.deliveryRating.create({
      data: {
        deliveryId: id,
        fromUserId: userId,
        restaurantScore: dto.restaurantScore,
        courierScore: dto.courierScore,
        comment: dto.comment,
      },
    });
    if (delivery.restaurantId) {
      const agg = await this.prisma.deliveryRating.aggregate({
        where: { delivery: { restaurantId: delivery.restaurantId } },
        _avg: { restaurantScore: true },
      });
      if (agg._avg.restaurantScore) {
        await this.prisma.restaurant.update({
          where: { id: delivery.restaurantId },
          data: { rating: Math.round(agg._avg.restaurantScore * 10) / 10 },
        });
      }
    }
    if (delivery.driverId && dto.courierScore != null) {
      await fetch(serviceUrl('driver', `/internal/drivers/${delivery.driverId}/rating`), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
        body: JSON.stringify({ ratingAvg: dto.courierScore }),
      }).catch(() => undefined);
    }
    return rating;
  }

  private async fetchUserBrief(
    userId: string,
  ): Promise<{ name?: string; phone?: string; email?: string } | null> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return null;
      const user = (await res.json()) as {
        firstName?: string;
        lastName?: string;
        phone?: string;
        email?: string | null;
      };
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
      return {
        name: name || undefined,
        phone: user.phone,
        email: user.email?.trim() || undefined,
      };
    } catch {
      return null;
    }
  }

  private async restaurantPartnerContact(
    restaurant?: { name?: string | null; ownerUserId?: string | null } | null,
  ) {
    if (!restaurant?.name && !restaurant?.ownerUserId) return {};
    const owner = restaurant.ownerUserId ? await this.fetchUserBrief(restaurant.ownerUserId) : null;
    return {
      restaurantName: restaurant.name ?? undefined,
      restaurantPhone: owner?.phone ?? undefined,
      restaurantEmail: owner?.email ?? undefined,
    };
  }

  private async touchPassengerHomeCity(userId: string, city?: string | null) {
    const trimmed = city?.trim();
    if (!userId || !trimmed) return;
    try {
      await fetch(serviceUrl('auth', `/internal/users/${userId}/home-city`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': INTERNAL_API_KEY,
        },
        body: JSON.stringify({ city: trimmed }),
      });
    } catch {
      /* ignore */
    }
  }

  private async fetchCourierProfile(userId: string) {
    const profile = await this.fetchDriverProfile(userId);
    if (!profile) return null;
    const user = await this.fetchUserBrief(userId);
    return {
      userId,
      name: user?.name ?? `Livreur ${userId.slice(0, 6)}`,
      phone: user?.phone ?? '',
      rating: (profile as { ratingAvg?: number }).ratingAvg ?? 4.5,
      lat: profile.currentLat,
      lng: profile.currentLng,
    };
  }

  async getHistory(userId: string, role?: string) {
    const where = role === 'driver' ? { driverId: userId } : { userId };
    const rows = await this.prisma.delivery.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { restaurant: { select: { id: true, name: true, cuisine: true } }, events: { orderBy: { createdAt: 'asc' } } },
    });
    return {
      data: rows.map((d) => {
        const formatted = formatParcelDelivery(d);
        return {
          ...(role === 'driver' ? withoutReceiptPin(formatted) : formatted),
          restaurantName: d.restaurant?.name,
        };
      }),
    };
  }

  async getExpressHistory(userId: string) {
    const rows = await this.prisma.delivery.findMany({
      where: { userId, type: DeliveryType.EXPRESS },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    return { data: rows.map((d) => formatParcelDelivery(d)) };
  }

  async listRestaurants(
    deliveryLat?: number,
    deliveryLng?: number,
    cuisine?: string,
    maxEtaMin?: number,
    maxPriceCdf?: number,
    maxDistanceKm?: number,
    deliveryCity?: string,
    commerceType?: string,
  ) {
    const rows = await this.prisma.restaurant.findMany({
      where: {
        isActive: true,
        isAcceptingOrders: true,
        kycStatus: PartnerKycStatus.APPROVED,
        ...(cuisine?.trim() ? { cuisine: { contains: cuisine.trim(), mode: 'insensitive' } } : {}),
        ...(isCommerceType(commerceType) ? { commerceType } : {}),
      },
      orderBy: { rating: 'desc' },
      select: {
        id: true, name: true, cuisine: true, address: true, lat: true, lng: true,
        rating: true, imageUrl: true, menuItems: true, promotionLabel: true,
        commerceType: true, ownerUserId: true, usdToCdfRate: true,
      },
    });

    let eligible = rows;
    if (this.platformConfig.get().driverOps.requireDocumentsForJobs) {
      const ownerIds = [...new Set(rows.map((r) => r.ownerUserId).filter(Boolean))];
      const docs = ownerIds.length
        ? await this.prisma.partnerKycDocument.findMany({
            where: { userId: { in: ownerIds }, subject: PartnerKycSubject.RESTAURANT },
            orderBy: { createdAt: 'desc' },
            select: { userId: true, type: true, status: true },
          })
        : [];
      const byOwner = new Map<string, Array<{ type: string; uploaded: boolean; status: string }>>();
      for (const doc of docs) {
        const list = byOwner.get(doc.userId) ?? [];
        if (!list.some((x) => x.type === doc.type)) {
          list.push({ type: doc.type, uploaded: true, status: doc.status });
        }
        byOwner.set(doc.userId, list);
      }
      eligible = rows.filter((r) =>
        checklistSatisfiesJobsGate(byOwner.get(r.ownerUserId) ?? [], JOBS_GATE_RESTAURANT_KYC_TYPES),
      );
    }

    /** Rayon livraison repas autour du point de livraison (km). */
    const DELIVERY_RADIUS_KM = this.deliveryCfg().restaurantListRadiusKm;

    const cityKey = deliveryCity?.trim().toLowerCase();
    let scoped = eligible;
    if (cityKey) {
      scoped = eligible.filter((r) => resolveCityFromCoords(r.lat, r.lng).toLowerCase() === cityKey);
    } else if (deliveryLat != null && deliveryLng != null) {
      const resolvedDeliveryCity = resolveCityFromCoords(deliveryLat, deliveryLng).toLowerCase();
      scoped = eligible.filter((r) => {
        const restaurantCity = resolveCityFromCoords(r.lat, r.lng).toLowerCase();
        if (restaurantCity === resolvedDeliveryCity) return true;
        return this.pricing.haversineKm(r.lat, r.lng, deliveryLat, deliveryLng) <= DELIVERY_RADIUS_KM;
      });
    }

    const foodMarkupPercent = await this.foodMarkupPercent();
    const data = (await Promise.all(
      scoped.map(async (r) => {
        let deliveryEtaMin: number | null = null;
        let distanceKm: number | null = null;
        let minMenuPriceCdf = 0;
        const menuItems = applyMarkupToMenuCatalog(
          this.publicMenuItems(r) as unknown[],
          foodMarkupPercent,
        ) as Array<{ unitPriceCdf?: number }>;
        if (menuItems.length > 0) {
          minMenuPriceCdf = menuItems.reduce((min, item) => {
            const p = item.unitPriceCdf ?? 0;
            return min === 0 ? p : Math.min(min, p);
          }, 0);
        }
        if (deliveryLat != null && deliveryLng != null) {
          distanceKm = await this.routing.roadDistanceKm(r.lat, r.lng, deliveryLat, deliveryLng);
          const travelMin = estimateTripDurationMin(distanceKm, this.tripSpeedDelivery());
          deliveryEtaMin = Math.max(20, travelMin + 15);
        }
        return {
          ...publicShop(r),
          menuItems,
          foodMarkupPercent,
          deliveryEtaMin,
          distanceKm,
          minMenuPriceCdf,
        };
      }),
    ))
      .filter((r) => (maxEtaMin != null ? (r.deliveryEtaMin ?? 999) <= maxEtaMin : true))
      .filter((r) => (maxPriceCdf != null ? (r.minMenuPriceCdf ?? 0) <= maxPriceCdf : true))
      .filter((r) => (maxDistanceKm != null ? (r.distanceKm ?? 999) <= maxDistanceKm : true))
      .sort((a, b) => {
        if (deliveryLat == null || deliveryLng == null) return 0;
        return (a.distanceKm ?? 999) - (b.distanceKm ?? 999);
      });
    return { data };
  }

  private async fetchDriverProfile(userId: string) {
    try {
      const res = await fetch(serviceUrl('driver', `/internal/drivers/${userId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return null;
      return (await res.json()) as {
        isAvailable?: boolean;
        kycStatus?: string;
        currentLat?: number | null;
        currentLng?: number | null;
        operatingCity?: string | null;
        ratingAvg?: number;
      };
    } catch {
      return null;
    }
  }

  async getDriverOffers(driverUserId: string) {
    const profile = await offersDriverProfile(driverUserId);
    const debtStatus = await offersDriverDebtStatus(driverUserId);
    if (debtStatus.debtBlocked || debtStatus.walletBlocked || debtStatus.offersBlocked) {
      return {
        offers: [] as Record<string, unknown>[],
        documentsBlocked: false,
        debtBlocked: debtStatus.debtBlocked === true,
        walletBlocked: debtStatus.walletBlocked === true,
        openDebtCdf: debtStatus.openDebtCdf,
        debtThresholdCdf: debtStatus.debtThresholdCdf,
        walletBalanceCdf: debtStatus.walletBalanceCdf,
      };
    }
    if (!profile?.isAvailable || !driverCanReceiveJobs(profile)) {
      return { offers: [] as Record<string, unknown>[], documentsBlocked: profile?.documentsStatus?.canOperate === false };
    }
    if (!driverAcceptsDeliveries(profile)) {
      return { offers: [] as Record<string, unknown>[], documentsBlocked: false, rideOnly: true };
    }

    const hasGps = profile.currentLat != null && profile.currentLng != null;
    const operatingCity = (profile.operatingCity?.trim() || 'Kinshasa').toLowerCase();

    // Same open deliveries for every driver: read once, shared (2 s).
    const deliveries = await sharedOffersQuery('deliveries:open', () => this.prisma.delivery.findMany({
      where: {
        driverId: null,
        type: { in: [DeliveryType.PARCEL, DeliveryType.FOOD, DeliveryType.EXPRESS] },
        OR: [
          { type: { in: [DeliveryType.PARCEL, DeliveryType.EXPRESS] }, status: DeliveryStatus.PENDING },
          {
            type: DeliveryType.FOOD,
            status: DeliveryStatus.READY_FOR_PICKUP,
          },
        ],
        AND: [
          { OR: [{ guaranteed: false }, { escrowReady: true }] },
          { fundsFrozenAt: null },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: {
        restaurant: {
          select: {
            id: true,
            name: true,
            cuisine: true,
            lat: true,
            lng: true,
            address: true,
            courierMode: true,
            ownerUserId: true,
            drivers: { where: { isActive: true }, select: { driverUserId: true } },
          },
        },
        events: { where: { event: 'DRIVER_REJECTED' } },
      },
    }));

    const radiusKm = this.platformConfig.get().matching.maxRadiusKm;
    const deliveryRule = await this.commission.get(CommissionServiceType.DELIVERY);
    const driverTypes = driverApprovedVehicleTypes(profile)
      .map((t) => {
        try {
          return normalizeVehicleType(t) as VehicleTypeValue;
        } catch {
          return null;
        }
      })
      .filter((t): t is VehicleTypeValue => t != null);
    if (driverTypes.length === 0) {
      return { offers: [] as Record<string, unknown>[] };
    }
    const eligible = deliveries.filter((d) => {
      const rejected = d.events.some((e) => {
        if (e.event !== 'DRIVER_REJECTED') return false;
        const meta = e.metadata as { driverUserId?: string; reason?: string };
        if (meta?.driverUserId !== driverUserId) return false;
        if (meta.reason === 'explicit') return true;
        const ageMs = Date.now() - e.createdAt.getTime();
        return ageMs < 90_000;
      });
      if (rejected) return false;
      if (d.type === DeliveryType.FOOD && d.restaurant) {
        const fleet = (d.restaurant.drivers ?? []).some((x) => x.driverUserId === driverUserId);
        if (
          !driverEligibleForFoodOffer({
            courierMode: d.restaurant.courierMode,
            driverIsRestaurantFleet: fleet,
          })
        ) {
          return false;
        }
      }
      return true;
    });
    const ownerIds = [
      ...new Set(eligible.map((d) => d.restaurant?.ownerUserId).filter(Boolean)),
    ] as string[];
    const ownerContacts = new Map<string, { phone?: string; email?: string }>();
    await Promise.all(
      ownerIds.map(async (id) => {
        const brief = await sharedOffersQuery(`owner:${id}`, () => this.fetchUserBrief(id), OWNER_BRIEF_TTL_MS);
        if (brief) ownerContacts.set(id, { phone: brief.phone, email: brief.email });
      }),
    );
    const offers = eligible
      .map((d) => {
        const pickupLat = d.pickupLat ?? d.restaurant?.lat ?? 0;
        const pickupLng = d.pickupLng ?? d.restaurant?.lng ?? 0;
        const dropLat = d.dropoffLat ?? d.deliveryLat ?? pickupLat;
        const dropLng = d.dropoffLng ?? d.deliveryLng ?? pickupLng;
        const tripKm = tripDistanceKm(pickupLat, pickupLng, dropLat, dropLng, d.distanceKm);
        const distanceToPickupKm = hasGps
          ? tripDistanceKm(profile.currentLat!, profile.currentLng!, pickupLat, pickupLng)
          : Number.POSITIVE_INFINITY;
        const pickupCity = resolveCityFromCoords(pickupLat, pickupLng).toLowerCase();
        const formatted = withoutReceiptPin(formatParcelDelivery(d as Parameters<typeof formatParcelDelivery>[0]));
        const driverGross = deliveryDriverGross(d);
        const driverNetCdf = Math.round(
          this.commission.splitGross(driverGross, deliveryRule.platformPercent).driverNetCdf,
        );
        const ownerId = d.restaurant?.ownerUserId;
        const contact = ownerId ? ownerContacts.get(ownerId) : undefined;
        return {
          ...formatted,
          distanceKm: tripKm,
          tripDistanceKm: tripKm,
          distanceToPickupKm,
          driverNetCdf,
          pickupCity,
          offerType: 'DELIVERY',
          type: d.type,
          restaurantName: d.restaurant?.name,
          restaurantPhone: contact?.phone,
          restaurantEmail: contact?.email,
          pickupAddress: formatted.pickupAddress ?? d.restaurant?.address ?? undefined,
        };
      })
      .filter((o) => {
        if (o.type !== DeliveryType.FOOD && !driverEligibleForParcelWeight(driverTypes, o.weightCategory as string | undefined)) {
          return false;
        }
        if (o.type !== DeliveryType.FOOD && !driverFitsParcelVehicle(driverTypes, (o as { vehicleType?: string | null }).vehicleType)) {
          return false;
        }
        if (o.type === DeliveryType.FOOD) {
          return o.pickupCity === operatingCity || (hasGps && o.distanceToPickupKm <= radiusKm);
        }
        if (!hasGps) return false;
        return o.distanceToPickupKm <= radiusKm;
      })
      .sort((a, b) => a.distanceToPickupKm - b.distanceToPickupKm);

    return { offers };
  }

  private async resolveAssignSource(restaurantId: string | null, driverUserId: string) {
    if (!restaurantId) return 'PLATFORM' as const;
    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: restaurantId },
      select: { courierMode: true },
    });
    const fleet = await this.prisma.restaurantDriver.findUnique({
      where: { restaurantId_driverUserId: { restaurantId, driverUserId } },
    });
    return resolveCourierSource({
      restaurantCourierMode: restaurant?.courierMode,
      driverIsRestaurantFleet: Boolean(fleet?.isActive),
    });
  }

  async acceptDelivery(deliveryId: string, driverUserId: string, opts?: { pickupCode?: boolean }) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id: deliveryId } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    assertNotOwnRequest(delivery.userId, driverUserId);
    if (delivery.type !== DeliveryType.FOOD) {
      const eligible = await assertDriverEligibleForParcel(driverUserId, delivery.weightCategory);
      if (delivery.vehicleType && !driverFitsParcelVehicle(activeVehicleTypes(eligible), delivery.vehicleType)) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.FORBIDDEN,
          `Le client a demandé un véhicule de type ${PARCEL_VEHICLE_LABELS[delivery.vehicleType as ParcelVehicleType] ?? delivery.vehicleType}.`,
        );
      }
    } else {
      await assertDriverCanReceiveJobs(driverUserId);
    }
    const profile = await fetchDriverProfileSnapshot(driverUserId);
    if (!driverAcceptsDeliveries(profile)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.FORBIDDEN,
        'Ce compte est configuré courses uniquement (pas de livraisons).',
      );
    }
    const foodAcceptable =
      delivery.type === DeliveryType.FOOD && delivery.status === DeliveryStatus.READY_FOR_PICKUP;
    const parcelAcceptable =
      delivery.type !== DeliveryType.FOOD && delivery.status === DeliveryStatus.PENDING;
    if (!foodAcceptable && !parcelAcceptable) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    if (delivery.driverId) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Livraison déjà assignée.');
    }
    assertEscrowAllowsDispatch(delivery);
    if (delivery.type === DeliveryType.FOOD && delivery.restaurantId) {
      const restaurant = await this.prisma.restaurant.findUnique({
        where: { id: delivery.restaurantId },
        select: { courierMode: true },
      });
      const fleet = await this.prisma.restaurantDriver.findUnique({
        where: { restaurantId_driverUserId: { restaurantId: delivery.restaurantId, driverUserId } },
      });
      if (restaurant?.courierMode === 'OWN' && !fleet?.isActive) {
        throw new MovaHttpException(
          MovaErrorCode.DELIVERY_INVALID_STATUS,
          undefined,
          'Ce restaurant utilise ses propres livreurs. Offre réservée à la flotte du restaurant.',
        );
      }
    }
    const courierSource = await this.resolveAssignSource(delivery.restaurantId, driverUserId);
    // Handover code: one partner, a SENGA courier, and an app able to show it. Otherwise
    // (older driver app, partner's own courier, several partners, parcel) nothing changes.
    const pickupCode =
      opts?.pickupCode === true &&
      delivery.type === DeliveryType.FOOD &&
      Boolean(delivery.restaurantId) &&
      courierSource === 'PLATFORM'
        ? this.newPickupCode(delivery.deliveryPin)
        : null;
    // Conditional claim: concurrent accepts must not both assign (and both credit the restaurant).
    const updated = await this.prisma.delivery
      .update({
        where: { id: deliveryId, driverId: null, status: delivery.status },
        data: {
          driverId: driverUserId,
          ...(pickupCode
            ? { pickupCode, pickupAttemptCount: 0, pickupConfirmedBy: null }
            : { status: DeliveryStatus.PICKED_UP, pickedUpAt: new Date() }),
          courierSource,
        },
        include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
      })
      .catch((e: unknown) => {
        if ((e as { code?: string })?.code === 'P2025') {
          throw new MovaHttpException(
            MovaErrorCode.VALIDATION_ERROR,
            HttpStatus.CONFLICT,
            'Livraison déjà assignée.',
          );
        }
        throw e;
      });
    await this.prisma.deliveryEvent.create({
      data: { deliveryId, event: 'ASSIGNED', metadata: { driverUserId, courierSource } },
    });
    if (!pickupCode) await this.creditRestaurantAtPickup(deliveryId, delivery.type, delivery.guaranteed);
    const kind = delivery.type === DeliveryType.FOOD ? 'repas' : delivery.type === DeliveryType.EXPRESS ? 'express' : 'colis';
    await this.sendDeliveryPinToRequester(delivery.userId, delivery.deliveryPin, kind);
    this.trackingGateway.broadcastOfferTaken('delivery:taken', {
      deliveryId,
      driverId: driverUserId,
      type: delivery.type,
    });
    await publishDriverJobStop(this.redis, {
      jobKind: 'DELIVERY_OFFER',
      referenceId: deliveryId,
      reason: 'taken',
      excludeUserIds: [driverUserId],
    }).catch(() => undefined);
    await this.redis.publish(MOVA_EVENTS.SERVICE_ASSIGNED, {
      serviceType: 'DELIVERY',
      referenceId: deliveryId,
      driverId: driverUserId,
      passengerId: delivery.userId,
      summary: `Livraison ${delivery.type} acceptée`,
      pickupAddress: delivery.pickupAddress ?? undefined,
      dropoffAddress: delivery.dropoffAddress ?? delivery.deliveryAddress ?? undefined,
    });
    await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
      deliveryId,
      userId: delivery.userId,
      type: delivery.type,
      status: updated.status,
      restaurantName: updated.restaurant?.name,
      restaurantOwnerUserId: updated.restaurant?.ownerUserId ?? undefined,
      ...(pickupCode ? { courierAssigned: true } : {}),
    });
    const courier = await this.fetchCourierProfile(driverUserId);
    const formatted = await this.enrichDeliveryPayment(
      // `updated`, not `delivery`: with the courier set, the customer's receipt code is hidden from him.
      await this.enrichDeliveryForViewer(updated, formatParcelDelivery(updated, courier), driverUserId),
      deliveryId,
    );
    return { delivery: formatted, success: true };
  }

  /** Client choisit espèces : retire la garantie séquestre si pas encore encaissée. */
  async switchToCashCod(id: string, userId?: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (userId && delivery.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (delivery.escrowReady || delivery.fundsFrozenAt || delivery.payoutReleasedAt) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Le paiement séquestre est déjà en cours — les espèces ne sont plus disponibles.',
      );
    }
    if (!delivery.guaranteed) {
      return { success: true, guaranteed: false, deliveryId: id };
    }
    await this.prisma.delivery.update({
      where: { id },
      data: { guaranteed: false, escrowReady: false },
    });
    return { success: true, guaranteed: false, deliveryId: id };
  }

  async updateStatus(id: string, status: DeliveryStatus, userId: string, deliveryPin?: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.userId !== userId && delivery.driverId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    // Step already recorded (« Livré » twice, or a courier step sent again after a network cut).
    const courierStepAgain =
      delivery.driverId === userId && status === delivery.status && status === DeliveryStatus.IN_TRANSIT;
    if (courierStepAgain || (status === DeliveryStatus.DELIVERED && delivery.status === DeliveryStatus.DELIVERED)) {
      const courier = delivery.driverId ? await this.fetchCourierProfile(delivery.driverId) : null;
      const formatted = await this.enrichDeliveryPayment(
        await this.enrichDeliveryForViewer(delivery, formatParcelDelivery(delivery as never, courier), userId),
        id,
      );
      return {
        delivery: formatted,
        paymentReady: formatted.paymentReady,
        isPaid: formatted.isPaid,
        paymentStatus: formatted.paymentStatus,
        statusLabel: this.deliveryStatusLabel(delivery.type, delivery.status, {
          guaranteed: Boolean(delivery.guaranteed),
          escrowReady: Boolean(delivery.escrowReady),
        }),
        alreadyDelivered: status === DeliveryStatus.DELIVERED,
      };
    }
    const isPassenger = delivery.userId === userId;
    const isDriver = delivery.driverId === userId;
    if (isPassenger && !isDriver && status !== DeliveryStatus.CANCELLED && status !== DeliveryStatus.DELIVERED) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        HttpStatus.FORBIDDEN,
        'Seul l\'annulation ou la confirmation de réception est autorisée depuis l\'application passager.',
      );
    }
    // The courier never cancels the customer's order: on a guaranteed delivery the cancel after
    // acceptance paid him the delivery fee for nothing. He reports « injoignable » instead,
    // or SENGA reassigns the delivery.
    if (isDriver && !isPassenger && status === DeliveryStatus.CANCELLED) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        HttpStatus.FORBIDDEN,
        'Le livreur ne peut pas annuler la commande du client. Destinataire absent : « Injoignable ». Autre problème : contactez SENGA.',
      );
    }
    if (isDriver && status === DeliveryStatus.DELIVERED) {
      if (delivery.fundsFrozenAt) {
        throw new MovaHttpException(MovaErrorCode.DELIVERY_FUNDS_FROZEN);
      }
      if (receiptPinLocked(delivery.pinAttemptCount)) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.FORBIDDEN, RECEIPT_PIN_LOCKED_MESSAGE);
      }
      if (delivery.guaranteed && !assertPinMatches(delivery.deliveryPin, deliveryPin)) {
        await this.prisma.delivery.update({
          where: { id },
          data: { pinAttemptCount: { increment: 1 } },
        });
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Code PIN de livraison incorrect. Demandez le code au destinataire. Le tap « Livré » seul ne paie pas le livreur.',
        );
      }
      if (!delivery.guaranteed && !assertPinMatches(delivery.deliveryPin, deliveryPin)) {
        await this.prisma.delivery.update({
          where: { id },
          data: { pinAttemptCount: { increment: 1 } },
        });
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Code PIN de livraison incorrect. Demandez le code au destinataire.',
        );
      }
    }
    if (status === DeliveryStatus.PICKED_UP || (isDriver && status === DeliveryStatus.IN_TRANSIT)) {
      assertEscrowAllowsDispatch(delivery);
    }
    const allowed: Record<DeliveryStatus, DeliveryStatus[]> = {
      [DeliveryStatus.PENDING]: [DeliveryStatus.PICKED_UP, DeliveryStatus.CANCELLED],
      [DeliveryStatus.RESTAURANT_CONFIRMED]: [DeliveryStatus.CANCELLED],
      // The partner cannot type the code (no network…): the courier declares he has the order.
      // The partner is then credited by his late confirmation or by the customer's code.
      [DeliveryStatus.READY_FOR_PICKUP]:
        isDriver && awaitingPickupCode(delivery)
          ? [DeliveryStatus.IN_TRANSIT, DeliveryStatus.CANCELLED]
          : [DeliveryStatus.CANCELLED],
      [DeliveryStatus.PICKED_UP]: [DeliveryStatus.IN_TRANSIT, DeliveryStatus.CANCELLED],
      [DeliveryStatus.IN_TRANSIT]: [DeliveryStatus.DELIVERED],
      [DeliveryStatus.DELIVERED]: [],
      [DeliveryStatus.CANCELLED]: [],
    };
    if (!allowed[delivery.status]?.includes(status)) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    if (status === DeliveryStatus.CANCELLED) {
      const cancelEligibility = canCancelDelivery({
        status: delivery.status,
        type: delivery.type,
        guaranteed: delivery.guaranteed,
      });
      if (!cancelEligibility.canCancel) {
        throw new MovaHttpException(
          MovaErrorCode.DELIVERY_INVALID_STATUS,
          undefined,
          cancelEligibility.cancelBlockReason,
        );
      }
    }
    const updates: Record<string, unknown> = { status };
    if (status === DeliveryStatus.PICKED_UP) updates.pickedUpAt = new Date();
    const declaredByCourier = status === DeliveryStatus.IN_TRANSIT && awaitingPickupCode(delivery);
    if (declaredByCourier) {
      updates.pickedUpAt = new Date();
      updates.pickupConfirmedBy = 'COURIER';
    }
    if (status === DeliveryStatus.DELIVERED) {
      updates.deliveredAt = new Date();
      if (delivery.guaranteed) {
        updates.receiptConfirmedAt = new Date();
        updates.receiptConfirmedBy = isDriver ? 'PIN' : 'REQUESTER';
      }
    }
    if (status === DeliveryStatus.CANCELLED) updates.cancelledAt = new Date();
    // Conditional on the status read above: « Livré » and « Annuler » (or two « Livré ») at the
    // same moment must not both settle the money.
    const updated = await this.prisma.delivery
      .update({
        where: { id, status: delivery.status },
        data: updates,
        include: { events: { orderBy: { createdAt: 'asc' } }, restaurant: true },
      })
      .catch((e: unknown) => {
        if ((e as { code?: string })?.code === 'P2025') {
          throw new MovaHttpException(
            MovaErrorCode.DELIVERY_INVALID_STATUS,
            HttpStatus.CONFLICT,
            'La livraison vient de changer d’étape. Actualisez l’écran.',
          );
        }
        throw e;
      });
    await this.prisma.deliveryEvent.create({ data: { deliveryId: id, event: status, metadata: { updatedBy: userId, ...(declaredByCourier ? { pickupDeclaredBy: 'COURIER' } : {}) } } });
    if (status === DeliveryStatus.PICKED_UP) {
      await this.creditRestaurantAtPickup(id, delivery.type, delivery.guaranteed);
    }
    if (status === DeliveryStatus.CANCELLED && delivery.guaranteed) {
      await this.settleGuaranteedDelivery(
        { ...delivery, events: updated.events },
        deliveryCancelPhase(delivery),
      );
    }
    if (status === DeliveryStatus.DELIVERED && delivery.guaranteed && !delivery.payoutReleasedAt) {
      await releaseEscrowPayout('DELIVERY', id).catch(() => undefined);
      await this.prisma.delivery.update({
        where: { id },
        data: { payoutReleasedAt: new Date() },
      });
    }
    const courier = updated.driverId ? await this.fetchCourierProfile(updated.driverId) : null;
    const formatted = await this.enrichDeliveryPayment(
      await this.enrichDeliveryForViewer(updated, formatParcelDelivery(updated, courier), userId),
      id,
    );
    const statusLabel = this.deliveryStatusLabel(updated.type, status, {
      guaranteed: Boolean(updated.guaranteed),
      escrowReady: Boolean(updated.escrowReady),
    });
    await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
      deliveryId: id,
      userId: delivery.userId,
      type: delivery.type,
      status,
      restaurantName: updated.restaurant?.name,
      restaurantOwnerUserId: updated.restaurant?.ownerUserId ?? undefined,
    });
    if (status === DeliveryStatus.CANCELLED && !delivery.driverId) {
      await publishDriverJobStop(this.redis, {
        jobKind: 'DELIVERY_OFFER',
        referenceId: id,
        reason: 'cancelled',
      }).catch(() => undefined);
    }
    if (status === DeliveryStatus.READY_FOR_PICKUP && !updated.driverId) {
      await this.alertDeliveryOffer(updated);
    }
    return {
      delivery: formatted,
      paymentReady: formatted.paymentReady,
      isPaid: formatted.isPaid,
      paymentStatus: formatted.paymentStatus,
      statusLabel,
    };
  }

  private deliveryStatusLabel(type: DeliveryType, status: DeliveryStatus, opts?: { guaranteed?: boolean; escrowReady?: boolean }): string {
    if (type === DeliveryType.FOOD) {
      return foodClientStatusLabel(status, opts);
    }
    return status;
  }

  async listForAdmin(opts: {
    status?: string;
    type?: string;
    from?: string;
    to?: string;
    search?: string;
    skip?: number;
    take?: number;
  } = {}) {
    const where: Prisma.DeliveryWhereInput = {};
    if (opts.status) {
      // A courses/commissions status (ASSIGNED, IN_PROGRESS, COMPLETED) matches no delivery.
      if (!(Object.values(DeliveryStatus) as string[]).includes(opts.status)) return [];
      where.status = opts.status as DeliveryStatus;
    }
    if (opts.type && opts.type !== 'ERRAND') {
      if (!(Object.values(DeliveryType) as string[]).includes(opts.type)) return [];
      where.type = opts.type as DeliveryType;
    }
    const createdAt = dayRangeFilter(opts.from, opts.to);
    if (createdAt) where.createdAt = createdAt;
    const search = opts.search?.trim();
    if (search) {
      where.OR = [
        { pickupAddress: { contains: search, mode: 'insensitive' } },
        { dropoffAddress: { contains: search, mode: 'insensitive' } },
        { deliveryAddress: { contains: search, mode: 'insensitive' } },
        { id: { contains: search, mode: 'insensitive' } },
        { driverId: { contains: search, mode: 'insensitive' } },
        { userId: { contains: search, mode: 'insensitive' } },
        { restaurant: { name: { contains: search, mode: 'insensitive' } } },
      ];
    }
    const take = Math.min(opts.take ?? 50, 200);
    const rows = await this.prisma.delivery.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: opts.skip ?? 0,
      take,
      include: { restaurant: { select: { name: true } } },
    });
    return Promise.all(
      rows.map(async (d) => {
        const passenger = await fetchAuthUserBrief(d.userId);
        const driver = d.driverId ? await fetchAuthUserBrief(d.driverId) : null;
        return {
          id: d.id,
          type: d.type,
          status: d.status,
          pickupAddress: d.pickupAddress,
          dropoffAddress: d.dropoffAddress ?? d.deliveryAddress,
          pickupLat: d.pickupLat,
          pickupLng: d.pickupLng,
          deliveryLat: d.deliveryLat,
          deliveryLng: d.deliveryLng,
          restaurantName: d.restaurant?.name,
          weightCategory: d.weightCategory,
          priceCdf: d.estimatedPriceCdf,
          userId: d.userId,
          driverId: d.driverId,
          pickupPending: awaitingPickupCode(d),
          pickupConfirmedBy: d.pickupConfirmedBy,
          pickedUpAt: d.pickedUpAt?.toISOString() ?? null,
          passengerName: passenger?.name,
          passengerPhone: passenger?.phone,
          passengerEmail: passenger?.email,
          driverName: driver?.name,
          driverPhone: driver?.phone,
          driverEmail: driver?.email,
          createdAt: d.createdAt.toISOString(),
        };
      }),
    );
  }

  async listRestaurantsAdmin() {
    return this.prisma.restaurant.findMany({ orderBy: { name: 'asc' } });
  }

  private assertRestaurantCanOperate(restaurant: {
    isAcceptingOrders: boolean;
    kycStatus?: string | null;
    pausedUntil?: Date | null;
    openingHours?: unknown;
  }) {
    if (restaurant.kycStatus !== PartnerKycStatus.APPROVED) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        "Ce restaurant n'est pas encore validé par SENGA.",
      );
    }
    const open = isRestaurantOpenNow(restaurant);
    if (!open.open) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        open.reason ?? "Ce restaurant n'accepte pas de commandes pour le moment.",
      );
    }
  }

  /** First restaurant-portal login creates a stub profile the partner can edit. */
  async ensureRestaurantForOwner(ownerUserId: string, name?: string) {
    const existing = await this.prisma.restaurant.findFirst({
      where: { ownerUserId },
      orderBy: { createdAt: 'asc' },
    });
    if (existing) return existing;
    try {
      return await this.prisma.restaurant.create({
        data: stubRestaurantCreateData(ownerUserId, name),
      });
    } catch {
      const raced = await this.prisma.restaurant.findFirst({
        where: { ownerUserId },
        orderBy: { createdAt: 'asc' },
      });
      if (raced) return raced;
      throw new MovaHttpException(
        MovaErrorCode.RESTAURANT_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Impossible de créer le restaurant pour ce compte.',
      );
    }
  }

  async upsertRestaurant(id: string | null, data: Record<string, unknown>) {
    // Keep only real Restaurant columns: the admin proxy may add fields such as
    // `city` (CITY_ADMIN scope) that Prisma would reject with a validation error.
    const allowed = new Set<string>(Object.values(Prisma.RestaurantScalarFieldEnum));
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data ?? {})) {
      if (allowed.has(key)) payload[key] = value;
    }
    if ('commerceType' in payload) {
      if (payload.commerceType == null || payload.commerceType === '') {
        delete payload.commerceType;
      } else if (!isCommerceType(payload.commerceType)) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'commerceType invalide. Valeurs: RESTAURANT, SUPERMARKET, PHARMACY, BOUTIQUE.',
        );
      }
    }
    if ('courierMode' in payload) {
      const mode = String(payload.courierMode ?? '').toUpperCase();
      if (!['PLATFORM', 'OWN', 'HYBRID'].includes(mode)) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'courierMode invalide. Valeurs: PLATFORM, OWN, HYBRID.',
        );
      }
      payload.courierMode = mode;
    }
    if (id) return this.prisma.restaurant.update({ where: { id }, data: payload as never });
    return this.prisma.restaurant.create({ data: payload as never });
  }

  async getDeliveryAdmin(id: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    const formatted = formatParcelDelivery(delivery);
    const gpsTrace = await this.trackingService.getTrace(TrackingReferenceType.DELIVERY, id);
    return {
      id: delivery.id,
      type: delivery.type,
      status: delivery.status,
      userId: delivery.userId,
      pickupAddress: delivery.pickupAddress,
      dropoffAddress: delivery.dropoffAddress ?? delivery.deliveryAddress,
      pickupLat: delivery.pickupLat,
      pickupLng: delivery.pickupLng,
      dropoffLat: delivery.dropoffLat ?? delivery.deliveryLat,
      dropoffLng: delivery.dropoffLng ?? delivery.deliveryLng,
      restaurantName: delivery.restaurant?.name,
      pickupPending: awaitingPickupCode(delivery),
      pickupConfirmedBy: delivery.pickupConfirmedBy,
      pickedUpAt: delivery.pickedUpAt?.toISOString() ?? null,
      priceCdf: delivery.estimatedPriceCdf,
      createdAt: delivery.createdAt.toISOString(),
      events: delivery.events,
      timeline: formatted.timeline,
      gpsTrace,
    };
  }

  async adminAssignDriver(id: string, driverId: string) {
    if (!driverId?.trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Chauffeur requis.');
    }
    const delivery = await this.prisma.delivery.findUnique({ where: { id } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.type !== DeliveryType.FOOD) {
      await assertDriverEligibleForParcel(driverId.trim(), delivery.weightCategory);
    } else {
      await assertDriverCanReceiveJobs(driverId.trim());
    }
    if (delivery.status === DeliveryStatus.DELIVERED || delivery.status === DeliveryStatus.CANCELLED) {
      throw new MovaHttpException(MovaErrorCode.DELIVERY_INVALID_STATUS);
    }
    assertEscrowAllowsDispatch(delivery);
    const nextStatus =
      delivery.type === DeliveryType.FOOD && delivery.status === DeliveryStatus.READY_FOR_PICKUP
        ? DeliveryStatus.PICKED_UP
        : delivery.type !== DeliveryType.FOOD && delivery.status === DeliveryStatus.PENDING
          ? DeliveryStatus.PICKED_UP
          : delivery.status;
    const updated = await this.prisma.delivery.update({
      where: { id },
      data: {
        driverId: driverId.trim(),
        status: nextStatus,
        ...(nextStatus === DeliveryStatus.PICKED_UP ? { pickedUpAt: new Date() } : {}),
        // The first courier's code dies with his mission.
        ...(awaitingPickupCode(delivery) ? { pickupCode: null } : {}),
      },
      include: { restaurant: true, events: { orderBy: { createdAt: 'asc' } } },
    });
    await this.prisma.deliveryEvent.create({
      data: { deliveryId: id, event: 'ASSIGNED', metadata: { driverUserId: driverId.trim(), by: 'admin' } },
    });
    if (awaitingPickupCode(delivery)) {
      await this.creditRestaurantAtPickup(id, delivery.type, delivery.guaranteed);
    }
    const courier = await this.fetchCourierProfile(driverId.trim());
    const formatted = formatParcelDelivery(updated, courier);
    await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
      deliveryId: id,
      userId: delivery.userId,
      type: delivery.type,
      status: updated.status,
      restaurantName: updated.restaurant?.name,
      restaurantOwnerUserId: updated.restaurant?.ownerUserId ?? undefined,
    });
    await this.redis.publish(MOVA_EVENTS.SERVICE_ASSIGNED, {
      serviceType: 'DELIVERY',
      referenceId: id,
      driverId: driverId.trim(),
      passengerId: delivery.userId,
      summary: `Livraison ${delivery.type} assignée`,
      pickupAddress: delivery.pickupAddress ?? undefined,
      dropoffAddress: delivery.dropoffAddress ?? undefined,
    });
    return { delivery: formatted, driverId: updated.driverId, status: updated.status };
  }

  async updateStatusAdmin(id: string, status: DeliveryStatus, adminUserId?: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id },
      include: { events: { orderBy: { createdAt: 'asc' } }, restaurant: true },
    });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);

    const updates: Record<string, unknown> = { status };
    if (status === DeliveryStatus.PICKED_UP) updates.pickedUpAt = new Date();
    const handoverByAdmin =
      (status === DeliveryStatus.PICKED_UP || status === DeliveryStatus.IN_TRANSIT) && awaitingPickupCode(delivery);
    if (handoverByAdmin) {
      updates.pickedUpAt = new Date();
      updates.pickupConfirmedBy = 'ADMIN';
    }
    if (status === DeliveryStatus.DELIVERED) updates.deliveredAt = new Date();
    if (status === DeliveryStatus.CANCELLED) updates.cancelledAt = new Date();

    const updated = await this.prisma.delivery.update({
      where: { id },
      data: updates,
      include: { events: { orderBy: { createdAt: 'asc' } }, restaurant: true },
    });
    await this.prisma.deliveryEvent.create({
      data: { deliveryId: id, event: status, metadata: { updatedBy: 'admin', ...(adminUserId ? { adminUserId } : {}) } },
    });
    if (handoverByAdmin) await this.creditRestaurantAtPickup(id, delivery.type, delivery.guaranteed);
    const courier = updated.driverId ? await this.fetchCourierProfile(updated.driverId) : null;
    const formatted = await this.enrichDeliveryPayment(formatParcelDelivery(updated, courier), id);
    const statusLabel = this.deliveryStatusLabel(updated.type, status, {
      guaranteed: Boolean(updated.guaranteed),
      escrowReady: Boolean(updated.escrowReady),
    });
    await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
      deliveryId: id,
      userId: delivery.userId,
      type: delivery.type,
      status,
      restaurantName: updated.restaurant?.name,
      restaurantOwnerUserId: updated.restaurant?.ownerUserId ?? undefined,
    });
    if (status === DeliveryStatus.READY_FOR_PICKUP && !updated.driverId && updated.escrowReady) {
      await this.alertDeliveryOffer(updated);
    }
    if (status === DeliveryStatus.CANCELLED && delivery.guaranteed) {
      await this.settleGuaranteedDelivery(delivery, deliveryCancelPhase(delivery));
    }
    if (status === DeliveryStatus.DELIVERED && delivery.guaranteed && !delivery.payoutReleasedAt) {
      await freezeEscrow('DELIVERY', id, 'Statut DELIVERED forcé par ops — pas de versement automatique sans PIN.').catch(
        () => undefined,
      );
      await this.prisma.delivery.update({ where: { id }, data: { fundsFrozenAt: new Date() } });
    }
    return {
      delivery: formatted,
      paymentReady: formatted.paymentReady,
      isPaid: formatted.isPaid,
      paymentStatus: formatted.paymentStatus,
      statusLabel,
    };
  }

  async dispatchDeliveryOffer(deliveryId: string, opts?: { notifyAllDrivers?: boolean }) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { restaurant: true },
    });
    if (!delivery || delivery.driverId) return;
    if (delivery.guaranteed && !delivery.escrowReady) return;
    await this.alertDeliveryOffer(delivery, opts);
  }

  async onEscrowCollected(deliveryId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { restaurant: true },
    });
    if (!delivery || delivery.status === DeliveryStatus.CANCELLED) return { dispatched: false };
    if (!delivery.guaranteed) return { dispatched: false };
    const updated = await this.prisma.delivery.update({
      where: { id: deliveryId },
      data: { escrowReady: true },
      include: { restaurant: true },
    });
    if (updated.type === DeliveryType.FOOD) {
      // Restaurant was already notified at create; payment unlocks prep (order-payment WS + status poll).
      await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
        deliveryId: updated.id,
        userId: updated.userId,
        type: updated.type,
        status: updated.status,
        restaurantName: updated.restaurant?.name,
        restaurantOwnerUserId: updated.restaurant?.ownerUserId ?? undefined,
      });
    } else if (!updated.driverId) {
      await this.alertDeliveryOffer(updated);
    }
    return { dispatched: true, deliveryId };
  }

  async confirmReceipt(id: string, userId: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id } });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (delivery.status === DeliveryStatus.DELIVERED) {
      return this.updateStatus(id, DeliveryStatus.DELIVERED, userId);
    }
    if (delivery.status !== DeliveryStatus.IN_TRANSIT && delivery.status !== DeliveryStatus.PICKED_UP) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        undefined,
        'La confirmation de réception n\'est possible qu\'une fois le colis en livraison.',
      );
    }
    if (delivery.status === DeliveryStatus.PICKED_UP) {
      await this.prisma.delivery.update({
        where: { id },
        data: { status: DeliveryStatus.IN_TRANSIT },
      });
    }
    return this.updateStatus(id, DeliveryStatus.DELIVERED, userId, delivery.deliveryPin ?? undefined);
  }

  async markUnreachable(id: string, driverUserId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id },
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!delivery) throw new MovaHttpException(MovaErrorCode.DELIVERY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (delivery.driverId !== driverUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    // Only once on the way, and at the drop-off: it used to be possible right after accepting,
    // from anywhere — 3 taps over 30 min paid the delivery fee without moving.
    if (delivery.status !== DeliveryStatus.IN_TRANSIT) {
      throw new MovaHttpException(
        MovaErrorCode.DELIVERY_INVALID_STATUS,
        undefined,
        'Démarrez la livraison (« En route ») et allez à l’adresse avant de signaler le destinataire injoignable.',
      );
    }
    const dropLat = delivery.dropoffLat ?? delivery.deliveryLat;
    const dropLng = delivery.dropoffLng ?? delivery.deliveryLng;
    if (dropLat != null && dropLng != null) {
      const profile = await fetchDriverProfileSnapshot(driverUserId);
      const lat = profile?.currentLat;
      const lng = profile?.currentLng;
      if (lat == null || lng == null) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Activez votre position : il faut être à l’adresse de livraison pour signaler le destinataire injoignable.',
        );
      }
      if (tripDistanceKm(lat, lng, dropLat, dropLng) > UNREACHABLE_MAX_DISTANCE_KM) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Vous êtes loin de l’adresse de livraison. Rendez-vous sur place avant de signaler le destinataire injoignable.',
        );
      }
    }
    const firstEvent = delivery.events.find((e) => e.event === 'UNREACHABLE');
    const updated = await this.prisma.delivery.update({
      where: { id },
      data: { unreachableAttempts: { increment: 1 } },
    });
    await this.prisma.deliveryEvent.create({
      data: { deliveryId: id, event: 'UNREACHABLE', metadata: { driverUserId } },
    });
    // The customer is told at each attempt, so he can answer before the parcel goes back.
    if (updated.unreachableAttempts < UNREACHABLE_ATTEMPTS_BEFORE_RETURN) {
      const requester = await fetchAuthUserBrief(delivery.userId).catch(() => null);
      await sendPlatformSms(
        requester?.phone,
        'SENGA : votre livreur est à l’adresse et n’arrive pas à vous joindre. Répondez-lui ou ouvrez l’application, sinon le colis repartira.',
        'delivery_unreachable',
      ).catch(() => undefined);
    }
    const firstAt = firstEvent?.createdAt ?? new Date();
    if (
      shouldReturnToSender({
        unreachableAttempts: updated.unreachableAttempts,
        firstUnreachableAt: firstAt,
      })
    ) {
      await this.settleGuaranteedDelivery({ ...delivery, ...updated, events: delivery.events }, 'RETURN_TO_SENDER');
      await cancelPendingCashService(
        'DELIVERY',
        id,
        'Destinataire injoignable — retour expéditeur. Encaissement espèces annulé.',
      ).catch(() => undefined);
      await this.prisma.delivery.update({
        where: { id },
        data: { status: DeliveryStatus.CANCELLED, cancelledAt: new Date(), payoutReleasedAt: new Date() },
      });
      await this.prisma.deliveryEvent.create({
        data: { deliveryId: id, event: 'RETURN_TO_SENDER', metadata: { driverUserId } },
      });
      return { returnedToSender: true, unreachableAttempts: updated.unreachableAttempts };
    }
    return { returnedToSender: false, unreachableAttempts: updated.unreachableAttempts };
  }

  async freezeOverduePins() {
    const candidates = await this.prisma.delivery.findMany({
      where: {
        guaranteed: true,
        payoutReleasedAt: null,
        fundsFrozenAt: null,
        OR: [
          { status: { in: [DeliveryStatus.IN_TRANSIT, DeliveryStatus.PICKED_UP] } },
          // Accepted, but the partner never confirmed the handover.
          { status: DeliveryStatus.READY_FOR_PICKUP, driverId: { not: null }, pickupCode: { not: null } },
        ],
      },
      take: 50,
    });
    let frozen = 0;
    for (const d of candidates) {
      const since = d.pickedUpAt ?? d.updatedAt;
      if (
        !isPinTimeoutDue({
          type: d.type,
          status: 'IN_TRANSIT',
          inTransitSince: since,
        })
      ) {
        continue;
      }
      await freezeEscrow('DELIVERY', d.id, 'Délai PIN dépassé — fonds gelés, pas de versement automatique.').catch(
        () => undefined,
      );
      await this.prisma.delivery.update({ where: { id: d.id }, data: { fundsFrozenAt: new Date() } });
      await this.prisma.deliveryEvent.create({
        data: { deliveryId: d.id, event: 'PIN_TIMEOUT_FROZEN', metadata: { type: d.type } },
      });
      frozen += 1;
    }
    return frozen;
  }

  /**
   * Auto-cancel stale food orders:
   * - PENDING unpaid > 30 min (restaurant never accepted)
   * - RESTAURANT_CONFIRMED unpaid > 15 min (client never paid after accept)
   * No charge when escrow was never collected.
   */
  async cancelStaleFoodOrders() {
    const candidates = await this.prisma.delivery.findMany({
      where: {
        type: DeliveryType.FOOD,
        guaranteed: true,
        escrowReady: false,
        status: { in: [DeliveryStatus.PENDING, DeliveryStatus.RESTAURANT_CONFIRMED] },
      },
      include: {
        restaurant: true,
        events: { where: { event: 'RESTAURANT_CONFIRMED' }, orderBy: { createdAt: 'desc' }, take: 1 },
      },
      take: 80,
    });
    let cancelled = 0;
    for (const d of candidates) {
      let reason: string | null = null;
      if (d.status === DeliveryStatus.PENDING && isFoodAcceptTimeoutDue({ createdAt: d.createdAt })) {
        reason =
          'Délai dépassé : le restaurant n\'a pas accepté la commande sous 30 minutes. Aucun paiement n\'a été prélevé.';
      } else if (d.status === DeliveryStatus.RESTAURANT_CONFIRMED) {
        const acceptedAt = d.events[0]?.createdAt ?? d.updatedAt;
        if (isFoodPaymentTimeoutDue({ acceptedAt })) {
          reason =
            'Délai dépassé : paiement non effectué sous 15 minutes après acceptation du restaurant. Commande annulée sans frais.';
        }
      }
      if (!reason) continue;

      const updated = await this.prisma.delivery.update({
        where: { id: d.id },
        data: { status: DeliveryStatus.CANCELLED, cancelledAt: new Date() },
        include: { restaurant: true },
      });
      await this.prisma.deliveryEvent.create({
        data: {
          deliveryId: d.id,
          event: 'CANCELLED',
          metadata: { reason, auto: true } as Prisma.InputJsonValue,
        },
      });
      await this.redis.publish(MOVA_EVENTS.DELIVERY_STATUS_UPDATED, {
        deliveryId: updated.id,
        userId: updated.userId,
        type: updated.type,
        status: DeliveryStatus.CANCELLED,
        restaurantName: updated.restaurant?.name,
        restaurantOwnerUserId: updated.restaurant?.ownerUserId ?? undefined,
      });
      cancelled += 1;
    }
    return cancelled;
  }

  async deleteRestaurant(id: string) {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id } });
    if (!restaurant) throw new MovaHttpException(MovaErrorCode.RESTAURANT_NOT_FOUND, HttpStatus.NOT_FOUND);

    const activeOrders = await this.prisma.delivery.count({
      where: {
        restaurantId: id,
        status: {
          notIn: [DeliveryStatus.DELIVERED, DeliveryStatus.CANCELLED],
        },
      },
    });
    if (activeOrders > 0) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.CONFLICT,
        `Impossible de supprimer « ${restaurant.name} » : ${activeOrders} commande(s) encore en cours. Terminez ou annulez-les d'abord.`,
      );
    }

    // Preserve delivery history without blocking hard delete (FK has no onDelete).
    await this.prisma.delivery.updateMany({
      where: { restaurantId: id },
      data: { restaurantId: null },
    });

    await this.prisma.restaurant.delete({ where: { id } });
    return { id, deleted: true, name: restaurant.name };
  }

  async adminCancelDelivery(id: string, reason?: string) {
    return this.updateStatusAdmin(id, DeliveryStatus.CANCELLED);
  }
}
