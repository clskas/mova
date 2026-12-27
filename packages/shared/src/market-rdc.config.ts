export const MARKET_RDC = {
  country: 'CD',
  countryName: 'République Démocratique du Congo',
  currency: 'CDF',
  currencySymbol: 'FC',
  currencyLocale: 'fr-CD',
  phonePrefix: '+243',
  phoneRegex: /^\+243[0-9]{9}$/,
  /** Couverture nationale — aucune ville privilégiée par défaut. */
  coverageLabel: 'RDC',
  timezone: 'Africa/Kinshasa',
  locale: 'fr-CD',
  language: 'fr',

  operators: ['Vodacom', 'Orange', 'Airtel', 'Africell'] as const,

  mobileMoneyProviders: [
    { id: 'ORANGE_MONEY', name: 'Orange Money', color: '#FF6600' },
    { id: 'MPESA', name: 'M-Pesa (Vodacom)', color: '#E60000' },
    { id: 'AIRTEL_MONEY', name: 'Airtel Money', color: '#ED1C24' },
  ] as const,

  /**
   * RDC MSISDN prefixes (2 digits after +243). Rails follow the SIM operator.
   * Orange 80/84/85/89 · Vodacom 81/82/83/86 · Airtel 96/97/98/99 · Africell 90/91.
   */
  mmPrefixes: {
    ORANGE_MONEY: ['80', '84', '85', '89'],
    MPESA: ['81', '82', '83', '86'],
    AIRTEL_MONEY: ['96', '97', '98', '99'],
    AFRIMONEY: ['90', '91'],
  } as const,

  vehicleTypes: [
    { id: 'MOTO_TAXI', label: 'Moto-taxi', mobileId: 'MOTO', priority: 1 },
    { id: 'STANDARD', label: 'Standard', mobileId: 'STANDARD', priority: 2 },
    { id: 'COMFORT', label: 'Confort', mobileId: 'CONFORT', priority: 3 },
    { id: 'VIP', label: 'VIP', mobileId: 'VIP', priority: 4 },
    { id: 'FAMILIALE', label: 'Familiale', mobileId: 'FAMILIALE', priority: 5 },
    { id: 'TRICYCLE', label: 'Tricycle', mobileId: 'TRICYCLE', priority: 6 },
  ] as const,

  /** Centre carte RDC — fallback technique uniquement (pas de ville imposée). */
  mapCenter: {
    lat: -2.88,
    lng: 23.66,
    label: 'Ma position',
  },

  matching: {
    initialRadiusKm: 2,
    radiusIncrementKm: 1,
    radiusIncrementIntervalSec: 30,
    maxRadiusKm: 10,
    acceptTimeoutSec: 30,
    scoreWeights: {
      proximity: 0.5,
      rating: 0.25,
      acceptanceRate: 0.15,
      seniority: 0.1,
    },
  },

  /**
   * Estimation de trajet. La distance réelle par la route dépasse toujours la distance
   * à vol d'oiseau (rues, sens uniques, détours) : on applique un facteur de détour.
   * Les vitesses moyennes (km/h) servent à convertir cette distance routière en durée.
   */
  trip: {
    roadDistanceFactor: 1.3,
    averageSpeedKmh: {
      ride: 25,
      delivery: 20,
      moving: 15,
      errand: 18,
      carpool: 30,
    },
  },

  /** Livraison repas — plafonds pour éviter des frais absurdes (restaurants hors zone). */
  delivery: {
    maxFoodDeliveryDistanceKm: 30,
    maxFoodDeliveryFeeCdf: 20_000,
    restaurantListRadiusKm: 50,
  },

  peakHours: [
    { start: 7, end: 9 },
    { start: 17, end: 19 },
  ],
  nightHours: { start: 22, end: 5 },

  /** Majorations heures de pointe / nuit — repli si `pricing_rules` non renseignées. */
  pricing: {
    defaultPeakMultiplier: 1.3,
    defaultNightMultiplier: 1.2,
    combinedPeakNightMultiplier: 1.5,
    /** Waiting at the pickup: free minutes, then the range's price per minute (immediate rides). */
    waitFeeEnabled: true,
    waitFreeMinutes: 5,
    waitMaxChargedMinutes: 20,
    /** Demand surge: many open requests and few free drivers near the pickup (immediate rides). */
    demandSurgeEnabled: true,
    demandSurgeMinRequests: 3,
    demandSurgeMediumMultiplier: 1.2,
    demandSurgeHighMultiplier: 1.4,
    /** Ceiling of time (peak / night) × demand multipliers together. */
    maxTotalMultiplier: 2,
  },

  /** Majoration livraison / course inter-villes (départ et arrivée dans des zones SENGA différentes). */
  interCity: {
    baseSurchargeCdf: 15_000,
    perKmSurchargeCdf: 500,
  },

  /** Courses planifiées — rappels, assignation auto, frais annulation tardive. */
  scheduled: {
    autoAssignHoursBefore: 2,
    lateCancelHoursBefore: 24,
    lateCancelFeePct: 50,
  },

  /** Courses & commissions — estimation achats par catégorie. */
  errand: {
    categoryEstimates: {
      PHARMACY: { perItemCdf: 8_000, label: 'Pharmacie' },
      MARKET: { perItemCdf: 3_000, label: 'Marché' },
      OTHER: { perItemCdf: 5_000, label: 'Autre' },
    },
  },

  /** Location véhicule — assurance, options et remises. */
  rental: {
    /** Durée location à l'heure (moins de 24 h). */
    minHourlyDurationHours: 1,
    maxHourlyDurationHours: 23,
    defaultHourlyDurationHours: 4,
    /** Tarif horaire par défaut = tarif journalier ÷ ce diviseur (ex. 8 h équivalent journée). */
    hoursPerDayForHourlyRate: 8,
    limitedMileageKmPerHour: 15,
    weeklyDiscountPct: 10,
    defaultWeeklyDiscountPct: 10,
    insuranceTiers: {
      BASIC: { label: 'Basique', surchargePct: 0 },
      STANDARD: { label: 'Standard', surchargePct: 12 },
      PREMIUM: { label: 'Premium', surchargePct: 25 },
    },
    addOns: {
      childSeat: { label: 'Siège enfant', priceCdf: 5_000 },
      gps: { label: 'GPS', priceCdf: 8_000 },
      extraDriver: { label: 'Conducteur supplémentaire', priceCdf: 15_000 },
    },
    limitedMileageKmPerDay: 100,
    /** Majoration si le passager choisit le kilométrage illimité (le forfait limité est inclus). */
    unlimitedMileageSurchargeCdf: 15_000,
    /** @deprecated Utiliser unlimitedMileageSurchargeCdf — conservé pour compatibilité véhicules. */
    limitedMileageFeeCdf: 15_000,
    cancellationPolicyDefault:
      'Annulation gratuite jusqu\'à 24 h avant la prise en charge. Au-delà, 50 % du montant location retenu.',
    logisticsModes: {
      SELF_PASSENGER: { label: 'Je récupère le véhicule moi-même' },
      PASSENGER_DRIVER: { label: 'Mon chauffeur s\'occupe du transport' },
      OWNER_DRIVER: { label: 'Chauffeur du propriétaire' },
      MOVA_DRIVER: { label: 'Livraison par un chauffeur SENGA' },
    },
  },

  support: {
    whatsapp: '+243971163574',
    phone: '+243971163574',
  },
} as const;

/**
 * Distance routière estimée (km) à partir d'une distance à vol d'oiseau,
 * via le facteur de détour MARKET_RDC.trip.roadDistanceFactor.
 */
export function estimateRoadDistanceKm(straightLineKm: number): number {
  return Math.round(straightLineKm * MARKET_RDC.trip.roadDistanceFactor * 100) / 100;
}

/**
 * Durée estimée (minutes, arrondie au supérieur, min. 1) pour une distance routière
 * et une vitesse moyenne (km/h).
 */
export function estimateTripDurationMin(roadDistanceKm: number, speedKmh: number): number {
  if (speedKmh <= 0) return 0;
  return Math.max(1, Math.ceil((roadDistanceKm / speedKmh) * 60));
}

export function formatCdf(amount: number): string {
  const formatted = new Intl.NumberFormat('fr-CD', {
    maximumFractionDigits: 0,
  }).format(amount);
  return `${formatted} FC`;
}

export function validatePhoneRdc(phone: string): boolean {
  return MARKET_RDC.phoneRegex.test(phone);
}

export type RdcMobileMoneyOperatorId = keyof typeof MARKET_RDC.mmPrefixes;

export function rdcMsisdnPrefix(phone: string): string | null {
  const n = normalizePhoneRdc(phone);
  if (!validatePhoneRdc(n)) return null;
  return n.slice(4, 6);
}

export function rdcMobileMoneyOperatorMismatchFr(
  operator: string,
  phone: string,
): string | null {
  const key = mapRdcMmOperatorId(operator);
  const prefix = rdcMsisdnPrefix(phone);
  if (!prefix) {
    return 'Numéro Mobile Money invalide. Format : +243XXXXXXXXX (pas un e-mail).';
  }
  if (!key) return null;
  const prefixes = MARKET_RDC.mmPrefixes[key];
  if ((prefixes as readonly string[]).includes(prefix)) return null;
  // Strict: the MSISDN must match the chosen operator (no « unknown prefix » bypass).
  const list = prefixes.join(', ');
  switch (key) {
    case 'ORANGE_MONEY':
      return (
        `Ce numéro n’est pas un numéro Orange Money (préfixes ${list}). ` +
        'Saisissez le numéro de la SIM Orange (80, 84, 85, 89).'
      );
    case 'MPESA':
      return (
        `Ce numéro n’est pas un numéro Vodacom M-Pesa (préfixes ${list}). ` +
        'Saisissez le numéro de la SIM Vodacom — le push USSD arrive sur CE numéro.'
      );
    case 'AIRTEL_MONEY':
      return (
        `Ce numéro n’est pas un numéro Airtel Money (préfixes ${list}). ` +
        'Saisissez le numéro de la SIM Airtel — le push USSD arrive sur CE numéro.'
      );
    case 'AFRIMONEY':
      return (
        `Ce numéro n’est pas un numéro AfriMoney (préfixes ${list}). ` +
        'Saisissez le numéro de la SIM Africell.'
      );
    default:
      return 'Opérateur Mobile Money et numéro ne correspondent pas.';
  }
}

/**
 * C2B pending copy. Do not promise *144# unless the aggregator returned a USSD/URL
 * (SerdiPay OM on AfriMomo often accepts the intent then never pushes or webhooks).
 */
export function rdcC2bPendingUserMessageFr(params: {
  operator: string;
  amountLabel: string;
  phone: string;
  gatewayMessage?: string;
  paymentUrl?: string;
  ussdCode?: string;
}): string {
  const op = mapRdcMmOperatorId(params.operator);
  const hasPrompt = Boolean(params.paymentUrl?.trim() || params.ussdCode?.trim());
  if (hasPrompt) {
    return (
      params.gatewayMessage?.trim() ||
      `Confirmez la recharge de ${params.amountLabel} sur ${params.phone}.`
    );
  }
  if (op === 'ORANGE_MONEY') {
    return (
      `Demande Orange Money de ${params.amountLabel} envoyée vers ${params.phone}. ` +
      `Si aucune confirmation n’apparaît sur le téléphone, réessayez avec M-Pesa ou Airtel Money.`
    );
  }
  if (op === 'AIRTEL_MONEY') {
    return `Confirmez le paiement Airtel Money de ${params.amountLabel} sur ${params.phone} (PIN sur le téléphone).`;
  }
  return (
    params.gatewayMessage?.trim() ||
    `Confirmez la recharge de ${params.amountLabel} sur votre téléphone (${params.phone}) avec votre PIN Mobile Money.`
  );
}

function mapRdcMmOperatorId(operator: string): RdcMobileMoneyOperatorId | null {
  const p = operator.trim().toUpperCase();
  if (p === 'ORANGE_MONEY' || p === 'ORANGE' || p === 'OM') return 'ORANGE_MONEY';
  if (p === 'MPESA' || p === 'M-PESA' || p === 'MP') return 'MPESA';
  if (p === 'AIRTEL_MONEY' || p === 'AIRTEL' || p === 'AM') return 'AIRTEL_MONEY';
  if (p === 'AFRIMONEY' || p === 'AF') return 'AFRIMONEY';
  return null;
}

/** Google-only PIN login: anything with `@` is an e-mail, even if dots were stripped. */
export function isEmailLoginHandle(value: string): boolean {
  const trimmed = (value ?? '').trim();
  const at = trimmed.indexOf('@');
  return at > 0 && at < trimmed.length - 1;
}

const USER_ID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ParsedLoginHandle =
  | { kind: 'email'; value: string }
  | { kind: 'phone'; value: string }
  | { kind: 'userId'; value: string };

/**
 * PIN / login-options identity: userId, Google e-mail, or +243.
 * Garbage (empty, "foo", "+243") returns null — callers must reject.
 */
export function parseLoginHandle(raw?: string | null, userId?: string | null): ParsedLoginHandle | null {
  const id = (userId ?? '').trim();
  if (id && USER_ID_UUID_RE.test(id)) return { kind: 'userId', value: id };
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (isEmailLoginHandle(trimmed)) return { kind: 'email', value: trimmed.toLowerCase() };
  const phone = normalizePhoneRdc(trimmed);
  if (validatePhoneRdc(phone)) return { kind: 'phone', value: phone };
  return null;
}

export function normalizePhoneRdc(phone: string): string {
  if (typeof phone !== 'string') return '';
  let cleaned = phone.replace(/[\s\-\.\(\)\u00a0]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }
  // Common RDC typing: +243 0 8XX… (trunk 0 kept after country code).
  if (cleaned.startsWith('+2430') && cleaned.length === 14) {
    cleaned = `+243${cleaned.slice(5)}`;
  }
  if (cleaned.startsWith('2430') && cleaned.length === 13) {
    cleaned = `243${cleaned.slice(4)}`;
  }
  if (cleaned.startsWith('0') && cleaned.length === 10) {
    return `+243${cleaned.slice(1)}`;
  }
  if (cleaned.startsWith('243') && cleaned.length === 12) {
    return `+${cleaned}`;
  }
  if (/^[89]\d{8}$/.test(cleaned)) {
    return `+243${cleaned}`;
  }
  return cleaned;
}
