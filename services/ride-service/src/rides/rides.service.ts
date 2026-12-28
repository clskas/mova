import { ESTIMATE_PENDING_KEY } from './growth-automations.service';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { CommissionServiceType, CarpoolStatus, DeliveryStatus, DeliveryType, ErrandOrderStatus, MovingRequestStatus, RentalInquiryStatus, RideSharePassengerStatus, RideStatus, RoundTripLeg, ScheduledRideStatus, TrackingReferenceType, VehicleType } from '@prisma/client';
import {
  dayRangeFilter,
  formatCdf,
  fromMobileRideStatus,
  canCancelRide,
  DRC_SERVICE_AREAS,
  INTERNAL_API_KEY,
  MOVA_EVENTS,
  type PaymentReminderPayload,
  MovaErrorCode,
  MovaHttpException,
  RideCreatedPayload,
  MARKET_RDC,
  estimateTripDurationMin,
  resolveCityFromCoords,
  serviceUrl,
  rideTypesDriverCanServe,
  toMobileRideStatus,
  toMobileVehicleType,
  toRideSummary,
  RideStatusSmsPayload,
  DriverJobAlertPayload,
  isFamilialeEnabled,
  isTricycleEnabled,
  isPassengerCountEnabled,
  normalizeRidePassengerCount,
  vehiclePhotoList,
  fetchActivePlan,
  filterDriversForCustomer,
  fetchDemoAccountIds,
  clampProposedFare,
  favoriteDriversFirst,
  findGeographicServiceAreaByCoords,
  rideFitsDriverDestination,
  normalizePhoneRdc,
  APP_REVIEW_DEMO_DRIVER_PHONE,
  validatePhoneRdc,
} from '@mova/shared';
import { RedisService } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { collectCancelFee } from '../common/cancel-fee.util';
import { passengerRatingSummaries, passengerRatingSummary } from '../ratings/passenger-rating.util';
import { parseOrderPlacedMetadata, computeFoodSettlementPools, applyOwnCourierRouting, computeFoodShares } from '../deliveries/food-delivery-settlement.util';
import { deliveryDriverGross } from '../deliveries/delivery-driver-gross.util';
import { computeRentalPartnerDisplay } from '../billing/partner-display.util';
import { PricingService } from './pricing.service';
import { DemandSurgeService } from './demand-surge.service';
import { CommissionService } from './commission.service';
import { MatchingService } from '../matching/matching.service';
import { computeDriverEta } from '../matching/eta.util';
import { TrackingGateway } from '../websocket/tracking.gateway';
import { TrackingService } from '../tracking/tracking.service';
import { assertServiceAreaPair, assertServiceAreaCoords } from '../common/address.util';
import { tripDistanceKm } from '../common/geo.util';
import { passengerFinishState } from './passenger-finish.util';
import { RoutingService } from '../geo/routing.service';
import { assertDriverCanReceiveJobs, assertDriverEligibleForRide, assertNotOwnRequest, driverAcceptsRides, driverFitsRideGroup, driverApprovedVehicleTypes, driverCanReceiveJobs, fetchDriverProfileSnapshot, filterDriversAcceptingRides } from '../common/driver-eligibility.util';
import { fetchDriverDebtStatus, filterDriversNotDebtBlocked } from '../common/driver-debt.util';
import { fetchUserGenders, fetchAuthUserBrief } from '../common/internal-lookup.util';
import { TripShareService } from '../share/trip-share.service';
import { publishDriverJobAlert, publishDriverJobStop } from '../common/driver-job-alert.util';
import {
  fetchRidePaymentStatus,
  fetchRidePaymentStatuses,
  fetchServicePaymentStatus,
  fetchServicePaymentStatuses,
  isHardUnpaidBlock,
  type RidePaymentStatus,
} from '../common/payment-status.util';
import { applyPromoCode } from '../common/promo-apply.util';
import { cancelPendingCashRide } from '../common/escrow.util';
import { errandDriverNetCdf, rideDriverGrossCdf, rideShareBookingDriverGrossCdf } from '../common/ride-driver-gross.util';
import { PromoService } from './surcharge.service';
import { PlatformConfigService } from '../platform/platform-config.service';
import { RidePoolService } from './ride-pool.service';
import { ClientAppsConfigService } from '../platform/client-apps-config.service';
import { offersDriverDebtStatus, offersDriverProfile } from '../common/offers-lookup-cache';
import { sharedOffersQuery } from '../common/shared-offers-cache';

const ACTIVE_STATUSES: RideStatus[] = [
  RideStatus.REQUESTED,
  RideStatus.SEARCHING,
  RideStatus.ACCEPTED,
  RideStatus.DRIVER_ARRIVED,
  RideStatus.IN_PROGRESS,
];

/** A search with no driver stops after this long (ride cancelled for free, passenger told). */
export const RIDE_SEARCH_MAX_MINUTES = 15;
export const RIDE_SEARCH_EXPIRED_REASON = 'Aucun chauffeur trouvé — recherche arrêtée automatiquement.';

const ALLOWED_TRANSITIONS: Record<RideStatus, RideStatus[]> = {
  [RideStatus.REQUESTED]: [RideStatus.SEARCHING, RideStatus.CANCELLED],
  [RideStatus.SEARCHING]: [RideStatus.ACCEPTED, RideStatus.CANCELLED],
  [RideStatus.ACCEPTED]: [RideStatus.DRIVER_ARRIVED, RideStatus.CANCELLED],
  [RideStatus.DRIVER_ARRIVED]: [RideStatus.IN_PROGRESS, RideStatus.CANCELLED],
  [RideStatus.IN_PROGRESS]: [RideStatus.COMPLETED, RideStatus.CANCELLED],
  [RideStatus.COMPLETED]: [],
  [RideStatus.CANCELLED]: [],
};

@Injectable()
export class RidesService {
  constructor(
    private prisma: PrismaService,
    private pricing: PricingService,
    private matching: MatchingService,
    private redis: RedisService,
    private trackingGateway: TrackingGateway,
    private trackingService: TrackingService,
    private commission: CommissionService,
    private tripShare: TripShareService,
    private promo: PromoService,
    private routing: RoutingService,
    private platformConfig: PlatformConfigService,
    private ridePool: RidePoolService,
    private clientApps?: ClientAppsConfigService,
    private demandSurge?: DemandSurgeService,
  ) {}

  /** « Nombre de passagers » is live only while the admin switch is on. */
  private passengerCountEnabled(): boolean {
    const cfg = this.clientApps?.get();
    return cfg ? isPassengerCountEnabled(cfg) : false;
  }

  /** Gamme Tricycle: bookable only while its admin switch is on (drivers can register anyway). */
  private tricycleEnabled(): boolean {
    const cfg = this.clientApps?.get();
    return cfg ? isTricycleEnabled(cfg) : false;
  }

  /** Gamme Familiale: bookable only while its admin switch is on (drivers can register anyway). */
  private familialeEnabled(): boolean {
    const cfg = this.clientApps?.get();
    return cfg ? isFamilialeEnabled(cfg) : false;
  }

  /** Group size used for dispatch: 1 when the feature is off (the switch also covers rides in flight). */
  private dispatchGroupSize(ride: { passengerCount?: number | null }): number {
    if (!this.passengerCountEnabled()) return 1;
    return Math.max(1, ride.passengerCount ?? 1);
  }

  private emitStatusChange(rideId: string, status: RideStatus) {
    this.trackingGateway.broadcastRideStatus(rideId, toMobileRideStatus(status));
  }

  async estimate(
    pickupLat: number,
    pickupLng: number,
    dropoffLat: number,
    dropoffLng: number,
    vehicleType: VehicleType,
    promoCode?: string,
    redeemPromo = false,
    roundTrip = false,
    passengerId?: string,
  ) {
    const { pickupArea, isInterCity } = assertServiceAreaPair(pickupLat, pickupLng, dropoffLat, dropoffLng);
    const route = await this.routing.resolveRoadDistance(pickupLat, pickupLng, dropoffLat, dropoffLng);
    let distanceKm = route.distanceKm;
    let etaMinutes =
      route.durationMin ?? estimateTripDurationMin(distanceKm, this.platformConfig.get().trip.averageSpeedKmh.ride);
    const fare = await this.pricing.estimateFare(vehicleType, distanceKm, etaMinutes, pickupArea.name);
    let base = this.pricing.withInterCitySurcharge(fare, isInterCity, distanceKm);
    // Demand surge (many waiting passengers, few free drivers), capped with peak / night.
    const surge = (await this.demandSurge?.multiplier(pickupLat, pickupLng, vehicleType)) ?? { level: 0, multiplier: 1 };
    const timeMultiplier = Math.max(1, Number(base.surchargeMultiplier) || 1);
    const demandMultiplier =
      surge.multiplier > 1
        ? Math.max(1, Math.min(surge.multiplier, this.platformConfig.get().pricing.maxTotalMultiplier / timeMultiplier))
        : 1;
    if (demandMultiplier > 1) {
      const surged = Math.ceil(base.totalCdf * demandMultiplier);
      base = {
        ...base,
        surchargeCdf: base.surchargeCdf + (surged - base.totalCdf),
        totalCdf: surged,
        estimatedFareCdf: surged,
        estimatedPriceCdf: surged,
        totalFormatted: formatCdf(surged),
        formatted: formatCdf(surged),
      };
    }
    const surchargeLabel = this.surchargeLabel(timeMultiplier, demandMultiplier);
    // Aller-retour immédiat : tarif ≈ 2× A→B (même distance/temps × 2), avant promo.
    if (roundTrip) {
      distanceKm = Math.round(distanceKm * 2 * 100) / 100;
      etaMinutes = Math.round(etaMinutes * 2);
      const doubled = Math.round(base.totalCdf * 2);
      base = {
        ...base,
        distanceKm,
        etaMinutes,
        totalCdf: doubled,
        estimatedFareCdf: doubled,
        estimatedPriceCdf: doubled,
        totalFormatted: formatCdf(doubled),
      };
    }
    const promoApplied = await applyPromoCode(this.promo, base.totalCdf, promoCode, redeemPromo, {
      context: { serviceType: 'RIDE', city: pickupArea.name },
    });
    // Abandoned booking reminder (Automatisations): remember the price this passenger looked at.
    if (passengerId && !redeemPromo && this.platformConfig.get().automations.abandonedBooking.enabled) {
      void this.redis.client?.zadd(ESTIMATE_PENDING_KEY, Date.now(), passengerId).catch(() => undefined);
    }
    // SENGA Plus (Admin → Automatisations): the passenger's plan discount, paid by SENGA like a promo.
    if (passengerId && this.platformConfig.get().automations.subscriptions.enabled) {
      const plan = await fetchActivePlan(passengerId, 'PASSENGER');
      const pct = Math.min(50, Math.max(0, Number(plan?.feeReductionPercent) || 0));
      if (pct > 0) {
        const off = Math.floor((promoApplied.estimatedPriceCdf * pct) / 100);
        promoApplied.estimatedPriceCdf -= off;
        promoApplied.discountCdf = (promoApplied.discountCdf ?? 0) + off;
      }
    }
    return {
      ...base,
      estimatedFareCdf: promoApplied.estimatedPriceCdf,
      totalCdf: promoApplied.estimatedPriceCdf,
      estimatedPriceCdf: promoApplied.estimatedPriceCdf,
      formatted: formatCdf(promoApplied.estimatedPriceCdf),
      discountCdf: promoApplied.discountCdf,
      promoCode: promoApplied.promoCode,
      isInterCity,
      pickupCity: pickupArea.name,
      distanceSource: route.source,
      roundTrip,
      oneWayFareCdf: roundTrip ? Math.round(promoApplied.estimatedPriceCdf / 2) : promoApplied.estimatedPriceCdf,
      demandMultiplier,
      demandLevel: demandMultiplier > 1 ? surge.level : 0,
      // Read by the apps (older ones show `peakHourLabel` when there is no peak hour).
      surchargeLabel,
      ...(surchargeLabel ? { peakHourLabel: surchargeLabel } : {}),
    };
  }

  private surchargeLabel(timeMultiplier: number, demandMultiplier: number): string | null {
    const pct = (m: number) => Math.round((m - 1) * 100);
    const parts: string[] = [];
    if (timeMultiplier > 1) parts.push(`Heure de pointe / nuit (+${pct(timeMultiplier)} %)`);
    if (demandMultiplier > 1) parts.push(`Forte demande (+${pct(demandMultiplier)} %)`);
    return parts.length ? parts.join(' · ') : null;
  }

  /**
   * Drivers currently on an active ride, delivery, or errand (for admin dutyStatus).
   */
  /** Rides and deliveries not finished yet, as passenger/customer or as driver. */
  /** `pending`: bookings and orders of the other services, only read by a deletion from the Compte AfriSoft. */
  async userActiveJobs(userId: string): Promise<{ active: boolean; rides: number; deliveries: number; pending: number }> {
    const openRide = [RideStatus.REQUESTED, RideStatus.SEARCHING, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS];
    const openDelivery = [
      DeliveryStatus.PENDING,
      DeliveryStatus.RESTAURANT_CONFIRMED,
      DeliveryStatus.READY_FOR_PICKUP,
      DeliveryStatus.PICKED_UP,
      DeliveryStatus.IN_TRANSIT,
    ];
    const [rides, deliveries] = await Promise.all([
      this.prisma.ride.count({
        where: { status: { in: openRide }, OR: [{ passengerId: userId }, { driverId: userId }] },
      }),
      this.prisma.delivery.count({
        where: { status: { in: openDelivery }, OR: [{ userId }, { driverId: userId }] },
      }),
    ]);
    const mine = { OR: [{ userId }, { driverId: userId }] };
    const pending = await Promise.all([
      this.prisma.scheduledRide.count({
        where: {
          OR: [{ passengerId: userId }, { driverId: userId }],
          status: { in: [ScheduledRideStatus.SCHEDULED, ScheduledRideStatus.CONFIRMED, ScheduledRideStatus.IN_PROGRESS] },
          scheduledAt: { gt: new Date(Date.now() - 24 * 3600_000) },
        },
      }),
      this.prisma.errandOrder.count({
        where: { ...mine, status: { notIn: [ErrandOrderStatus.COMPLETED, ErrandOrderStatus.CANCELLED] } },
      }),
      this.prisma.movingRequest.count({
        where: { ...mine, status: { notIn: [MovingRequestStatus.COMPLETED, MovingRequestStatus.CANCELLED] } },
      }),
      this.prisma.rentalInquiry.count({
        where: { ...mine, status: { notIn: [RentalInquiryStatus.RETURNED, RentalInquiryStatus.PAID, RentalInquiryStatus.CLOSED] } },
      }),
      this.prisma.electricityOrder.count({ where: { userId, status: { in: ['PAID', 'IN_PROGRESS', 'REFUND_PENDING'] } } }),
      this.prisma.carpoolTrip.count({
        where: {
          OR: [{ driverId: userId }, { passengers: { some: { userId } } }],
          status: { in: [CarpoolStatus.OPEN, CarpoolStatus.MATCHED, CarpoolStatus.IN_PROGRESS] },
          departureAt: { gt: new Date(Date.now() - 24 * 3600_000) },
        },
      }),
    ]);
    return { active: rides + deliveries > 0, rides, deliveries, pending: pending.reduce((a, b) => a + b, 0) };
  }

  async listOnDutyDriverIds(): Promise<{ driverIds: string[] }> {
    const [rides, deliveries, errands] = await Promise.all([
      this.prisma.ride.findMany({
        where: {
          driverId: { not: null },
          status: { in: [RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS] },
        },
        select: { driverId: true },
      }),
      this.prisma.delivery.findMany({
        where: {
          driverId: { not: null },
          status: {
            in: [
              DeliveryStatus.PICKED_UP,
              DeliveryStatus.IN_TRANSIT,
              DeliveryStatus.READY_FOR_PICKUP,
              DeliveryStatus.RESTAURANT_CONFIRMED,
            ],
          },
        },
        select: { driverId: true },
      }),
      this.prisma.errandOrder.findMany({
        where: {
          driverId: { not: null },
          status: { in: [ErrandOrderStatus.ASSIGNED, ErrandOrderStatus.IN_PROGRESS] },
        },
        select: { driverId: true },
      }),
    ]);
    const ids = new Set<string>();
    for (const r of rides) if (r.driverId) ids.add(r.driverId);
    for (const d of deliveries) if (d.driverId) ids.add(d.driverId);
    for (const e of errands) if (e.driverId) ids.add(e.driverId);
    return { driverIds: [...ids] };
  }

  /** Pins carte passager — lat/lng + type uniquement (pas d'identité chauffeur). */
  async listNearbyVehicles(lat: number, lng: number, vehicleType: VehicleType, passengerCount?: number) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST);
    }
    const minSeats = this.dispatchGroupSize({
      passengerCount: normalizeRidePassengerCount(vehicleType, passengerCount),
    });
    const drivers = await this.matching.findDrivers(lat, lng, vehicleType, 0, { minSeats });
    const mobileType = toMobileVehicleType(vehicleType);
    return {
      vehicleType: mobileType,
      count: drivers.length,
      vehicles: drivers.slice(0, 24).map((d) => ({
        lat: d.lat,
        lng: d.lng,
        vehicleType: mobileType,
        distanceKm: Math.round(d.distanceKm * 100) / 100,
      })),
    };
  }

  async createRide(
    passengerId: string,
    data: {
      pickupLat: number;
      pickupLng: number;
      dropoffLat: number;
      dropoffLng: number;
      vehicleType: VehicleType;
      pickupAddress?: string;
      dropoffAddress?: string;
      promoCode?: string;
      roundTrip?: boolean;
      passengerCount?: number;
      proposedFareCdf?: number;
      womenDriverOnly?: boolean;
      riderName?: string;
      riderPhone?: string;
      insurance?: boolean;
      bookedVia?: 'APP' | 'USSD' | 'WHATSAPP';
    },
  ) {
    const active = await this.prisma.ride.findFirst({
      where: { passengerId, status: { in: ACTIVE_STATUSES } },
    });
    if (active) throw new MovaHttpException(MovaErrorCode.RIDE_ALREADY_ACTIVE);

    if (data.vehicleType === VehicleType.TRICYCLE && !this.tricycleEnabled()) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        "La gamme Tricycle n'est pas encore disponible. Choisissez Moto-taxi ou Standard.",
      );
    }
    if (data.vehicleType === VehicleType.FAMILIALE && !this.familialeEnabled()) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        "La gamme Familiale n'est pas encore disponible. Choisissez Standard, Confort ou VIP.",
      );
    }

    await this.assertNoUnpaidCompletedRide(passengerId);
    await this.settleOwedCancelFees(passengerId);

    assertServiceAreaPair(data.pickupLat, data.pickupLng, data.dropoffLat, data.dropoffLng);

    const roundTrip = data.roundTrip === true;
    const estimate = await this.estimate(
      data.pickupLat,
      data.pickupLng,
      data.dropoffLat,
      data.dropoffLng,
      data.vehicleType,
      data.promoCode,
      true,
      roundTrip,
      passengerId,
    );
    const distanceKm = estimate.distanceKm;
    const automations = this.platformConfig.get().automations;
    // Price proposed by the passenger, kept between the admin bounds (Automatisations → Prix proposé).
    const proposedFareCdf =
      automations.priceOffer.enabled && data.proposedFareCdf
        ? clampProposedFare(estimate.totalCdf, data.proposedFareCdf, automations.priceOffer)
        : null;
    const womenDriverOnly =
      data.womenDriverOnly === true && automations.womenPreference.enabled && (await this.isWomanUser(passengerId));
    // Mode famille: someone else travels (name + phone, SMS with the tracking link).
    let riderPhone: string | null = null;
    let riderName: string | null = null;
    if (automations.familyMode.enabled && data.riderPhone?.trim()) {
      riderPhone = normalizePhoneRdc(data.riderPhone.trim());
      if (!validatePhoneRdc(riderPhone)) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Numéro de la personne transportée invalide.');
      }
      riderName = data.riderName?.trim().slice(0, 60) || null;
    }
    const insuranceFeeCdf =
      automations.tripInsurance.enabled && data.insurance === true ? automations.tripInsurance.feeCdf : null;
    const ride = await this.prisma.ride.create({
      data: {
        passengerId,
        status: RideStatus.REQUESTED,
        vehicleType: data.vehicleType,
        pickupLat: data.pickupLat,
        pickupLng: data.pickupLng,
        pickupAddress: data.pickupAddress,
        dropoffLat: data.dropoffLat,
        dropoffLng: data.dropoffLng,
        dropoffAddress: data.dropoffAddress,
        estimatedFareCdf: proposedFareCdf ?? estimate.totalCdf,
        proposedFareCdf,
        listFareCdf: proposedFareCdf != null ? estimate.totalCdf : null,
        womenDriverOnly,
        riderName,
        riderPhone,
        insuranceFeeCdf,
        bookedVia: data.bookedVia ?? 'APP',
        promoCode: estimate.promoCode,
        discountCdf: estimate.discountCdf ?? undefined,
        distanceKm,
        durationMin: estimate.etaMinutes,
        roundTrip,
        roundTripLeg: roundTrip ? RoundTripLeg.OUTBOUND : null,
        // Feature off: every ride is a single passenger (older apps never send it).
        passengerCount: this.passengerCountEnabled()
          ? normalizeRidePassengerCount(data.vehicleType, data.passengerCount)
          : 1,
      },
    });
    await this.prisma.rideEvent.create({ data: { rideId: ride.id, event: 'CREATED' } });

    const payload: RideCreatedPayload = {
      rideId: ride.id,
      passengerId,
      vehicleType: data.vehicleType,
      estimatedFareCdf: proposedFareCdf ?? estimate.totalCdf,
    };
    await this.redis.publish(MOVA_EVENTS.RIDE_CREATED, payload);

    void this.touchPassengerHomeCity(passengerId, estimate.pickupCity);
    if (riderPhone) void this.smsRiderTracking(ride.id, passengerId, riderPhone, riderName);

    return {
      ...this.formatRideDetail(ride),
      estimate,
      nextStep: 'POST /api/rides/:id/search',
    };
  }

  /** Course liée à une réservation planifiée — chauffeur déjà assigné, statut IN_PROGRESS. */
  async createScheduledLinkedRide(data: {
    passengerId: string;
    driverId: string;
    vehicleType: VehicleType;
    pickupLat: number;
    pickupLng: number;
    pickupAddress?: string;
    dropoffLat: number;
    dropoffLng: number;
    dropoffAddress?: string;
    estimatedFareCdf: number;
    distanceKm?: number;
    durationMin?: number;
  }) {
    const completionPin = this.tripShare.generateCompletionPin();
    const ride = await this.prisma.ride.create({
      data: {
        passengerId: data.passengerId,
        driverId: data.driverId,
        status: RideStatus.IN_PROGRESS,
        vehicleType: data.vehicleType,
        pickupLat: data.pickupLat,
        pickupLng: data.pickupLng,
        pickupAddress: data.pickupAddress,
        dropoffLat: data.dropoffLat,
        dropoffLng: data.dropoffLng,
        dropoffAddress: data.dropoffAddress,
        estimatedFareCdf: data.estimatedFareCdf,
        finalFareCdf: data.estimatedFareCdf,
        distanceKm: data.distanceKm,
        durationMin: data.durationMin,
        acceptedAt: new Date(),
        startedAt: new Date(),
        completionPin,
      },
    });
    await this.prisma.rideEvent.create({ data: { rideId: ride.id, event: RideStatus.IN_PROGRESS } });
    this.emitStatusChange(ride.id, RideStatus.IN_PROGRESS);
    return ride;
  }

  async searchDrivers(rideId: string, passengerId: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.passengerId !== passengerId) throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    if (ride.status !== RideStatus.REQUESTED && ride.status !== RideStatus.SEARCHING) {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }

    const result = await this.runSearchAttempt(ride);
    if (result.driversFound === 0 && result.radiusKm >= this.platformConfig.get().matching.maxRadiusKm) {
      throw new MovaHttpException(MovaErrorCode.RIDE_NO_DRIVERS);
    }
    return result;
  }

  /** Recherche automatique (scheduler) — n'échoue pas si aucun chauffeur au rayon max. */
  async autoSearchDrivers(rideId: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride || ride.status !== RideStatus.SEARCHING) return null;
    return this.runSearchAttempt(ride);
  }

  private async runSearchAttempt(ride: {
    id: string;
    passengerId?: string;
    status: RideStatus;
    pickupLat: number;
    pickupLng: number;
    pickupAddress?: string | null;
    vehicleType: VehicleType;
    estimatedFareCdf?: number | null;
    roundTrip?: boolean | null;
    passengerCount?: number | null;
    proposedFareCdf?: number | null;
    womenDriverOnly?: boolean | null;
    dropoffLat?: number;
    dropoffLng?: number;
  }) {
    if (ride.status === RideStatus.REQUESTED) {
      await this.prisma.ride.update({ where: { id: ride.id }, data: { status: RideStatus.SEARCHING } });
      await this.prisma.rideEvent.create({ data: { rideId: ride.id, event: RideStatus.SEARCHING } });
      this.emitStatusChange(ride.id, RideStatus.SEARCHING);
    }

    const attempts = await this.prisma.rideEvent.count({ where: { rideId: ride.id, event: 'SEARCH_ATTEMPT' } });
    const groupSize = this.dispatchGroupSize(ride);
    const driversRaw = await this.matching.findDrivers(ride.pickupLat, ride.pickupLng, ride.vehicleType, attempts, {
      minSeats: groupSize,
    });
    // Exclure les chauffeurs déjà en course / livraison / commission (pas de 2ᵉ sonnerie).
    const onDuty = new Set((await this.listOnDutyDriverIds()).driverIds);
    // Store-review demo accounts never meet real customers (and the other way round).
    let drivers = filterDriversForCustomer(
      driversRaw.filter((d) => !onDuty.has(d.userId)),
      ride.passengerId ?? '',
      await fetchDemoAccountIds(),
    );
    const growth = this.platformConfig.get().automations;
    // Passenger asked for a woman driver: only drivers who declared themselves women.
    if (ride.womenDriverOnly && growth.womenPreference.enabled && drivers.length) {
      const genders = await fetchUserGenders(drivers.map((d) => d.userId));
      drivers = drivers.filter((d) => genders[d.userId] === 'F');
    }
    // Drivers heading home only get rides that bring them closer (Automatisations → Destination).
    if (growth.driverDestination.enabled && drivers.length && ride.dropoffLat != null && ride.dropoffLng != null) {
      const dests = await this.driverDestinations(drivers.map((d) => d.userId));
      drivers = drivers.filter((d) => {
        const dest = dests[d.userId];
        return !dest || rideFitsDriverDestination(d, dest, { lat: ride.dropoffLat!, lng: ride.dropoffLng! }, growth.driverDestination.radiusKm);
      });
    }
    // Favourite drivers get the request first (first rounds only).
    if (growth.favoriteDrivers.enabled && ride.passengerId && drivers.length) {
      const favs = await this.prisma.favoriteDriver.findMany({
        where: { passengerId: ride.passengerId },
        select: { driverUserId: true },
      });
      drivers = favoriteDriversFirst(drivers, new Set(favs.map((f) => f.driverUserId)), attempts, growth.favoriteDrivers.priorityAttempts);
    }
    await this.prisma.rideEvent.create({
      data: {
        rideId: ride.id,
        event: 'SEARCH_ATTEMPT',
        metadata: {
          attempt: attempts + 1,
          driversFound: drivers.length,
          driverUserIds: drivers.map((d) => d.userId),
          excludedOnDuty: driversRaw.length - drivers.length,
        },
      },
    });
    if (drivers.length > 0) {
      const pickup = ride.pickupAddress?.trim() || 'près de vous';
      const rescueBonus = Number((await this.redis.client?.get(`ride:rescue-bonus:${ride.id}`).catch(() => null)) ?? 0) || 0;
      const fare = ride.estimatedFareCdf != null
        ? ` · ${ride.estimatedFareCdf} FC${ride.proposedFareCdf != null ? ' (prix proposé par le client)' : ''}${rescueBonus > 0 ? ` · +${rescueBonus} FC prime SENGA` : ''}`
        : '';
      const ar = ride.roundTrip ? ' · Aller-retour' : '';
      const group = groupSize > 1 ? ` · ${groupSize} passagers` : '';
      let driverUserIds = await filterDriversNotDebtBlocked(drivers.map((d) => d.userId));
      driverUserIds = await filterDriversAcceptingRides(driverUserIds);
      const eligibleDrivers = drivers.filter((d) => driverUserIds.includes(d.userId));
      if (eligibleDrivers.length === 0) {
        const meta = this.matching.getMatchingMeta(attempts);
        return {
          rideId: ride.id,
          status: toMobileRideStatus(RideStatus.SEARCHING),
          attempt: attempts + 1,
          driversFound: 0,
          ...meta,
          drivers: [],
          matchingWeights: this.platformConfig.get().matching.scoreWeights,
        };
      }
      const alert: DriverJobAlertPayload = {
        jobKind: 'RIDE_OFFER',
        referenceId: ride.id,
        driverUserIds,
        title: 'Nouvelle course SENGA',
        body: `Course disponible${ar}${group} · ${pickup}${fare}`,
        pickupAddress: ride.pickupAddress ?? undefined,
        pickupLat: ride.pickupLat,
        pickupLng: ride.pickupLng,
      };
      await publishDriverJobAlert(this.redis, alert).catch(() => undefined);
      this.trackingGateway.broadcastDriverJob(driverUserIds, 'ride:new', {
        rideId: ride.id,
        jobKind: 'RIDE_OFFER',
        pickupAddress: ride.pickupAddress,
        pickupLat: ride.pickupLat,
        pickupLng: ride.pickupLng,
        roundTrip: ride.roundTrip === true,
        passengerCount: groupSize,
      });
      const meta = this.matching.getMatchingMeta(attempts);
      return {
        rideId: ride.id,
        status: toMobileRideStatus(RideStatus.SEARCHING),
        attempt: attempts + 1,
        driversFound: eligibleDrivers.length,
        ...meta,
        drivers: eligibleDrivers.map((d) => ({
          driverId: d.driverId,
          userId: d.userId,
          lat: d.lat,
          lng: d.lng,
          rating: d.rating,
          distanceKm: Math.round(d.distanceKm * 100) / 100,
          score: Math.round(d.score * 1000) / 1000,
          vehicleId: d.vehicleId,
        })),
        matchingWeights: this.platformConfig.get().matching.scoreWeights,
      };
    }
    const meta = this.matching.getMatchingMeta(attempts);

    return {
      rideId: ride.id,
      status: toMobileRideStatus(RideStatus.SEARCHING),
      attempt: attempts + 1,
      driversFound: 0,
      ...meta,
      drivers: [],
      matchingWeights: this.platformConfig.get().matching.scoreWeights,
    };
  }

  /** Driver destinations set for today (Redis), for the drivers given. */
  private async driverDestinations(userIds: string[]): Promise<Record<string, { lat: number; lng: number }>> {
    const out: Record<string, { lat: number; lng: number }> = {};
    await Promise.all(
      userIds.map(async (id) => {
        const raw = await this.redis.client.get(`driver:dest:${id}`).catch(() => null);
        if (!raw) return;
        try {
          const v = JSON.parse(String(raw)) as { lat?: number; lng?: number };
          if (Number.isFinite(v.lat) && Number.isFinite(v.lng)) out[id] = { lat: Number(v.lat), lng: Number(v.lng) };
        } catch {
          /* ignore */
        }
      }),
    );
    return out;
  }

  /** Trip insurance fee from the wallet at the start (Automatisations → Assurance trajet). */
  private async collectInsurance(ride: { id: string; passengerId: string; insuranceFeeCdf: number | null }) {
    try {
      const res = await fetch(serviceUrl('payment', '/internal/insurance/collect'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
        body: JSON.stringify({
          passengerId: ride.passengerId,
          rideId: ride.id,
          amountCdf: ride.insuranceFeeCdf,
          partnerName: this.platformConfig.get().automations.tripInsurance.partnerName,
        }),
      });
      const body = res.ok ? ((await res.json()) as { collected?: boolean }) : { collected: false };
      await this.prisma.rideEvent.create({
        data: { rideId: ride.id, event: body.collected ? 'INSURANCE_COLLECTED' : 'INSURANCE_NOT_COLLECTED', metadata: { amountCdf: ride.insuranceFeeCdf } },
      });
      if (!body.collected) {
        await this.prisma.ride.update({ where: { id: ride.id }, data: { insuranceFeeCdf: null } });
      }
    } catch (e) {
      new Logger('RidesService').warn(`insurance ${ride.id}: ${String(e)}`);
    }
  }

  /** Mode famille: the person who travels gets an SMS with the tracking link. */
  private async smsRiderTracking(rideId: string, passengerId: string, phone: string, name: string | null) {
    try {
      const link = await this.createShareLink(rideId, passengerId);
      const who = name ? `${name}, ` : '';
      await this.redis.publish(MOVA_EVENTS.RIDE_STATUS_SMS, {
        rideId,
        userId: passengerId,
        phone,
        status: 'REQUESTED',
        message: `SENGA : ${who}une course a été commandée pour vous. Suivez votre chauffeur : ${link.shareUrl}`,
      } satisfies RideStatusSmsPayload);
    } catch (e) {
      new Logger('RidesService').warn(`rider sms ${rideId}: ${String(e)}`);
    }
  }

  private async isWomanUser(userId: string): Promise<boolean> {
    const g = await fetchUserGenders([userId]);
    return g[userId] === 'F';
  }

  /**
   * The passenger raises (or lowers) the price proposed while no driver has accepted yet.
   * Bounds: Automatisations → Prix proposé, around the SENGA price.
   */
  async updateProposedFare(rideId: string, passengerId: string, proposedFareCdf: number) {
    const cfg = this.platformConfig.get().automations.priceOffer;
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride || ride.passengerId !== passengerId) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (!cfg.enabled || ride.listFareCdf == null) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Le prix proposé n’est pas activé pour cette course.');
    }
    if (ride.status !== RideStatus.REQUESTED && ride.status !== RideStatus.SEARCHING) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.CONFLICT, 'Un chauffeur a déjà accepté : le prix ne peut plus changer.');
    }
    const price = clampProposedFare(ride.listFareCdf, proposedFareCdf, cfg);
    // Raise only: drivers may already be looking at the current price.
    if (price <= (ride.proposedFareCdf ?? ride.estimatedFareCdf ?? 0)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Le prix ne peut qu’augmenter (ou il a atteint le maximum).');
    }
    // Atomic with the accept: only while the ride is still looking for a driver.
    const changed = await this.prisma.ride.updateMany({
      where: { id: rideId, status: { in: [RideStatus.REQUESTED, RideStatus.SEARCHING] } },
      data: { proposedFareCdf: price, estimatedFareCdf: price },
    });
    if (changed.count !== 1) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.CONFLICT, 'Un chauffeur a déjà accepté : le prix ne peut plus changer.');
    }
    const updated = await this.prisma.ride.findUniqueOrThrow({ where: { id: rideId } });
    await this.prisma.rideEvent.create({ data: { rideId, event: 'PRICE_PROPOSED', metadata: { proposedFareCdf: price } } });
    return { ...this.formatRideDetail(updated), proposedFareCdf: price };
  }

  /**
   * Passenger SMS in the background: the driver's app must not wait for the auth lookup.
   * Awaited, it held « Accepter » 6–20 s in production (2026-11-17), so the ride screen and
   * its automatic Google Maps opened late or not at all.
   */
  private sendRideStatusSms(rideId: string, userId: string, status: RideStatus): void {
    void this.notifyRideStatusSms(rideId, userId, status).catch(() => undefined);
  }

  private async notifyRideStatusSms(rideId: string, userId: string, status: RideStatus) {
    const user = await fetchAuthUserBrief(userId);
    if (!user?.phone) return;
    const messages: Partial<Record<RideStatus, string>> = {
      [RideStatus.ACCEPTED]: 'SENGA : votre chauffeur a accepté la course.',
      [RideStatus.DRIVER_ARRIVED]: 'SENGA : votre chauffeur est arrivé au point de départ.',
      [RideStatus.IN_PROGRESS]: 'SENGA : votre course est en cours.',
      [RideStatus.COMPLETED]: 'SENGA : course terminée. Merci d\'avoir voyagé avec SENGA.',
    };
    let message = messages[status];
    if (!message) return;
    const p = this.platformConfig.get().pricing;
    if (status === RideStatus.DRIVER_ARRIVED && p.waitFeeEnabled && p.waitMaxChargedMinutes > 0) {
      message += ` Attente gratuite ${p.waitFreeMinutes} min, puis facturée à la minute.`;
    }
    try {
      await this.redis.publish(MOVA_EVENTS.RIDE_STATUS_SMS, {
        rideId,
        userId,
        phone: user.phone,
        status: toMobileRideStatus(status),
        message,
      } satisfies RideStatusSmsPayload);
    } catch {
      /* non-blocking */
    }
  }

  async createShareLink(rideId: string, userId: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.passengerId !== userId && ride.driverId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const token = this.tripShare.generateToken();
    const link = await this.prisma.tripShareLink.create({
      data: {
        rideId,
        token,
        createdBy: userId,
        expiresAt: this.tripShare.shareExpiresAt(),
      },
    });
    const shareUrl = this.tripShare.buildShareUrl(link.token);
    return { token: link.token, shareUrl, expiresAt: link.expiresAt.toISOString() };
  }

  async acceptRide(rideId: string, driverUserId: string, vehicleId?: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.status !== RideStatus.SEARCHING) throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    assertNotOwnRequest(ride.passengerId, driverUserId);
    const driverProfile = await assertDriverEligibleForRide(driverUserId, ride.vehicleType);
    const groupSize = this.dispatchGroupSize(ride);
    if (!driverFitsRideGroup(driverProfile, ride.vehicleType, groupSize)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.FORBIDDEN,
        `Votre véhicule n'a pas assez de places pour ce groupe (${groupSize} passagers).`,
      );
    }
    // Only one of the driver's own vehicles (someone else's id is ignored).
    const ownVehicleId =
      vehicleId && (driverProfile.vehicles ?? []).some((v) => v.id === vehicleId) ? vehicleId : undefined;
    const completionPin = this.tripShare.generateCompletionPin();
    // Conditional on SEARCHING: two drivers tapping « Accepter » together must not both win.
    const updated = await this.prisma.ride
      .update({
        where: { id: rideId, status: RideStatus.SEARCHING },
        data: {
          driverId: driverUserId,
          vehicleId: ownVehicleId,
          status: RideStatus.ACCEPTED,
          acceptedAt: new Date(),
          completionPin,
        },
      })
      .catch((e: unknown) => {
        if ((e as { code?: string })?.code === 'P2025') {
          throw new MovaHttpException(
            MovaErrorCode.RIDE_INVALID_STATUS,
            HttpStatus.CONFLICT,
            'Course déjà acceptée par un autre chauffeur.',
          );
        }
        throw e;
      });
    await this.prisma.rideEvent.create({ data: { rideId, event: RideStatus.ACCEPTED } });
    this.emitStatusChange(rideId, RideStatus.ACCEPTED);
    this.trackingGateway.broadcastOfferTaken('ride:taken', { rideId, driverId: driverUserId });
    const notified = await this.driverIdsNotifiedForRide(rideId);
    await publishDriverJobStop(this.redis, {
      jobKind: 'RIDE_OFFER',
      referenceId: rideId,
      reason: 'taken',
      driverUserIds: notified,
      excludeUserIds: [driverUserId],
    }).catch(() => undefined);
    this.sendRideStatusSms(rideId, ride.passengerId, RideStatus.ACCEPTED);
    return this.formatRideDetail(updated);
  }

  /**
   * App Review (Guideline 2.1): the Senga Driver demo account needs content. Creates three
   * example completed rides for it, once, with the demo passenger. Refuses any account whose
   * phone is not APP_REVIEW_DEMO_DRIVER_PHONE.
   */
  async ensureAppReviewDemoHistory(driverUserId: string) {
    if (!driverUserId) return { created: 0 };
    const driver = await fetchAuthUserBrief(driverUserId);
    if (!driver?.phone || normalizePhoneRdc(driver.phone) !== APP_REVIEW_DEMO_DRIVER_PHONE) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN);
    }
    const already = await this.prisma.ride.count({ where: { driverId: driverUserId, status: RideStatus.COMPLETED } });
    if (already > 0) return { created: 0 };
    // Same deterministic id as the auth demo seed (+243900000010).
    const passengerId = '11111111-1111-1111-1111-000000000010';
    const day = 24 * 3600 * 1000;
    const examples = [
      { pickupAddress: 'Gombe, Avenue Batetela', dropoffAddress: 'Limete, Marché Gambela', fare: 8500, km: 6.1, min: 22, daysAgo: 1 },
      { pickupAddress: 'Kalamu, Kasa-Vubu', dropoffAddress: 'Ngaliema, Socimat', fare: 12000, km: 9.4, min: 31, daysAgo: 2 },
      { pickupAddress: 'Lingwala, Isiro', dropoffAddress: 'Gombe, 30 Juin', fare: 6500, km: 4.2, min: 16, daysAgo: 3 },
    ];
    for (const e of examples) {
      const completedAt = new Date(Date.now() - e.daysAgo * day);
      await this.prisma.ride.create({
        data: {
          passengerId,
          driverId: driverUserId,
          status: RideStatus.COMPLETED,
          vehicleType: VehicleType.STANDARD,
          pickupAddress: e.pickupAddress,
          dropoffAddress: e.dropoffAddress,
          pickupLat: -4.31,
          pickupLng: 15.3,
          dropoffLat: -4.34,
          dropoffLng: 15.32,
          estimatedFareCdf: e.fare,
          finalFareCdf: e.fare,
          distanceKm: e.km,
          durationMin: e.min,
          acceptedAt: new Date(completedAt.getTime() - (e.min + 8) * 60000),
          completedAt,
        },
      });
    }
    return { created: examples.length };
  }

  async rejectRide(rideId: string, driverUserId: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.status !== RideStatus.SEARCHING) {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }
    await this.prisma.rideEvent.create({
      data: { rideId, event: 'DRIVER_REJECTED', metadata: { driverUserId } },
    });
    return { success: true, rideId };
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
    if (!driverAcceptsRides(profile)) {
      return { offers: [] as Record<string, unknown>[] };
    }
    if (profile.currentLat == null || profile.currentLng == null) {
      return { offers: [] as Record<string, unknown>[] };
    }
    const vehicleTypes = driverApprovedVehicleTypes(profile).map((t) => t as VehicleType);
    if (vehicleTypes.length === 0) {
      return { offers: [] as Record<string, unknown>[] };
    }
    const serveableTypes = rideTypesDriverCanServe(vehicleTypes) as VehicleType[];

    // Same open rides for every driver of these vehicle types: read once, shared (2 s).
    const typesKey = [...serveableTypes].sort().join(',');
    const rides = await sharedOffersQuery(`rides:${typesKey}`, () =>
      this.prisma.ride.findMany({
        where: { status: RideStatus.SEARCHING, vehicleType: { in: serveableTypes } },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
    );
    // Attempt counts and rejections only — never every SEARCH_ATTEMPT row: a ride left
    // searching gains one every 30 s, and reading them all on each 3 s poll saturated
    // ride-service on 2026-11-22 (memory and CPU at 100 %, instances restarted).
    const searchMeta = await this.rideSearchMeta(rides.map((r) => r.id));

    const rideRule = await this.commission.get(CommissionServiceType.RIDE);
    const passengerNotes = await sharedOffersQuery(`ride-notes:${typesKey}`, () =>
      passengerRatingSummaries(
        this.prisma,
        rides.map((r) => r.passengerId),
      ),
    );

    const offers = rides
      .filter((ride) => {
        if (searchMeta.rejectedBy.get(ride.id)?.has(driverUserId)) return false;
        // Group rides only for vehicles with enough seats.
        return driverFitsRideGroup(profile, ride.vehicleType, this.dispatchGroupSize(ride));
      })
      .map((ride) => {
        const attempts = searchMeta.attempts.get(ride.id) ?? 0;
        const radiusKm = this.matching.computeRadiusKm(attempts > 0 ? attempts - 1 : 0);
        const tripKm = tripDistanceKm(
          ride.pickupLat,
          ride.pickupLng,
          ride.dropoffLat,
          ride.dropoffLng,
          ride.distanceKm,
        );
        const distanceToPickupKm = tripDistanceKm(
          profile.currentLat,
          profile.currentLng,
          ride.pickupLat,
          ride.pickupLng,
        );
        const fare = rideDriverGrossCdf(ride);
        const driverNetCdf = this.commission.splitGross(fare, rideRule.platformPercent).driverNetCdf;
        return {
          ...this.formatRideDetail({ ...ride, distanceKm: tripKm }),
          distanceKm: tripKm,
          tripDistanceKm: tripKm,
          distanceToPickupKm,
          driverNetCdf: Math.round(driverNetCdf),
          searchRadiusKm: radiusKm,
          ...(passengerNotes.get(ride.passengerId) ?? { passengerRating: null, passengerRatingCount: 0 }),
          _withinRadius: distanceToPickupKm <= radiusKm,
        };
      })
      .filter((o) => o._withinRadius)
      .map(({ _withinRadius: _, ...offer }) => offer)
      .sort((a, b) => a.distanceKm - b.distanceKm);

    return { offers };
  }

  /** SEARCH_ATTEMPT count and rejecting drivers per open ride (shared between drivers, 2 s). */
  private rideSearchMeta(rideIds: string[]) {
    return sharedOffersQuery(`ride-search-meta:${rideIds.join(',')}`, async () => {
      const attempts = new Map<string, number>();
      const rejectedBy = new Map<string, Set<string>>();
      if (rideIds.length === 0) return { attempts, rejectedBy };
      const [counts, rejections] = await Promise.all([
        this.prisma.rideEvent.groupBy({
          by: ['rideId'],
          where: { rideId: { in: rideIds }, event: 'SEARCH_ATTEMPT' },
          _count: { _all: true },
        }),
        this.prisma.rideEvent.findMany({
          where: { rideId: { in: rideIds }, event: 'DRIVER_REJECTED' },
          select: { rideId: true, metadata: true },
        }),
      ]);
      for (const c of counts) attempts.set(c.rideId, c._count._all);
      for (const r of rejections) {
        const id = (r.metadata as { driverUserId?: string } | null)?.driverUserId;
        if (!id) continue;
        const set = rejectedBy.get(r.rideId) ?? new Set<string>();
        set.add(id);
        rejectedBy.set(r.rideId, set);
      }
      return { attempts, rejectedBy };
    });
  }

  /**
   * A ride nobody accepts used to stay SEARCHING for ever (one more SEARCH_ATTEMPT every
   * 30 s). After RIDE_SEARCH_MAX_MINUTES the search stops: the ride is cancelled for free
   * and the passenger is told no driver was found.
   */
  async expireStaleSearch(rideId: string): Promise<boolean> {
    const ride = await this.prisma.ride.findUnique({
      where: { id: rideId },
      select: { id: true, status: true, driverId: true, passengerId: true, createdAt: true },
    });
    if (!ride || ride.status !== RideStatus.SEARCHING || ride.driverId) return false;
    if (Date.now() - ride.createdAt.getTime() < RIDE_SEARCH_MAX_MINUTES * 60_000) return false;
    await this.cancelRide(ride.id, ride.passengerId, RIDE_SEARCH_EXPIRED_REASON);
    try {
      await this.redis.publish(MOVA_EVENTS.PAYMENT_REMINDER, {
        userId: ride.passengerId,
        title: 'Aucun chauffeur disponible',
        body: 'Aucun chauffeur n’a accepté votre course. La recherche est arrêtée, sans frais. Réessayez dans quelques minutes.',
        kind: 'RIDE_NO_DRIVER',
        rideId: ride.id,
        referenceType: 'RIDE',
        referenceId: ride.id,
        sms: false,
      } satisfies PaymentReminderPayload);
    } catch {
      /* the ride is cancelled anyway; the app shows it */
    }
    new Logger('RidesService').log(`Ride ${ride.id}: search stopped after ${RIDE_SEARCH_MAX_MINUTES} min without a driver`);
    return true;
  }

  private async fetchDriverProfile(userId: string) {
    try {
      const res = await fetch(serviceUrl('driver', `/internal/drivers/${userId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return null;
      return res.json();
    } catch {
      return null;
    }
  }

  /**
   * `leg` and `occurredAt` come with the steps a driver tapped on a bad network: the app keeps
   * them and sends them later, possibly twice.
   */
  async updateStatus(
    rideId: string,
    statusInput: string,
    userId: string,
    step: { leg?: string; occurredAt?: string } = {},
  ) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.passengerId !== userId && ride.driverId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }

    let status: RideStatus;
    try {
      status = fromMobileRideStatus(statusInput);
    } catch {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }

    // Step already recorded (its answer was lost on the way): say yes again, change nothing.
    if (ride.driverId === userId && status !== RideStatus.CANCELLED) {
      const outboundAgain =
        status === RideStatus.COMPLETED &&
        step.leg === RoundTripLeg.OUTBOUND &&
        ride.roundTrip &&
        ride.roundTripLeg === RoundTripLeg.RETURN;
      // The passenger already ended the ride (driver without network): his late steps are fine.
      const lateStep =
        ride.status === RideStatus.COMPLETED &&
        (status === RideStatus.DRIVER_ARRIVED || status === RideStatus.IN_PROGRESS);
      if (outboundAgain || lateStep || ride.status === status) {
        const detail = this.formatRideDetail(ride);
        return {
          ...detail,
          paymentReady: detail.paymentReady,
          ...(outboundAgain && ride.status === RideStatus.IN_PROGRESS ? { roundTripReturnStarted: true } : {}),
        };
      }
    }

    const allowed = ALLOWED_TRANSITIONS[ride.status] ?? [];
    if (!allowed.includes(status)) throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_TRANSITION);

    // A cancel always follows the « Annuler » rules (fees, the driver told, pending cash
    // cancelled). It used to be a bare status change here.
    if (status === RideStatus.CANCELLED) {
      const res = await this.cancelRide(rideId, userId);
      return {
        ...res.ride,
        paymentReady: false,
        cancellationFeeCdf: res.cancellationFeeCdf,
        message: res.message,
      };
    }
    // The trip steps (arrived, started, finished) belong to the assigned driver only.
    if (ride.driverId !== userId) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_UNAUTHORIZED,
        HttpStatus.FORBIDDEN,
        'Seul le chauffeur fait avancer la course.',
      );
    }

    // Aller-retour : premier « COMPLETED » = fin de l'aller → jambe retour (même chauffeur).
    if (
      status === RideStatus.COMPLETED &&
      ride.roundTrip &&
      ride.roundTripLeg === RoundTripLeg.OUTBOUND &&
      ride.status === RideStatus.IN_PROGRESS
    ) {
      const updated = await this.prisma.ride
        .update({
          where: { id: rideId, status: ride.status, roundTripLeg: RoundTripLeg.OUTBOUND },
          data: { roundTripLeg: RoundTripLeg.RETURN },
        })
        .catch((e: unknown) => this.rethrowStaleRide(e));
      await this.prisma.rideEvent.create({
        data: { rideId, event: 'ROUND_TRIP_RETURN', metadata: { from: 'OUTBOUND', to: 'RETURN' } },
      });
      this.emitStatusChange(rideId, RideStatus.IN_PROGRESS);
      this.sendRideStatusSms(rideId, ride.passengerId, RideStatus.IN_PROGRESS);
      const detail = this.formatRideDetail(updated);
      return { ...detail, paymentReady: false, roundTripReturnStarted: true };
    }

    const updates: Record<string, unknown> = { status };
    let waitFee: { waitedMin: number; chargedMin: number; feeCdf: number } | null = null;
    if (status === RideStatus.IN_PROGRESS) {
      let startedAt = new Date();
      if (ride.insuranceFeeCdf && ride.status !== RideStatus.IN_PROGRESS) void this.collectInsurance(ride);
      // Waiting at the pickup beyond the free minutes is added to the fare (not for Pool).
      if (ride.status === RideStatus.DRIVER_ARRIVED && !ride.isShared) {
        const arrived = await this.prisma.rideEvent.findFirst({
          where: { rideId, event: RideStatus.DRIVER_ARRIVED },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        });
        if (arrived) {
          // Tapped earlier but sent late: the passenger does not pay for the driver's network.
          const tapped = step.occurredAt ? new Date(step.occurredAt) : null;
          if (tapped && tapped < startedAt) {
            startedAt = tapped > arrived.createdAt ? tapped : arrived.createdAt;
          }
          waitFee = await this.pricing.waitFee(
            ride.vehicleType,
            this.pricing.resolveCity(ride.pickupLat, ride.pickupLng),
            arrived.createdAt,
            startedAt,
          );
          if (waitFee.feeCdf > 0) {
            updates.finalFareCdf = (ride.finalFareCdf ?? ride.estimatedFareCdf ?? 0) + waitFee.feeCdf;
          }
        }
      }
      updates.startedAt = startedAt;
    }
    if (status === RideStatus.COMPLETED) {
      updates.completedAt = new Date();
      updates.finalFareCdf = ride.finalFareCdf ?? ride.estimatedFareCdf;
    }
    // Conditional on the status read above: a double tap on « Terminer » must not finish
    // (and announce) the ride twice.
    const updated = await this.prisma.ride
      .update({ where: { id: rideId, status: ride.status }, data: updates })
      .catch((e: unknown) => this.rethrowStaleRide(e));
    await this.prisma.rideEvent.create({ data: { rideId, event: status } });
    if (waitFee && waitFee.feeCdf > 0) {
      await this.prisma.rideEvent.create({
        data: { rideId, event: 'WAIT_FEE', metadata: waitFee },
      });
    }
    this.emitStatusChange(rideId, status);
    this.sendRideStatusSms(rideId, ride.passengerId, status);
    if (status === RideStatus.COMPLETED) {
      await this.redis.publish(MOVA_EVENTS.RIDE_COMPLETED, {
        rideId,
        passengerId: ride.passengerId,
        driverId: ride.driverId,
      });
    }
    const detail = this.formatRideDetail(updated);
    return { ...detail, paymentReady: detail.paymentReady };
  }

  /**
   * Cancellation fees still owed are taken from the wallet before a new ride; if the balance
   * is still short, the ride is refused with the amount to top up.
   */
  async settleOwedCancelFees(passengerId: string) {
    // Switched off by the super admin: fees still owed do not block a new order.
    if (!this.platformConfig.get().automations.cancellationFees.enabled) return;
    const owed = await this.prisma.ride.findMany({
      where: { passengerId, cancelFeeStatus: 'OWED', cancellationFeeCdf: { gt: 0 } },
      select: { id: true, driverId: true, cancellationFeeCdf: true },
      orderBy: { cancelledAt: 'asc' },
      take: 10,
    });
    let missing = 0;
    for (const r of owed) {
      const fee = await collectCancelFee({
        passengerId,
        driverId: r.driverId,
        amountCdf: r.cancellationFeeCdf ?? 0,
        rideId: r.id,
      });
      if (fee.collected) {
        await this.prisma.ride.update({
          where: { id: r.id },
          data: { cancelFeeStatus: 'PAID', cancelFeeCollectedAt: new Date() },
        });
      } else {
        missing += r.cancellationFeeCdf ?? 0;
      }
    }
    if (missing > 0) {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_UNPAID_PENDING,
        HttpStatus.CONFLICT,
        `Frais d’annulation impayés : ${formatCdf(missing)}. Rechargez votre portefeuille de ce montant, il sera prélevé automatiquement, puis recommandez.`,
      );
    }
  }

  /** Ride opened from a reservation: it is closed and paid through the reservation. */
  private async isScheduledRide(rideId: string) {
    return (await this.prisma.scheduledRide.count({ where: { rideId } })) > 0;
  }

  /**
   * « Course terminée » declared by the passenger when the driver's phone has no network any
   * more. The ride is closed as if the driver had done it; cash still needs his confirmation.
   */
  async finishByPassenger(rideId: string, userId: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.passengerId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    // Asked twice, or the driver's « Terminer » arrived meanwhile.
    if (ride.status === RideStatus.COMPLETED) return this.formatRideDetail(ride);
    const last = await this.prisma.trackingPoint.findFirst({
      where: { referenceType: TrackingReferenceType.RIDE, referenceId: rideId },
      orderBy: { recordedAt: 'desc' },
      select: { recordedAt: true },
    });
    const state = passengerFinishState(ride, last?.recordedAt ?? null);
    if (!state.allowed) {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS, HttpStatus.CONFLICT, state.reason);
    }
    if (await this.isScheduledRide(rideId)) {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_INVALID_STATUS,
        HttpStatus.CONFLICT,
        'Course réservée : contactez SENGA pour la terminer.',
      );
    }
    const now = new Date();
    const updated = await this.prisma.ride
      .update({
        where: { id: rideId, status: ride.status },
        data: {
          status: RideStatus.COMPLETED,
          startedAt: ride.startedAt ?? ride.acceptedAt ?? now,
          completedAt: now,
          finalFareCdf: ride.finalFareCdf ?? ride.estimatedFareCdf,
          // A late « Terminer » of the outbound leg must find the round trip already over.
          ...(ride.roundTrip ? { roundTripLeg: RoundTripLeg.RETURN } : {}),
        },
      })
      .catch((e: unknown) => this.rethrowStaleRide(e));
    if (ride.insuranceFeeCdf && ride.status !== RideStatus.IN_PROGRESS) void this.collectInsurance(ride);
    await this.prisma.rideEvent.create({
      data: { rideId, event: RideStatus.COMPLETED, metadata: { by: 'PASSENGER', from: ride.status } },
    });
    this.emitStatusChange(rideId, RideStatus.COMPLETED);
    this.sendRideStatusSms(rideId, ride.passengerId, RideStatus.COMPLETED);
    await this.redis.publish(MOVA_EVENTS.RIDE_COMPLETED, {
      rideId,
      passengerId: ride.passengerId,
      driverId: ride.driverId,
    });
    if (ride.driverId) {
      // Push + in-app message, delivered when his network comes back.
      try {
        await this.redis.publish(MOVA_EVENTS.RIDE_STATUS_SMS, {
          rideId,
          userId: ride.driverId,
          phone: '',
          status: toMobileRideStatus(RideStatus.COMPLETED),
          message:
            'Le passager a déclaré la course terminée. Vérifiez le paiement dans SENGA Driver. Un problème ? Contactez SENGA.',
        } satisfies RideStatusSmsPayload);
      } catch {
        /* non-blocking */
      }
    }
    return this.formatRideDetail(updated);
  }

  private rethrowStaleRide(e: unknown): never {
    if ((e as { code?: string })?.code === 'P2025') {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_INVALID_STATUS,
        HttpStatus.CONFLICT,
        'La course a déjà changé d’étape. Actualisez l’écran.',
      );
    }
    throw e;
  }

  async cancelRide(rideId: string, userId: string, reason?: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const unmatched =
      !ride.driverId &&
      (ride.status === RideStatus.REQUESTED || ride.status === RideStatus.SEARCHING);
    if (unmatched) {
      if (ride.passengerId !== userId) {
        throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
      }
    } else if (ride.passengerId !== userId && ride.driverId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (ride.status === RideStatus.COMPLETED || ride.status === RideStatus.CANCELLED) {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_INVALID_STATUS,
        undefined,
        ride.status === RideStatus.CANCELLED
          ? 'Cette course est déjà annulée.'
          : 'Cette course est déjà terminée.',
      );
    }

    const actor: 'passenger' | 'driver' =
      ride.driverId === userId && ride.passengerId !== userId ? 'driver' : 'passenger';
    const mobileStatus = toMobileRideStatus(ride.status);
    const cancelEligibility = canCancelRide({ status: mobileStatus, actor });
    if (!cancelEligibility.canCancel) {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_INVALID_STATUS,
        undefined,
        cancelEligibility.cancelBlockReason ??
          'Impossible d’annuler : la course n’est plus à une étape qui le permet. Actualisez l’écran.',
      );
    }

    // Cancellation fees switched off (Administration → Automatisations): always free.
    const feesOn = this.platformConfig.get().automations.cancellationFees.enabled;
    const policy = feesOn
      ? await this.prisma.cancellationPolicy.findUnique({ where: { vehicleType: ride.vehicleType } })
      : null;
    let feeCdf = 0;
    let feeMessage =
      actor === 'driver'
        ? 'Course annulée par le chauffeur.'
        : 'Annulation gratuite.';

    if (actor === 'passenger') {
      if (ride.acceptedAt && policy) {
        const minutesSinceAccept = (Date.now() - ride.acceptedAt.getTime()) / 60000;
        if (minutesSinceAccept > policy.freeCancelMinutes) {
          feeCdf = policy.passengerFeeCdf;
          feeMessage = `Frais d'annulation : ${formatCdf(feeCdf)} (après ${policy.freeCancelMinutes} min).`;
        } else {
          feeMessage = `Annulation gratuite dans les ${policy.freeCancelMinutes} premières minutes.`;
        }
      } else if (!ride.acceptedAt) {
        feeMessage = 'Annulation gratuite — aucun chauffeur n\'avait encore accepté.';
      }
    } else if (actor === 'driver' && policy) {
      // Mobile maps DRIVER_ARRIVED → ARRIVING (never keeps DRIVER_ARRIVED as mobile status).
      const arrived = ride.status === RideStatus.DRIVER_ARRIVED || mobileStatus === 'ARRIVING';
      if (arrived && policy.noShowFeeCdf > 0) {
        feeCdf = policy.noShowFeeCdf;
        feeMessage = `Annulation chauffeur (passager absent / no-show) — frais éventuels : ${formatCdf(feeCdf)}.`;
      } else {
        feeMessage = 'Course annulée par le chauffeur — aucun frais passager.';
      }
    }

    const notifiedDriverIds = unmatched ? await this.driverIdsNotifiedForRide(rideId) : [];

    // The fee used to be shown and never charged: it is now taken from the passenger's
    // wallet and paid to the driver; without enough balance it is owed (asked before the
    // next ride).
    let feeStatus: 'PAID' | 'OWED' | null = null;
    if (feeCdf > 0) {
      const fee = await collectCancelFee({
        passengerId: ride.passengerId,
        driverId: ride.driverId,
        amountCdf: feeCdf,
        rideId,
      });
      feeStatus = fee.collected ? 'PAID' : 'OWED';
      feeMessage += fee.collected
        ? ' Montant prélevé sur le portefeuille du passager.'
        : ' Montant à régler : il sera prélevé sur le portefeuille avant la prochaine course.';
    }

    const updated = await this.prisma.ride.update({
      where: { id: rideId },
      data: {
        status: RideStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledBy: userId,
        cancelReason: reason,
        ...(feeCdf > 0
          ? {
              cancellationFeeCdf: feeCdf,
              cancelFeeStatus: feeStatus,
              cancelFeeCollectedAt: feeStatus === 'PAID' ? new Date() : null,
            }
          : {}),
      },
    });
    await this.prisma.rideEvent.create({
      data: {
        rideId,
        event: RideStatus.CANCELLED,
        metadata: { feeCdf, reason, cancelledByRole: actor },
      },
    });
    this.emitStatusChange(rideId, RideStatus.CANCELLED);
    await cancelPendingCashRide(
      rideId,
      'Course annulée — encaissement espèces annulé.',
    ).catch(() => undefined);
    // Offres non matchées : notifier les chauffeurs alertés.
    // Course acceptée : aussi `ride:cancelled` vers le chauffeur assigné (banner home).
    const cancelNotifyIds = [
      ...notifiedDriverIds,
      ...(ride.driverId ? [ride.driverId] : []),
    ];
    const uniqueCancelNotify = [...new Set(cancelNotifyIds.filter(Boolean))];
    if (uniqueCancelNotify.length > 0) {
      this.trackingGateway.broadcastDriverJob(uniqueCancelNotify, 'ride:cancelled', { rideId });
      await publishDriverJobStop(this.redis, {
        jobKind: 'RIDE_OFFER',
        referenceId: rideId,
        reason: 'cancelled',
        driverUserIds: uniqueCancelNotify,
      }).catch(() => undefined);
    }

    return {
      ride: this.formatRideDetail(updated),
      cancellationFeeCdf: feeCdf,
      cancellationFeeFormatted: formatCdf(feeCdf),
      message: feeMessage,
      cancelledByRole: actor,
    };
  }

  private async driverIdsNotifiedForRide(rideId: string): Promise<string[]> {
    const attempts = await this.prisma.rideEvent.findMany({
      where: { rideId, event: 'SEARCH_ATTEMPT' },
      select: { metadata: true },
    });
    const ids = new Set<string>();
    for (const attempt of attempts) {
      const meta = attempt.metadata as { driverUserIds?: unknown } | null;
      const list = meta?.driverUserIds;
      if (!Array.isArray(list)) continue;
      for (const id of list) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
    return [...ids];
  }

  /** Course active du passager (REQUESTED → IN_PROGRESS) pour reprise après fermeture de l'app. */
  async getActiveRide(passengerId: string) {
    const ride = await this.prisma.ride.findFirst({
      where: {
        status: { in: ACTIVE_STATUSES },
        OR: [
          { passengerId },
          {
            isShared: true,
            sharePassengers: {
              some: {
                userId: passengerId,
                status: { in: ['WAITING', 'PICKED_UP'] },
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!ride) return { ride: null };
    return { ride: await this.getRide(ride.id, passengerId) };
  }

  async getRide(rideId: string, participantUserId?: string) {
    const ride = await this.prisma.ride.findUnique({
      where: { id: rideId },
      include: {
        events: { orderBy: { createdAt: 'asc' } },
        ratings: true,
        sharePassengers: true,
      },
    });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const isSharePassenger =
      ride.isShared &&
      ride.sharePassengers.some(
        (p) => p.userId === participantUserId && p.status !== 'CANCELLED',
      );
    // Chauffeur notifié (offre) mais pas encore assigné : doit pouvoir lire le statut
    // pour couper la sonnerie / fermer l'écran si le passager annule.
    if (
      participantUserId &&
      ride.passengerId !== participantUserId &&
      ride.driverId !== participantUserId &&
      !isSharePassenger
    ) {
      const notified = await this.driverIdsNotifiedForRide(rideId);
      if (!notified.includes(participantUserId)) {
        throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
      }
    }
    if (ride.isShared) {
      const driver = ride.driverId ? await this.fetchDriverInfo(ride.driverId, ride) : null;
      const shared = this.ridePool.formatSharedRide(
        ride,
        driver?.lat != null && driver?.lng != null ? { lat: driver.lat, lng: driver.lng } : null,
      );
      const activeBookings = ride.sharePassengers.filter((p) => p.status !== 'CANCELLED');
      const payEntries = await Promise.all(
        activeBookings.map(async (p) => {
          const pay = await fetchServicePaymentStatus('RIDE_SHARE', p.id).catch(() => ({
            referenceType: 'RIDE_SHARE',
            referenceId: p.id,
            isPaid: false,
            paymentStatus: null as string | null,
            paymentMethod: null as string | null,
            cashDisputed: false,
            passengerClaimedPaid: false,
          }));
          return [p.id, pay] as const;
        }),
      );
      const payByBooking = Object.fromEntries(payEntries);
      const myBooking = participantUserId
        ? activeBookings.find((p) => p.userId === participantUserId)
        : null;
      const myPay = myBooking ? payByBooking[myBooking.id] : null;
      const allPaid =
        activeBookings.length > 0 && activeBookings.every((p) => payByBooking[p.id]?.isPaid === true);
      const anyCashPending = activeBookings.some(
        (p) =>
          payByBooking[p.id]?.paymentStatus === 'PENDING' &&
          (payByBooking[p.id]?.paymentMethod === 'CASH' ||
            String(payByBooking[p.id]?.paymentMethod ?? '').toUpperCase() === 'CASH'),
      );
      const passengers = shared.passengers.map((p) => {
        const pay = payByBooking[p.id];
        return {
          ...p,
          isPaid: pay?.isPaid === true,
          paymentStatus: pay?.paymentStatus ?? null,
          paymentMethod: pay?.paymentMethod ?? null,
        };
      });
      return {
        ...shared,
        passengers,
        type: 'RIDE_SHARE',
        driver,
        isPaid: myBooking ? myPay?.isPaid === true : allPaid,
        paymentMethod: myPay?.paymentMethod ?? null,
        cashDisputed: myPay?.cashDisputed === true,
        passengerClaimedPaid: myPay?.passengerClaimedPaid === true,
        paymentStatus: myBooking
          ? (myPay?.paymentStatus ?? null)
          : anyCashPending
            ? 'PENDING'
            : allPaid
              ? 'COMPLETED'
              : null,
        paymentReady: myBooking
          ? (myBooking.status === 'DROPPED_OFF' || ride.status === RideStatus.COMPLETED) &&
            !(myPay?.isPaid === true)
          : passengers.some((p) => p.paymentReady && !p.isPaid),
        paymentReferenceId: myBooking?.id ?? rideId,
        events: ride.events.map((e) => ({ ...e, status: e.event })),
        ratings: ride.ratings,
      };
    }
    const driver = ride.driverId ? await this.fetchDriverInfo(ride.driverId, ride) : null;
    const passenger =
      participantUserId && ride.driverId === participantUserId
        ? await this.fetchUserBrief(ride.passengerId)
        : null;
    const detail = this.formatRideDetail(ride);
    const rideRule = await this.commission.get(CommissionServiceType.RIDE);
    const gross = rideDriverGrossCdf(ride);
    const driverNetCdf = Math.round(this.commission.splitGross(gross, rideRule.platformPercent).driverNetCdf);
    const payment = await fetchRidePaymentStatus(rideId);
    const trackingEta = this.computeTrackingEta(ride, driver);
    const timeline = this.buildRideTimeline(ride.status, ride.events);
    const gpsTrace = await this.trackingService.getTrace(TrackingReferenceType.RIDE, rideId);
    return {
      ...detail,
      type: 'RIDE',
      passengerTotalCdf: ride.finalFareCdf ?? ride.estimatedFareCdf ?? 0,
      driverGrossCdf: gross,
      driverNetCdf,
      isPaid: payment.isPaid,
      paymentStatus: payment.paymentStatus,
      paymentMethod: payment.paymentMethod ?? null,
      cashDisputed: payment.cashDisputed === true,
      passengerClaimedPaid: payment.passengerClaimedPaid === true,
      paymentReady: detail.paymentReady && !payment.isPaid,
      ...trackingEta,
      events: ride.events.map((e) => ({ ...e, status: e.event })),
      timeline,
      tracking: timeline,
      gpsTrace,
      canPassengerFinish:
        participantUserId === ride.passengerId &&
        passengerFinishState(
          ride,
          gpsTrace.length ? new Date(gpsTrace[gpsTrace.length - 1].recordedAt) : null,
        ).allowed &&
        !(await this.isScheduledRide(rideId)),
      ratings: ride.ratings,
      // Has the viewer already rated this ride (passenger → driver, driver → passenger)?
      rated: Boolean(participantUserId && ride.ratings.some((r) => r.fromUserId === participantUserId)),
      driver,
      passenger: passenger
        ? {
            name: passenger.name ?? 'Passager',
            phone: passenger.phone ?? '',
          }
        : undefined,
      // Drivers (offered or assigned) see the passenger's note before / during the ride.
      ...(participantUserId && participantUserId !== ride.passengerId
        ? await passengerRatingSummary(this.prisma, ride.passengerId)
        : {}),
    };
  }

  private buildRideTimeline(status: RideStatus, events?: { event: string; createdAt: Date }[]) {
    const steps = [
      { key: RideStatus.SEARCHING, label: 'Recherche' },
      { key: RideStatus.ACCEPTED, label: 'Chauffeur assigné' },
      { key: RideStatus.ACCEPTED, label: 'En route' },
      { key: RideStatus.DRIVER_ARRIVED, label: 'Arrivé' },
      { key: RideStatus.IN_PROGRESS, label: 'En course' },
      { key: RideStatus.COMPLETED, label: 'Terminé' },
    ];
    if (status === RideStatus.CANCELLED) return [{ label: 'Course annulée', done: true }];
    const statusOrder: RideStatus[] = [
      RideStatus.REQUESTED,
      RideStatus.SEARCHING,
      RideStatus.ACCEPTED,
      RideStatus.DRIVER_ARRIVED,
      RideStatus.IN_PROGRESS,
      RideStatus.COMPLETED,
    ];
    const currentIdx = statusOrder.indexOf(status);
    const enRouteIdx = statusOrder.indexOf(RideStatus.ACCEPTED);
    return steps.map((step, idx) => {
      const event = events?.find((e) => e.event === step.key);
      let done = false;
      if (idx === 0) done = currentIdx >= statusOrder.indexOf(RideStatus.SEARCHING);
      else if (idx === 1) done = currentIdx >= enRouteIdx;
      else if (idx === 2) done = currentIdx > enRouteIdx || (currentIdx === enRouteIdx && status === RideStatus.ACCEPTED);
      else if (idx === 3) done = currentIdx >= statusOrder.indexOf(RideStatus.DRIVER_ARRIVED);
      else if (idx === 4) done = currentIdx >= statusOrder.indexOf(RideStatus.IN_PROGRESS);
      else done = currentIdx >= statusOrder.indexOf(RideStatus.COMPLETED);
      return {
        label: step.label,
        done,
        ...(event ? { at: event.createdAt.toISOString() } : {}),
      };
    });
  }

  async getUserRides(userId: string, role: 'passenger' | 'driver', before?: Date) {
    const rideRule = role === 'driver' ? await this.commission.get(CommissionServiceType.RIDE) : null;
    // Paging: rides older than [before] (the oldest one the app already shows).
    const older = before && !Number.isNaN(before.getTime()) ? { createdAt: { lt: before } } : {};
    const rides = await this.prisma.ride.findMany({
      where: role === 'passenger' ? { ...older, passengerId: userId } : { ...older, driverId: userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { sharePassengers: true },
    });
    const sharedCompleted = rides.filter((r) => r.isShared && r.status === RideStatus.COMPLETED);
    const bookingIds =
      role === 'passenger'
        ? sharedCompleted
            .map((r) => r.sharePassengers?.find((p) => p.userId === userId && p.status !== RideSharePassengerStatus.CANCELLED)?.id)
            .filter((id): id is string => Boolean(id))
        : sharedCompleted.flatMap((r) =>
            (r.sharePassengers ?? [])
              .filter((p) => p.status !== RideSharePassengerStatus.CANCELLED)
              .map((p) => p.id),
          );
    const servicePayMap = await fetchServicePaymentStatuses('RIDE_SHARE', bookingIds);
    const soloCompletedIds = rides
      .filter((r) => !r.isShared && r.status === RideStatus.COMPLETED)
      .map((r) => r.id);
    const ridePayMap = await fetchRidePaymentStatuses(soloCompletedIds);

    const data = await Promise.all(
      rides.map(async (ride) => {
        const summary = toRideSummary(ride);
        const driverNetCdf =
          rideRule != null
            ? Math.round(
                this.commission.splitGross(
                  rideDriverGrossCdf(ride),
                  rideRule.platformPercent,
                ).driverNetCdf,
              )
            : undefined;
        if (ride.status !== RideStatus.COMPLETED) {
          return driverNetCdf != null ? { ...summary, driverNetCdf } : summary;
        }
        if (ride.isShared) {
          if (role === 'passenger') {
            const booking = ride.sharePassengers?.find(
              (p) => p.userId === userId && p.status !== RideSharePassengerStatus.CANCELLED,
            );
            const pay = booking ? servicePayMap[booking.id] : undefined;
            return {
              ...summary,
              ...(driverNetCdf != null ? { driverNetCdf } : {}),
              isPaid: pay?.isPaid === true,
              paymentStatus: pay?.paymentStatus ?? null,
              type: 'RIDE_SHARE',
              paymentReferenceId: booking?.id,
            };
          }
          const active = (ride.sharePassengers ?? []).filter(
            (p) => p.status !== RideSharePassengerStatus.CANCELLED,
          );
          const allPaid =
            active.length > 0 && active.every((p) => servicePayMap[p.id]?.isPaid === true);
          return {
            ...summary,
            ...(driverNetCdf != null ? { driverNetCdf } : {}),
            isPaid: allPaid,
            paymentStatus: allPaid ? 'COMPLETED' : 'PENDING',
            type: 'RIDE_SHARE',
          };
        }
        const payment = ridePayMap[ride.id] ?? { isPaid: false, paymentStatus: null };
        return {
          ...summary,
          ...(driverNetCdf != null ? { driverNetCdf } : {}),
          isPaid: payment.isPaid,
          paymentStatus: payment.paymentStatus,
        };
      }),
    );
    return { data, rides: data };
  }

  private computeTrackingEta(
    ride: {
      status: RideStatus;
      pickupLat: number;
      pickupLng: number;
      dropoffLat: number;
      dropoffLng: number;
      driverId: string | null;
      durationMin: number | null;
    },
    driver: { lat?: number | null; lng?: number | null } | null,
  ): { etaMinutes: number | null; driverDistanceKm: number | null } {
    const activeStatuses: RideStatus[] = [RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS];
    if (!ride.driverId || !driver?.lat || !driver?.lng || !activeStatuses.includes(ride.status)) {
      return { etaMinutes: null, driverDistanceKm: null };
    }
    const target =
      ride.status === RideStatus.IN_PROGRESS
        ? { lat: ride.dropoffLat, lng: ride.dropoffLng }
        : { lat: ride.pickupLat, lng: ride.pickupLng };
    const { etaMinutes, driverDistanceKm } = computeDriverEta(driver.lat, driver.lng, target.lat, target.lng);
    return { etaMinutes, driverDistanceKm };
  }

  private async fetchUserBrief(
    userId: string,
  ): Promise<{ name?: string; phone?: string; avatarUrl?: string | null } | null> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return null;
      const user = (await res.json()) as {
        firstName?: string;
        lastName?: string;
        phone?: string;
        avatarUrl?: string | null;
      };
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
      return { name: name || undefined, phone: user.phone, avatarUrl: user.avatarUrl ?? null };
    } catch {
      return null;
    }
  }

  /** Stamp passenger homeCity from pickup (auth). Best-effort — never blocks the ride. */
  private async touchPassengerHomeCity(passengerId: string, city?: string | null) {
    const trimmed = city?.trim();
    if (!passengerId || !trimmed) return;
    try {
      await fetch(serviceUrl('auth', `/internal/users/${passengerId}/home-city`), {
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

  /**
   * Distinct passenger / client IDs active in a service city:
   * rides (pickup), deliveries (pickup), scheduled rides (pickup).
   * Used by admin city filters (even before homeCity was set).
   */
  async listPassengerIdsByCity(city: string, take = 2000): Promise<{ passengerIds: string[]; city: string }> {
    const name = city.trim();
    if (!name) return { passengerIds: [], city: name };
    const area =
      DRC_SERVICE_AREAS.find((a) => a.name.toLowerCase() === name.toLowerCase()) ??
      DRC_SERVICE_AREAS.find((a) => a.id === name.toLowerCase());
    if (!area) return { passengerIds: [], city: name };

    const b = area.bounds;
    const boundTake = Math.min(Math.max(take * 3, 100), 8000);
    const [rideRows, deliveryRows, scheduledRows] = await Promise.all([
      this.prisma.ride.findMany({
        where: {
          pickupLat: { gte: b.minLat, lte: b.maxLat },
          pickupLng: { gte: b.minLng, lte: b.maxLng },
        },
        select: { passengerId: true, pickupLat: true, pickupLng: true },
        orderBy: { createdAt: 'desc' },
        take: boundTake,
      }),
      this.prisma.delivery.findMany({
        where: {
          pickupLat: { gte: b.minLat, lte: b.maxLat },
          pickupLng: { gte: b.minLng, lte: b.maxLng },
        },
        select: { userId: true, pickupLat: true, pickupLng: true },
        orderBy: { createdAt: 'desc' },
        take: boundTake,
      }),
      this.prisma.scheduledRide.findMany({
        where: {
          pickupLat: { gte: b.minLat, lte: b.maxLat },
          pickupLng: { gte: b.minLng, lte: b.maxLng },
        },
        select: { passengerId: true, pickupLat: true, pickupLng: true },
        orderBy: { createdAt: 'desc' },
        take: boundTake,
      }),
    ]);

    const cityKey = area.name.toLowerCase();
    const ids = new Set<string>();
    const pushIfInCity = (userId: string, lat?: number | null, lng?: number | null) => {
      if (ids.size >= take || !userId) return;
      if (lat == null || lng == null) return;
      const resolved = resolveCityFromCoords(lat, lng);
      if (resolved.toLowerCase() === cityKey) ids.add(userId);
    };
    for (const r of rideRows) pushIfInCity(r.passengerId, r.pickupLat, r.pickupLng);
    for (const d of deliveryRows) pushIfInCity(d.userId, d.pickupLat, d.pickupLng);
    for (const s of scheduledRows) pushIfInCity(s.passengerId, s.pickupLat, s.pickupLng);
    return { passengerIds: [...ids], city: area.name };
  }

  /**
   * The vehicle the passenger must look for: the one the driver accepted the ride with,
   * else an active approved vehicle of the ride's category, else the first active one.
   * (It used to be the first vehicle on file — a driver with two vehicles showed the wrong plate.)
   */
  private pickRideVehicle<V extends { id: string; type?: string | null; isActive?: boolean | null; typeApprovalStatus?: string | null }>(
    vehicles: V[],
    ride?: { vehicleId?: string | null; vehicleType?: string | null } | null,
  ): V | undefined {
    if (ride?.vehicleId) {
      const exact = vehicles.find((v) => v.id === ride.vehicleId);
      if (exact) return exact;
    }
    const active = vehicles.filter((v) => v.isActive !== false);
    const approved = active.filter((v) => String(v.typeApprovalStatus ?? '').toUpperCase() === 'APPROVED');
    const wanted = ride?.vehicleType ? String(ride.vehicleType).toUpperCase() : null;
    return (
      (wanted ? approved.find((v) => String(v.type ?? '').toUpperCase() === wanted) : undefined) ??
      approved[0] ??
      active[0] ??
      vehicles[0]
    );
  }

  /** Driver photo for the passenger: a public URL as is, the KYC selfie through the ride. */
  private driverPhotoUrl(avatarUrl: string | null | undefined, rideId?: string): string | null {
    const url = String(avatarUrl ?? '').trim();
    if (!url) return null;
    if (/\/uploads\/kyc\//.test(url)) return rideId ? `/api/rides/${rideId}/driver-photo` : null;
    return /^https?:\/\//.test(url) || url.startsWith('/') ? url : null;
  }

  /** File behind GET /rides/:id/driver-photo — only for the people on the ride. */
  async driverPhotoSource(
    rideId: string,
    userId: string,
  ): Promise<{ kind: 'kyc'; filename: string } | { kind: 'url'; url: string } | null> {
    const ride = await this.prisma.ride.findUnique({
      where: { id: rideId },
      include: { sharePassengers: { select: { userId: true, status: true } } },
    });
    if (!ride?.driverId) return null;
    const onRide =
      ride.passengerId === userId ||
      ride.driverId === userId ||
      ride.sharePassengers.some((p) => p.userId === userId && p.status !== 'CANCELLED');
    if (!onRide) throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    const user = await this.fetchUserBrief(ride.driverId);
    const url = String(user?.avatarUrl ?? '').trim();
    if (!url) return null;
    const kyc = url.match(/\/uploads\/kyc\/([^/?#]+)/);
    if (kyc) return { kind: 'kyc', filename: kyc[1]! };
    return /^https?:\/\//.test(url) ? { kind: 'url', url } : null;
  }

  private async fetchDriverInfo(
    userId: string,
    ride?: { id?: string; vehicleId?: string | null; vehicleType?: string | null } | null,
  ) {
    try {
      const res = await fetch(serviceUrl('driver', `/internal/drivers/${userId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return null;
      const profile = await res.json();
      const user = await this.fetchUserBrief(userId);
      const vehicle = this.pickRideVehicle(
        (profile.vehicles ?? []) as {
          id: string;
          type?: string | null;
          isActive?: boolean | null;
          typeApprovalStatus?: string | null;
          make?: string | null;
          model?: string | null;
          plateNumber?: string | null;
          color?: string | null;
          photoUrls?: unknown;
          imageUrl?: string | null;
        }[],
        ride,
      );
      const vehicleType = vehicle?.type ? toMobileVehicleType(vehicle.type as VehicleType) : undefined;
      // Photos are shown only once SENGA validated the vehicle.
      const vehiclePhotos =
        vehicle && String(vehicle.typeApprovalStatus ?? '').toUpperCase() === 'APPROVED'
          ? vehiclePhotoList(vehicle).slice(0, 4)
          : [];
      const vehicleModel = vehicle ? `${vehicle.make ?? ''} ${vehicle.model ?? ''}`.trim() : undefined;
      return {
        userId: profile.userId,
        name: user?.name ?? `Chauffeur ${userId.slice(0, 6)}`,
        phone: user?.phone ?? '',
        photoUrl: this.driverPhotoUrl(user?.avatarUrl, ride?.id),
        rating: profile.ratingAvg,
        totalRides: profile.totalRides,
        lat: profile.currentLat,
        lng: profile.currentLng,
        plateNumber: vehicle?.plateNumber,
        vehicleType,
        vehicleModel: vehicleModel || undefined,
        vehicleColor: vehicle?.color ?? null,
        vehiclePhotoUrl: vehiclePhotos[0] ?? null,
        vehicle: vehicle
          ? {
              id: vehicle.id,
              type: vehicleType,
              make: vehicle.make,
              model: vehicle.model,
              plate: vehicle.plateNumber,
              color: vehicle.color,
              photoUrls: vehiclePhotos,
            }
          : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * Pool : le paiement vit sur ServicePayment(RIDE_SHARE, bookingId), pas Payment(rideId).
   * Solo : Payment(rideId).
   */
  private async resolvePassengerCompletedPayment(
    ride: { id: string; isShared: boolean },
    passengerId: string,
    bookingId?: string | null,
  ): Promise<RidePaymentStatus & { paymentReferenceId?: string }> {
    if (ride.isShared) {
      let booking =
        bookingId ??
        (
          await this.prisma.rideSharePassenger.findFirst({
            where: {
              rideId: ride.id,
              userId: passengerId,
              status: { not: RideSharePassengerStatus.CANCELLED },
            },
            select: { id: true },
          })
        )?.id;
      if (!booking) {
        // Pas de booking actif pour cet utilisateur → ne pas bloquer sur Payment parent.
        return { rideId: ride.id, isPaid: true, paymentStatus: null };
      }
      const pay = await fetchServicePaymentStatus('RIDE_SHARE', booking);
      return {
        rideId: ride.id,
        isPaid: pay.isPaid === true,
        paymentStatus: pay.paymentStatus,
        paymentReferenceId: booking,
      };
    }
    const pay = await fetchRidePaymentStatus(ride.id);
    return { ...pay, paymentReferenceId: ride.id };
  }

  private async assertNoUnpaidCompletedRide(passengerId: string) {
    const completed = await this.prisma.ride.findMany({
      where: { passengerId, status: RideStatus.COMPLETED },
      orderBy: { completedAt: 'desc' },
      take: 5,
      select: {
        id: true,
        isShared: true,
        completedAt: true,
        pickupAddress: true,
        dropoffAddress: true,
        finalFareCdf: true,
        estimatedFareCdf: true,
      },
    });
    for (const ride of completed) {
      const pay = await this.resolvePassengerCompletedPayment(ride, passengerId);
      // Soft cash: PENDING espèces sans litige → passager libre ; litige ou autre méthode → bloque.
      if (isHardUnpaidBlock(pay)) {
        // Say which ride and what to do (the generic text spoke of a dispute even when the
        // passenger had simply never paid).
        const when = ride.completedAt
          ? ride.completedAt.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', timeZone: 'Africa/Kinshasa' })
          : '';
        const trip = `${ride.pickupAddress ?? 'Départ'} → ${ride.dropoffAddress ?? 'Arrivée'}`;
        const amount = formatCdf(ride.finalFareCdf ?? ride.estimatedFareCdf ?? 0);
        const disputed = (pay as { cashDisputed?: boolean }).cashDisputed === true;
        throw new MovaHttpException(
          MovaErrorCode.RIDE_UNPAID_PENDING,
          HttpStatus.CONFLICT,
          disputed
            ? `Le chauffeur signale ne pas avoir reçu le paiement de la course du ${when} (${trip}, ${amount}). Payez-la, déclarez « J'ai payé en espèces », ou contactez le support.`
            : `La course du ${when} (${trip}, ${amount}) n'est pas réglée. Ouvrez-la dans votre historique pour la payer. Déjà payé en espèces au chauffeur ? Choisissez « Espèces » : rien ne sera prélevé, il confirmera.`,
        );
      }
    }
    // Joiners Pool (pas host) : bookings DROPPED_OFF / course terminée
    const joinerBookings = await this.prisma.rideSharePassenger.findMany({
      where: {
        userId: passengerId,
        status: RideSharePassengerStatus.DROPPED_OFF,
        ride: { status: RideStatus.COMPLETED, passengerId: { not: passengerId } },
      },
      orderBy: { droppedOffAt: 'desc' },
      take: 5,
      select: { id: true, rideId: true },
    });
    for (const booking of joinerBookings) {
      const pay = await fetchServicePaymentStatus('RIDE_SHARE', booking.id);
      if (isHardUnpaidBlock(pay)) {
        throw new MovaHttpException(MovaErrorCode.RIDE_UNPAID_PENDING, HttpStatus.CONFLICT);
      }
    }
  }

  async findPassengerUnpaidRide(passengerId: string) {
    const rides = await this.prisma.ride.findMany({
      where: { passengerId, status: RideStatus.COMPLETED },
      orderBy: { completedAt: 'desc' },
      take: 5,
    });
    for (const ride of rides) {
      const payment = await this.resolvePassengerCompletedPayment(
        { id: ride.id, isShared: ride.isShared },
        passengerId,
      );
      // Dialog booking : uniquement les blocages durs (litige cash / non-cash unpaid).
      if (isHardUnpaidBlock(payment)) {
        return {
          ride: {
            ...this.formatRideDetail(ride),
            isPaid: false,
            paymentStatus: payment.paymentStatus,
            cashDisputed: payment.cashDisputed === true,
            ...(ride.isShared
              ? { type: 'RIDE_SHARE', paymentReferenceId: payment.paymentReferenceId }
              : {}),
          },
        };
      }
    }
    const joinerBookings = await this.prisma.rideSharePassenger.findMany({
      where: {
        userId: passengerId,
        status: RideSharePassengerStatus.DROPPED_OFF,
        ride: { status: RideStatus.COMPLETED, passengerId: { not: passengerId } },
      },
      orderBy: { droppedOffAt: 'desc' },
      take: 5,
      include: { ride: true },
    });
    for (const booking of joinerBookings) {
      const pay = await fetchServicePaymentStatus('RIDE_SHARE', booking.id);
      if (isHardUnpaidBlock(pay)) {
        return {
          ride: {
            ...this.formatRideDetail(booking.ride),
            isPaid: false,
            paymentStatus: pay.paymentStatus,
            cashDisputed: pay.cashDisputed === true,
            type: 'RIDE_SHARE',
            paymentReferenceId: booking.id,
          },
        };
      }
    }
    return { ride: null };
  }

  private formatRideDetail(ride: {
    id: string;
    passengerId: string;
    driverId: string | null;
    vehicleId: string | null;
    status: RideStatus;
    vehicleType: VehicleType;
    pickupLat: number;
    pickupLng: number;
    pickupAddress: string | null;
    dropoffLat: number;
    dropoffLng: number;
    dropoffAddress: string | null;
    estimatedFareCdf: number | null;
    finalFareCdf: number | null;
    distanceKm: number | null;
    durationMin: number | null;
    acceptedAt?: Date | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
    cancelledAt?: Date | null;
    cancelReason?: string | null;
    completionPin?: string | null;
    roundTrip?: boolean;
    roundTripLeg?: RoundTripLeg | null;
    passengerCount?: number | null;
    riderName?: string | null;
    riderPhone?: string | null;
    insuranceFeeCdf?: number | null;
    proposedFareCdf?: number | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    const priceCdf = ride.finalFareCdf ?? ride.estimatedFareCdf ?? 0;
    const mobileStatus = toMobileRideStatus(ride.status);
    const tripEtaMinutes = ride.durationMin ? Math.ceil(ride.durationMin) : null;
    const resolvedDistanceKm = tripDistanceKm(
      ride.pickupLat,
      ride.pickupLng,
      ride.dropoffLat,
      ride.dropoffLng,
      ride.distanceKm,
    );
    const roundTrip = ride.roundTrip === true;
    const roundTripLeg = ride.roundTripLeg ?? null;
    const onReturn = roundTrip && roundTripLeg === RoundTripLeg.RETURN;
    // Navigation active : aller → dropoff ; retour → pickup d'origine.
    const activeDestLat = onReturn ? ride.pickupLat : ride.dropoffLat;
    const activeDestLng = onReturn ? ride.pickupLng : ride.dropoffLng;
    const activeDestAddress = onReturn
      ? ride.pickupAddress ?? 'Point de départ'
      : ride.dropoffAddress;
    return {
      id: ride.id,
      passengerId: ride.passengerId,
      driverId: ride.driverId,
      vehicleId: ride.vehicleId,
      status: mobileStatus,
      internalStatus: ride.status,
      vehicleType: toMobileVehicleType(ride.vehicleType),
      passengerCount: ride.passengerCount ?? 1,
      riderName: ride.riderName ?? null,
      riderPhone: ride.riderPhone ?? null,
      insuranceFeeCdf: ride.insuranceFeeCdf ?? null,
      proposedFareCdf: ride.proposedFareCdf ?? null,
      pickupLat: ride.pickupLat,
      pickupLng: ride.pickupLng,
      pickupAddress: ride.pickupAddress,
      dropoffLat: ride.dropoffLat,
      dropoffLng: ride.dropoffLng,
      dropoffAddress: ride.dropoffAddress,
      estimatedFareCdf: ride.estimatedFareCdf,
      finalFareCdf: ride.finalFareCdf,
      priceCdf,
      totalCdf: priceCdf,
      totalFormatted: formatCdf(priceCdf),
      distanceKm: resolvedDistanceKm,
      durationMin: tripEtaMinutes,
      etaMinutes: tripEtaMinutes,
      tripEtaMinutes,
      currency: MARKET_RDC.currency,
      paymentReady: mobileStatus === 'COMPLETED',
      isPaid: false,
      acceptedAt: ride.acceptedAt,
      startedAt: ride.startedAt,
      completedAt: ride.completedAt,
      cancelledAt: ride.cancelledAt,
      cancelReason: ride.cancelReason,
      completionPin: ride.completionPin ?? undefined,
      createdAt: ride.createdAt,
      updatedAt: ride.updatedAt,
      roundTrip,
      roundTripLeg,
      roundTripPhase: onReturn ? 'RETURN' : roundTrip ? 'OUTBOUND' : null,
      roundTripLabel: roundTrip
        ? onReturn
          ? 'Aller-retour · Retour'
          : 'Aller-retour · Aller'
        : null,
      activeDestinationLat: activeDestLat,
      activeDestinationLng: activeDestLng,
      activeDestinationAddress: activeDestAddress,
      ...canCancelRide({ status: mobileStatus, actor: 'passenger' }),
      ...(() => {
        const driver = canCancelRide({ status: mobileStatus, actor: 'driver' });
        return {
          canDriverCancel: driver.canCancel,
          driverCancelBlockReason: driver.cancelBlockReason,
        };
      })(),
    };
  }

  private deliveryDriverGross(d: {
    type: DeliveryType;
    finalPriceCdf: number | null;
    estimatedPriceCdf: number | null;
    items: unknown;
  }) {
    return deliveryDriverGross(d);
  }

  async getFoodDeliverySettlement(deliveryId: string) {
    const d = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { events: { orderBy: { createdAt: 'asc' } }, restaurant: true },
    });
    const empty = (deliveryType: string | null = null) => ({
      referenceType: 'DELIVERY' as const,
      referenceId: deliveryId,
      deliveryType,
      totalPaidCdf: 0,
      platformFeeCdf: 0,
      driver: null as { userId: string; grossCdf: number; netCdf: number; platformFeeCdf: number } | null,
      restaurants: [] as {
        restaurantId: string;
        ownerUserId: string | null;
        grossCdf: number;
        netCdf: number;
        platformFeeCdf: number;
      }[],
    });
    if (!d) return empty();
    if (d.type !== DeliveryType.FOOD) return empty(d.type);

    const totalPaidCdf = d.finalPriceCdf ?? d.estimatedPriceCdf ?? 0;
    const metadata = parseOrderPlacedMetadata(d.events);
    const pools = computeFoodSettlementPools({ totalPaidCdf, items: d.items, metadata });
    const [foodRule, deliveryRule] = await Promise.all([
      this.commission.get(CommissionServiceType.FOOD),
      this.commission.get(CommissionServiceType.DELIVERY),
    ]);

    const restaurantIds = [
      ...new Set(
        [...pools.shares.map((s) => s.restaurantId), d.restaurantId].filter((id): id is string => Boolean(id)),
      ),
    ];
    const restaurantRows = restaurantIds.length
      ? await this.prisma.restaurant.findMany({ where: { id: { in: restaurantIds } } })
      : d.restaurant
        ? [d.restaurant]
        : [];

    const restaurants: {
      restaurantId: string;
      ownerUserId: string | null;
      grossCdf: number;
      netCdf: number;
      platformFeeCdf: number;
    }[] = [];
    // Modèle par absorption : la remise est supportée uniquement par la partie qui la finance
    // (restaurant si PARTNER, SENGA si PLATFORM, les deux si SHARED). Le livreur n'absorbe jamais
    // la promo. On part des montants bruts (sans mise à l'échelle proportionnelle) et la commission
    // plateforme est le résidu, garantissant : restaurants + livreur + plateforme = montant payé.
    const partnerDiscount = metadata.partnerDiscountCdf ?? 0;
    const useCatalogMarkupModel =
      metadata.itemsPartnerSubtotalCdf != null ||
      metadata.itemsMarkupCdf != null ||
      (Array.isArray(d.items) &&
        d.items.some(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            ('partnerUnitPriceCdf' in entry ||
              (Array.isArray((entry as { items?: unknown }).items) &&
                (entry as { items: unknown[] }).items.some(
                  (it) => it && typeof it === 'object' && 'partnerUnitPriceCdf' in it,
                ))),
        ));

    const shares = computeFoodShares({
      totalPaidCdf,
      restaurants: pools.shares
        .map((share) => ({ restaurantId: share.restaurantId ?? d.restaurantId, itemsGrossCdf: share.itemsGrossCdf }))
        .filter((share): share is { restaurantId: string; itemsGrossCdf: number } =>
          Boolean(share.restaurantId) && share.itemsGrossCdf > 0,
        ),
      catalogMarkupModel: useCatalogMarkupModel,
      foodPercent: foodRule.platformPercent,
      deliveryPercent: deliveryRule.platformPercent,
      partnerDiscountCdf: partnerDiscount,
      discountRestaurantId: d.restaurantId,
      deliveryFeeGrossCdf: pools.deliveryFeeGross,
      // A restaurant fleet earns the delivery fee even without a SENGA courier on the order.
      hasCourier: Boolean(d.driverId) || d.courierSource === 'RESTAURANT',
    });
    for (const share of shares.restaurants) {
      const row = restaurantRows.find((r) => r.id === share.restaurantId);
      restaurants.push({ ...share, ownerUserId: row?.ownerUserId ?? null });
    }
    const deliveryGross = pools.deliveryFeeGross;
    const driverSplit = { platformFeeCdf: shares.courierPlatformFeeCdf };
    const driverNet = shares.courierNetCdf;
    const platformFeeCdf = shares.platformFeeCdf;
    if (!d.driverId && d.courierSource === 'RESTAURANT' && restaurants.length > 0) {
      restaurants[0] = { ...restaurants[0], netCdf: restaurants[0].netCdf + driverNet };
    }

    const raw = {
      referenceType: 'DELIVERY' as const,
      referenceId: deliveryId,
      deliveryType: 'FOOD' as const,
      totalPaidCdf,
      platformFeeCdf,
      driver: d.driverId
        ? {
            userId: d.driverId,
            grossCdf: Math.round(deliveryGross),
            netCdf: driverNet,
            platformFeeCdf: driverSplit.platformFeeCdf,
          }
        : null,
      restaurants,
    };
    // Flotte resto : frais de livraison → restaurant (pas le pool livreurs SENGA).
    return applyOwnCourierRouting(raw, d.courierSource);
  }

  /**
   * Settlement location partenaire : part propriétaire (88 %) + commission SENGA (12 %)
   * + éventuel frais logistique chauffeur MOVA_DRIVER (séparé, commission RENTAL sur surcharge).
   */
  async getRentalSettlement(referenceId: string) {
    const r = await this.prisma.rentalInquiry.findUnique({
      where: { id: referenceId },
      include: { vehicle: true },
    });
    const empty = {
      referenceType: 'RENTAL' as const,
      referenceId,
      ownerUserId: null as string | null,
      partnerNetCdf: 0,
      platformFeeCdf: 0,
      subtotalGrossCdf: 0,
      depositCdf: 0,
      logistics: null as {
        driverId: string;
        grossCdf: number;
        netCdf: number;
        platformFeeCdf: number;
      } | null,
    };
    if (!r) return empty;

    const rentalRule = await this.commission.get(CommissionServiceType.RENTAL);
    const display = computeRentalPartnerDisplay({
      totalCdf: r.totalCdf,
      estimatedPriceCdf: r.estimatedPriceCdf,
      discountCdf: r.discountCdf,
      partnerDiscountCdf: r.partnerDiscountCdf,
      depositCdf: r.vehicle?.depositCdf ?? 0,
      promoCode: r.promoCode,
      platformPercent: rentalRule.platformPercent,
    });
    const ownerUserId = r.vehicle?.ownerUserId ?? null;

    let logistics: typeof empty.logistics = null;
    if (
      r.logisticsMode === 'MOVA_DRIVER' &&
      r.driverId &&
      (r.status === RentalInquiryStatus.RETURNED ||
        r.status === RentalInquiryStatus.PAID ||
        r.status === RentalInquiryStatus.CLOSED)
    ) {
      const rule = await this.commission.get(CommissionServiceType.RENTAL);
      const gross = this.platformConfig.get().interCity.baseSurchargeCdf * 2;
      const split = this.commission.splitGross(gross, rule.platformPercent);
      logistics = {
        driverId: r.driverId,
        grossCdf: Math.round(gross),
        netCdf: Math.round(split.driverNetCdf),
        platformFeeCdf: split.platformFeeCdf,
      };
    }

    return {
      referenceType: 'RENTAL' as const,
      referenceId,
      ownerUserId,
      partnerNetCdf: display.partnerNetCdf,
      platformFeeCdf: display.platformFeeCdf,
      subtotalGrossCdf: display.subtotalGrossCdf,
      depositCdf: display.depositCdf,
      rentalPaidCdf: Math.max(0, (r.totalCdf ?? r.estimatedPriceCdf ?? 0) - display.depositCdf),
      logistics,
    };
  }

  async getRidePayout(rideId: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride || ride.status !== RideStatus.COMPLETED || !ride.driverId) {
      return { rideId, driverId: ride?.driverId ?? null, driverNetCdf: 0, grossCdf: 0 };
    }
    // Course Pool : payouts par booking RIDE_SHARE uniquement (évite double crédit).
    if (ride.isShared) {
      return { rideId, driverId: ride.driverId, driverNetCdf: 0, grossCdf: 0, isShared: true };
    }
    const rule = await this.commission.get(CommissionServiceType.RIDE);
    const gross = rideDriverGrossCdf(ride);
    // SENGA Plus driver plan: lower commission (feeReductionPercent of the platform's share).
    let platformPercent = rule.platformPercent;
    if (this.platformConfig.get().automations.subscriptions.enabled) {
      const plan = await fetchActivePlan(ride.driverId, 'DRIVER');
      const cut = Math.min(100, Math.max(0, Number(plan?.feeReductionPercent) || 0));
      if (cut > 0) platformPercent = Math.round(platformPercent * (1 - cut / 100) * 100) / 100;
    }
    const { driverNetCdf } = this.commission.splitGross(gross, platformPercent);
    return { rideId, driverId: ride.driverId, driverNetCdf, grossCdf: gross, platformPercent };
  }

  async getServicePayout(referenceType: string, referenceId: string) {
    const type = referenceType.toUpperCase();
    switch (type) {
      case 'RIDE':
        return this.getRidePayout(referenceId);
      case 'RIDE_SHARE': {
        const booking = await this.prisma.rideSharePassenger.findUnique({
          where: { id: referenceId },
          include: { ride: true },
        });
        if (
          !booking?.ride?.driverId ||
          (booking.status !== 'DROPPED_OFF' && booking.ride.status !== RideStatus.COMPLETED)
        ) {
          return {
            referenceType: type,
            referenceId,
            driverId: booking?.ride?.driverId ?? null,
            driverNetCdf: 0,
          };
        }
        const rule = await this.commission.get(CommissionServiceType.RIDE);
        const bookingCount = await this.prisma.rideSharePassenger.count({
          where: { rideId: booking.rideId },
        });
        const gross = rideShareBookingDriverGrossCdf(
          booking.fareCdf,
          booking.ride.discountCdf,
          bookingCount,
        );
        return {
          referenceType: type,
          referenceId,
          driverId: booking.ride.driverId,
          driverNetCdf: this.commission.splitGross(gross, rule.platformPercent).driverNetCdf,
          grossCdf: gross,
        };
      }
      case 'DELIVERY': {
        const d = await this.prisma.delivery.findUnique({ where: { id: referenceId } });
        if (!d || d.status !== DeliveryStatus.DELIVERED || !d.driverId) {
          return { referenceType: type, referenceId, driverId: d?.driverId ?? null, driverNetCdf: 0 };
        }
        if (d.type === DeliveryType.FOOD) {
          const settlement = await this.getFoodDeliverySettlement(referenceId);
          return {
            referenceType: type,
            referenceId,
            driverId: settlement.driver?.userId ?? d.driverId,
            driverNetCdf: settlement.driver?.netCdf ?? 0,
            grossCdf: settlement.driver?.grossCdf ?? settlement.driver?.netCdf ?? 0,
          };
        }
        const rule = await this.commission.get(CommissionServiceType.DELIVERY);
        const gross = this.deliveryDriverGross(d);
        return {
          referenceType: type,
          referenceId,
          driverId: d.driverId,
          driverNetCdf: this.commission.splitGross(gross, rule.platformPercent).driverNetCdf,
          grossCdf: gross,
        };
      }
      case 'ERRAND': {
        const o = await this.prisma.errandOrder.findUnique({ where: { id: referenceId } });
        if (!o || o.status !== ErrandOrderStatus.COMPLETED || !o.driverId) {
          return { referenceType: type, referenceId, driverId: o?.driverId ?? null, driverNetCdf: 0 };
        }
        const rule = await this.commission.get(CommissionServiceType.ERRAND);
        const feeGross = rideDriverGrossCdf({
          finalPriceCdf: o.finalPriceCdf,
          estimatedPriceCdf: o.estimatedPriceCdf,
          discountCdf: o.discountCdf,
        });
        // Budget paid upfront but not spent: it goes back to the customer, not to SENGA.
        const feeCharged = o.finalPriceCdf ?? o.estimatedPriceCdf;
        const paidUpfront = o.escrowAmountCdf ?? feeCharged + (o.budgetCdf ?? o.purchaseTotalCdf ?? 0);
        const customerRefundCdf =
          o.purchaseTotalCdf != null ? Math.max(0, Math.round(paidUpfront - feeCharged - o.purchaseTotalCdf)) : 0;
        return {
          referenceType: type,
          referenceId,
          driverId: o.driverId,
          // Commission on the fee only; purchases paid back in full.
          driverNetCdf: errandDriverNetCdf(feeGross, o.purchaseTotalCdf, rule.platformPercent),
          grossCdf: feeGross + (o.purchaseTotalCdf ?? 0),
          customerRefundCdf,
        };
      }
      case 'MOVING': {
        const m = await this.prisma.movingRequest.findUnique({ where: { id: referenceId } });
        if (!m || m.status !== MovingRequestStatus.COMPLETED || !m.driverId) {
          return { referenceType: type, referenceId, driverId: m?.driverId ?? null, driverNetCdf: 0 };
        }
        const rule = await this.commission.get(CommissionServiceType.MOVING);
        const gross = rideDriverGrossCdf(m);
        return {
          referenceType: type,
          referenceId,
          driverId: m.driverId,
          driverNetCdf: this.commission.splitGross(gross, rule.platformPercent).driverNetCdf,
          grossCdf: gross,
        };
      }
      case 'RENTAL': {
        const r = await this.prisma.rentalInquiry.findUnique({
          where: { id: referenceId },
          include: { vehicle: true },
        });
        if (
          !r ||
          !r.driverId ||
          r.logisticsMode !== 'MOVA_DRIVER' ||
          (r.status !== RentalInquiryStatus.RETURNED && r.status !== RentalInquiryStatus.PAID)
        ) {
          return { referenceType: type, referenceId, driverId: r?.driverId ?? null, driverNetCdf: 0 };
        }
        const rule = await this.commission.get(CommissionServiceType.RENTAL);
        const gross = this.platformConfig.get().interCity.baseSurchargeCdf * 2;
        return {
          referenceType: type,
          referenceId,
          driverId: r.driverId,
          driverNetCdf: this.commission.splitGross(gross, rule.platformPercent).driverNetCdf,
          grossCdf: gross,
        };
      }
      case 'CARPOOL': {
        const booking = await this.prisma.carpoolPassenger.findUnique({
          where: { id: referenceId },
          include: { trip: true },
        });
        const t = booking?.trip ?? (await this.prisma.carpoolTrip.findUnique({ where: { id: referenceId } }));
        if (!t || t.status !== 'COMPLETED' || !t.driverId) {
          return { referenceType: type, referenceId, driverId: t?.driverId ?? null, driverNetCdf: 0 };
        }
        const rule = await this.commission.get(CommissionServiceType.CARPOOL);
        const seats = booking?.seats ?? Math.max(t.seatsTotal - t.seatsAvailable, 1);
        const gross = t.pricePerSeatCdf * seats;
        return {
          referenceType: type,
          referenceId,
          driverId: t.driverId,
          driverNetCdf: this.commission.splitGross(gross, rule.platformPercent).driverNetCdf,
          grossCdf: gross,
        };
      }
      case 'SCHEDULED': {
        const s = await this.prisma.scheduledRide.findUnique({ where: { id: referenceId } });
        if (!s || s.status !== ScheduledRideStatus.COMPLETED || !s.driverId) {
          return { referenceType: type, referenceId, driverId: s?.driverId ?? null, driverNetCdf: 0 };
        }
        const rule = await this.commission.get(CommissionServiceType.RIDE);
        const gross = rideDriverGrossCdf(s);
        return {
          referenceType: type,
          referenceId,
          driverId: s.driverId,
          driverNetCdf: this.commission.splitGross(gross, rule.platformPercent).driverNetCdf,
          grossCdf: gross,
        };
      }
      default:
        return { referenceType: type, referenceId, driverId: null, driverNetCdf: 0 };
    }
  }

  async getDriverPayoutItems(
    driverUserId: string,
    opts?: { from?: Date; to?: Date; referenceType?: string; q?: string; skip?: number; take?: number },
  ) {
    const [rides, poolBookings, deliveries, movings, errands, rentals, carpools, scheduled, rideRule, deliveryRule, movingRule, errandRule, rentalRule, carpoolRule] =
      await Promise.all([
      this.prisma.ride.findMany({
        where: { driverId: driverUserId, status: RideStatus.COMPLETED, isShared: false },
      }),
      this.prisma.rideSharePassenger.findMany({
        where: {
          status: RideSharePassengerStatus.DROPPED_OFF,
          ride: { driverId: driverUserId, isShared: true, status: RideStatus.COMPLETED },
        },
        include: { ride: true },
      }),
      this.prisma.delivery.findMany({ where: { driverId: driverUserId, status: DeliveryStatus.DELIVERED } }),
      this.prisma.movingRequest.findMany({ where: { driverId: driverUserId, status: MovingRequestStatus.COMPLETED } }),
      this.prisma.errandOrder.findMany({ where: { driverId: driverUserId, status: ErrandOrderStatus.COMPLETED } }),
      this.prisma.rentalInquiry.findMany({
        where: {
          driverId: driverUserId,
          logisticsMode: 'MOVA_DRIVER',
          status: { in: [RentalInquiryStatus.RETURNED, RentalInquiryStatus.PAID] },
        },
      }),
      this.prisma.carpoolTrip.findMany({ where: { driverId: driverUserId, status: 'COMPLETED' } }),
      this.prisma.scheduledRide.findMany({ where: { driverId: driverUserId, status: ScheduledRideStatus.COMPLETED } }),
      this.commission.get(CommissionServiceType.RIDE),
      this.commission.get(CommissionServiceType.DELIVERY),
      this.commission.get(CommissionServiceType.MOVING),
      this.commission.get(CommissionServiceType.ERRAND),
      this.commission.get(CommissionServiceType.RENTAL),
      this.commission.get(CommissionServiceType.CARPOOL),
    ]);
    const rideNet = (gross: number, pct: number) => this.commission.splitGross(gross, pct).driverNetCdf;

    const items = [
      ...rides.map((r) => ({
        referenceType: 'RIDE',
        referenceId: r.id,
        label: `${r.pickupAddress ?? 'Départ'} → ${r.dropoffAddress ?? 'Arrivée'}`,
        driverNetCdf: Math.round(rideNet(rideDriverGrossCdf(r), rideRule.platformPercent)),
        completedAt: r.completedAt?.toISOString() ?? null,
      })),
      ...poolBookings.map((b) => {
        const siblings = poolBookings.filter((x) => x.rideId === b.rideId).length;
        const gross = rideShareBookingDriverGrossCdf(b.fareCdf ?? 0, b.ride.discountCdf, siblings);
        return {
          referenceType: 'RIDE_SHARE',
          referenceId: b.id,
          label: `Pool · ${b.pickupAddress ?? 'Départ'} → ${b.dropoffAddress ?? 'Arrivée'}`,
          driverNetCdf: Math.round(rideNet(gross, rideRule.platformPercent)),
          completedAt: (b.droppedOffAt ?? b.ride.completedAt)?.toISOString() ?? null,
        };
      }),
      ...deliveries.map((d) => ({
        referenceType: 'DELIVERY',
        referenceId: d.id,
        label:
          d.type === 'FOOD'
            ? `Repas · ${d.pickupAddress ?? d.dropoffAddress ?? 'Livraison'}`
            : `${d.type ?? 'Livraison'} · ${d.pickupAddress ?? ''} → ${d.dropoffAddress ?? d.deliveryAddress ?? ''}`,
        driverNetCdf: Math.round(rideNet(this.deliveryDriverGross(d), deliveryRule.platformPercent)),
        completedAt: d.deliveredAt?.toISOString() ?? null,
        deliveryType: d.type,
      })),
      ...movings.map((m) => ({
        referenceType: 'MOVING',
        referenceId: m.id,
        label: `Déménagement · ${m.pickupAddress ?? m.dropoffAddress ?? ''}`,
        driverNetCdf: Math.round(rideNet(rideDriverGrossCdf(m), movingRule.platformPercent)),
        completedAt: m.completedAt?.toISOString() ?? null,
      })),
      ...errands.map((e) => ({
        referenceType: 'ERRAND',
        referenceId: e.id,
        label: e.description?.toString() ?? 'Courses & commissions',
        driverNetCdf: errandDriverNetCdf(
          rideDriverGrossCdf({
            finalPriceCdf: e.finalPriceCdf,
            estimatedPriceCdf: e.estimatedPriceCdf,
            discountCdf: e.discountCdf,
          }),
          e.purchaseTotalCdf,
          errandRule.platformPercent,
        ),
        completedAt: e.completedAt?.toISOString() ?? null,
      })),
      ...rentals.map((r) => ({
        referenceType: 'RENTAL',
        referenceId: r.id,
        label: `Location · ${r.pickupAddress ?? r.pickupCity ?? ''}`,
        driverNetCdf: Math.round(rideNet(this.platformConfig.get().interCity.baseSurchargeCdf * 2, rentalRule.platformPercent)),
        completedAt: r.updatedAt.toISOString(),
      })),
      ...carpools.map((t) => {
        const booked = t.seatsTotal - t.seatsAvailable;
        return {
          referenceType: 'CARPOOL',
          referenceId: t.id,
          label: `Covoiturage · ${t.fromCity ?? t.pickupAddress ?? ''} → ${t.toCity ?? t.dropoffAddress ?? ''}`,
          driverNetCdf: Math.round(rideNet(t.pricePerSeatCdf * Math.max(booked, 1), carpoolRule.platformPercent)),
          completedAt: t.updatedAt.toISOString(),
        };
      }),
      ...scheduled.map((s) => ({
        referenceType: 'SCHEDULED',
        referenceId: s.id,
        label: `Planifiée · ${s.pickupAddress ?? ''} → ${s.dropoffAddress ?? ''}`,
        driverNetCdf: Math.round(rideNet(rideDriverGrossCdf(s), rideRule.platformPercent)),
        completedAt: s.updatedAt.toISOString(),
      })),
    ]
      .filter((item) => {
        if (!item.completedAt) return false;
        const at = new Date(item.completedAt);
        if (opts?.from && at < opts.from) return false;
        if (opts?.to) {
          const end = new Date(opts.to);
          end.setHours(23, 59, 59, 999);
          if (at > end) return false;
        }
        if (opts?.referenceType && opts.referenceType !== 'ALL') {
          const t = opts.referenceType.toUpperCase();
          if (t === 'RIDE' && item.referenceType !== 'RIDE' && item.referenceType !== 'SCHEDULED' && item.referenceType !== 'RIDE_SHARE') return false;
          if (t === 'DELIVERY' && item.referenceType !== 'DELIVERY' && item.referenceType !== 'ERRAND') return false;
          if (t === 'MISSION') {
            const missionTypes = new Set(['MOVING', 'RENTAL', 'CARPOOL']);
            if (!missionTypes.has(item.referenceType)) return false;
          } else if (t !== 'RIDE' && t !== 'DELIVERY' && item.referenceType !== t) return false;
        }
        if (opts?.q?.trim()) {
          const hay = `${item.label ?? ''} ${item.referenceId ?? ''}`.toLowerCase();
          if (!hay.includes(opts.q.trim().toLowerCase())) return false;
        }
        return true;
      })
      .sort((a, b) => new Date(b.completedAt!).getTime() - new Date(a.completedAt!).getTime());

    const totalNet = items.reduce((sum, i) => sum + (i.driverNetCdf ?? 0), 0);
    const skip = Math.max(0, opts?.skip ?? 0);
    const take = Math.min(Math.max(1, opts?.take ?? 50), 100);

    return {
      items: items.slice(skip, skip + take),
      pagination: { total: items.length, skip, take },
      summary: { netCdf: Math.round(totalNet), count: items.length },
    };
  }

  async getDriverEarnings(driverUserId: string) {
    const [rides, deliveries, movings, errands, rentals, carpools, scheduled, rideRule, deliveryRule, movingRule, errandRule, rentalRule, carpoolRule] =
      await Promise.all([
      this.prisma.ride.findMany({ where: { driverId: driverUserId, status: RideStatus.COMPLETED } }),
      this.prisma.delivery.findMany({ where: { driverId: driverUserId, status: DeliveryStatus.DELIVERED } }),
      this.prisma.movingRequest.findMany({ where: { driverId: driverUserId, status: MovingRequestStatus.COMPLETED } }),
      this.prisma.errandOrder.findMany({ where: { driverId: driverUserId, status: ErrandOrderStatus.COMPLETED } }),
      this.prisma.rentalInquiry.findMany({
        where: {
          driverId: driverUserId,
          logisticsMode: 'MOVA_DRIVER',
          status: { in: [RentalInquiryStatus.RETURNED, RentalInquiryStatus.PAID] },
        },
      }),
      this.prisma.carpoolTrip.findMany({ where: { driverId: driverUserId, status: 'COMPLETED' } }),
      this.prisma.scheduledRide.findMany({ where: { driverId: driverUserId, status: ScheduledRideStatus.COMPLETED } }),
      this.commission.get(CommissionServiceType.RIDE),
      this.commission.get(CommissionServiceType.DELIVERY),
      this.commission.get(CommissionServiceType.MOVING),
      this.commission.get(CommissionServiceType.ERRAND),
      this.commission.get(CommissionServiceType.RENTAL),
      this.commission.get(CommissionServiceType.CARPOOL),
    ]);
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(startOfDay);
    startOfWeek.setDate(startOfWeek.getDate() - startOfWeek.getDay());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const net = (gross: number, pct: number) => this.commission.splitGross(gross, pct).driverNetCdf;

    const sumRides = (from: Date) =>
      rides
        .filter((r) => r.completedAt && r.completedAt >= from)
        .reduce((a, r) => a + net(rideDriverGrossCdf(r), rideRule.platformPercent), 0);
    const sumDeliveries = (from: Date) =>
      deliveries
        .filter((d) => d.deliveredAt && d.deliveredAt >= from)
        .reduce((a, d) => a + net(this.deliveryDriverGross(d), deliveryRule.platformPercent), 0);
    const sumMovings = (from: Date) =>
      movings
        .filter((m) => m.completedAt && m.completedAt >= from)
        .reduce((a, m) => a + net(rideDriverGrossCdf(m), movingRule.platformPercent), 0);
    const sumErrands = (from: Date) =>
      errands
        .filter((e) => e.completedAt && e.completedAt >= from)
        .reduce(
          (a, e) =>
            a +
            errandDriverNetCdf(
              rideDriverGrossCdf({
                finalPriceCdf: e.finalPriceCdf,
                estimatedPriceCdf: e.estimatedPriceCdf,
                discountCdf: e.discountCdf,
              }),
              e.purchaseTotalCdf,
              errandRule.platformPercent,
            ),
          0,
        );
    const sumRentals = (from: Date) =>
      rentals
        .filter((r) => r.updatedAt >= from)
        .reduce((a, _r) => a + net(this.platformConfig.get().interCity.baseSurchargeCdf * 2, rentalRule.platformPercent), 0);
    const sumCarpools = (from: Date) =>
      carpools
        .filter((t) => t.updatedAt >= from)
        .reduce((a, t) => {
          const booked = t.seatsTotal - t.seatsAvailable;
          return a + net(t.pricePerSeatCdf * Math.max(booked, 1), carpoolRule.platformPercent);
        }, 0);
    const sumScheduled = (from: Date) =>
      scheduled
        .filter((s) => s.updatedAt >= from)
        .reduce((a, s) => a + net(rideDriverGrossCdf(s), rideRule.platformPercent), 0);
    const sumAll = (from: Date) =>
      sumRides(from) +
      sumDeliveries(from) +
      sumMovings(from) +
      sumErrands(from) +
      sumRentals(from) +
      sumCarpools(from) +
      sumScheduled(from);

    return {
      totalCdf: sumAll(new Date(0)),
      todayCdf: sumAll(startOfDay),
      weekCdf: sumAll(startOfWeek),
      monthCdf: sumAll(startOfMonth),
      rideCount: rides.length,
      deliveryCount: deliveries.length,
      movingCount: movings.length,
      todayRideCount: rides.filter((r) => r.completedAt && r.completedAt >= startOfDay).length,
      todayDeliveryCount: deliveries.filter((d) => d.deliveredAt && d.deliveredAt >= startOfDay).length,
      todayMovingCount: movings.filter((m) => m.completedAt && m.completedAt >= startOfDay).length,
      rideEarningsCdf: sumRides(new Date(0)),
      deliveryEarningsCdf: sumDeliveries(new Date(0)),
      movingEarningsCdf: sumMovings(new Date(0)),
      commissionPercent: rideRule.platformPercent,
      deliveryCommissionPercent: deliveryRule.platformPercent,
      movingCommissionPercent: movingRule.platformPercent,
      currency: 'CDF',
    };
  }

  async getStats() {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const [rides, completed, allCompleted, todayRides, todayCompleted, activeRides, cancelled, todayCompletedRows] =
      await Promise.all([
        this.prisma.ride.count(),
        this.prisma.ride.count({ where: { status: RideStatus.COMPLETED } }),
        this.prisma.ride.findMany({
          where: { status: RideStatus.COMPLETED },
          select: { finalFareCdf: true, estimatedFareCdf: true },
        }),
        this.prisma.ride.count({ where: { createdAt: { gte: startOfDay } } }),
        this.prisma.ride.count({ where: { status: RideStatus.COMPLETED, completedAt: { gte: startOfDay } } }),
        this.prisma.ride.count({ where: { status: { in: ACTIVE_STATUSES } } }),
        this.prisma.ride.count({ where: { status: RideStatus.CANCELLED } }),
        this.prisma.ride.findMany({
          where: { status: RideStatus.COMPLETED, completedAt: { gte: startOfDay } },
          select: { finalFareCdf: true, estimatedFareCdf: true },
        }),
      ]);
    const fareOf = (r: { finalFareCdf: number | null; estimatedFareCdf: number | null }) =>
      r.finalFareCdf ?? r.estimatedFareCdf ?? 0;
    const revenueCdf = allCompleted.reduce((s, r) => s + fareOf(r), 0);
    const todayRevenueCdf = todayCompletedRows.reduce((s, r) => s + fareOf(r), 0);
    return { rides, completed, revenueCdf, todayRides, todayCompleted, todayRevenueCdf, activeRides, cancelled };
  }

  /** Séries temporelles et KPIs pour rapports admin (1–366 j, ou plage from/to). */
  private testAccountsCache?: { at: number; ids: Set<string> };

  /** Test / demo / staff account ids (auth-service), cached 5 minutes. Empty if unreachable. */
  private async reportTestAccountIds(): Promise<Set<string>> {
    if (this.testAccountsCache && Date.now() - this.testAccountsCache.at < 300_000) return this.testAccountsCache.ids;
    try {
      const res = await fetch(serviceUrl('auth', '/internal/users/report-test-accounts'), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return this.testAccountsCache?.ids ?? new Set();
      const body = (await res.json()) as { ids?: string[] };
      this.testAccountsCache = { at: Date.now(), ids: new Set(body.ids ?? []) };
      return this.testAccountsCache.ids;
    } catch {
      return this.testAccountsCache?.ids ?? new Set();
    }
  }

  async getReportAnalytics(
    days = 30,
    cityFilter?: string | null,
    range?: { from?: string; to?: string },
    opts?: { includeTests?: boolean },
  ) {
    /** Calendrier RDC (évite le décalage UTC qui fausse ville+période). */
    const tz = 'Africa/Kinshasa';
    const dayKeyInTz = (value: Date | string) => {
      const d = value instanceof Date ? value : new Date(value);
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    };
    const parseYmd = (raw?: string | null): string | null => {
      const v = String(raw ?? '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
      const t = Date.parse(`${v}T12:00:00+01:00`);
      return Number.isFinite(t) ? v : null;
    };
    const todayKey = dayKeyInTz(new Date());
    let fromKey = parseYmd(range?.from);
    let toKey = parseYmd(range?.to);
    if (fromKey && toKey) {
      if (fromKey > toKey) {
        const swap = fromKey;
        fromKey = toKey;
        toKey = swap;
      }
      if (toKey > todayKey) toKey = todayKey;
    } else {
      toKey = todayKey;
      const periodDaysPreset = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 366);
      const end = new Date(`${toKey}T12:00:00+01:00`);
      end.setDate(end.getDate() - periodDaysPreset + 1);
      fromKey = dayKeyInTz(end);
    }
    // Cap inclusive range at 366 days (keep `to`, slide `from` forward).
    {
      const start = new Date(`${fromKey!}T12:00:00+01:00`);
      const end = new Date(`${toKey!}T12:00:00+01:00`);
      const span = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
      if (span > 366) {
        const fromAdj = new Date(`${toKey}T12:00:00+01:00`);
        fromAdj.setDate(fromAdj.getDate() - 365);
        fromKey = dayKeyInTz(fromAdj);
      }
    }
    const since = new Date(`${fromKey}T00:00:00+01:00`);
    const until = new Date(`${toKey}T23:59:59.999+01:00`);
    const periodDays =
      Math.floor(
        (new Date(`${toKey}T12:00:00+01:00`).getTime() - new Date(`${fromKey}T12:00:00+01:00`).getTime()) /
          86_400_000,
      ) + 1;
    const createdAtFilter = { gte: since, lte: until };
    // Items voided as tests (Nettoyage des tests) never count, even with « Inclure les comptes de test ».
    const notVoided = { testVoidedAt: null };
    const normalizeCity = (name: string) =>
      name
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
    const cityKey = cityFilter?.trim() ? normalizeCity(cityFilter) : null;

    const [rides, deliveries, errands, moving, scheduled, carpool, rideRule, deliveryRule, foodRule] =
      await Promise.all([
        this.prisma.ride.findMany({
          where: { createdAt: createdAtFilter, ...notVoided },
          select: {
            createdAt: true,
            status: true,
            vehicleType: true,
            finalFareCdf: true,
            estimatedFareCdf: true,
            discountCdf: true,
            pickupLat: true,
            pickupLng: true,
            passengerId: true,
            driverId: true,
            cancelledBy: true,
            cancelReason: true,
          },
        }),
        this.prisma.delivery.findMany({
          where: { createdAt: createdAtFilter, ...notVoided },
          select: {
            createdAt: true,
            status: true,
            type: true,
            finalPriceCdf: true,
            estimatedPriceCdf: true,
            pickupLat: true,
            pickupLng: true,
            userId: true,
          },
        }),
        this.prisma.errandOrder.findMany({
          where: { createdAt: createdAtFilter, ...notVoided },
          select: { createdAt: true, status: true, finalPriceCdf: true, pickupLat: true, pickupLng: true, userId: true },
        }),
        this.prisma.movingRequest.count({ where: { createdAt: createdAtFilter, ...notVoided } }),
        this.prisma.scheduledRide.count({ where: { createdAt: createdAtFilter, ...notVoided } }),
        this.prisma.carpoolTrip.count({ where: { createdAt: createdAtFilter, ...notVoided } }),
        this.commission.get(CommissionServiceType.RIDE),
        this.commission.get(CommissionServiceType.DELIVERY),
        this.commission.get(CommissionServiceType.FOOD),
      ]);

    const cityOf = (lat?: number | null, lng?: number | null) => {
      if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
        return 'Inconnue';
      }
      return resolveCityFromCoords(Number(lat), Number(lng));
    };

    const inCity = (lat?: number | null, lng?: number | null) => {
      if (!cityKey) return true;
      return normalizeCity(cityOf(lat, lng)) === cityKey;
    };

    // Real customer activity only: store-review demos, Google test robots and staff are left
    // out (their orders are tests), unless the admin asks to include them.
    const testIds = opts?.includeTests ? new Set<string>() : await this.reportTestAccountIds();
    const isTest = (...ids: (string | null | undefined)[]) => ids.some((id) => id != null && testIds.has(id));
    const cityRides = rides.filter((r) => inCity(r.pickupLat, r.pickupLng));
    const cityDeliveries = deliveries.filter((d) => inCity(d.pickupLat, d.pickupLng));
    const cityErrands = errands.filter((e) => inCity(e.pickupLat, e.pickupLng));
    const filteredRides = cityRides.filter((r) => !isTest(r.passengerId));
    const filteredDeliveries = cityDeliveries.filter((d) => !isTest(d.userId));
    const filteredErrands = cityErrands.filter((e) => !isTest(e.userId));
    const excludedTests = {
      rides: cityRides.length - filteredRides.length,
      deliveries: cityDeliveries.length - filteredDeliveries.length,
      errands: cityErrands.length - filteredErrands.length,
    };

    // Why rides were cancelled: by the customer before / after a driver accepted, by the
    // driver, or by the admin / system — and the most frequent reasons given.
    const cancellations = {
      passengerBeforeAccept: 0,
      passengerAfterAccept: 0,
      driver: 0,
      adminOrSystem: 0,
      topReasons: [] as { reason: string; count: number }[],
    };
    const reasonCounts = new Map<string, number>();
    for (const r of filteredRides) {
      if (r.status !== RideStatus.CANCELLED) continue;
      const by = r.cancelledBy ?? '';
      if (by && by === r.passengerId) {
        if (r.driverId) cancellations.passengerAfterAccept++;
        else cancellations.passengerBeforeAccept++;
      } else if (by && r.driverId && by === r.driverId) {
        cancellations.driver++;
      } else {
        cancellations.adminOrSystem++;
      }
      const reason = (r.cancelReason ?? '').trim() || 'Sans raison indiquée';
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
    cancellations.topReasons = [...reasonCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count }));

    const dailyMap = new Map<
      string,
      { date: string; rides: number; completed: number; revenueCdf: number; cancelled: number; deliveries: number; deliveryRevenueCdf: number }
    >();
    for (let i = 0; i < periodDays; i++) {
      const d = new Date(since);
      d.setDate(d.getDate() + i);
      const key = dayKeyInTz(d);
      dailyMap.set(key, { date: key, rides: 0, completed: 0, revenueCdf: 0, cancelled: 0, deliveries: 0, deliveryRevenueCdf: 0 });
    }

    const vehicleBreakdown: Record<string, number> = {};
    let completedCount = 0;
    let cancelledCount = 0;
    let totalRevenue = 0;

    const commissionByCity = new Map<
      string,
      { city: string; ridesCdf: number; deliveriesCdf: number; foodCdf: number; totalCdf: number; rides: number; deliveries: number }
    >();
    const bumpCommission = (
      city: string,
      kind: 'rides' | 'deliveries' | 'food',
      feeCdf: number,
    ) => {
      const row = commissionByCity.get(city) ?? {
        city,
        ridesCdf: 0,
        deliveriesCdf: 0,
        foodCdf: 0,
        totalCdf: 0,
        rides: 0,
        deliveries: 0,
      };
      if (kind === 'rides') {
        row.ridesCdf += feeCdf;
        row.rides += 1;
      } else if (kind === 'food') {
        row.foodCdf += feeCdf;
        row.deliveries += 1;
      } else {
        row.deliveriesCdf += feeCdf;
        row.deliveries += 1;
      }
      row.totalCdf += feeCdf;
      commissionByCity.set(city, row);
    };

    const platformFee = (gross: number, percent: number) => Math.ceil((gross * percent) / 100);

    for (const ride of filteredRides) {
      const key = dayKeyInTz(ride.createdAt);
      const bucket = dailyMap.get(key);
      if (bucket) {
        bucket.rides++;
        if (ride.status === RideStatus.COMPLETED) {
          bucket.completed++;
          const passengerPaid = ride.finalFareCdf ?? ride.estimatedFareCdf ?? 0;
          const fare = rideDriverGrossCdf(ride);
          bucket.revenueCdf += passengerPaid;
          totalRevenue += passengerPaid;
          completedCount++;
          bumpCommission(cityOf(ride.pickupLat, ride.pickupLng), 'rides', platformFee(fare, rideRule.platformPercent));
        }
        if (ride.status === RideStatus.CANCELLED) {
          bucket.cancelled++;
          cancelledCount++;
        }
      }
      vehicleBreakdown[ride.vehicleType] = (vehicleBreakdown[ride.vehicleType] ?? 0) + 1;
    }

    for (const delivery of filteredDeliveries) {
      const key = dayKeyInTz(delivery.createdAt);
      if (dailyMap.has(key)) dailyMap.get(key)!.deliveries += 1;
      const completed = delivery.status === DeliveryStatus.DELIVERED;
      if (completed) {
        const price = delivery.finalPriceCdf ?? delivery.estimatedPriceCdf ?? 0;
        if (dailyMap.has(key)) dailyMap.get(key)!.deliveryRevenueCdf += price;
        const city = cityOf(delivery.pickupLat, delivery.pickupLng);
        if (delivery.type === DeliveryType.FOOD) {
          bumpCommission(city, 'food', platformFee(price, foodRule.platformPercent));
        } else {
          bumpCommission(city, 'deliveries', platformFee(price, deliveryRule.platformPercent));
        }
      }
    }
    for (const errand of filteredErrands) {
      const key = dayKeyInTz(errand.createdAt);
      if (dailyMap.has(key)) dailyMap.get(key)!.deliveries += 1;
      if (errand.status === ErrandOrderStatus.COMPLETED && dailyMap.has(key)) {
        dailyMap.get(key)!.deliveryRevenueCdf += errand.finalPriceCdf ?? 0;
      }
    }

    // Revenue = completed only. Cancelled food/parcel still carry estimatedPriceCdf —
    // summing those inflated "Revenus livraisons" (e.g. 25 400 + 26 982 annulées).
    const deliveryRevenue = filteredDeliveries.reduce((sum, d) => {
      if (d.status !== DeliveryStatus.DELIVERED) return sum;
      return sum + (d.finalPriceCdf ?? d.estimatedPriceCdf ?? 0);
    }, 0);
    const errandRevenue = filteredErrands.reduce((sum, e) => {
      if (e.status !== ErrandOrderStatus.COMPLETED) return sum;
      return sum + (e.finalPriceCdf ?? 0);
    }, 0);

    const commissionsByCity = Array.from(commissionByCity.values()).sort((a, b) => b.totalCdf - a.totalCdf);
    const totalPlatformCommissionCdf = commissionsByCity.reduce((s, c) => s + c.totalCdf, 0);

    return {
      periodDays,
      periodFrom: fromKey,
      periodTo: toKey,
      generatedAt: new Date().toISOString(),
      city: cityFilter?.trim() || null,
      daily: Array.from(dailyMap.values()),
      vehicleBreakdown,
      serviceBreakdown: {
        rides: filteredRides.length,
        deliveries: filteredDeliveries.length,
        errands: filteredErrands.length,
        food: filteredDeliveries.filter((d) => d.type === DeliveryType.FOOD).length,
        parcel: filteredDeliveries.filter((d) => d.type === DeliveryType.PARCEL).length,
        express: filteredDeliveries.filter((d) => d.type === DeliveryType.EXPRESS).length,
        moving: cityKey ? 0 : moving,
        scheduled: cityKey ? 0 : scheduled,
        carpool: cityKey ? 0 : carpool,
      },
      kpis: {
        totalRides: filteredRides.length,
        completedRides: completedCount,
        cancelledRides: cancelledCount,
        completionRate: filteredRides.length ? completedCount / filteredRides.length : 0,
        cancelRate: filteredRides.length ? cancelledCount / filteredRides.length : 0,
        totalRevenueCdf: totalRevenue,
        deliveryRevenueCdf: deliveryRevenue + errandRevenue,
        avgTicketCdf: completedCount ? Math.round(totalRevenue / completedCount) : 0,
        totalDeliveries: filteredDeliveries.length + filteredErrands.length,
        totalPlatformCommissionCdf,
      },
      commissionsByCity,
      testsIncluded: Boolean(opts?.includeTests),
      excludedTests,
      cancellations,
    };
  }

  async listForAdmin(opts: { status?: string; from?: string; to?: string; skip?: number; take?: number }) {
    const where: { status?: RideStatus; createdAt?: { gte?: Date; lte?: Date } } = {};
    if (opts.status && Object.values(RideStatus).includes(opts.status as RideStatus)) {
      where.status = opts.status as RideStatus;
    }
    // A picked day covers the whole day (Kinshasa): "au 8 novembre" includes the 8th.
    const createdAt = dayRangeFilter(opts.from, opts.to);
    if (createdAt) where.createdAt = createdAt;
    const skip = Number.isFinite(opts.skip) ? Math.max(0, opts.skip ?? 0) : 0;
    const take = Number.isFinite(opts.take) ? Math.min(200, Math.max(1, opts.take ?? 50)) : 50;
    const rides = await this.prisma.ride.findMany({
      where,
      skip,
      take,
      orderBy: { createdAt: 'desc' },
    });
    return rides.map((r) => ({
      id: r.id,
      passengerId: r.passengerId,
      driverId: r.driverId,
      status: r.status,
      vehicleType: r.vehicleType,
      pickupAddress: r.pickupAddress,
      dropoffAddress: r.dropoffAddress,
      pickupLat: r.pickupLat,
      pickupLng: r.pickupLng,
      priceCdf: r.finalFareCdf ?? r.estimatedFareCdf ?? 0,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * Admin « Courses » : nombre et montant des courses terminées, et parmi elles payées,
   * sur la période (jours Kinshasa) et la ville de départ (zone GPS stricte, comme CITY_ADMIN).
   */
  async summaryForAdmin(opts: { from?: string; to?: string; city?: string | null }) {
    const where: { status: RideStatus; createdAt?: { gte?: Date; lte?: Date } } = { status: RideStatus.COMPLETED };
    const createdAt = dayRangeFilter(opts.from, opts.to);
    if (createdAt) where.createdAt = createdAt;
    const MAX = 5000;
    const rows = await this.prisma.ride.findMany({
      where,
      take: MAX + 1,
      orderBy: { createdAt: 'desc' },
      select: { id: true, pickupLat: true, pickupLng: true, finalFareCdf: true, estimatedFareCdf: true },
    });
    const truncated = rows.length > MAX;
    const cityKey = opts.city?.trim().toLowerCase() ?? '';
    const scoped = rows.slice(0, MAX).filter((r) => {
      if (!cityKey) return true;
      const area = findGeographicServiceAreaByCoords(Number(r.pickupLat), Number(r.pickupLng));
      return (area?.name ?? '').toLowerCase() === cityKey;
    });
    const ids = scoped.map((r) => r.id);
    const pay: Record<string, { isPaid?: boolean }> = {};
    for (let i = 0; i < ids.length; i += 500) {
      Object.assign(pay, await fetchRidePaymentStatuses(ids.slice(i, i + 500)));
    }
    let completedAmountCdf = 0;
    let paidCount = 0;
    let paidAmountCdf = 0;
    for (const r of scoped) {
      const price = r.finalFareCdf ?? r.estimatedFareCdf ?? 0;
      completedAmountCdf += price;
      if (pay[r.id]?.isPaid === true) {
        paidCount += 1;
        paidAmountCdf += price;
      }
    }
    return {
      completedCount: scoped.length,
      completedAmountCdf,
      paidCount,
      paidAmountCdf,
      truncated,
      paymentStatusUnavailable: ids.length > 0 && Object.keys(pay).length === 0,
    };
  }

  async adminCancelRide(rideId: string, reason?: string) {
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.status === RideStatus.COMPLETED || ride.status === RideStatus.CANCELLED) {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }
    const updated = await this.prisma.ride.update({
      where: { id: rideId },
      data: {
        status: RideStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledBy: 'admin',
        cancelReason: reason ?? 'Annulé par administrateur',
      },
    });
    await cancelPendingCashRide(
      rideId,
      reason ?? 'Course annulée par admin — encaissement espèces annulé.',
    ).catch(() => undefined);
    return updated;
  }

  async adminUpdateStatus(rideId: string, status: RideStatus, reason?: string) {
    if (status === RideStatus.CANCELLED) return this.adminCancelRide(rideId, reason);
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const updates: Record<string, unknown> = { status };
    if (status === RideStatus.COMPLETED) updates.completedAt = new Date();
    if (status === RideStatus.IN_PROGRESS) updates.startedAt = new Date();
    const updated = await this.prisma.ride.update({ where: { id: rideId }, data: updates });
    await this.prisma.rideEvent.create({ data: { rideId, event: status, metadata: { reason, by: 'ADMIN' } } });
    return { ride: this.formatRideDetail(updated), message: 'Statut mis à jour par l\'administration.' };
  }

  /** Admin / SuperAdmin: assign or reassign a driver on an open ride. */
  async adminAssignDriver(rideId: string, driverId: string) {
    if (!driverId?.trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Chauffeur requis.');
    }
    const ride = await this.prisma.ride.findUnique({ where: { id: rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (ride.status === RideStatus.COMPLETED || ride.status === RideStatus.CANCELLED) {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }
    await assertDriverEligibleForRide(driverId.trim(), ride.vehicleType);
    const completionPin = ride.completionPin || this.tripShare.generateCompletionPin();
    const nextStatus =
      ride.status === RideStatus.REQUESTED || ride.status === RideStatus.SEARCHING
        ? RideStatus.ACCEPTED
        : ride.status;
    const updated = await this.prisma.ride.update({
      where: { id: rideId },
      data: {
        driverId: driverId.trim(),
        status: nextStatus,
        completionPin,
        ...(nextStatus === RideStatus.ACCEPTED && !ride.acceptedAt ? { acceptedAt: new Date() } : {}),
      },
    });
    await this.prisma.rideEvent.create({
      data: {
        rideId,
        event: nextStatus === RideStatus.ACCEPTED && ride.status !== RideStatus.ACCEPTED ? RideStatus.ACCEPTED : 'ASSIGNED',
        metadata: { driverUserId: driverId.trim(), by: 'ADMIN' },
      },
    });
    this.emitStatusChange(rideId, updated.status);
    if (nextStatus === RideStatus.ACCEPTED) {
      this.trackingGateway.broadcastOfferTaken('ride:taken', { rideId, driverId: driverId.trim() });
      const notified = await this.driverIdsNotifiedForRide(rideId);
      await publishDriverJobStop(this.redis, {
        jobKind: 'RIDE_OFFER',
        referenceId: rideId,
        reason: 'taken',
        driverUserIds: notified,
        excludeUserIds: [driverId.trim()],
      }).catch(() => undefined);
      this.sendRideStatusSms(rideId, ride.passengerId, RideStatus.ACCEPTED);
    }
    await this.redis.publish(MOVA_EVENTS.SERVICE_ASSIGNED, {
      serviceType: 'RIDE',
      referenceId: rideId,
      driverId: driverId.trim(),
      passengerId: ride.passengerId,
      summary: 'Course taxi assignée',
      pickupAddress: ride.pickupAddress ?? undefined,
      dropoffAddress: ride.dropoffAddress ?? undefined,
    });
    return { ride: this.formatRideDetail(updated), driverId: updated.driverId, status: updated.status };
  }

  async purgeUserData(userId: string) {
    const now = new Date();
    const cancelReason = 'Compte utilisateur supprimé';
    await this.prisma.ride.updateMany({
      where: {
        OR: [{ passengerId: userId }, { driverId: userId }],
        status: { in: [RideStatus.REQUESTED, RideStatus.SEARCHING, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS] },
      },
      data: { status: RideStatus.CANCELLED, cancelledAt: now, cancelReason, cancelledBy: 'ADMIN' },
    });
    await this.prisma.delivery.updateMany({
      where: {
        OR: [{ userId }, { driverId: userId }],
        status: { notIn: [DeliveryStatus.DELIVERED, DeliveryStatus.CANCELLED] },
      },
      data: { status: DeliveryStatus.CANCELLED, cancelledAt: now },
    });
    await this.prisma.scheduledRide.updateMany({
      where: {
        OR: [{ passengerId: userId }, { driverId: userId }],
        status: { in: [ScheduledRideStatus.SCHEDULED, ScheduledRideStatus.CONFIRMED, ScheduledRideStatus.IN_PROGRESS] },
      },
      data: { status: ScheduledRideStatus.CANCELLED, cancelledAt: now, cancelReason },
    });
    await this.prisma.errandOrder.updateMany({
      where: {
        OR: [{ userId }, { driverId: userId }],
        status: { notIn: [ErrandOrderStatus.COMPLETED, ErrandOrderStatus.CANCELLED] },
      },
      data: { status: ErrandOrderStatus.CANCELLED, cancelledAt: now },
    });
    await this.prisma.movingRequest.updateMany({
      where: {
        OR: [{ userId }, { driverId: userId }],
        status: { notIn: [MovingRequestStatus.COMPLETED, MovingRequestStatus.CANCELLED] },
      },
      data: { status: MovingRequestStatus.CANCELLED, cancelledAt: now },
    });
    await this.prisma.rentalInquiry.updateMany({
      where: {
        userId,
        status: { notIn: [RentalInquiryStatus.RETURNED, RentalInquiryStatus.PAID, RentalInquiryStatus.CLOSED] },
      },
      data: { status: RentalInquiryStatus.CLOSED },
    });
    await this.prisma.carpoolTrip.updateMany({
      where: {
        driverId: userId,
        status: { in: [CarpoolStatus.OPEN, CarpoolStatus.MATCHED, CarpoolStatus.IN_PROGRESS] },
      },
      data: { status: CarpoolStatus.CANCELLED },
    });
    await this.prisma.restaurant.updateMany({
      where: { ownerUserId: userId },
      data: { ownerUserId: null, isActive: false, isAcceptingOrders: false },
    });
    await this.prisma.rentalVehicle.updateMany({
      where: { ownerUserId: userId },
      data: { ownerUserId: null, isActive: false },
    });
    return { deleted: true, userId };
  }
}
