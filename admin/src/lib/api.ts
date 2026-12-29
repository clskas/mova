/** Passerelle API unique (microservices). Toutes les routes passent par `/api/...`. */
import { authHeaders, dropTokenKeepPhone, getToken, phoneFromToken, roleFromToken } from "./auth";
import { askConfirmCode, type ConfirmChallenge } from "./confirm-code";
import type { AdminRole } from "./rbac";
import { isAdminRole, normalizeAdminRole } from "./rbac";

/** Origin only — strip accidental trailing `/api` (mobile-style PROD_API_URL). */
const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3000")
  .trim()
  .replace(/\/+$/, "")
  .replace(/\/api$/i, "");
/** Mock API fallback only when explicitly enabled (dev demos without backend). */
const USE_API_MOCK = process.env.NEXT_PUBLIC_USE_API_MOCK === "true";

export type AdminMetrics = {
  users?: number;
  /** Passagers rattachés à la ville filtrée (homeCity + activité). */
  passengers?: number;
  /** Nouveaux comptes créés sur la période du tableau de bord. */
  newUsersInPeriod?: number;
  drivers?: number;
  availableDrivers?: number;
  pendingKyc?: number;
  approvedDrivers?: number;
  rides?: number;
  completedRides?: number;
  revenueCdf?: number;
  openIncidents?: number;
  sosIncidents?: number;
  activeRides?: number;
  activeDeliveries?: number;
  cancelledRides?: number;
  scheduledRides?: number;
  carpoolTrips?: number;
  movingRequests?: number;
  rentalInquiries?: number;
  walletBalanceCdf?: number;
  walletCount?: number;
  walletTransactionsToday?: number;
  city?: string;
  totalUsers?: number;
  activeDrivers?: number;
  ridesToday?: number;
  revenueTodayCdf?: number;
  todayRides?: number;
  todayCompleted?: number;
  todayRevenueCdf?: number;
  periodDays?: number;
  periodFrom?: string;
  periodTo?: string;
};

export type AdminReports = {
  periodDays: number;
  periodFrom?: string;
  periodTo?: string;
  generatedAt: string;
  city?: string | null;
  daily: { date: string; rides: number; completed: number; revenueCdf: number; cancelled: number; deliveries: number; deliveryRevenueCdf?: number }[];
  vehicleBreakdown: Record<string, number>;
  serviceBreakdown: {
    rides: number;
    deliveries: number;
    errands: number;
    food: number;
    parcel: number;
    express: number;
    moving: number;
    scheduled: number;
    carpool: number;
  };
  kpis: {
    totalRides: number;
    completedRides: number;
    cancelledRides: number;
    completionRate: number;
    cancelRate: number;
    totalRevenueCdf: number;
    deliveryRevenueCdf: number;
    avgTicketCdf: number;
    totalDeliveries: number;
    totalPlatformCommissionCdf?: number;
  };
  /** True when test / demo / staff accounts are counted. */
  testsIncluded?: boolean;
  /** Orders of test / demo / staff accounts left out of the figures. */
  excludedTests?: { rides: number; deliveries: number; errands: number };
  /** Why rides were cancelled. */
  cancellations?: {
    passengerBeforeAccept: number;
    passengerAfterAccept: number;
    driver: number;
    adminOrSystem: number;
    topReasons: { reason: string; count: number }[];
  };
  commissionsByCity?: {
    city: string;
    ridesCdf: number;
    deliveriesCdf: number;
    foodCdf: number;
    totalCdf: number;
    rides: number;
    deliveries: number;
  }[];
};

export type AdminUser = {
  id: string;
  /** null clears phone on Google-only accounts (PATCH). */
  phone?: string | null;
  role?: string;
  status?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  createdAt?: string;
  playPrelaunch?: boolean;
  pinConfigured?: boolean;
  /** CITY_ADMIN: service-area city name. */
  managedCity?: string | null;
  /** PASSENGER: last activity / home city (pickup). */
  homeCity?: string | null;
  /** DRIVER: ville d'opération (driver-service). */
  operatingCity?: string | null;
  /** When role=RESTAURANT: RESTAURANT | SUPERMARKET | PHARMACY | BOUTIQUE */
  commerceType?: "RESTAURANT" | "SUPERMARKET" | "PHARMACY" | "BOUTIQUE" | string;
  /** Stored permission overrides (empty = role defaults). */
  adminPermissions?: string[];
  effectivePermissions?: string[];
  accessLevelIds?: string[];
  permissionsCustomized?: boolean;
};

export type AdminDriver = {
  id: string;
  userId: string;
  publicId?: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  email?: string | null;
  userRole?: string | null;
  orphan?: boolean;
  hiddenReason?: "orphan" | "play_prelaunch" | "seed_demo" | "leftover" | null;
  licenseNumber?: string | null;
  isAvailable?: boolean;
  /** OFFLINE | AVAILABLE | ON_TRIP — dérivé isAvailable + missions actives */
  dutyStatus?: "OFFLINE" | "AVAILABLE" | "ON_TRIP";
  /** true (défaut) = accepte les courses. */
  acceptsRides?: boolean;
  /** true (défaut) = accepte les livraisons food/colis. */
  acceptsDeliveries?: boolean;
  /** BOTH | RIDES_ONLY | DELIVERIES_ONLY */
  serviceMode?: "BOTH" | "RIDES_ONLY" | "DELIVERIES_ONLY";
  ratingAvg?: number;
  totalRides?: number;
  kycStatus?: string;
  operatingCity?: string | null;
  onboardingCompleted?: boolean;
  activationPinVerified?: boolean;
  kycDocumentsUploaded?: number;
  kycDocumentsRequired?: number;
  kycDocumentsComplete?: boolean;
  kycAllJustificatifsApproved?: boolean;
  vehicleTypeApprovalStatus?: string;
  readyForReview?: boolean;
  currentLat?: number | null;
  currentLng?: number | null;
  documentsCanOperate?: boolean;
  documentsRenewalPending?: boolean;
  documentsStatus?: {
    canOperate?: boolean;
    blockReason?: string;
    expiringSoon?: string[];
    expired?: string[];
    items?: { field: string; label: string; daysRemaining: number | null; status: string }[];
  };
  vehicles?: {
    id: string;
    type: string;
    plateNumber: string;
    make?: string;
    model?: string;
    color?: string | null;
    imageUrl?: string | null;
    isActive?: boolean;
    typeApprovalStatus?: string;
    typeApprovalNotes?: string | null;
    typeApprovedAt?: string | null;
    /** Up to 5 photos; the first one is imageUrl. */
    photoUrls?: string[] | null;
    /** Claude check of the vehicle photos (see VehiclePhotoCheck). */
    photoCheck?: VehiclePhotoCheck | null;
    /** Declared passenger seats; null = category default. */
    passengerSeats?: number | null;
    /** Volume utile (m³) of a utilitaire / camion; null = not declared. */
    cargoVolumeM3?: number | null;
  }[];
  createdAt?: string;
};

export type AdminDriverDetail = AdminDriver & {
  user?: {
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
    phone?: string;
    phoneMasked?: string;
    role?: string;
  } | null;
  idDocumentNumber?: string | null;
  /** Other drivers who declared the same ID / licence number. */
  identityDuplicates?: {
    idDocumentNumber: { userId: string; publicId?: string }[];
    licenseNumber: { userId: string; publicId?: string }[];
  };
  licenseExpiry?: string | null;
  insuranceExpiry?: string | null;
  technicalInspectionExpiry?: string | null;
  fiscalStickerExpiry?: string | null;
  documentsRenewalPending?: boolean;
  documentsRenewalRequestedAt?: string | null;
  payoutProvider?: string | null;
  payoutPhone?: string | null;
  charterAcceptedAt?: string | null;
  trainingCompletedAt?: string | null;
  activationPin?: string;
  canGenerateActivationPin?: boolean;
  activationPinVerifiedAt?: string | null;
  readyForReview?: boolean;
  kycDocumentsUploaded?: number;
  kycDocumentsRequired?: number;
  kycDocumentsComplete?: boolean;
  kycAllJustificatifsApproved?: boolean;
  vehicleTypeApprovalPending?: boolean;
  vehicleTypeApprovalStatus?: string;
  vehicle?: {
    id?: string;
    type?: string;
    typeApprovalStatus?: string;
    typeApprovalNotes?: string | null;
    typeApprovedAt?: string | null;
    imageUrl?: string | null;
    plateNumber?: string;
    make?: string;
    model?: string;
    color?: string | null;
  } | null;
  kyc?: {
    checklist?: {
      type: string;
      label: string;
      required: boolean;
      uploaded: boolean;
      status?: string | null;
      notes?: string | null;
      documentId?: string | null;
      url?: string | null;
      ocr?: {
        documentId?: string;
        status?: string;
        extractedExpiry?: string | null;
        profileExpiry?: string | null;
        confidence?: number | null;
        notes?: string | null;
        checkedAt?: string | null;
        /** Per-engine readings (Claude, Google Document AI, OpenAI), for comparison. */
        providers?: {
          provider: string;
          status?: string;
          extractedExpiry?: string | null;
          confidence?: number | null;
          notes?: string;
          error?: string;
        }[];
        /** Fields read from the document to pre-fill onboarding (name, numbers, dates…). */
        extractedFields?: Record<string, string> | null;
        /** Signs of forgery seen by the AI — a hint, never a proof. */
        forgeryCheck?: {
          verdict?: "RAS" | "A_VERIFIER" | "SUSPECT";
          isExpectedDocument?: boolean;
          photoOfScreen?: boolean;
          photocopyOrPrint?: boolean;
          signs?: string[];
          notes?: string;
          checkedAt?: string;
        } | null;
      } | null;
    }[];
    requiredComplete?: boolean;
  };
};

export type KycItem = {
  id: string;
  userId?: string;
  type?: string;
  typeLabel?: string;
  status?: string;
  url?: string;
  notes?: string;
  createdAt?: string;
  partnerKind?: "DRIVER" | "RESTAURANT" | "RENTAL_COMPANY" | "RENTAL_INDIVIDUAL";
  partnerKindLabel?: string;
  displayName?: string | null;
  publicId?: string;
  phone?: string | null;
  email?: string | null;
  operatingCity?: string | null;
};

export type Incident = {
  id: string;
  userId?: string;
  counterpartyUserId?: string | null;
  rideId?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  type?: string;
  description?: string;
  status?: string;
  lat?: number | null;
  lng?: number | null;
  isEmergency?: boolean;
  createdAt?: string;
  acknowledgedAt?: string | null;
  acknowledgedByName?: string | null;
  escalatedAt?: string | null;
  resolvedAt?: string | null;
  lastLocationAt?: string | null;
  /** Positions after a SOS: [{ lat, lng, at }]. */
  trail?: Array<{ lat: number; lng: number; at: string }> | null;
  /** Ops timeline: [{ at, by, text }]. */
  notes?: Array<{ at: string; by: string; text: string }> | null;
  /** Reporter (userId) and other party, from their accounts. */
  userName?: string | null;
  userPhone?: string | null;
  counterpartyName?: string | null;
  counterpartyPhone?: string | null;
};

/** Outcome chosen when closing a dispute (same keys as @mova/shared INCIDENT_OUTCOMES). */
export const INCIDENT_OUTCOME_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "RESOLVED", label: "Résolu" },
  { value: "REFUNDED", label: "Remboursé / geste commercial" },
  { value: "SANCTIONED", label: "Sanction appliquée" },
  { value: "NO_ACTION", label: "Classé sans suite" },
];

export type FraudSeverity = "LOW" | "MEDIUM" | "HIGH";

export type FraudAlert = {
  entityId: string;
  entityType: "DRIVER" | "PASSENGER";
  score: number;
  severity: FraudSeverity;
  cancellationsAfterAccept: number;
  unpaidCompleted: number;
  recurringPairs: number;
  counterpartIds: string[];
  counterparts?: Array<{ id: string; name?: string | null; phone?: string | null }>;
  reasons: string[];
  sampleRideIds: string[];
  samples?: Array<{ id: string; serviceType: "RIDE" | "DELIVERY" }>;
  incidentCreated: boolean;
  entityName?: string | null;
  entityPhone?: string | null;
  review?: { incidentId: string; status: string; resolvedAt: string | null; outcome?: string | null } | null;
  reviewed?: boolean;
  latestSignalAt?: string | null;
};

export type FraudAlertsResponse = {
  periodDays: number;
  generatedAt: string;
  autoIncidentThreshold: number;
  summary: {
    totalAlerts: number;
    highSeverity: number;
    cancellationsAfterAccept: number;
    unpaidCompleted: number;
    recurringPairs: number;
    incidentsCreated: number;
    reviewed?: number;
    testAccountsExcluded?: number;
  };
  alerts: FraudAlert[];
};

export type FraudIncidentResult = {
  created: boolean;
  alreadyExists: boolean;
  incidentId?: string;
  message: string;
};

export type DeliveryOverview = {
  id: string;
  type?: string;
  status?: string;
  pickupAddress?: string;
  dropoffAddress?: string;
  restaurantName?: string;
  description?: string;
  proofPhotoUrl?: string | null;
  purchaseTotalCdf?: number | null;
  budgetCdf?: number | null;
  receiptCheck?: {
    verdict?: "OK" | "A_VERIFIER" | "ECART";
    reasons?: string[];
    totalCdf?: number | null;
    merchant?: string | null;
    date?: string | null;
    notes?: string;
    checkedAt?: string;
  } | null;
  weightCategory?: string;
  priceCdf?: number;
  createdAt?: string;
  /** Livreur en route vers le partenaire, remise pas encore confirmée. */
  pickupPending?: boolean;
  /** PARTNER (code tapé) | COURIER (déclaré par le livreur seul) | ADMIN */
  pickupConfirmedBy?: string | null;
  pickedUpAt?: string | null;
  userId?: string;
  driverId?: string | null;
  passengerName?: string;
  driverName?: string;
  passengerPhone?: string;
  driverPhone?: string;
  pickupLat?: number;
  pickupLng?: number;
  dropoffLat?: number;
  dropoffLng?: number;
  passengerEmail?: string;
  driverEmail?: string;
  gpsTrace?: GpsPoint[];
  events?: { event: string; createdAt: string }[];
  timeline?: { label: string; done: boolean; at?: string }[];
  isPaid?: boolean;
  paymentStatus?: string | null;
  paymentMethod?: string | null;
};

export type ScheduledOverview = {
  id: string;
  passengerId?: string;
  passengerName?: string;
  passengerPhone?: string;
  driverId?: string | null;
  driverName?: string;
  driverPhone?: string;
  vehicleType?: string;
  pickupAddress?: string;
  dropoffAddress?: string;
  scheduledAt?: string;
  status?: string;
  priceCdf?: number;
};

export type RideOverview = {
  id: string;
  passengerId?: string;
  driverId?: string | null;
  status?: string;
  vehicleType?: string;
  pickupAddress?: string;
  dropoffAddress?: string;
  pickupLat?: number;
  pickupLng?: number;
  dropoffLat?: number;
  dropoffLng?: number;
  priceCdf?: number;
  createdAt?: string;
  gpsTrace?: GpsPoint[];
  isPaid?: boolean;
  paymentStatus?: string | null;
  paymentMethod?: string | null;
  distanceKm?: number | null;
  durationMin?: number | null;
  acceptedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  passengerCount?: number | null;
  passenger?: AdminPersonBrief | null;
  driverPerson?: (AdminPersonBrief & {
    rating?: number | null;
    totalRides?: number | null;
    vehicleType?: string | null;
    vehicleModel?: string | null;
    vehicleColor?: string | null;
    plateNumber?: string | null;
  }) | null;
};

export type AdminPersonBrief = {
  id: string;
  name: string | null;
  phone: string | null;
  email?: string | null;
  publicId?: string | null;
  role?: string | null;
  status?: string | null;
};

export type GpsPoint = { lat: number; lng: number; recordedAt?: string };

export type GpsTraceResponse = {
  referenceType?: string;
  referenceId?: string;
  pointCount?: number;
  points?: GpsPoint[];
  lastPoint?: GpsPoint | null;
};

export type Restaurant = {
  id: string;
  name: string;
  cuisine?: string;
  address?: string;
  lat?: number;
  lng?: number;
  rating?: number;
  imageUrl?: string | null;
  menuItems?: unknown;
  isActive?: boolean;
  isAcceptingOrders?: boolean;
  prepTimeMin?: number;
  ownerUserId?: string | null;
  commerceType?: "RESTAURANT" | "SUPERMARKET" | "PHARMACY" | "BOUTIQUE";
  /** PLATFORM = livreurs SENGA ; OWN / HYBRID = flotte interne (activée par SuperAdmin). */
  courierMode?: "PLATFORM" | "OWN" | "HYBRID";
  kycStatus?: string;
  kycNotes?: string | null;
  createdAt?: string;
};

export type PubliciteCible = "TOUS" | "PASSENGER" | "DRIVER" | "RESTAURANT" | "RENTAL_PARTNER";

export type Publicite = {
  id: string;
  titre: string;
  imageUrl: string;
  lien?: string | null;
  description?: string | null;
  cible: PubliciteCible;
  isActive: boolean;
  dateDebut: string;
  dateFin?: string | null;
  sortOrder?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type CompanyContact = {
  id: string;
  name: string;
  title?: string | null;
  department?: string | null;
  phone?: string | null;
  email?: string | null;
  notes?: string | null;
  isPublic: boolean;
  sortOrder?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type LegalDocument = {
  id: string;
  slug: string;
  version: string;
  title: string;
  body: string;
  format: "markdown" | "html" | "plain" | string;
  isPublished: boolean;
  publishedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type PricingRule = {
  id?: string;
  vehicleType: string;
  city?: string;
  baseFareCdf: number;
  perKmCdf: number;
  perMinuteCdf: number;
  minFareCdf: number;
  peakMultiplier?: number;
  nightMultiplier?: number;
  isActive?: boolean;
};

export type DeliveryPricingRule = {
  category: string;
  baseFeeCdf: number;
  multiplier: number;
  perUnitCdf?: number | null;
  description?: string | null;
  isActive?: boolean;
};

export type ErrandCategoryEstimate = {
  category: string;
  label: string;
  perItemCdf: number;
  keywordPattern?: string | null;
  sortOrder?: number;
  isActive?: boolean;
};

export type PricingTimeWindow = {
  id: string;
  city: string;
  kind: "PEAK" | "NIGHT";
  startHour: number;
  endHour: number;
  label?: string | null;
  sortOrder?: number;
  isActive?: boolean;
};

export type PricingTimeWindowsList = {
  timezone: string;
  windows: PricingTimeWindow[];
};

export type ServiceSurcharge = {
  id: string;
  type: string;
  baseFeeCdf: number;
  multiplier: number;
  perUnitCdf?: number | null;
  description?: string | null;
  isActive?: boolean;
};

export type MovingVehicleCategoryPricing = {
  id: string;
  category: string;
  label: string;
  multiplier: number;
  sortOrder?: number;
  isActive?: boolean;
};

export type CancellationPolicy = {
  id: string;
  vehicleType: string;
  freeCancelMinutes: number;
  passengerFeeCdf: number;
  driverCompensationCdf: number;
  noShowFeeCdf: number;
};

export type ParcelWeightBand = {
  id: string;
  category: string;
  label: string;
  maxKg: number;
  multiplier: number;
  sortOrder?: number;
  isActive?: boolean;
};

export type PlatformConfigData = {
  interCity: { baseSurchargeCdf: number; perKmSurchargeCdf: number };
  delivery: {
    maxFoodDeliveryDistanceKm: number;
    maxFoodDeliveryFeeCdf: number;
    restaurantListRadiusKm: number;
    maxFoodInterCityDistanceKm: number;
  };
  matching: {
    initialRadiusKm: number;
    radiusIncrementKm: number;
    radiusIncrementIntervalSec: number;
    maxRadiusKm: number;
    acceptTimeoutSec: number;
    scoreWeights: { proximity: number; rating: number; acceptanceRate: number; seniority: number };
  };
  scheduled: {
    autoAssignHoursBefore: number;
    lateCancelHoursBefore: number;
    lateCancelFeePct: number;
    maxScheduleDays: number;
  };
  trip: {
    roadDistanceFactor: number;
    averageSpeedKmh: { ride: number; delivery: number; moving: number; errand: number; carpool: number };
  };
  pricing: {
    defaultPeakMultiplier: number;
    defaultNightMultiplier: number;
    combinedPeakNightMultiplier: number;
    waitFeeEnabled?: boolean;
    waitFreeMinutes?: number;
    waitMaxChargedMinutes?: number;
    demandSurgeEnabled?: boolean;
    demandSurgeMinRequests?: number;
    demandSurgeMediumMultiplier?: number;
    demandSurgeHighMultiplier?: number;
    maxTotalMultiplier?: number;
  };
  carpool: {
    matchRadiusKm: number;
    relaxedRadiusMultiplier: number;
    fareMultiplier: number;
    maxPassengers: number;
    maxDetourKm: number;
  };
  driverOps?: {
    requireDocumentsForJobs: boolean;
    documentsGracePeriodDays?: number;
    documentsGraceAnchorAt?: string | null;
    requiredDriverDocuments?: string[];
    requiredRestaurantDocuments?: string[];
    requiredRentalCompanyDocuments?: string[];
    requiredRentalIndividualDocuments?: string[];
  };
  cashPayment?: {
    autoConfirmEnabled: boolean;
    autoConfirmHours: number;
    autoConfirmMaxCdf: number;
  };
  /** Unpaid ride follow-up delays (super-admin). */
  unpaidFollowup?: {
    enabled: boolean;
    reminder1Min: number;
    driverCheckMin: number;
    reminder2Min: number;
    autoDisputeEnabled: boolean;
    autoDisputeHours: number;
  };
  /** Smile ID verification card in the driver app (shown / hidden). */
  identityVerification?: { smileIdInApp: boolean };
};

export type PlatformConfigResponse = {
  config: PlatformConfigData;
  overrides?: Record<string, unknown>;
  defaults?: PlatformConfigData;
};

export type PlatformCommission = {
  id: string;
  serviceType: string;
  platformPercent: number;
  driverPercent: number;
  fixedFeeCdf?: number | null;
  perItemFeeCdf?: number | null;
  description?: string | null;
  isActive?: boolean;
};

export type PromoCode = {
  id: string;
  code: string;
  discountPercent?: number | null;
  discountCdf?: number | null;
  maxUses?: number | null;
  usedCount?: number;
  validUntil?: string | null;
  isActive?: boolean;
  ownerType?: string;
  /** Villes SENGA (vide = toutes). Codes plateforme uniquement. */
  cityNames?: string[];
};

/** Villes SENGA couvertes (aligné DRC_SERVICE_AREAS / seed ride-service). */
export const MOVA_CITIES = [
  "Kinshasa",
  "Lubumbashi",
  "Goma",
  "Bukavu",
  "Kisangani",
  "Mbuji-Mayi",
  "Kananga",
  "Matadi",
  "Boma",
  "Kolwezi",
  "Likasi",
  "Tshikapa",
  "Mbandaka",
  "Kindu",
  "Bunia",
  "Butembo",
  "Beni",
  "Uvira",
  "Kalemie",
  "Kamina",
  "Gbadolite",
  "Gemena",
  "Boende",
  "Lisala",
  "Isiro",
  "Buta",
  "Inongo",
  "Bandundu",
  "Kikwit",
  "Kenge",
  "Kabinda",
  "Lusambo",
] as const;

export type SubscriptionPlan = {
  id: string;
  name: string;
  priceCdfPerMonth: number;
  benefits: string[];
  isActive: boolean;
  subscriberCount?: number;
  feeReductionPercent?: number;
  priorityMatching?: boolean;
};

export type SubscriptionRecord = {
  id: string;
  userId: string;
  planId: string;
  planName?: string;
  status: string;
  startedAt?: string;
  expiresAt?: string;
};

export type AdminSessionUser = {
  id: string;
  phone?: string;
  phoneMasked?: string;
  role: AdminRole | string;
  firstName?: string;
  lastName?: string;
  email?: string;
  emailMasked?: string;
  googleLinked?: boolean;
  hasPhone?: boolean;
  canUnlinkGoogle?: boolean;
  canUnlinkPhone?: boolean;
  pinConfigured?: boolean;
  needsPinSetup?: boolean;
  managedCity?: string | null;
  adminPermissions?: string[];
  effectivePermissions?: string[];
  accessLevelIds?: string[];
  permissionsCustomized?: boolean;
};

export type WalletOverview = {
  totalBalanceCdf?: number;
  /** Solde du compte trésorerie SENGA (commissions + recharges MM). */
  platformBalanceCdf?: number;
  /** Commissions encaissées au guichet (espèces) — cumul info. */
  deskCashCollectedCdf?: number;
  /** Commissions prépayées (wallet/MM) créditées en trésorerie. */
  prepaidCommissionCdf?: number;
  /** Somme des soldes utilisateurs (passagers, chauffeurs, partenaires). */
  userLiabilitiesCdf?: number;
  pendingPayoutsCdf?: number;
  transactionsToday?: number;
  walletCount?: number;
};

export type CashDebtor = {
  driverUserId: string;
  driverName?: string | null;
  totalCdf: number;
  platformFeeCdf: number;
  restaurantShareCdf: number;
  partnerShareCdf: number;
  openCount: number;
};

export type CashDebtLine = {
  id: string;
  driverUserId: string;
  driverName?: string | null;
  referenceType: string;
  referenceId: string;
  category: string;
  amountCdf: number;
  description?: string | null;
  beneficiaryUserId?: string | null;
  createdAt: string;
};

export type CashDebtsOverview = {
  totalOpenCdf: number;
  openDebtCount: number;
  debtorCount: number;
  platformFeeCdf: number;
  restaurantShareCdf: number;
  partnerShareCdf: number;
  debtors: CashDebtor[];
  debts: CashDebtLine[];
};

export type Commune = {
  id: string;
  name: string;
  city?: string;
  lat?: number;
  lng?: number;
};

export type Province = {
  id: string;
  name: string;
  isActive?: boolean;
  _count?: { cities: number };
};

export type AdminCity = {
  id: string;
  slug: string;
  name: string;
  provinceId: string;
  province?: { id: string; name: string };
  centerLat: number;
  centerLng: number;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  isActive: boolean;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const ADMIN_TECHNICAL_PATTERNS = [
  /^HTTP \d/i,
  /\bHTTP\s*\d{3}\b/i,
  /\(\s*\d{3}\s*\)/,
  /^Erreur \d{3}$/,
  /^PDF \d+$/i,
  /API\s*:/i,
  /https?:\/\//i,
  /onrender\.com/i,
  /localhost:\d+/i,
  /NEXT_PUBLIC_[A-Z0-9_]+/,
  /Exception:/i,
  /SocketException/i,
  /TimeoutException/i,
  /FormatException/i,
  /MOVA_[A-Z]+_\d+/,
  /SENGA_[A-Z]+_\d+/,
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /fetch failed/i,
  /Failed to fetch/i,
  /NetworkError/i,
  /Network request failed/i,
  /PrismaClient/i,
  /Prisma|prisma\./i,
  /NestJS|InternalServerError/i,
  /Internal server error/i,
  /Forbidden resource/i,
  /^Unauthorized$/i,
  /^Forbidden$/i,
  /^Bad Request$/i,
  /^Not Found$/i,
  /Unexpected token/i,
  /Cannot (GET|POST|PUT|PATCH|DELETE)\b/i,
  /Unique constraint/i,
  /Foreign key constraint/i,
  /TypeError:/i,
  /SyntaxError:/i,
  /AggregateError/i,
  /EACCES|ENOENT|EPERM/i,
  /^\s*at\s+\S+/m,
  /\.(ts|js|tsx|jsx):\d+/i,
  /must match .+ regular expression/i,
  /must be longer than or equal to/i,
  /must be shorter than or equal to/i,
  /must be an? (string|number|boolean|integer|uuid|array|object|email)/i,
  /\bP20\d{2}\b/,
  /\bescrowReady\b/,
  /\bchannel0\b/,
  /Payment Failed/i,
  /Merchant is not allowed/i,
  /Failed to process the payment/i,
  /\bmapbox\b/i,
  /Invalid Token/i,
  /CinetPay non configuré/i,
  /Échec init CinetPay/i,
];

function adminErrorFallback(status?: number): string {
  if (status === 401) return "Session expirée. Reconnectez-vous.";
  if (status === 403) return "Accès refusé.";
  if (status === 404) return "Élément introuvable.";
  if (status === 429) return "Trop de tentatives. Réessayez dans un instant.";
  if (status === 0) return "Réseau indisponible. Vérifiez votre connexion.";
  if (status === 502 || status === 503) return "Service temporairement indisponible. Réessayez dans quelques minutes.";
  return "Une erreur est survenue. Réessayez.";
}

export function sanitizeAdminError(message: string, status?: number): string {
  const fallback = adminErrorFallback(status);
  const msg = (message ?? "").trim();
  if (!msg) return fallback;
  if (/\bpin\b|confirmpin/i.test(msg) && /must match|regular expression|must be a string/i.test(msg)) {
    return "Le code PIN doit contenir 6 chiffres.";
  }
  if (/payment failed|merchant is not allowed|failed to process the payment|channel0/i.test(msg)) {
    return "Le paiement Mobile Money a échoué. Réessayez ou contactez le support SENGA.";
  }
  if (msg.length > 180) return fallback;
  if (ADMIN_TECHNICAL_PATTERNS.some((re) => re.test(msg))) return fallback;
  if (msg.includes("MOVA_") && msg.includes("_")) return fallback;
  return msg;
}

/** Map any thrown value to a safe French UI string. */
export function toUserErrorMessage(
  err: unknown,
  fallback = "Une erreur est survenue. Réessayez.",
): string {
  const status = err instanceof ApiError ? err.status : undefined;
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = sanitizeAdminError(raw, status);
  const generic = adminErrorFallback(status);
  if (cleaned === generic && fallback && fallback !== generic) return fallback;
  return cleaned || fallback;
}

export type AiDailySummary = {
  available: boolean;
  headline?: string;
  highlights?: string[];
  alerts?: string[];
  actions?: string[];
  generatedAt?: string;
  message?: string;
};

export type AiDataAnswer = {
  available: boolean;
  answer?: string;
  columns?: string[];
  rows?: string[][];
  caveats?: string[];
  message?: string;
};

export function fetchDailySummary(refresh = false) {
  return apiFetch<AiDailySummary>(`/api/admin/ai/daily-summary${refresh ? "?refresh=1" : ""}`);
}

export function askDataQuestion(question: string, days: number) {
  return apiFetch<AiDataAnswer>("/api/admin/ai/ask", { method: "POST", body: JSON.stringify({ question, days }) });
}

export function draftSupportReply(body: { kind: string; subject?: string; message: string }) {
  return apiFetch<{ available: boolean; reply?: string; internalNote?: string; message?: string }>("/api/admin/ai/reply-draft", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  // Sensitive actions: the server answers 428 and sends a code; the same request is sent
  // again with it. Nothing was done before the right code is given.
  let confirm: string | null = null;
  for (;;) {
    try {
      return await apiFetchOnce<T>(path, init, confirm);
    } catch (e) {
      if (!(e instanceof ConfirmNeededError)) throw e;
      const answer = await askConfirmCode(e.challenge, e.retryMessage);
      if (!answer) throw new ApiError("Opération annulée : rien n'a été fait.", 428);
      confirm = `${e.challenge.challengeId}.${answer}`;
    }
  }
}

class ConfirmNeededError extends Error {
  constructor(readonly challenge: ConfirmChallenge, readonly retryMessage: string | null) {
    super("confirmation");
  }
}

async function apiFetchOnce<T>(path: string, init: RequestInit | undefined, confirm: string | null): Promise<T> {
  const url = `${API_BASE}${path}`;
  const hasToken = Boolean(getToken());
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
        ...authHeaders(),
        ...init?.headers,
        ...(confirm ? { "x-senga-confirm": confirm } : {}),
      },
    });
  } catch {
    if (!hasToken && USE_API_MOCK) return mockFor<T>(path, init);
    throw new ApiError(adminErrorFallback(0), 0);
  }
  if (res.status === 304) {
    return [] as T;
  }
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let challenge: ConfirmChallenge | null = null;
    try {
      const body = await res.json();
      message = body.error?.message ?? body.message ?? message;
      if (res.status === 428 && body.confirmation?.challengeId) challenge = body.confirmation;
    } catch {
      /* ignore */
    }
    if (challenge) throw new ConfirmNeededError(challenge, confirm && !confirm.endsWith(".email") ? message : null);
    if (res.status === 401 && /double vérification/i.test(message) && typeof window !== "undefined") {
      // Session opened before the second code existed: sign in again.
      dropTokenKeepPhone(phoneFromToken() || "");
      window.location.replace("/login");
    }
    if (hasToken || !USE_API_MOCK) {
      throw new ApiError(sanitizeAdminError(message, res.status), res.status);
    }
    return mockFor<T>(path, init);
  }
  return (await res.json()) as T;
}

export async function checkGatewayHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

function mockFor<T>(path: string, init?: RequestInit): T {
  const method = init?.method?.toUpperCase() ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : {};

  if (path.includes("/metrics")) {
    // Empty shell only — never invent production KPIs in mock/demo mode.
    return {
      users: 0,
      drivers: 0,
      availableDrivers: 0,
      pendingKyc: 0,
      approvedDrivers: 0,
      rides: 0,
      completedRides: 0,
      revenueCdf: 0,
      todayRides: 0,
      todayCompleted: 0,
      todayRevenueCdf: 0,
      activeRides: 0,
      activeDeliveries: 0,
      cancelledRides: 0,
      openIncidents: 0,
      sosIncidents: 0,
      scheduledRides: 0,
      carpoolTrips: 0,
      movingRequests: 0,
      rentalInquiries: 0,
      walletBalanceCdf: 0,
      walletCount: 0,
      walletTransactionsToday: 0,
      city: "RDC",
    } as T;
  }
  if (path.includes("/reports")) {
    const daysMatch = path.match(/days=(\d+)/);
    const days = daysMatch ? Number(daysMatch[1]) : 30;
    const daily = Array.from({ length: Math.min(days, 14) }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (Math.min(days, 14) - 1 - i));
      return {
        date: d.toISOString().slice(0, 10),
        rides: 0,
        completed: 0,
        revenueCdf: 0,
        cancelled: 0,
        deliveries: 0,
      };
    });
    return {
      periodDays: days,
      generatedAt: new Date().toISOString(),
      daily,
      vehicleBreakdown: {},
      serviceBreakdown: {
        rides: 0,
        deliveries: 0,
        errands: 0,
        food: 0,
        parcel: 0,
        express: 0,
        moving: 0,
        scheduled: 0,
        carpool: 0,
      },
      kpis: {
        totalRides: 0,
        completedRides: 0,
        cancelledRides: 0,
        completionRate: 0,
        cancelRate: 0,
        totalRevenueCdf: 0,
        deliveryRevenueCdf: 0,
        avgTicketCdf: 0,
        totalDeliveries: 0,
        totalPlatformCommissionCdf: 0,
      },
      commissionsByCity: [],
    } as T;
  }
  if (path.match(/\/users\/[^/?]+/) && method === "GET") {
    return {
      id: "1",
      phone: "+243812345678",
      role: "PASSENGER",
      status: "ACTIVE",
      firstName: "Marie",
      lastName: "Kabongo",
      email: "marie.kabongo@example.com",
    } as T;
  }
  if (path.includes("/users") && method === "PATCH") {
    return { id: "1", ...body } as T;
  }
  if (path.includes("/users")) {
    return [
      { id: "1", phone: "+243812345678", role: "PASSENGER", status: "ACTIVE", firstName: "Marie", lastName: "K.", email: "marie.kabongo@example.com" },
      { id: "2", phone: "+243998765432", role: "DRIVER", status: "ACTIVE", firstName: "Jean", lastName: "M." },
      { id: "3", phone: "+243900000001", role: "SUPER_ADMIN", status: "ACTIVE", firstName: "Admin", lastName: "SENGA", email: "celestinkas@gmail.com" },
    ] as T;
  }
  if (path.match(/\/drivers\/[^/?]+/) && method === "GET") {
    return {
      id: "d1",
      userId: "2",
      isAvailable: true,
      kycStatus: "APPROVED",
      ratingAvg: 4.8,
      totalRides: 142,
      vehicles: [{ id: "v1", type: "STANDARD", plateNumber: "KIN-1234", isActive: true }],
    } as T;
  }
  if (path.includes("/drivers") && method === "PATCH") {
    return { userId: "2", isAvailable: body.active } as T;
  }
  if (path.includes("/drivers")) {
    return [
      {
        id: "d1",
        userId: "2",
        isAvailable: true,
        kycStatus: "APPROVED",
        ratingAvg: 4.8,
        totalRides: 142,
        vehicles: [{ id: "v1", type: "STANDARD", plateNumber: "KIN-1234" }],
      },
    ] as T;
  }
  if (path.includes("/kyc/pending")) {
    return [
      {
        id: "kyc-1",
        userId: "2",
        type: "DRIVERS_LICENSE",
        typeLabel: "Permis de conduire",
        status: "PENDING",
        url: "https://placehold.co/600x400/png?text=Permis",
        partnerKind: "DRIVER",
        partnerKindLabel: "Chauffeur",
        displayName: "Jean Mukendi",
        publicId: "SG-DRV-2",
        phone: "+243998765432",
        email: "jean.m@example.com",
      },
      {
        id: "kyc-2",
        userId: "2",
        type: "SELFIE",
        typeLabel: "Photo récente (profil)",
        status: "PENDING",
        url: "https://placehold.co/400x400/png?text=Selfie",
        partnerKind: "DRIVER",
        partnerKindLabel: "Chauffeur",
        displayName: "Jean Mukendi",
        publicId: "SG-DRV-2",
        phone: "+243998765432",
        email: "jean.m@example.com",
      },
      {
        id: "kyc-3",
        userId: "3",
        type: "ID_PHOTO",
        typeLabel: "Carte d'identité / passeport",
        status: "PENDING",
        url: "https://placehold.co/600x400/png?text=ID",
        partnerKind: "DRIVER",
        partnerKindLabel: "Chauffeur",
        displayName: "Amina Nsimba",
        publicId: "SG-DRV-3",
        phone: "+243811223344",
        email: "amina.n@example.com",
      },
    ] as T;
  }
  if (path.includes("/kyc/") && method === "POST") {
    return { id: path.split("/").pop(), status: body.approved ? "APPROVED" : "REJECTED" } as T;
  }
  if (path.includes("/company-contacts") && method === "POST") {
    return { id: "cc-new", isPublic: false, ...body } as T;
  }
  if (path.includes("/company-contacts") && (method === "PATCH" || method === "DELETE")) {
    return { id: path.split("/").pop(), ...body, success: true } as T;
  }
  if (path.includes("/company-contacts")) {
    return [
      {
        id: "cc-1",
        name: "Accueil SENGA",
        title: "Support client",
        department: "Support",
        phone: "+243900000000",
        email: "support@senga.cd",
        notes: "Lun–Sam 8h–20h",
        isPublic: true,
        sortOrder: 0,
      },
    ] as T;
  }
  if (path.includes("/privacy") && path.includes("/unpublish") && method === "POST") {
    return { id: "privacy-1", slug: "privacy", isPublished: false, ...body } as T;
  }
  if (path.includes("/privacy") && path.includes("/publish") && method === "POST") {
    return { id: "privacy-1", slug: "privacy", isPublished: true, publishedAt: new Date().toISOString(), ...body } as T;
  }
  if (path.includes("/privacy") && method === "POST") {
    return { id: "privacy-new", slug: "privacy", isPublished: false, ...body } as T;
  }
  if (path.includes("/privacy") && (method === "PATCH" || method === "DELETE")) {
    return { id: path.split("/").pop(), ...body, success: true } as T;
  }
  if (path.includes("/privacy") && !path.includes("/public")) {
    return [
      {
        id: "privacy-1",
        slug: "privacy",
        version: "1.0",
        title: "Politique de Confidentialité — SENGA RDC",
        body: "Texte confidentialité",
        format: "markdown",
        isPublished: true,
      },
    ] as T;
  }
  if (path.includes("/cgu") && path.includes("/unpublish") && method === "POST") {
    return { id: "cgu-1", slug: "cgu", isPublished: false, ...body } as T;
  }
  if (path.includes("/cgu") && path.includes("/publish") && method === "POST") {
    return { id: "cgu-1", slug: "cgu", isPublished: true, publishedAt: new Date().toISOString(), ...body } as T;
  }
  if (path.includes("/cgu") && method === "POST") {
    return { id: "cgu-new", slug: "cgu", isPublished: false, ...body } as T;
  }
  if (path.includes("/cgu") && (method === "PATCH" || method === "DELETE")) {
    return { id: path.split("/").pop(), ...body, success: true } as T;
  }
  if (path.includes("/cgu")) {
    return [
      {
        id: "cgu-1",
        slug: "cgu",
        version: "1.0",
        title: "Conditions Générales d'Utilisation — SENGA RDC",
        body: "Texte CGU",
        format: "markdown",
        isPublished: true,
      },
    ] as T;
  }
  if (path.match(/\/rides\/[^/?]+/) && method === "GET") {
    return {
      id: "r1",
      passengerId: "1",
      driverId: "2",
      status: "IN_PROGRESS",
      vehicleType: "STANDARD",
      pickupAddress: "Gombe, Kinshasa",
      dropoffAddress: "Limete, Kinshasa",
      priceCdf: 8500,
      createdAt: new Date().toISOString(),
    } as T;
  }
  if (path.includes("/rides") && method === "POST") {
    return { id: path.split("/")[3], status: "CANCELLED" } as T;
  }
  if (path.includes("/rides")) {
    return [
      {
        id: "r1",
        passengerId: "1",
        driverId: "2",
        status: "COMPLETED",
        vehicleType: "STANDARD",
        pickupAddress: "Gombe",
        dropoffAddress: "Limete",
        priceCdf: 8500,
        createdAt: new Date().toISOString(),
      },
      {
        id: "r2",
        passengerId: "1",
        status: "SEARCHING",
        vehicleType: "MOTO_TAXI",
        pickupAddress: "Bandal",
        dropoffAddress: "Kintambo",
        priceCdf: 3500,
        createdAt: new Date().toISOString(),
      },
    ] as T;
  }
  if (path.match(/\/deliveries\/[^/?]+/) && method === "GET") {
    return {
      id: "del-1",
      type: "PARCEL",
      status: "IN_TRANSIT",
      pickupAddress: "Gombe",
      dropoffAddress: "Ngaliema",
      priceCdf: 5000,
      events: [{ event: "PENDING", createdAt: new Date().toISOString() }],
    } as T;
  }
  if (path.includes("/deliveries") && method === "PATCH") {
    return { id: path.split("/")[3], status: body.status } as T;
  }
  if (path.includes("/deliveries")) {
    return [
      { id: "del-1", type: "PARCEL", status: "IN_TRANSIT", pickupAddress: "Gombe", dropoffAddress: "Ngaliema", priceCdf: 5000 },
      { id: "del-2", type: "FOOD", status: "PENDING", restaurantName: "Chez Mama", priceCdf: 12000 },
      { id: "del-3", type: "EXPRESS", status: "DELIVERED", pickupAddress: "Bandal", dropoffAddress: "Kintambo", priceCdf: 4500 },
    ] as T;
  }
  if (path.includes("/scheduled-rides") && method === "POST") {
    return { id: path.split("/")[3], status: "CANCELLED" } as T;
  }
  if (path.includes("/scheduled-rides")) {
    return [
      {
        id: "sch-1",
        passengerId: "1",
        pickupAddress: "Gombe",
        dropoffAddress: "Aéroport N'djili",
        scheduledAt: new Date(Date.now() + 86400000).toISOString(),
        status: "SCHEDULED",
        priceCdf: 25000,
      },
    ] as T;
  }
  if (path.includes("/restaurants") && method !== "GET") {
    return { id: "rest-1", name: body.name ?? "Nouveau restaurant", isActive: true, ...body } as T;
  }
  if (path.includes("/restaurants")) {
    return [
      {
        id: "rest-1",
        name: "Chez Mama",
        cuisine: "Congolaise",
        address: "Av. du Commerce, Gombe",
        lat: -4.3217,
        lng: 15.3125,
        rating: 4.5,
        isActive: true,
        menuItems: [{ name: "Poulet moambe", priceCdf: 8000 }],
      },
    ] as T;
  }
  if (path.includes("/rental-vehicles") && method !== "GET") {
    return { id: "rv-1", name: body.name ?? "Véhicule", isActive: true, dailyRateCdf: 45000, category: "ECONOMY", ...body } as T;
  }
  if (path.includes("/rental-vehicles")) {
    return [
      {
        id: "rv-1",
        name: "Toyota Corolla",
        category: "ECONOMY",
        city: "Kinshasa",
        dailyRateCdf: 45000,
        seats: 5,
        isActive: true,
        ownerName: "Jean K.",
        ownerContactPhone: "+243812345678",
      },
    ] as T;
  }
  if (path.includes("/uploads/vehicle-photo") && method === "POST") {
    return { photoUrl: "/api/uploads/vehicles/mock-vehicle.jpg" } as T;
  }
  if (path.includes("/delivery-pricing-rules") && method !== "GET") {
    return { category: path.split("/").pop(), ...body } as T;
  }
  if (path.includes("/delivery-pricing-rules")) {
    return [
      { category: "PARCEL", baseFeeCdf: 0, multiplier: 1.0, description: "Colis — tarif course Standard + poids", isActive: true },
      { category: "FOOD", baseFeeCdf: 3000, multiplier: 1.0, description: "Livraison repas — frais de base CDF", isActive: true },
      { category: "EXPRESS", baseFeeCdf: 0, multiplier: 1.35, description: "Livraison express — majoration 35%", isActive: true },
    ] as T;
  }
  if (path.includes("/errand-category-estimates") && method !== "GET") {
    return { category: body.category ?? path.split("/").pop(), ...body } as T;
  }
  if (path.includes("/errand-category-estimates")) {
    return [
      { category: "PHARMACY", label: "Pharmacie", perItemCdf: 8000, keywordPattern: "pharmac|medic", sortOrder: 1, isActive: true },
      { category: "MARKET", label: "Marché", perItemCdf: 3000, keywordPattern: "marché|market", sortOrder: 2, isActive: true },
      { category: "OTHER", label: "Autre", perItemCdf: 5000, keywordPattern: null, sortOrder: 3, isActive: true },
    ] as T;
  }
  if (path.includes("/subscription-plans") && method === "POST") {
    return {
      id: `plan-${Date.now()}`,
      name: body.name ?? "Nouveau plan",
      priceCdfPerMonth: body.priceCdfPerMonth ?? 0,
      benefits: body.benefits ?? [],
      isActive: true,
      subscriberCount: 0,
    } as T;
  }
  if (path.match(/\/subscription-plans\/[^/?]+/) && method === "PATCH") {
    return { id: path.split("/").pop(), ...body } as T;
  }
  if (path.includes("/subscription-plans")) {
    return [
      {
        id: "plan-basic",
        name: "SENGA Basic",
        priceCdfPerMonth: 5000,
        benefits: ["5 % de réduction courses", "Support prioritaire"],
        isActive: true,
        subscriberCount: 128,
      },
      {
        id: "plan-plus",
        name: "SENGA Plus",
        priceCdfPerMonth: 12000,
        benefits: ["10 % réduction", "Livraisons offertes (2/mois)", "Annulation gratuite"],
        isActive: true,
        subscriberCount: 42,
      },
      {
        id: "plan-pro",
        name: "SENGA Pro",
        priceCdfPerMonth: 25000,
        benefits: ["15 % réduction", "Livraisons illimitées", "Chauffeur VIP"],
        isActive: false,
        subscriberCount: 7,
      },
    ] as T;
  }
  if (path.includes("/subscriptions")) {
    return [
      { id: "sub-1", userId: "1", planId: "plan-basic", planName: "SENGA Basic", status: "ACTIVE", startedAt: new Date().toISOString() },
      { id: "sub-2", userId: "2", planId: "plan-plus", planName: "SENGA Plus", status: "ACTIVE", startedAt: new Date().toISOString() },
    ] as T;
  }
  if (path.includes("/wallet/overview")) {
    return { totalBalanceCdf: 12500000, pendingPayoutsCdf: 890000, transactionsToday: 156 } as T;
  }
  if (path.includes("/users/me")) {
    const role = normalizeAdminRole(roleFromToken()) ?? "ADMIN";
    return {
      id: "1",
      phone: "+243900000001",
      phoneMasked: "+243 *** 0001",
      role,
      firstName: "Admin",
      lastName: "SENGA",
      googleLinked: false,
      hasPhone: true,
      canUnlinkGoogle: false,
      canUnlinkPhone: false,
    } as T;
  }
  if (path.includes("/pricing-rules") && method !== "GET") {
    return { vehicleType: path.split("/").pop(), ...body } as T;
  }
  if (path.includes("/pricing-rules")) {
    return [
      { vehicleType: "MOTO_TAXI", city: "Kinshasa", baseFareCdf: 1500, perKmCdf: 800, perMinuteCdf: 100, minFareCdf: 2000, peakMultiplier: 1.3, nightMultiplier: 1.2, isActive: true },
      { vehicleType: "STANDARD", city: "Kinshasa", baseFareCdf: 3000, perKmCdf: 1500, perMinuteCdf: 200, minFareCdf: 5000, peakMultiplier: 1.3, nightMultiplier: 1.2, isActive: true },
      { vehicleType: "COMFORT", city: "Kinshasa", baseFareCdf: 5000, perKmCdf: 2500, perMinuteCdf: 300, minFareCdf: 8000, peakMultiplier: 1.4, nightMultiplier: 1.3, isActive: true },
      { vehicleType: "VIP", city: "Kinshasa", baseFareCdf: 8000, perKmCdf: 3500, perMinuteCdf: 400, minFareCdf: 12000, peakMultiplier: 1.5, nightMultiplier: 1.4, isActive: true },
    ] as T;
  }
  if (path.includes("/fraud/incident") && method === "POST") {
    return {
      created: true,
      alreadyExists: false,
      incidentId: "inc-fraud-demo",
      message: "Litige ouvert avec succès.",
    } as T;
  }
  if (path.includes("/fraud/alerts")) {
    return {
      periodDays: 30,
      generatedAt: new Date().toISOString(),
      autoIncidentThreshold: 60,
      summary: { totalAlerts: 2, highSeverity: 1, cancellationsAfterAccept: 5, unpaidCompleted: 3, recurringPairs: 1, incidentsCreated: 1 },
      alerts: [
        {
          entityId: "2",
          entityType: "DRIVER",
          score: 76,
          severity: "HIGH",
          cancellationsAfterAccept: 4,
          unpaidCompleted: 2,
          recurringPairs: 1,
          counterpartIds: ["1"],
          reasons: [
            "4 annulation(s) après acceptation (course possible hors app)",
            "1 binôme(s) récurrent(s) hors système",
            "2 course(s) terminée(s) sans paiement validé",
          ],
          sampleRideIds: ["r1", "r2", "r3"],
          incidentCreated: true,
        },
        {
          entityId: "1",
          entityType: "PASSENGER",
          score: 38,
          severity: "MEDIUM",
          cancellationsAfterAccept: 2,
          unpaidCompleted: 1,
          recurringPairs: 1,
          counterpartIds: ["2"],
          reasons: [
            "2 annulation(s) après acceptation (course possible hors app)",
            "1 binôme(s) récurrent(s) hors système",
            "1 course(s) terminée(s) sans paiement validé",
          ],
          sampleRideIds: ["r4", "r5"],
          incidentCreated: false,
        },
      ],
    } as T;
  }
  if (path.includes("/incidents") && method === "POST") {
    return { id: path.split("/")[3], status: "RESOLVED" } as T;
  }
  if (path.includes("/incidents")) {
    return [
      { id: "inc-1", userId: "1", type: "FRAUD", description: "Litige paiement course #r1", status: "OPEN", createdAt: new Date().toISOString() },
      { id: "inc-2", userId: "2", type: "OTHER", description: "Retard chauffeur", status: "RESOLVED", createdAt: new Date().toISOString() },
    ] as T;
  }
  if (path.includes("/geo/communes") || path.includes("/admin/communes")) {
    return [
      { id: "c1", name: "Gombe", city: "Kinshasa", lat: -4.3217, lng: 15.3125 },
      { id: "c2", name: "Limete", city: "Kinshasa", lat: -4.331, lng: 15.313 },
      { id: "c3", name: "Bandalungwa", city: "Kinshasa", lat: -4.35, lng: 15.28 },
    ] as T;
  }
  return {} as T;
}

export function normalizeMetrics(raw: AdminMetrics) {
  return {
    totalUsers: raw.totalUsers ?? raw.users ?? 0,
    passengers: raw.passengers ?? 0,
    newUsersInPeriod: raw.newUsersInPeriod ?? 0,
    activeDrivers: raw.activeDrivers ?? raw.drivers ?? 0,
    availableDrivers: raw.availableDrivers ?? 0,
    pendingKyc: raw.pendingKyc ?? 0,
    approvedDrivers: raw.approvedDrivers ?? 0,
    ridesToday: raw.ridesToday ?? raw.todayRides ?? 0,
    todayCompleted: raw.todayCompleted ?? 0,
    revenueTodayCdf: raw.todayRevenueCdf ?? raw.revenueTodayCdf ?? 0,
    totalRides: raw.rides ?? 0,
    completedRides: raw.completedRides ?? 0,
    totalRevenueCdf: raw.revenueCdf ?? 0,
    activeRides: raw.activeRides ?? 0,
    activeDeliveries: raw.activeDeliveries ?? 0,
    cancelledRides: raw.cancelledRides ?? 0,
    openIncidents: raw.openIncidents ?? 0,
    sosIncidents: raw.sosIncidents ?? 0,
    scheduledRides: raw.scheduledRides ?? 0,
    carpoolTrips: raw.carpoolTrips ?? 0,
    movingRequests: raw.movingRequests ?? 0,
    rentalInquiries: raw.rentalInquiries ?? 0,
    walletBalanceCdf: raw.walletBalanceCdf ?? 0,
    walletCount: raw.walletCount ?? 0,
    walletTransactionsToday: raw.walletTransactionsToday ?? 0,
    city: raw.city ?? "RDC",
  };
}

export type AdminReportsQuery = {
  days?: number;
  city?: string | null;
  from?: string | null;
  to?: string | null;
  /** Count test / demo / staff accounts too (off by default). */
  includeTests?: boolean;
};

export async function fetchAdminReports(
  daysOrOpts: number | AdminReportsQuery = 30,
  city?: string | null,
): Promise<AdminReports> {
  const opts: AdminReportsQuery =
    typeof daysOrOpts === "number" ? { days: daysOrOpts, city } : daysOrOpts;
  const days = Math.min(366, Math.max(1, Math.floor(Number(opts.days)) || 30));
  const params = new URLSearchParams({ days: String(days) });
  if (opts.city?.trim()) params.set("city", opts.city.trim());
  if (opts.from?.trim()) params.set("from", opts.from.trim());
  if (opts.to?.trim()) params.set("to", opts.to.trim());
  if (opts.includeTests) params.set("includeTests", "true");
  return apiFetch<AdminReports>(`/api/admin/reports?${params}`);
}

export function exportReportsCsv(reports: AdminReports, metrics: ReturnType<typeof normalizeMetrics>) {
  const lines = [
    "SENGA — Rapport analytique",
    `Généré;${reports.generatedAt}`,
    `Période (jours);${reports.periodDays}`,
    `Du;${reports.periodFrom ?? ""}`,
    `Au;${reports.periodTo ?? ""}`,
    "",
    "Indicateur;Valeur",
    `Utilisateurs;${metrics.totalUsers}`,
    `Chauffeurs approuvés;${metrics.approvedDrivers}`,
    `Courses (période);${reports.kpis.totalRides}`,
    `Taux complétion;${(reports.kpis.completionRate * 100).toFixed(1)}%`,
    `Taux annulation;${(reports.kpis.cancelRate * 100).toFixed(1)}%`,
    `Revenus courses;${reports.kpis.totalRevenueCdf}`,
    `Revenus livraisons;${reports.kpis.deliveryRevenueCdf}`,
    `Commissions SENGA;${reports.kpis.totalPlatformCommissionCdf ?? 0}`,
    `Panier moyen;${reports.kpis.avgTicketCdf}`,
    `Ville filtre;${reports.city ?? "toutes"}`,
    "",
    "Ville;Comm. courses;Comm. livraisons;Comm. repas;Total;Volume",
    ...(reports.commissionsByCity ?? []).map(
      (c) =>
        `${c.city};${c.ridesCdf};${c.deliveriesCdf};${c.foodCdf};${c.totalCdf};${c.rides + c.deliveries}`,
    ),
    "",
    "Date;Courses;Complétées;Revenus FC;Annulées;Livraisons",
    ...reports.daily.map(
      (d) => `${d.date};${d.rides};${d.completed};${d.revenueCdf};${d.cancelled};${d.deliveries}`,
    ),
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `mova-rapport-${reports.periodDays}j-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function formatUserName(u: AdminUser) {
  if (u.name) return u.name;
  const full = [u.firstName, u.lastName].filter(Boolean).join(" ");
  return full || u.phone || u.id;
}

export function formatCdf(amount?: number) {
  return `${(amount ?? 0).toLocaleString("fr-CD")} FC`;
}

export function formatDate(iso?: string) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("fr-CD");
}

export async function fetchCommunes(city = "Kinshasa"): Promise<Commune[]> {
  const q = encodeURIComponent(city);
  return apiFetch<Commune[]>(`/api/admin/communes?city=${q}`);
}

export type PoiSuggestion = {
  id: string;
  userId: string;
  name: string;
  category: string;
  lat: number;
  lng: number;
  city: string;
  address?: string | null;
  notes?: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED";
  rejectionReason?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  publishedPoiId?: string | null;
  createdAt: string;
  updatedAt: string;
};

export async function fetchPoiSuggestions(
  status = "PENDING",
  skip = 0,
  take = 50,
  city?: string,
  range?: { from?: string | null; to?: string | null },
) {
  const params = new URLSearchParams({ status, skip: String(skip), take: String(take) });
  if (city?.trim()) params.set("city", city.trim());
  if (range?.from?.trim()) params.set("from", range.from.trim());
  if (range?.to?.trim()) params.set("to", range.to.trim());
  return apiFetch<{ items: PoiSuggestion[]; total: number }>(`/api/admin/poi-suggestions?${params}`);
}

export async function approvePoiSuggestion(id: string, body: Record<string, unknown> = {}) {
  return apiFetch<{ suggestion: PoiSuggestion; poi: Record<string, unknown>; osm?: { editUrl?: string } }>(
    `/api/admin/poi-suggestions/${id}/approve`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function rejectPoiSuggestion(id: string, body: { reason?: string } = {}) {
  return apiFetch<{ suggestion: PoiSuggestion }>(`/api/admin/poi-suggestions/${id}/reject`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function createCommune(data: { name: string; city: string; lat: number; lng: number }) {
  return apiFetch<Commune>("/api/admin/communes", { method: "POST", body: JSON.stringify(data) });
}

export async function deleteCommune(id: string) {
  return apiFetch(`/api/admin/communes/${id}`, { method: "DELETE" });
}

export async function fetchProvinces(): Promise<Province[]> {
  return apiFetch<Province[]>("/api/admin/provinces");
}

export async function createProvince(name: string) {
  return apiFetch<Province>("/api/admin/provinces", { method: "POST", body: JSON.stringify({ name }) });
}

export async function updateProvince(id: string, data: { name?: string; isActive?: boolean }) {
  return apiFetch<Province>(`/api/admin/provinces/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function deleteProvince(id: string) {
  return apiFetch(`/api/admin/provinces/${id}`, { method: "DELETE" });
}

export async function setAllProvincesActive(isActive: boolean) {
  return apiFetch<{ isActive: boolean; count: number }>("/api/admin/provinces/bulk-active", {
    method: "POST",
    body: JSON.stringify({ isActive }),
  });
}

export async function seedPoiCatalog(city = "RDC") {
  return apiFetch<{ imported: number; skipped: number }>(
    `/api/admin/poi/seed?city=${encodeURIComponent(city)}`,
    { method: "POST" },
  );
}

export type CatalogPoi = {
  id: string;
  name: string;
  category: string;
  lat: number;
  lng: number;
  city: string;
  address?: string | null;
  source?: string;
  osmId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export async function fetchPoiCatalog(
  opts: { city?: string; q?: string; skip?: number; take?: number; from?: string | null; to?: string | null } = {},
) {
  const params = new URLSearchParams({
    skip: String(opts.skip ?? 0),
    take: String(opts.take ?? 200),
  });
  if (opts.city) params.set("city", opts.city);
  if (opts.q?.trim()) params.set("q", opts.q.trim());
  if (opts.from?.trim()) params.set("from", opts.from.trim());
  if (opts.to?.trim()) params.set("to", opts.to.trim());
  return apiFetch<{ items: CatalogPoi[]; total: number }>(`/api/admin/poi-catalog?${params}`);
}

export async function updatePoiCatalog(
  id: string,
  body: Partial<Pick<CatalogPoi, "name" | "address" | "category" | "city" | "lat" | "lng">>,
) {
  return apiFetch<CatalogPoi>(`/api/admin/poi-catalog/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export async function fetchCities(provinceId?: string): Promise<AdminCity[]> {
  const q = provinceId ? `?provinceId=${encodeURIComponent(provinceId)}` : "";
  return apiFetch<AdminCity[]>(`/api/admin/cities${q}`);
}

export async function createCity(data: {
  name: string;
  slug: string;
  provinceId: string;
  centerLat: number;
  centerLng: number;
  isActive?: boolean;
}) {
  return apiFetch<AdminCity>("/api/admin/cities", { method: "POST", body: JSON.stringify(data) });
}

export async function updateCity(id: string, data: Partial<AdminCity>) {
  return apiFetch<AdminCity>(`/api/admin/cities/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function deleteCity(id: string) {
  return apiFetch(`/api/admin/cities/${id}`, { method: "DELETE" });
}

export async function setAllCitiesActive(isActive: boolean) {
  return apiFetch<{ isActive: boolean; count: number }>("/api/admin/cities/bulk-active", {
    method: "POST",
    body: JSON.stringify({ isActive }),
  });
}

export async function updateCommune(id: string, data: Partial<Commune>) {
  return apiFetch<Commune>(`/api/admin/communes/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export type WalletTransaction = {
  id: string;
  amountCdf: number;
  type: string;
  description?: string;
  reference?: string | null;
  createdAt?: string;
  wallet?: { userId: string; userName?: string | null; userPhone?: string | null; balanceCdf?: number };
};

export type WalletTransactionsPage = {
  data: WalletTransaction[];
  total: number;
  skip: number;
  take: number;
  currency?: string;
};

export type RentalInquiry = {
  id: string;
  userId?: string;
  passengerName?: string;
  passengerPhone?: string;
  vehicleName?: string;
  vehicleType?: string;
  ownerName?: string;
  ownerContactPhone?: string;
  ownerUserId?: string | null;
  logisticsMode?: string;
  logisticsModeLabel?: string;
  needsMovaLogistics?: boolean;
  passengerDriverName?: string | null;
  passengerDriverPhone?: string | null;
  ownerDriverName?: string | null;
  ownerDriverPhone?: string | null;
  movaDriverId?: string | null;
  status?: string;
  startDate?: string;
  endDate?: string;
  estimatedPriceCdf?: number;
  priceCdf?: number;
  pickupAddress?: string;
  pickupCity?: string;
  returnCity?: string;
  contactPhone?: string;
  notes?: string;
  driverId?: string | null;
  driverName?: string;
  driverPhone?: string;
  nextStepHint?: string | null;
  createdAt?: string;
};

export async function fetchRentalInquiries(): Promise<RentalInquiry[]> {
  const data = await apiFetch<RentalInquiry[] | { data?: RentalInquiry[] }>("/api/admin/rental-inquiries");
  return Array.isArray(data) ? data : data.data ?? [];
}

export async function updateRentalInquiryStatus(id: string, status: string, forceOverride?: boolean) {
  return apiFetch(`/api/admin/rental-inquiries/${id}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status, forceOverride: forceOverride === true }),
  });
}

export async function cancelRentalInquiry(id: string) {
  return apiFetch(`/api/admin/rental-inquiries/${id}/cancel`, { method: "POST", body: JSON.stringify({}) });
}

export async function assignRentalDriver(id: string, driverId: string) {
  return apiFetch(`/api/admin/rental-inquiries/${id}/assign`, { method: "PATCH", body: JSON.stringify({ driverId }) });
}

export type RentalCatalogVehicle = {
  id: string;
  name: string;
  description?: string | null;
  make?: string;
  model?: string;
  year?: number;
  category: string;
  categoryLabel?: string;
  transmission?: string;
  city?: string;
  seats?: number;
  dailyRateCdf: number;
  depositCdf?: number;
  weeklyDiscountPct?: number;
  rating?: number;
  ownerName?: string;
  ownerBadge?: string;
  ownerContactPhone?: string;
  features?: string[];
  cancellationPolicy?: string;
  mileageUnlimited?: boolean;
  limitedMileageFeeCdf?: number;
  imageUrl?: string | null;
  photoUrls?: string[] | null;
  isActive?: boolean;
  approvalStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
  approvalStatusLabel?: string;
  ownerUserId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export async function fetchRentalVehicles(): Promise<RentalCatalogVehicle[]> {
  const data = await apiFetch<RentalCatalogVehicle[] | { data?: RentalCatalogVehicle[] }>("/api/admin/rental-vehicles");
  return Array.isArray(data) ? data : data.data ?? [];
}

export async function saveRentalVehicle(data: Partial<RentalCatalogVehicle>, id?: string) {
  if (id) {
    return apiFetch<RentalCatalogVehicle>(`/api/admin/rental-vehicles/${id}`, { method: "PATCH", body: JSON.stringify(data) });
  }
  return apiFetch<RentalCatalogVehicle>("/api/admin/rental-vehicles", { method: "POST", body: JSON.stringify(data) });
}

export async function deleteRentalVehicle(id: string) {
  return apiFetch(`/api/admin/rental-vehicles/${id}`, { method: "DELETE" });
}

export async function reviewRentalVehicle(id: string, action: "approve" | "reject") {
  return saveRentalVehicle(
    {
      approvalStatus: action === "approve" ? "APPROVED" : "REJECTED",
      isActive: action === "approve",
    },
    id,
  );
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export async function uploadVehiclePhoto(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(bytes);
  const mimeType = file.type || "image/jpeg";
  const result = await apiFetch<{ photoUrl?: string }>("/api/uploads/vehicle-photo", {
    method: "POST",
    body: JSON.stringify({ imageBase64: base64, mimeType }),
  });
  if (!result.photoUrl) throw new Error("URL photo manquante");
  return result.photoUrl;
}

export type MovingRequest = {
  id: string;
  userId?: string;
  passengerName?: string;
  passengerPhone?: string;
  driverId?: string | null;
  driverName?: string;
  driverPhone?: string;
  status?: string;
  volumeM3?: number;
  vehicleCategory?: string;
  pickupAddress?: string;
  dropoffAddress?: string;
  priceCdf?: number;
  estimatedPriceCdf?: number;
  createdAt?: string;
};

export type CarpoolTrip = {
  id: string;
  driverId?: string;
  driverName?: string;
  fromAddress?: string;
  toAddress?: string;
  fromCity?: string;
  toCity?: string;
  status?: string;
  seatsAvailable?: number;
  passengerCount?: number;
  pricePerSeatCdf?: number;
  departureAt?: string;
  createdAt?: string;
  vehicleInfo?: string | null;
  vehicleImageUrl?: string | null;
  vehicleType?: string | null;
  vehiclePlate?: string | null;
};

export async function fetchMovingRequests(): Promise<MovingRequest[]> {
  const data = await apiFetch<MovingRequest[] | { data?: MovingRequest[] }>("/api/admin/moving");
  return Array.isArray(data) ? data : data.data ?? [];
}

export async function updateMovingStatus(id: string, status: string) {
  return apiFetch(`/api/admin/moving/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) });
}

export async function assignMovingDriver(id: string, driverId: string) {
  return apiFetch(`/api/admin/moving/${id}/assign`, { method: "PATCH", body: JSON.stringify({ driverId }) });
}

export async function cancelMovingRequest(id: string) {
  return apiFetch(`/api/admin/moving/${id}/cancel`, { method: "POST", body: JSON.stringify({}) });
}

export async function fetchCarpoolTrips(): Promise<CarpoolTrip[]> {
  const data = await apiFetch<CarpoolTrip[] | { data?: CarpoolTrip[] }>("/api/admin/carpool");
  return Array.isArray(data) ? data : data.data ?? [];
}

export async function updateCarpoolStatus(id: string, status: string) {
  return apiFetch(`/api/admin/carpool/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) });
}

export async function cancelCarpoolTrip(id: string) {
  return apiFetch(`/api/admin/carpool/${id}/cancel`, { method: "POST", body: JSON.stringify({}) });
}

export async function deleteSubscriptionPlan(id: string) {
  return updateSubscriptionPlan(id, { isActive: false });
}

export async function deactivateUser(id: string) {
  return apiFetch<AdminUser>(`/api/admin/users/${id}`, { method: "DELETE" });
}

export async function purgeUser(id: string) {
  return apiFetch<{ deleted: boolean; id: string }>(`/api/admin/users/${id}/purge`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function fetchUser(id: string) {
  return apiFetch<AdminUser>(`/api/admin/users/${id}`);
}

export async function fetchRide(id: string) {
  return apiFetch<RideOverview>(`/api/admin/rides/${id}`);
}

export async function fetchGpsTrace(type: "ride" | "delivery" | "errand" | "moving", id: string) {
  return apiFetch<GpsTraceResponse>(`/api/admin/tracking/${type}/${id}/trace`);
}

export async function fetchDelivery(id: string) {
  return apiFetch<DeliveryOverview>(`/api/admin/deliveries/${id}`);
}

export async function fetchDeliveries(opts?: {
  status?: string;
  type?: string;
  from?: string;
  to?: string;
  search?: string;
  skip?: number;
  take?: number;
}): Promise<DeliveryOverview[]> {
  const params = new URLSearchParams();
  if (opts?.status) params.set("status", opts.status);
  if (opts?.type) params.set("type", opts.type);
  if (opts?.from) params.set("from", opts.from);
  if (opts?.to) params.set("to", opts.to);
  if (opts?.search?.trim()) params.set("search", opts.search.trim());
  params.set("skip", String(opts?.skip ?? 0));
  params.set("take", String(opts?.take ?? 50));
  const data = await apiFetch<DeliveryOverview[]>(`/api/admin/deliveries?${params}`);
  return Array.isArray(data) ? data : [];
}

export async function deletePricingRule(vehicleType: string, city?: string) {
  const q = city ? `?city=${encodeURIComponent(city)}` : "";
  return apiFetch(`/api/admin/pricing-rules/${vehicleType}${q}`, { method: "DELETE" });
}

export async function fetchWalletTransactions(
  userId?: string,
  skip = 0,
  take = 50,
  kind?: "recharge" | "withdraw",
): Promise<WalletTransactionsPage> {
  const params = new URLSearchParams({ skip: String(skip), take: String(take) });
  if (userId) params.set("userId", userId);
  if (kind) params.set("kind", kind);
  return apiFetch<WalletTransactionsPage>(`/api/admin/wallet/transactions?${params}`);
}

export async function writeOffDeletedWallet(userId: string, reason: string) {
  return apiFetch<{ message?: string; amountCdf?: number; balanceCdf?: number }>(
    `/api/admin/wallet/${userId}/write-off-deleted`,
    { method: "POST", body: JSON.stringify({ reason }) },
  );
}

export async function adjustWallet(
  userId: string,
  data: { amountCdf: number; type: "CREDIT" | "DEBIT"; description: string },
) {
  return apiFetch<{ message?: string; wallet?: { balanceCdf?: number } }>(
    `/api/admin/wallet/${userId}/adjust`,
    { method: "POST", body: JSON.stringify(data) },
  );
}

/** SerdiPay Public API floor for C2B top-up and B2C withdraw. */
export const SERDIPAY_MIN_AMOUNT_CDF = 1000;

export type WalletTopUpResult = {
  success?: boolean;
  simulated?: boolean;
  pendingMobileMoney?: boolean;
  message?: string;
  amountCdf?: number;
  provider?: string;
  balanceCdf?: number;
  providerRef?: string;
  paymentUrl?: string;
  ussdCode?: string;
};

export type WalletTopUpStatus = {
  providerRef?: string;
  status?: string | null;
  pendingMobileMoney?: boolean;
  isPaid?: boolean;
  amountCdf?: number;
  balanceCdf?: number;
  message?: string;
};

export async function topUpWallet(
  userId: string,
  data: { amountCdf: number; provider: string; phone: string },
) {
  return apiFetch<WalletTopUpResult>(`/api/admin/wallet/${userId}/top-up`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function fetchTopUpWalletStatus(userId: string, providerRef: string) {
  const params = new URLSearchParams({ providerRef });
  return apiFetch<WalletTopUpStatus>(`/api/admin/wallet/${userId}/top-up/status?${params}`);
}

export type UsdTestResult = {
  success: boolean;
  reference: string;
  amountUsd?: number;
  direction?: "COLLECT" | "PAYOUT";
  status: string | null;
  message?: string;
};

/** Super admin: one real 1–5 $ Mobile Money collection through the hub (moves no wallet). */
export async function startSerdiPayUsdTest(data: {
  amountUsd: number;
  provider: string;
  phone: string;
  direction?: "COLLECT" | "PAYOUT";
}) {
  return apiFetch<UsdTestResult>(`/api/admin/serdipay/usd-test`, { method: "POST", body: JSON.stringify(data) });
}

/** Super admin: real withdrawal of dollars from the SerdiPay USD balance to Mobile Money. */
export async function withdrawSerdiPayUsd(data: { amountUsd: number; provider: string; phone: string }) {
  return apiFetch<UsdTestResult>(`/api/admin/serdipay/usd-withdraw`, { method: "POST", body: JSON.stringify(data) });
}

export async function fetchSerdiPayUsdTestStatus(reference: string) {
  const params = new URLSearchParams({ reference });
  return apiFetch<UsdTestResult>(`/api/admin/serdipay/usd-test/status?${params}`);
}

export async function reverseVirtualTreasuryFloat() {
  return apiFetch<{
    alreadyApplied?: boolean;
    amountCdf?: number;
    balanceCdf?: number;
    message?: string;
  }>("/api/admin/wallet/treasury/reverse-virtual-float", { method: "POST", body: "{}" });
}

export async function clawbackOpenCashFeeAccruals() {
  return apiFetch<{
    alreadyApplied?: boolean;
    amountCdf?: number;
    balanceCdf?: number;
    message?: string;
  }>("/api/admin/wallet/treasury/clawback-open-cash-fees", { method: "POST", body: "{}" });
}

export async function withdrawWallet(
  userId: string,
  data: { amountCdf: number; provider: string; phone: string },
) {
  return apiFetch<{ success?: boolean; message?: string; balanceCdf?: number; reference?: string }>(
    `/api/admin/wallet/${userId}/withdraw`,
    { method: "POST", body: JSON.stringify(data) },
  );
}

export async function fetchCashDebts(driverUserId?: string): Promise<CashDebtsOverview> {
  const params = new URLSearchParams();
  if (driverUserId) params.set("driverUserId", driverUserId);
  const qs = params.toString();
  return apiFetch<CashDebtsOverview>(`/api/admin/wallet/cash-debts${qs ? `?${qs}` : ""}`);
}

export async function settleCashDebt(debtId: string, settlementRef?: string) {
  return apiFetch(`/api/admin/wallet/cash-debts/${debtId}/settle`, {
    method: "POST",
    body: JSON.stringify({ settlementRef }),
  });
}

export async function confirmCashDebtByCode(code: string) {
  return apiFetch<{ confirmed: boolean; message?: string; driverUserId?: string; amountCdf?: number }>(
    "/api/admin/wallet/cash-debts/confirm-cash",
    {
      method: "POST",
      body: JSON.stringify({ code }),
    },
  );
}

export type DriverDebtPolicy = {
  id: string;
  maxOpenDebtCdf: number;
  blockOffers: boolean;
  isActive: boolean;
  requirePositiveWalletBalance?: boolean;
  updatedAt?: string;
};

export async function fetchDebtPolicy(): Promise<DriverDebtPolicy> {
  return apiFetch<DriverDebtPolicy>("/api/admin/wallet/debt-policy");
}

export async function updateDebtPolicy(data: {
  maxOpenDebtCdf?: number;
  blockOffers?: boolean;
  isActive?: boolean;
  requirePositiveWalletBalance?: boolean;
}) {
  return apiFetch<DriverDebtPolicy>("/api/admin/wallet/debt-policy", {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function createUser(data: {
  phone?: string;
  email?: string;
  role: string;
  firstName?: string;
  lastName?: string;
  status?: string;
  managedCity?: string;
}) {
  return apiFetch<AdminUser>("/api/admin/users", { method: "POST", body: JSON.stringify(data) });
}

export async function updateUser(id: string, data: Partial<AdminUser>) {
  return apiFetch<AdminUser>(`/api/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function fetchUsers(
  skip = 0,
  take = 100,
  search?: string,
  includePlayPrelaunch = false,
  cities?: string[],
  opts?: { role?: string; from?: string | null; to?: string | null },
): Promise<{ data: AdminUser[]; total: number }> {
  const params = new URLSearchParams({ skip: String(skip), take: String(take) });
  if (search?.trim()) params.set("search", search.trim());
  if (includePlayPrelaunch) params.set("includePlayPrelaunch", "true");
  if (cities?.length) params.set("city", cities.join(","));
  if (opts?.role?.trim()) params.set("role", opts.role.trim());
  if (opts?.from?.trim()) params.set("from", opts.from.trim());
  if (opts?.to?.trim()) params.set("to", opts.to.trim());
  const raw = await apiFetch<AdminUser[] | { data?: AdminUser[]; total?: number }>(`/api/admin/users?${params}`);
  if (Array.isArray(raw)) return { data: raw, total: raw.length };
  return { data: raw.data ?? [], total: raw.total ?? raw.data?.length ?? 0 };
}

export async function fetchPlayPrelaunchUsers(): Promise<{ data: AdminUser[]; total: number }> {
  const raw = await apiFetch<AdminUser[] | { data?: AdminUser[]; total?: number }>("/api/admin/users/play-prelaunch");
  if (Array.isArray(raw)) return { data: raw, total: raw.length };
  return { data: raw.data ?? [], total: raw.total ?? raw.data?.length ?? 0 };
}

export async function purgePlayPrelaunchUsers() {
  return apiFetch<{ deleted: number; ids: string[]; skipped: { id: string; reason: string }[] }>(
    "/api/admin/users/purge-play-prelaunch",
    { method: "POST", body: JSON.stringify({}) },
  );
}

export async function fetchDrivers(
  includeHidden = false,
  opts?: { take?: number; kycStatus?: string; city?: string | null; q?: string | null },
): Promise<AdminDriver[]> {
  const params = new URLSearchParams();
  if (includeHidden) params.set("includeHidden", "true");
  if (opts?.take != null) params.set("take", String(opts.take));
  if (opts?.kycStatus) params.set("kycStatus", opts.kycStatus);
  if (opts?.city?.trim()) params.set("city", opts.city.trim());
  if (opts?.q?.trim()) params.set("q", opts.q.trim());
  const q = params.toString();
  const data = await apiFetch<AdminDriver[] | { data?: AdminDriver[] }>(
    `/api/admin/drivers${q ? `?${q}` : ""}`,
  );
  return Array.isArray(data) ? data : data.data ?? [];
}

export async function purgeDriverProfile(userId: string) {
  return apiFetch<{ deleted?: boolean }>(`/api/admin/drivers/${userId}`, { method: "DELETE" });
}

export async function fetchDriversForAssignment(): Promise<AdminDriver[]> {
  const params = new URLSearchParams({ take: "200", kycStatus: "APPROVED" });
  const data = await apiFetch<AdminDriver[] | { data?: AdminDriver[] }>(`/api/admin/drivers?${params}`);
  const approved = Array.isArray(data) ? data : data.data ?? [];
  const eligible = approved.filter((d) => d.documentsCanOperate !== false);
  if (eligible.length > 0) return eligible;
  const all = await fetchDrivers();
  return all.filter((d) => d.kycStatus === "APPROVED" && d.documentsCanOperate !== false);
}

export async function fetchDriverDetail(userId: string): Promise<AdminDriverDetail> {
  return apiFetch<AdminDriverDetail>(`/api/admin/drivers/${userId}`);
}

export async function setDriverStatus(userId: string, active: boolean, suspendUser?: boolean) {
  return apiFetch(`/api/admin/drivers/${userId}/status`, {
    method: "PATCH",
    body: JSON.stringify({ active, suspendUser }),
  });
}

export type DriverServiceMode = "BOTH" | "RIDES_ONLY" | "DELIVERIES_ONLY";

export async function setDriverServiceMode(userId: string, serviceMode: DriverServiceMode) {
  return apiFetch<AdminDriverDetail>(`/api/admin/drivers/${userId}/delivery-mode`, {
    method: "PATCH",
    body: JSON.stringify({ serviceMode }),
  });
}

export async function setDriverOperatingCity(userId: string, operatingCity: string) {
  return apiFetch<AdminDriverDetail>(`/api/admin/drivers/${userId}/operating-city`, {
    method: "PATCH",
    body: JSON.stringify({ operatingCity }),
  });
}

/** @deprecated Prefer setDriverServiceMode */
export async function setDriverAcceptsDeliveries(userId: string, acceptsDeliveries: boolean) {
  return setDriverServiceMode(userId, acceptsDeliveries ? "BOTH" : "RIDES_ONLY");
}

export type KycNotifyResult = {
  smsSent?: boolean;
  hasPhone?: boolean;
  smsError?: string;
  emailSent?: boolean;
  hasEmail?: boolean;
  emailError?: string;
  /** Masked destination (ex. af***@gmail.com) when auth resolved an e-mail. */
  emailMasked?: string;
};

export async function reviewDriverKyc(userId: string, approved: boolean, notes?: string) {
  return apiFetch<{
    activationPin?: string;
    loginPin?: string;
  } & KycNotifyResult>(`/api/admin/drivers/${userId}/kyc`, {
    method: "PATCH",
    body: JSON.stringify({ approved, notes }),
  });
}

export async function reviewDriverDocumentsRenewal(userId: string, approved: boolean, notes?: string) {
  return apiFetch(`/api/admin/drivers/${userId}/documents-renewal`, {
    method: "PATCH",
    body: JSON.stringify({ approved, notes }),
  });
}

export type VehiclePhotoCheck = {
  verdict?: "OK" | "A_VERIFIER" | "PROBLEME";
  photosShowVehicle?: boolean;
  sameVehicleOnAllPhotos?: boolean;
  detectedType?: string;
  matchesDeclaredType?: boolean;
  plateVisible?: boolean;
  plateText?: string | null;
  plateMatchesDeclared?: boolean | null;
  estimatedPassengerSeats?: number | null;
  estimatedCargoVolumeM3?: number | null;
  volumePlausible?: boolean | null;
  issues?: string[];
  confidence?: number;
  notes?: string;
  photosChecked?: number;
  checkedAt?: string;
};

export async function checkDriverVehiclePhotos(
  userId: string,
): Promise<{ available?: boolean; message?: string; photoCheck?: VehiclePhotoCheck }> {
  return apiFetch(`/api/admin/drivers/${userId}/vehicle-photo-check`, { method: "POST" });
}

export async function setDriverVehicleCargoVolume(userId: string, cargoVolumeM3: number | null) {
  return apiFetch(`/api/admin/drivers/${userId}/vehicle-cargo-volume`, {
    method: "PATCH",
    body: JSON.stringify({ cargoVolumeM3 }),
  });
}

export async function setDriverVehicleSeats(userId: string, passengerSeats: number | null) {
  return apiFetch(`/api/admin/drivers/${userId}/vehicle-seats`, {
    method: "PATCH",
    body: JSON.stringify({ passengerSeats }),
  });
}

export async function reviewVehicleTypeApproval(
  userId: string,
  approved: boolean,
  notes?: string,
  vehicleType?: string,
) {
  return apiFetch(`/api/admin/drivers/${userId}/vehicle-type`, {
    method: "PATCH",
    body: JSON.stringify({ approved, notes, vehicleType }),
  });
}

export async function runKycOcr(documentId: string) {
  return apiFetch<{
    documentId: string;
    userId: string;
    type: string;
    ocr?: {
      documentId?: string;
      status?: string;
      extractedExpiry?: string | null;
      profileExpiry?: string | null;
      confidence?: number | null;
      notes?: string | null;
      checkedAt?: string | null;
    } | null;
  }>(`/api/admin/kyc/${documentId}/ocr`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function regenerateDriverActivationPin(userId: string) {
  return apiFetch<{
    activationPin: string;
    publicId?: string;
  } & KycNotifyResult>(`/api/admin/drivers/${userId}/activation-pin`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

function formatPinEmailLine(result: KycNotifyResult): string | null {
  const masked = result.emailMasked?.trim();
  if (result.emailSent) {
    return masked ? `E-mail envoyé à ${masked}` : "E-mail envoyé.";
  }
  if (result.emailError) {
    const err = result.emailError.trim();
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|injoignable|Auth notify unreachable/i.test(err)) {
      return "E-mail non envoyé : service d'authentification injoignable. Réessayez « Renvoyer le PIN ».";
    }
    if (/Auth issue-login-pin HTTP|Auth notify HTTP/i.test(err)) {
      return `E-mail non envoyé : ${err}`;
    }
    return masked ? `E-mail non envoyé à ${masked} : ${err}` : `E-mail non envoyé : ${err}`;
  }
  if (result.hasEmail === false) return "Aucun e-mail lié.";
  if (result.hasEmail) return "E-mail non envoyé (le serveur SMTP n'a pas accepté le message).";
  return null;
}

export function activationPinSmsCopy(result: KycNotifyResult): string {
  const parts: string[] = [];
  const emailLine = formatPinEmailLine(result);
  if (emailLine) parts.push(emailLine);

  if (result.smsSent) {
    parts.push("Un SMS a été envoyé.");
  } else if (result.hasPhone === false) {
    // Ne jamais masquer un échec e-mail derrière « Aucun numéro +243 … fetch failed ».
    if (!result.emailError) {
      parts.push(
        result.emailSent
          ? "Aucun numéro +243 lié."
          : "Aucun numéro +243 lié — le SMS n'a pas été envoyé.",
      );
    }
  } else if (result.smsError) {
    parts.push(`SMS non envoyé : ${result.smsError}.`);
  } else if (result.hasPhone) {
    parts.push("SMS non envoyé.");
  }

  return parts.join(" ");
}

export function kycApprovedPinAlert(result: {
  activationPin?: string;
  loginPin?: string;
} & KycNotifyResult): string {
  const lines: string[] = [];
  if (result.activationPin) lines.push(`PIN d'activation : ${result.activationPin}`);
  if (result.loginPin) lines.push(`PIN de connexion : ${result.loginPin}`);
  if (!lines.length) lines.push("PIN : —");
  return `Dossier validé.\n\n${lines.join("\n")}\n\n${activationPinSmsCopy(result)}`;
}

export type PartnerKycChecklistItem = {
  type: string;
  label: string;
  required: boolean;
  uploaded: boolean;
  status?: string | null;
  notes?: string | null;
  url?: string | null;
  documentId?: string | null;
};

export type PartnerKycDossier = {
  subject?: "RESTAURANT" | "RENTAL_PARTNER";
  userId?: string;
  restaurantId?: string;
  name?: string;
  displayName?: string | null;
  partnerKind?: string;
  partnerKindLabel?: string;
  commerceType?: string;
  kycStatus?: string;
  kycNotes?: string | null;
  partnerType?: string;
  phone?: string | null;
  email?: string | null;
  phoneVerified?: boolean;
  canOperate?: boolean;
  requiredComplete?: boolean;
  city?: string | null;
  lat?: number | null;
  lng?: number | null;
  checklist?: PartnerKycChecklistItem[];
  pinConfigured?: boolean;
  pinPending?: boolean;
  loginPin?: string;
  smsSent?: boolean;
  emailSent?: boolean;
  hasPhone?: boolean;
  hasEmail?: boolean;
  orphan?: boolean;
  hiddenReason?: "orphan" | "play_prelaunch" | null;
  userRole?: string | null;
  createdAt?: string;
};

export async function regeneratePartnerLoginPin(
  subject: "RESTAURANT" | "RENTAL_PARTNER",
  userId: string,
) {
  return apiFetch<{ loginPin?: string } & KycNotifyResult>(
    `/api/admin/partner-kyc/${subject}/${userId}/login-pin`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export async function fetchKycPending(status?: string): Promise<KycItem[]> {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  const q = params.toString();
  const data = await apiFetch<KycItem[]>(`/api/admin/kyc/pending${q ? `?${q}` : ""}`);
  return Array.isArray(data) ? data : [];
}

export async function fetchPartnerKycPending(status?: string, includeHidden = false) {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (includeHidden) params.set("includeHidden", "true");
  const q = params.toString();
  return apiFetch<{
    restaurants?: PartnerKycDossier[];
    rentalPartners?: PartnerKycDossier[];
    documents?: KycItem[];
  }>(`/api/admin/partner-kyc/pending${q ? `?${q}` : ""}`);
}

export async function reviewPartnerKycDocument(id: string, approved: boolean, notes?: string) {
  return apiFetch<KycNotifyResult>(`/api/admin/partner-kyc/documents/${id}/review`, {
    method: "POST",
    body: JSON.stringify({ approved, notes }),
  });
}

export async function reviewPartnerKycSubject(
  subject: "RESTAURANT" | "RENTAL_PARTNER",
  userId: string,
  approved: boolean,
  notes?: string,
) {
  return apiFetch<PartnerKycDossier & KycNotifyResult>(`/api/admin/partner-kyc/${subject}/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ approved, notes }),
  });
}

export async function cancelRide(id: string, reason?: string) {
  return apiFetch(`/api/admin/rides/${id}/cancel`, { method: "POST", body: JSON.stringify({ reason }) });
}

export async function updateRideStatus(id: string, status: string, reason?: string) {
  return apiFetch(`/api/admin/rides/${id}/status`, { method: "PATCH", body: JSON.stringify({ status, reason }) });
}

export async function assignRideDriver(id: string, driverId: string) {
  return apiFetch(`/api/admin/rides/${id}/assign`, { method: "PATCH", body: JSON.stringify({ driverId }) });
}

export async function markRidePaid(id: string) {
  return apiFetch(`/api/admin/rides/${id}/mark-paid`, { method: "POST", body: JSON.stringify({}) });
}

export async function cancelScheduledRide(id: string, reason?: string) {
  return apiFetch(`/api/admin/scheduled-rides/${id}/cancel`, { method: "POST", body: JSON.stringify({ reason }) });
}

export async function updateScheduledRideStatus(id: string, status: string) {
  return apiFetch(`/api/admin/scheduled-rides/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) });
}

export async function assignScheduledDriver(id: string, driverId: string) {
  return apiFetch(`/api/admin/scheduled-rides/${id}/assign`, { method: "PATCH", body: JSON.stringify({ driverId }) });
}

export async function updateDeliveryStatus(id: string, status: string) {
  return apiFetch(`/api/admin/deliveries/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) });
}

export async function assignDeliveryDriver(id: string, driverId: string) {
  return apiFetch(`/api/admin/deliveries/${id}/assign`, { method: "PATCH", body: JSON.stringify({ driverId }) });
}

export async function markDeliveryPaid(id: string, type?: string) {
  return apiFetch(`/api/admin/deliveries/${id}/mark-paid`, {
    method: "POST",
    body: JSON.stringify({ type }),
  });
}

export async function cancelDelivery(id: string, reason?: string) {
  return apiFetch(`/api/admin/deliveries/${id}/cancel`, { method: "POST", body: JSON.stringify({ reason }) });
}

/** Close a dispute with an outcome (shown to the reporter), or reopen it (status OPEN). */
export async function resolveIncident(id: string, status = "RESOLVED", opts?: { outcome?: string; comment?: string }) {
  return apiFetch(`/api/admin/incidents/${id}/resolve`, {
    method: "POST",
    body: JSON.stringify({ status, outcome: opts?.outcome, comment: opts?.comment }),
  });
}

/** Cash dispute decision: CUSTOMER_PAID (payment confirmed) / CUSTOMER_DID_NOT_PAY / NO_ACTION. */
export async function decideCashDispute(id: string, decision: string, comment?: string) {
  return apiFetch(`/api/admin/incidents/${id}/cash-decision`, {
    method: "POST",
    body: JSON.stringify({ decision, comment }),
  });
}

/** « Je prends en charge » : the user is told someone handles their SOS / report. */
export async function acknowledgeIncident(id: string) {
  return apiFetch(`/api/admin/incidents/${id}/acknowledge`, { method: "POST", body: JSON.stringify({}) });
}

export async function addIncidentNote(id: string, text: string) {
  return apiFetch(`/api/admin/incidents/${id}/notes`, { method: "POST", body: JSON.stringify({ text }) });
}

/** Google Maps directions through the SOS trail (first → last, up to 8 stops in between). */
export function sosTrailMapsUrl(trail: Array<{ lat: number; lng: number }>): string | null {
  if (!trail || trail.length < 2) return null;
  const first = trail[0];
  const last = trail[trail.length - 1];
  const step = Math.max(1, Math.floor((trail.length - 2) / 8));
  const mid = trail.slice(1, -1).filter((_, i) => i % step === 0).slice(0, 8);
  const params = new URLSearchParams({
    api: "1",
    origin: `${first.lat},${first.lng}`,
    destination: `${last.lat},${last.lng}`,
    travelmode: "walking",
  });
  if (mid.length) params.set("waypoints", mid.map((p) => `${p.lat},${p.lng}`).join("|"));
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/** Viewing the alerts never opens disputes: an admin decides alert by alert. */
export async function fetchFraudAlerts(days = 30): Promise<FraudAlertsResponse> {
  const params = new URLSearchParams({ days: String(days) });
  return apiFetch<FraudAlertsResponse>(`/api/admin/fraud/alerts?${params}`);
}

/** « Faux positif » : recorded as reviewed; the person is never told. */
export async function dismissFraudAlert(
  alert: Pick<FraudAlert, "entityId" | "entityType" | "reasons" | "score">,
  comment?: string,
) {
  return apiFetch<{ dismissed: boolean; incidentId?: string; message: string }>("/api/admin/fraud/dismiss", {
    method: "POST",
    body: JSON.stringify({ ...alert, comment }),
  });
}

export async function createFraudIncident(alert: Pick<FraudAlert, "entityId" | "entityType" | "reasons" | "score">) {
  return apiFetch<FraudIncidentResult>("/api/admin/fraud/incident", {
    method: "POST",
    body: JSON.stringify({
      entityId: alert.entityId,
      entityType: alert.entityType,
      reasons: alert.reasons,
      score: alert.score,
    }),
  });
}

export async function saveRestaurant(data: Partial<Restaurant>, id?: string) {
  if (id) {
    return apiFetch<Restaurant>(`/api/admin/restaurants/${id}`, { method: "PATCH", body: JSON.stringify(data) });
  }
  return apiFetch<Restaurant>("/api/admin/restaurants", { method: "POST", body: JSON.stringify(data) });
}

export async function deleteRestaurant(id: string) {
  return apiFetch(`/api/admin/restaurants/${id}`, { method: "DELETE" });
}

export async function fetchPublicites(): Promise<Publicite[]> {
  const raw = await apiFetch<Publicite[]>("/api/admin/publicites");
  return Array.isArray(raw) ? raw : [];
}

export async function savePublicite(data: Partial<Publicite>, id?: string) {
  if (id) {
    return apiFetch<Publicite>(`/api/admin/publicites/${id}`, { method: "PATCH", body: JSON.stringify(data) });
  }
  return apiFetch<Publicite>("/api/admin/publicites", { method: "POST", body: JSON.stringify(data) });
}

export async function deletePublicite(id: string) {
  return apiFetch(`/api/admin/publicites/${id}`, { method: "DELETE" });
}

export async function fetchCompanyContacts(search?: string): Promise<CompanyContact[]> {
  const q = search?.trim() ? `?search=${encodeURIComponent(search.trim())}` : "";
  const raw = await apiFetch<CompanyContact[]>(`/api/admin/company-contacts${q}`);
  return Array.isArray(raw) ? raw : [];
}

export async function saveCompanyContact(data: Partial<CompanyContact>, id?: string) {
  if (id) {
    return apiFetch<CompanyContact>(`/api/admin/company-contacts/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }
  return apiFetch<CompanyContact>("/api/admin/company-contacts", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function deleteCompanyContact(id: string) {
  return apiFetch(`/api/admin/company-contacts/${id}`, { method: "DELETE" });
}

export async function fetchCguVersions(): Promise<LegalDocument[]> {
  const raw = await apiFetch<LegalDocument[]>("/api/admin/cgu");
  return Array.isArray(raw) ? raw : [];
}

export async function saveCgu(data: Partial<LegalDocument>, id?: string) {
  if (id) {
    return apiFetch<LegalDocument>(`/api/admin/cgu/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }
  return apiFetch<LegalDocument>("/api/admin/cgu", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function publishCgu(id: string) {
  return apiFetch<LegalDocument>(`/api/admin/cgu/${id}/publish`, { method: "POST" });
}

export async function unpublishCgu(id: string) {
  return apiFetch<LegalDocument>(`/api/admin/cgu/${id}/unpublish`, { method: "POST" });
}

export async function deleteCgu(id: string) {
  return apiFetch(`/api/admin/cgu/${id}`, { method: "DELETE" });
}

export async function fetchPrivacyVersions(): Promise<LegalDocument[]> {
  const raw = await apiFetch<LegalDocument[]>("/api/admin/privacy");
  return Array.isArray(raw) ? raw : [];
}

export async function savePrivacy(data: Partial<LegalDocument>, id?: string) {
  if (id) {
    return apiFetch<LegalDocument>(`/api/admin/privacy/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }
  return apiFetch<LegalDocument>("/api/admin/privacy", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function publishPrivacy(id: string) {
  return apiFetch<LegalDocument>(`/api/admin/privacy/${id}/publish`, { method: "POST" });
}

export async function unpublishPrivacy(id: string) {
  return apiFetch<LegalDocument>(`/api/admin/privacy/${id}/unpublish`, { method: "POST" });
}

export async function deletePrivacy(id: string) {
  return apiFetch(`/api/admin/privacy/${id}`, { method: "DELETE" });
}

export async function fetchCurrentUser(): Promise<AdminSessionUser> {
  return apiFetch<AdminSessionUser>("/api/users/me");
}

export async function fetchPricingRules(city?: string): Promise<PricingRule[]> {
  const q = city ? `?city=${encodeURIComponent(city)}` : "";
  return apiFetch<PricingRule[]>(`/api/admin/pricing-rules${q}`);
}

export async function updatePricingRule(vehicleType: string, data: Partial<PricingRule>) {
  return apiFetch<PricingRule>(`/api/admin/pricing-rules/${vehicleType}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function createPricingRule(vehicleType: string, data: Partial<PricingRule>) {
  return apiFetch<PricingRule>(`/api/admin/pricing-rules/${vehicleType}`, { method: "POST", body: JSON.stringify(data) });
}

export async function fetchDeliveryPricingRules(): Promise<DeliveryPricingRule[]> {
  return apiFetch<DeliveryPricingRule[]>("/api/admin/delivery-pricing-rules");
}

export async function updateDeliveryPricingRule(category: string, data: Partial<DeliveryPricingRule>) {
  return apiFetch<DeliveryPricingRule>(`/api/admin/delivery-pricing-rules/${category}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function fetchErrandCategoryEstimates(): Promise<ErrandCategoryEstimate[]> {
  const raw = await apiFetch<ErrandCategoryEstimate[]>("/api/admin/errand-category-estimates");
  return Array.isArray(raw) ? raw : [];
}

export async function createErrandCategoryEstimate(data: ErrandCategoryEstimate) {
  return apiFetch<ErrandCategoryEstimate>("/api/admin/errand-category-estimates", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function updateErrandCategoryEstimate(category: string, data: Partial<ErrandCategoryEstimate>) {
  return apiFetch<ErrandCategoryEstimate>(`/api/admin/errand-category-estimates/${category}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function deleteErrandCategoryEstimate(category: string) {
  return apiFetch<ErrandCategoryEstimate>(`/api/admin/errand-category-estimates/${category}`, {
    method: "DELETE",
  });
}

export async function fetchPricingTimeWindows(city?: string): Promise<PricingTimeWindowsList> {
  const q = city ? `?city=${encodeURIComponent(city)}` : "";
  const raw = await apiFetch<PricingTimeWindowsList | PricingTimeWindow[]>(`/api/admin/pricing-time-windows${q}`);
  if (Array.isArray(raw)) {
    return { timezone: "Africa/Kinshasa", windows: raw };
  }
  return {
    timezone: raw.timezone ?? "Africa/Kinshasa",
    windows: Array.isArray(raw.windows) ? raw.windows : [],
  };
}

export async function createPricingTimeWindow(data: Omit<PricingTimeWindow, "id">) {
  return apiFetch<PricingTimeWindow>("/api/admin/pricing-time-windows", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function updatePricingTimeWindow(id: string, data: Partial<PricingTimeWindow>) {
  return apiFetch<PricingTimeWindow>(`/api/admin/pricing-time-windows/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function deletePricingTimeWindow(id: string) {
  return apiFetch<PricingTimeWindow>(`/api/admin/pricing-time-windows/${id}`, {
    method: "DELETE",
  });
}

export async function fetchSurcharges(): Promise<ServiceSurcharge[]> {
  const raw = await apiFetch<ServiceSurcharge[]>("/api/admin/surcharges");
  return Array.isArray(raw) ? raw : [];
}

export async function updateSurcharge(type: string, data: Partial<ServiceSurcharge>) {
  return apiFetch<ServiceSurcharge>(`/api/admin/surcharges/${type}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function fetchMovingVehicleCategories(): Promise<MovingVehicleCategoryPricing[]> {
  const raw = await apiFetch<MovingVehicleCategoryPricing[] | { data?: MovingVehicleCategoryPricing[] }>(
    "/api/admin/moving-vehicle-categories",
  );
  if (Array.isArray(raw)) return raw;
  return raw.data ?? [];
}

export async function updateMovingVehicleCategory(
  category: string,
  data: Partial<MovingVehicleCategoryPricing>,
) {
  return apiFetch<MovingVehicleCategoryPricing>(`/api/admin/moving-vehicle-categories/${category}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function fetchPlatformConfig(): Promise<PlatformConfigResponse> {
  return apiFetch<PlatformConfigResponse>("/api/admin/platform-config");
}

export async function updatePlatformConfig(patch: Record<string, unknown>): Promise<PlatformConfigResponse> {
  return apiFetch<PlatformConfigResponse>("/api/admin/platform-config", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export type ClientAppId = "senga" | "senga_driver" | "resto" | "location";
export type MmOperatorId = "ORANGE_MONEY" | "MPESA" | "AIRTEL_MONEY";
export type MmOperatorChannels = { topup: boolean; withdraw: boolean };
export type PassengerServiceId =
  | "taxi"
  | "parcel"
  | "food"
  | "express"
  | "errand"
  | "scheduled"
  | "carpool"
  | "rental"
  | "moving"
  | "wallet";

/** Tiles of the SENGA passenger home, in the order the admin can change. */
export type HomeTileId =
  | "taxi"
  | "delivery"
  | "electricity"
  | "scheduled"
  | "carpool"
  | "rental"
  | "moving"
  | "wallet"
  | "history";

export type SosEmergencyContact = {
  id: string;
  label: string;
  phone: string;
  sortOrder: number;
  enabled: boolean;
};

export type ClientAppsConfig = {
  mobileMoney: Record<ClientAppId, Record<MmOperatorId, MmOperatorChannels>>;
  maintenance: {
    messageFr: string;
    apps: Record<ClientAppId, boolean>;
  };
  passengerServices: Record<PassengerServiceId, boolean>;
  /** Order of the home tiles (super admin). */
  homeTileOrder?: HomeTileId[];
  features?: {
    sengaPlusVisible?: boolean;
    passengerCountEnabled?: boolean;
    familialeEnabled?: boolean;
    tricycleEnabled?: boolean;
  };
  sosAlertUserIds?: string[];
  /** PASSENGER | DRIVER | PARTNER — audiences supplémentaires (push / in-app). */
  sosAlertAudiences?: Array<"PASSENGER" | "DRIVER" | "PARTNER">;
  /** Numéros d’urgence SOS (CRUD admin → apps). */
  sosEmergencyContacts?: SosEmergencyContact[];
  /** SMS des alertes SOS / incidents (SuperAdmin). */
  sosSms?: SosSmsConfig;
  /** Double vérification de l'admin (SuperAdmin). Coupée par défaut. */
  adminSecurity?: { secondFactor: boolean };
  /** Boutons de langue dans les apps (SuperAdmin). */
  languages?: LanguagesConfig;
  /** Interrupteur général de l'IA (SuperAdmin). */
  ai?: { enabled: boolean };
  /** SENGA Driver : micro ouvert seul sur les offres, et sa durée (SuperAdmin). */
  driverVoice?: { autoListenEnabled: boolean; autoListenSeconds: number; passengerAutoListenEnabled?: boolean };
  /** Nombre de places par gamme (Admin / SuperAdmin). */
  seatLimits?: SeatLimits;
  /** Retraits portefeuille vers un autre numéro que celui du compte (SuperAdmin). */
  walletWithdraw?: { otherNumberDailyMaxCdf: number };
  /** Double monnaie FC + $ par application, et taux du dollar (SuperAdmin). Coupée par défaut. */
  currency?: CurrencyConfig;
};

export type CurrencyConfig = {
  /** FC pour 1 $ (0 = pas encore fixé). */
  usdToCdfRate: number;
  dualCurrency: Record<ClientAppId, boolean>;
  /** Le client peut choisir $ pour payer par Mobile Money ou recharger son portefeuille. Coupé par défaut. */
  payInUsd?: { senga: boolean; senga_driver: boolean };
};

export type SeatLimits = {
  carMaxPassengers: number;
  familialeMinSeats: number;
  familialeMaxSeats: number;
  tricycleMaxSeats: number;
};

export async function updateSeatLimits(limits: SeatLimits): Promise<ClientAppsConfig> {
  return apiFetch<ClientAppsConfig>("/api/admin/seat-limits", { method: "PATCH", body: JSON.stringify(limits) });
}

export type LanguagesConfig = {
  en: boolean;
  sw: boolean;
  ln: boolean;
  pickerVisible: boolean;
};

export type SosSmsConfig = {
  toStaffForSos: boolean;
  toStaffForIncidents: boolean;
  toTrustedContacts: boolean;
  escalationSms: boolean;
  sosSmsNumber: string;
  /** SMS for the other notifications (rides, reminders…). Access codes always go by SMS. */
  notificationSms?: boolean;
};

export async function fetchClientAppsConfig(): Promise<ClientAppsConfig> {
  return apiFetch<ClientAppsConfig>("/api/admin/client-apps-config");
}

export async function updateClientAppsConfig(
  patch: Partial<ClientAppsConfig>,
): Promise<ClientAppsConfig> {
  return apiFetch<ClientAppsConfig>("/api/admin/client-apps-config", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export type PlatformVendor = {
  id: string;
  name: string;
  provider: string;
  category: string;
  amountUsd?: number | null;
  billingCycle?: string | null;
  nextPaymentAt?: string | null;
  expiresAt?: string | null;
  alertDaysBefore: number;
  notifyEnabled: boolean;
  notes?: string | null;
  url?: string | null;
  lastAlertedAt?: string | null;
  daysUntilPayment?: number | null;
  daysUntilExpiry?: number | null;
  daysUntilSoonest?: number | null;
  urgent?: boolean;
  overdue?: boolean;
};

export async function fetchPlatformVendors(): Promise<PlatformVendor[]> {
  const raw = await apiFetch<PlatformVendor[]>("/api/admin/platform-vendors");
  return Array.isArray(raw) ? raw : [];
}

export async function createPlatformVendor(data: Partial<PlatformVendor>) {
  return apiFetch<PlatformVendor>("/api/admin/platform-vendors", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function updatePlatformVendor(id: string, data: Partial<PlatformVendor>) {
  return apiFetch<PlatformVendor>(`/api/admin/platform-vendors/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function deletePlatformVendor(id: string) {
  return apiFetch<{ deleted: boolean }>(`/api/admin/platform-vendors/${id}`, {
    method: "DELETE",
  });
}

export async function runPlatformVendorAlerts() {
  return apiFetch<{ alerted: number }>("/api/admin/platform-vendors/run-alerts", {
    method: "POST",
    body: "{}",
  });
}

export async function fetchCancellationPolicies(): Promise<CancellationPolicy[]> {
  const raw = await apiFetch<CancellationPolicy[]>("/api/admin/cancellation-policies");
  return Array.isArray(raw) ? raw : [];
}

export async function updateCancellationPolicy(
  vehicleType: string,
  data: Partial<CancellationPolicy>,
) {
  return apiFetch<CancellationPolicy>(`/api/admin/cancellation-policies/${vehicleType}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function fetchParcelWeightBands(): Promise<ParcelWeightBand[]> {
  const raw = await apiFetch<ParcelWeightBand[]>("/api/admin/parcel-weight-bands");
  return Array.isArray(raw) ? raw : [];
}

export async function updateParcelWeightBand(category: string, data: Partial<ParcelWeightBand>) {
  return apiFetch<ParcelWeightBand>(`/api/admin/parcel-weight-bands/${category}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function fetchCommissions(): Promise<PlatformCommission[]> {
  const raw = await apiFetch<PlatformCommission[]>("/api/admin/commissions");
  return Array.isArray(raw) ? raw : [];
}

export async function updateCommission(serviceType: string, data: Partial<PlatformCommission>) {
  return apiFetch<PlatformCommission>(`/api/admin/commissions/${serviceType}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function fetchPromoCodes(): Promise<PromoCode[]> {
  const raw = await apiFetch<PromoCode[]>("/api/admin/promo-codes");
  return Array.isArray(raw) ? raw : [];
}

export async function createPromoCode(data: {
  code: string;
  discountPercent?: number;
  discountCdf?: number;
  maxUses?: number;
  validUntil?: string;
  cityNames?: string[];
}) {
  return apiFetch<PromoCode>("/api/admin/promo-codes", { method: "POST", body: JSON.stringify(data) });
}

export async function updatePromoCode(id: string, data: Partial<PromoCode>) {
  return apiFetch<PromoCode>(`/api/admin/promo-codes/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function deactivatePromoCode(id: string) {
  return updatePromoCode(id, { isActive: false });
}

export async function fetchSubscriptionPlans(): Promise<SubscriptionPlan[]> {
  const raw = await apiFetch<Record<string, unknown>[]>("/api/admin/subscription-plans");
  return (Array.isArray(raw) ? raw : []).map(normalizeSubscriptionPlan);
}

export async function createSubscriptionPlan(data: Partial<SubscriptionPlan>) {
  const slug = (data.name ?? "PLUS").replace(/\s+/g, "_").toUpperCase().replace(/[^A-Z0-9_]/g, "");
  const payload = {
    code: `MOVA_${slug}_${Date.now()}`,
    name: data.name,
    target: "PASSENGER",
    monthlyPriceCdf: data.priceCdfPerMonth ?? 0,
    description: data.benefits?.join(" · ") ?? "",
    feeReductionPercent: data.feeReductionPercent ?? 0,
    priorityMatching: data.priorityMatching ?? false,
  };
  const created = await apiFetch<Record<string, unknown>>("/api/admin/subscription-plans", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return normalizeSubscriptionPlan(created);
}

export async function updateSubscriptionPlan(id: string, data: Partial<SubscriptionPlan>) {
  const payload: Record<string, unknown> = {};
  if (data.name !== undefined) payload.name = data.name;
  if (data.priceCdfPerMonth !== undefined) payload.monthlyPriceCdf = data.priceCdfPerMonth;
  if (data.benefits !== undefined) payload.description = data.benefits.join(" · ");
  if (data.feeReductionPercent !== undefined) payload.feeReductionPercent = data.feeReductionPercent;
  if (data.priorityMatching !== undefined) payload.priorityMatching = data.priorityMatching;
  if (data.isActive !== undefined) payload.isActive = data.isActive;
  const updated = await apiFetch<Record<string, unknown>>(`/api/admin/subscription-plans/${id}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
  return normalizeSubscriptionPlan(updated);
}

export async function fetchSubscriptions(): Promise<SubscriptionRecord[]> {
  const raw = await apiFetch<Record<string, unknown>[]>("/api/admin/subscriptions");
  return (Array.isArray(raw) ? raw : []).map(normalizeSubscriptionRecord);
}

function normalizeSubscriptionPlan(raw: Record<string, unknown>): SubscriptionPlan {
  const benefits: string[] = [];
  const fee = Number(raw.feeReductionPercent ?? 0);
  if (fee > 0) benefits.push(`${fee} % de réduction sur les frais`);
  if (raw.priorityMatching === true) benefits.push("Priorité de matching");
  const desc = raw.description as string | undefined;
  if (desc?.trim()) benefits.push(desc.trim());
  const fromArray = raw.benefits as string[] | undefined;
  if (fromArray?.length) benefits.push(...fromArray);

  return {
    id: String(raw.id ?? ""),
    name: String(raw.name ?? ""),
    priceCdfPerMonth: Number(raw.priceCdfPerMonth ?? raw.monthlyPriceCdf ?? 0),
    benefits: benefits.length ? benefits : ["Aucun avantage renseigné"],
    isActive: raw.isActive !== false,
    subscriberCount: raw.subscriberCount as number | undefined,
    feeReductionPercent: fee,
    priorityMatching: raw.priorityMatching === true,
  };
}

function normalizeSubscriptionRecord(raw: Record<string, unknown>): SubscriptionRecord {
  const plan = raw.plan as Record<string, unknown> | undefined;
  return {
    id: String(raw.id ?? ""),
    userId: String(raw.userId ?? ""),
    planId: String(raw.planId ?? ""),
    planName: (raw.planName as string | undefined) ?? (plan?.name as string | undefined),
    status: String(raw.status ?? ""),
    startedAt: (raw.startedAt as string | undefined) ?? (raw.startsAt as string | undefined),
    expiresAt: (raw.expiresAt as string | undefined) ?? (raw.endsAt as string | undefined),
  };
}

export async function fetchWalletOverview(): Promise<WalletOverview> {
  return apiFetch<WalletOverview>("/api/admin/wallet/overview");
}

export type UserWalletDetail = {
  userId: string;
  userName?: string;
  balanceCdf?: number;
  /** Frozen part (e.g. deleted account). */
  heldBalanceCdf?: number;
  transactions?: Array<{ type?: string; reference?: string | null }>;
  currency?: string;
  transactionCount?: number;
};

export async function fetchUserWallet(userId: string): Promise<UserWalletDetail> {
  return apiFetch<UserWalletDetail>(`/api/admin/wallet/${userId}`);
}

export function assertAdminRole(role?: string | null): role is AdminRole {
  return isAdminRole(role);
}

/* ─── Ops suite ─── */

export type OpsInboxItem = {
  id: string;
  kind: string;
  priority: number;
  title: string;
  subtitle: string;
  href: string;
  createdAt?: string;
};

export async function fetchOpsInbox(city?: string | null) {
  const qs = new URLSearchParams();
  if (city?.trim()) qs.set("city", city.trim());
  const q = qs.toString();
  return apiFetch<{
    items: OpsInboxItem[];
    counts: Record<string, number>;
    city?: string | null;
    generatedAt?: string;
  }>(`/api/admin/inbox${q ? `?${q}` : ""}`);
}

export async function fetchAdminSearch(q: string, city?: string | null) {
  const params = new URLSearchParams({ q });
  if (city?.trim()) params.set("city", city.trim());
  return apiFetch<{
    query: string;
    users: AdminUser[];
    drivers: AdminDriver[];
    rides: Array<Record<string, unknown>>;
    restaurants: Restaurant[];
  }>(`/api/admin/search?${params}`);
}

export async function fetchFleetMap(city?: string | null) {
  const qs = new URLSearchParams();
  if (city?.trim()) qs.set("city", city.trim());
  const q = qs.toString();
  return apiFetch<{
    drivers: Array<{
      userId: string;
      publicId?: string;
      firstName?: string;
      lastName?: string;
      phone?: string;
      operatingCity?: string;
      dutyStatus?: string;
      isAvailable?: boolean;
      lat: number;
      lng: number;
    }>;
    sos: Array<{ id?: string; type?: string; lat: number; lng: number; description?: string }>;
    counts: { online: number; totalWithGps: number; sos: number };
    city?: string | null;
  }>(`/api/admin/fleet-map${q ? `?${q}` : ""}`);
}

export async function fetchDriverScore(userId: string) {
  return apiFetch<{
    userId: string;
    score: number;
    ratingAvg: number;
    totalRides: number;
    cancelRate: number;
    band: string;
    documentsRenewalPending?: boolean;
  }>(`/api/admin/drivers/${userId}/score`);
}

export async function fetchPartnerSla(city?: string | null, days = 30) {
  const params = new URLSearchParams({ days: String(days) });
  if (city?.trim()) params.set("city", city.trim());
  return apiFetch<{
    partners: Array<{
      id?: string;
      name?: string;
      rating?: number | null;
      orders: number;
      cancelled: number;
      cancelRate: number;
      alert: boolean;
      commerceType?: string;
    }>;
    rentalPartners?: Array<{
      id?: string;
      name?: string;
      city?: string | null;
      bookings: number;
      pending: number;
      closed: number;
      declineRate: number;
      alert: boolean;
    }>;
    counts: { total: number; alerts: number; rentalTotal?: number; rentalAlerts?: number };
  }>(`/api/admin/partner-sla?${params}`);
}

export async function fetchPnl(opts?: { days?: number; city?: string | null; from?: string | null; to?: string | null }) {
  const params = new URLSearchParams({ days: String(opts?.days ?? 30) });
  if (opts?.city?.trim()) params.set("city", opts.city.trim());
  if (opts?.from?.trim()) params.set("from", opts.from.trim());
  if (opts?.to?.trim()) params.set("to", opts.to.trim());
  return apiFetch<{
    revenueCdf: number;
    platformCommissionCdf: number;
    deliveryRevenueCdf: number;
    rideRevenueCdf: number;
    estimatedNetMarginCdf: number;
    avgTicketCdf: number;
    completedRides: number;
    cancelledRides: number;
    completionRate: number;
    walletBalanceCdf: number;
    commissionsByCity: Array<Record<string, unknown>>;
    periodDays: number;
  }>(`/api/admin/pnl?${params}`);
}

export type AuditCategory = "withdraw" | "money";
export type AuditEntry = {
  id: string;
  actorUserId: string;
  actorName?: string | null;
  actorPhone?: string | null;
  actorRole?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  targetName?: string | null;
  createdAt: string;
  ip?: string | null;
  meta?: unknown;
};

export async function fetchAuditLog(opts?: {
  skip?: number;
  take?: number;
  action?: string;
  from?: string;
  to?: string;
  actorUserId?: string;
  category?: AuditCategory;
}) {
  const params = new URLSearchParams({
    skip: String(opts?.skip ?? 0),
    take: String(opts?.take ?? 50),
  });
  if (opts?.action) params.set("action", opts.action);
  if (opts?.from) params.set("from", opts.from);
  if (opts?.to) params.set("to", opts.to);
  if (opts?.actorUserId) params.set("actorUserId", opts.actorUserId);
  if (opts?.category) params.set("category", opts.category);
  return apiFetch<{ data: AuditEntry[]; total: number }>(`/api/admin/audit?${params}`);
}

export async function fetchAuditActors() {
  return apiFetch<
    Array<{ id: string; phone?: string | null; role?: string | null; name?: string }>
  >("/api/admin/audit/actors");
}

export async function fetchBlacklist(opts?: { skip?: number; take?: number; type?: string; q?: string }) {
  const params = new URLSearchParams({
    skip: String(opts?.skip ?? 0),
    take: String(opts?.take ?? 50),
  });
  if (opts?.type) params.set("type", opts.type);
  if (opts?.q) params.set("q", opts.q);
  return apiFetch<{
    data: Array<{
      id: string;
      type: string;
      value: string;
      reason: string;
      active: boolean;
      expiresAt?: string | null;
      createdAt: string;
    }>;
    total: number;
  }>(`/api/admin/blacklist?${params}`);
}

export async function upsertBlacklist(data: {
  type: string;
  value: string;
  reason: string;
  expiresAt?: string | null;
  active?: boolean;
}) {
  return apiFetch("/api/admin/blacklist", { method: "POST", body: JSON.stringify(data) });
}

export async function deactivateBlacklist(id: string) {
  return apiFetch(`/api/admin/blacklist/${id}/deactivate`, { method: "POST", body: "{}" });
}

export async function fetchStaffAlerts(opts?: { unreadOnly?: boolean; city?: string }) {
  const params = new URLSearchParams({ take: "50" });
  if (opts?.unreadOnly) params.set("unreadOnly", "true");
  if (opts?.city) params.set("city", opts.city);
  return apiFetch<{
    data: Array<{
      id: string;
      severity: string;
      title: string;
      body: string;
      href?: string | null;
      city?: string | null;
      readAt?: string | null;
      createdAt: string;
    }>;
    unread: number;
    total: number;
  }>(`/api/admin/staff-alerts?${params}`);
}

export async function evaluateStaffAlerts(city?: string | null) {
  const qs = city?.trim() ? `?city=${encodeURIComponent(city.trim())}` : "";
  return apiFetch<{ created: number }>(`/api/admin/staff-alerts/evaluate${qs}`, { method: "POST", body: "{}" });
}

export async function markStaffAlertRead(id: string) {
  return apiFetch(`/api/admin/staff-alerts/${id}/read`, { method: "PATCH", body: "{}" });
}

export async function markAllStaffAlertsRead() {
  return apiFetch("/api/admin/staff-alerts/read-all", { method: "PATCH", body: "{}" });
}

export async function bulkSuspendUsers(userIds: string[]) {
  return apiFetch("/api/admin/bulk/users/suspend", {
    method: "POST",
    body: JSON.stringify({ userIds }),
  });
}

export async function bulkDriverOperatingCity(userIds: string[], operatingCity: string) {
  return apiFetch("/api/admin/bulk/drivers/operating-city", {
    method: "POST",
    body: JSON.stringify({ userIds, operatingCity }),
  });
}

export async function bulkKycReview(userIds: string[], approved: boolean, notes?: string) {
  return apiFetch("/api/admin/bulk/kyc/review", {
    method: "POST",
    body: JSON.stringify({ userIds, approved, notes }),
  });
}

/** Smile ID identity check (document authenticity + live selfie) of one driver. */
export type SmileIdVerification = {
  id: string;
  env: "sandbox" | "production" | string;
  link: string;
  status: "PENDING" | "processing" | "clear" | "attention" | "block" | "error" | string;
  message?: string | null;
  reason?: string | null;
  jobId?: string | null;
  completedAt?: string | null;
  createdAt: string;
  result?: {
    receiptUrl?: string | null;
    idFields?: {
      fullName?: string | null;
      idNumber?: string | null;
      idType?: string | null;
      dateOfBirth?: string | null;
      expirationDate?: string | null;
    };
    fraud?: {
      detected?: boolean;
      sources?: string[];
      riskLevel?: string | null;
      riskIndicators?: string[];
      duplicateUsers?: string | null;
    };
  } | null;
};

export type SmileIdState = {
  configured: boolean;
  env: "sandbox" | "production" | null;
  verification: SmileIdVerification | null;
};

export async function getDriverSmileId(userId: string) {
  return apiFetch<SmileIdState>(`/api/admin/drivers/${userId}/smile-id`);
}

export async function createDriverSmileIdLink(userId: string, force = false) {
  return apiFetch<SmileIdState>(`/api/admin/drivers/${userId}/smile-id/link`, {
    method: "POST",
    body: JSON.stringify({ force }),
  });
}

export async function refreshDriverSmileId(userId: string) {
  return apiFetch<SmileIdState>(`/api/admin/drivers/${userId}/smile-id/refresh`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** Nightly money control (read-only report). */
export type MoneyControlAnomaly = {
  kind: "WALLET_BALANCE" | "WALLET_HELD" | "JOB_BALANCE" | "JOB_SHARE" | string;
  severity: "HIGH" | "MEDIUM" | "INFO";
  referenceType?: string;
  referenceId?: string;
  userId?: string;
  expectedCdf: number;
  actualCdf: number;
  differenceCdf: number;
  message: string;
};

export type MoneyControlRun = {
  id: string;
  startedAt: string;
  finishedAt?: string | null;
  checkedWallets: number;
  checkedJobs: number;
  anomalyCount: number;
  anomalies?: MoneyControlAnomaly[] | null;
};

export async function getMoneyControlLatest() {
  return apiFetch<MoneyControlRun | { none: true } | null>("/api/admin/money-control/latest");
}

export async function runMoneyControl() {
  return apiFetch<MoneyControlRun | { started: false; message: string }>("/api/admin/money-control/run", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** Nettoyage des tests (SUPER_ADMIN) — aperçu puis annulation comptable. */
export type TestCleanupItem = {
  key: string;
  type: string;
  id: string;
  createdAt: string;
  durationMin: number;
  priceCdf: number;
  customerId: string | null;
  driverId: string | null;
  label: string;
};
export type TestCleanupMoneyItem = {
  referenceType: string;
  referenceId: string;
  platformCommissionCdf?: number;
  lines?: { txId: string; type: string; amountCdf: number }[];
  openDebts?: { id: string; amountCdf: number }[];
  failed?: { txId: string; amountCdf: number; reason: string }[];
};
export type TestCleanupPreview = {
  count: number;
  items: TestCleanupItem[];
  money: { items: TestCleanupMoneyItem[]; platformCommissionCdf?: number };
  unknownAccounts?: string[];
};
export type TestCleanupFilter = {
  before?: string;
  accounts?: string[];
  maxMinutes?: number;
  includeCancelled?: boolean;
  anyDuration?: boolean;
};

export function previewTestCleanup(filter: TestCleanupFilter) {
  return apiFetch<TestCleanupPreview>("/api/admin/test-cleanup/preview", { method: "POST", body: JSON.stringify(filter) });
}

export function applyTestCleanup(body: TestCleanupFilter & { confirmKeys: string[] }) {
  return apiFetch<{ count: number; money: { items: TestCleanupMoneyItem[] } }>("/api/admin/test-cleanup/apply", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Hub de paiement (toutes les applications branchées) — lecture seule, SuperAdmin. */
export type HubAdminFilters = {
  app?: string;
  status?: string;
  kind?: string;
  currency?: string;
  from?: string;
  to?: string;
  skip?: number;
  take?: number;
};

export type HubAdminSummary = {
  apps: string[];
  byApp: Array<{ app: string; currency: string; kind: string; status: string; count: number; amount: number }>;
  byTelecom: Array<{ telecom: string; currency: string; kind: string; count: number; amount: number }>;
};

export type HubAdminPayment = {
  id: string;
  app: string;
  kind: string;
  reference: string;
  purpose: string | null;
  amount: number;
  currency: string;
  telecom: string;
  phone: string;
  status: string;
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
};

function hubAdminParams(f: HubAdminFilters): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null && String(v) !== "") p.set(k, String(v));
  return p.toString();
}

export async function fetchHubAdminSummary(f: HubAdminFilters = {}) {
  return apiFetch<HubAdminSummary>(`/api/admin/hub-paiement/summary?${hubAdminParams(f)}`);
}

export async function fetchHubAdminPayments(f: HubAdminFilters = {}) {
  return apiFetch<{ total: number; skip: number; take: number; items: HubAdminPayment[] }>(
    `/api/admin/hub-paiement/payments?${hubAdminParams(f)}`,
  );
}

/** Recharges du portefeuille de tous les utilisateurs — SuperAdmin. */
export type WalletTopUpRowStatus = "COMPLETED" | "PENDING" | "FAILED" | "CANCELLED";
export type WalletTopUpOperator = "MPESA" | "AIRTEL" | "ORANGE" | "AFRIMONEY" | "OTHER";
export type WalletTopUpFilters = {
  from?: string;
  to?: string;
  status?: WalletTopUpRowStatus;
  operator?: WalletTopUpOperator;
  q?: string;
  minCdf?: number;
  maxCdf?: number;
  skip?: number;
  take?: number;
};
export type WalletTopUp = {
  id: string;
  userId: string;
  userName: string | null;
  userPhone: string | null;
  userRole: string | null;
  userPublicId: string | null;
  walletBalanceCdf: number;
  amountCdf: number;
  status: WalletTopUpRowStatus;
  operator: WalletTopUpOperator;
  description: string | null;
  reference: string | null;
  createdAt: string;
};
export type WalletTopUpPage = {
  data: WalletTopUp[];
  total: number;
  skip: number;
  take: number;
  totals: Record<WalletTopUpRowStatus, { count: number; amountCdf: number }> | null;
  searchMatched?: number;
};

export async function fetchWalletTopUps(f: WalletTopUpFilters = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null && String(v) !== "") p.set(k, String(v));
  return apiFetch<WalletTopUpPage>(`/api/admin/recharges-portefeuille?${p}`);
}
