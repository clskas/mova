import { DEFAULT_SEAT_LIMITS, normalizeSeatLimits, type SeatLimits } from './passenger-seats';
/** Client apps that can be toggled for MM visibility / maintenance. */
export const CLIENT_APP_IDS = ['senga', 'senga_driver', 'resto', 'location'] as const;
export type ClientAppId = (typeof CLIENT_APP_IDS)[number];

export const MM_OPERATOR_IDS = ['ORANGE_MONEY', 'MPESA', 'AIRTEL_MONEY'] as const;
export type MmOperatorId = (typeof MM_OPERATOR_IDS)[number];

/** Visibility of a Mobile Money operator for top-up vs withdraw. */
export type MmOperatorChannels = { topup: boolean; withdraw: boolean };

export type MmVisibilityByApp = Record<ClientAppId, Record<MmOperatorId, MmOperatorChannels>>;

/** Passenger home service tiles (SENGA). */
export const PASSENGER_SERVICE_IDS = [
  'taxi',
  'parcel',
  'food',
  'express',
  'errand',
  'scheduled',
  'carpool',
  'rental',
  'moving',
  'wallet',
] as const;
export type PassengerServiceId = (typeof PASSENGER_SERVICE_IDS)[number];

/**
 * Tiles of the SENGA passenger home, in their default order. The admin can reorder them
 * (Services SENGA › Ordre des tuiles); a tile still shows only if its service is on.
 */
export const HOME_TILE_IDS = [
  'taxi',
  'delivery',
  'electricity',
  'scheduled',
  'carpool',
  'rental',
  'moving',
  'wallet',
  'history',
] as const;
export type HomeTileId = (typeof HOME_TILE_IDS)[number];

export const HOME_TILE_LABELS_FR: Record<HomeTileId, string> = {
  taxi: 'Taxi / Moto-taxi',
  delivery: 'Livraisons',
  electricity: 'Sombela nga Courant (si placée sur l’accueil)',
  scheduled: 'Réservation planifiée',
  carpool: 'Covoiturage',
  rental: 'Location véhicule',
  moving: 'Déménagement',
  wallet: 'Wallet SENGA',
  history: 'Historique',
};

/** Known ids once each, in the given order; tiles left out keep their default order at the end. */
export function normalizeHomeTileOrder(raw: unknown): HomeTileId[] {
  const known = new Set<string>(HOME_TILE_IDS);
  const out: HomeTileId[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      const id = String(v ?? '').trim();
      if (known.has(id) && !out.includes(id as HomeTileId)) out.push(id as HomeTileId);
    }
  }
  for (const id of HOME_TILE_IDS) if (!out.includes(id)) out.push(id);
  return out;
}

export type MaintenanceConfig = {
  messageFr: string;
  apps: Record<ClientAppId, boolean>;
};

export type ClientAppsFeatures = {
  /** When false, SENGA Plus subscription entry is hidden in the passenger app. */
  sengaPlusVisible: boolean;
  /**
   * Kill switch for « nombre de passagers » (car rides). Off = apps hide the selector
   * and dispatch ignores capacity (every ride counts as 1 passenger).
   */
  passengerCountEnabled: boolean;
  /**
   * Gamme « Familiale » (6–8 places) in the passenger app. Off = hidden, groups capped
   * at 4. Drivers can register Familiale vehicles either way.
   */
  familialeEnabled: boolean;
  /**
   * Gamme « Tricycle » (tricycle à passagers, 1–3 places) in the passenger app. Off = hidden
   * and refused by the API. Drivers can register tricycles and tripoteurs either way.
   */
  tricycleEnabled: boolean;
};

/** Extra SOS recipient audiences beyond ops staff (push / in-app; SMS stays ops-only). */
export const SOS_ALERT_AUDIENCES = ['PASSENGER', 'DRIVER', 'PARTNER'] as const;
export type SosAlertAudience = (typeof SOS_ALERT_AUDIENCES)[number];

export const SOS_ALERT_AUDIENCE_LABELS_FR: Record<SosAlertAudience, string> = {
  PASSENGER: 'Passagers',
  DRIVER: 'Chauffeurs',
  PARTNER: 'Partenaires',
};

/** Numéros d’urgence affichés sur l’écran Alerte SOS (CRUD admin). */
export type SosEmergencyContact = {
  id: string;
  label: string;
  phone: string;
  sortOrder: number;
  enabled: boolean;
};

export const DEFAULT_SOS_EMERGENCY_CONTACTS: SosEmergencyContact[] = [
  {
    id: 'intl-112',
    label: 'Secours internationaux (112)',
    phone: '112',
    sortOrder: 0,
    enabled: true,
  },
];

/**
 * SMS sent for SOS and incidents (each SMS costs money). Super admin only.
 * Push notifications and in-app alerts are always sent.
 */
export type SosSmsConfig = {
  /** SMS to the ops team when a SOS is raised. */
  toStaffForSos: boolean;
  /** SMS to the ops team for non-urgent incidents (accident, harassment, other…). */
  toStaffForIncidents: boolean;
  /** SMS to the user's emergency contacts when they raise a SOS. */
  toTrustedContacts: boolean;
  /** SMS reminder to the ops team when nobody took a SOS within 2 minutes. */
  escalationSms: boolean;
  /** Number the app offers to text when a SOS cannot be sent over the Internet ('' = none). */
  sosSmsNumber: string;
  /**
   * SMS for the other notifications (new ride for a driver whose app is closed, payment and
   * cash-debt reminders, partner alerts, KYC refusal, delivery code…). Off by default: they go
   * through the app only. Access codes (sign-up, login, activation PIN) always go by SMS.
   */
  notificationSms: boolean;
};

export const DEFAULT_SOS_SMS_CONFIG: SosSmsConfig = {
  toStaffForSos: true,
  toStaffForIncidents: false,
  toTrustedContacts: true,
  escalationSms: true,
  sosSmsNumber: '',
  notificationSms: false,
};

/**
 * Language buttons shown in the apps (super admin). French is always available.
 * Hiding a language also stops the server from translating texts into it.
 */
export type LanguagesConfig = {
  en: boolean;
  sw: boolean;
  ln: boolean;
  /** false = the whole "Language" card is hidden: everyone stays in French. */
  pickerVisible: boolean;
};

export const DEFAULT_LANGUAGES_CONFIG: LanguagesConfig = { en: true, sw: true, ln: true, pickerVisible: true };

export type { SeatLimits } from './passenger-seats';

export type ClientAppsConfig = {
  mobileMoney: MmVisibilityByApp;
  maintenance: MaintenanceConfig;
  /** When false, tile is hidden on SENGA passenger home. Default all true. */
  passengerServices: Record<PassengerServiceId, boolean>;
  /** Order of the tiles on the SENGA passenger home (admin). */
  homeTileOrder: HomeTileId[];
  features: ClientAppsFeatures;
  /**
   * SuperAdmin-selected staff user IDs that receive SOS alerts.
   * Empty = all ops roles (SUPER_ADMIN, ADMIN, SUPPORT, CITY_ADMIN).
   */
  sosAlertUserIds: string[];
  /**
   * Additional role audiences that also receive SOS (push / in-app).
   * PARTNER = RESTAURANT + RENTAL_PARTNER.
   */
  sosAlertAudiences: SosAlertAudience[];
  /** Numéros à appeler depuis l’écran SOS (police, pompiers, 112, …). */
  sosEmergencyContacts: SosEmergencyContact[];
  /** SOS / incident SMS switches (super admin). */
  sosSms: SosSmsConfig;
  /** Language buttons in the apps (super admin). */
  languages: LanguagesConfig;
  /** Seat limits per vehicle range (admin and super admin). */
  seatLimits: SeatLimits;
  /**
   * AI master switch (super admin). Off = no AI call at all (document reading, forgery
   * check, assistant, menu scan, translations…), even with AI credit left.
   */
  ai: { enabled: boolean };
  /** SENGA Driver voice answers (super admin): micro opened by itself on offers. */
  driverVoice: DriverVoiceConfig;
  /** Wallet withdrawals to a number other than the account's (super admin). */
  walletWithdraw: WalletWithdrawConfig;
  /** Dual currency FC + US dollar (super admin). Off everywhere by default. */
  currency: CurrencyConfig;
  /** Admin console: second code at sign-in and before money moves (super admin). Off by default. */
  adminSecurity: AdminSecurityConfig;
};

export type AdminSecurityConfig = { secondFactor: boolean };

export type CurrencyConfig = {
  /** Francs congolais for 1 US dollar. 0 = not set (dual currency cannot be switched on). */
  usdToCdfRate: number;
  /** Per app: show dollar prices beside FC (and, for shops, let them price items in $). */
  dualCurrency: Record<ClientAppId, boolean>;
  /**
   * Per mobile app: the customer may choose dollars to pay by Mobile Money or to top up the
   * wallet (which stays in FC). Separate from `dualCurrency`, which only shows dollar prices.
   */
  payInUsd: Record<UsdPayAppId, boolean>;
};

/** Mobile apps where the customer can choose the payment currency. */
export const USD_PAY_APP_IDS = ['senga', 'senga_driver'] as const;
export type UsdPayAppId = (typeof USD_PAY_APP_IDS)[number];

/** Bounds of one Mobile Money collection in dollars, in cents. */
export const USD_PAY_MIN_CENTS = 100;
export const USD_PAY_MAX_CENTS = 200_000;

export const USD_TO_CDF_RATE_MAX = 100_000;

export const DEFAULT_CURRENCY_CONFIG: CurrencyConfig = {
  usdToCdfRate: 0,
  dualCurrency: { senga: false, senga_driver: false, resto: false, location: false },
  payInUsd: { senga: false, senga_driver: false },
};

export function normalizeCurrencyConfig(
  raw: unknown,
  fallback: CurrencyConfig = DEFAULT_CURRENCY_CONFIG,
): CurrencyConfig {
  const out: CurrencyConfig = {
    usdToCdfRate: fallback.usdToCdfRate,
    dualCurrency: { ...fallback.dualCurrency },
    payInUsd: { ...fallback.payInUsd },
  };
  if (!raw || typeof raw !== 'object') return out;
  const o = raw as Record<string, unknown>;
  const rate = Number(o.usdToCdfRate);
  if (Number.isFinite(rate) && rate >= 0 && rate <= USD_TO_CDF_RATE_MAX) {
    out.usdToCdfRate = Math.round(rate * 100) / 100;
  }
  const flags = o.dualCurrency;
  if (flags && typeof flags === 'object') {
    for (const app of CLIENT_APP_IDS) {
      const v = (flags as Record<string, unknown>)[app];
      if (typeof v === 'boolean') out.dualCurrency[app] = v;
    }
  }
  const pay = o.payInUsd;
  if (pay && typeof pay === 'object') {
    for (const app of USD_PAY_APP_IDS) {
      const v = (pay as Record<string, unknown>)[app];
      if (typeof v === 'boolean') out.payInUsd[app] = v;
    }
  }
  return out;
}

/** Dual currency shown in this app (switch on AND a rate set). */
export function isDualCurrencyEnabled(config: Pick<ClientAppsConfig, 'currency'>, app: ClientAppId): boolean {
  return config.currency.usdToCdfRate > 0 && config.currency.dualCurrency[app] === true;
}

/** The customer may pay or top up in dollars in this app (switch on AND a rate set). */
export function isUsdPaymentEnabled(config: Pick<ClientAppsConfig, 'currency'>, app: ClientAppId): boolean {
  return config.currency.usdToCdfRate > 0 && config.currency.payInUsd[app as UsdPayAppId] === true;
}

/** Drops binary rounding noise before ceil/floor. Same formulas in the apps (dual_currency.dart). */
function trimNoise(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Dollar cents to collect for a price in francs: rounded up, SENGA never collects less. */
export function cdfToUsdCents(amountCdf: number, rate: number): number {
  if (!(amountCdf > 0) || !(rate > 0)) return 0;
  return Math.ceil(trimNoise((amountCdf * 100) / rate));
}

/** Francs credited on the wallet for dollars received: rounded down to the franc. */
export function usdCentsToWalletCdf(cents: number, rate: number): number {
  if (!(cents > 0) || !(rate > 0)) return 0;
  return Math.floor(trimNoise((cents * rate) / 100));
}

/** « 5 $ », « 2,50 $ ». */
export function formatUsdCentsFr(cents: number): string {
  const c = Math.round(Math.abs(cents));
  const rest = c % 100;
  return `${Math.floor(c / 100)}${rest === 0 ? '' : `,${String(rest).padStart(2, '0')}`} $`;
}

/** A dollar price in francs (rounded up to the franc). 0 when no rate. */
export function usdToCdf(usd: number, rate: number): number {
  const u = Number(usd);
  const r = Number(rate);
  if (!Number.isFinite(u) || !Number.isFinite(r) || u <= 0 || r <= 0) return 0;
  return Math.ceil(Math.round(u * r * 100) / 100);
}

export type WalletWithdrawConfig = {
  /**
   * Most a user may send per day (Kinshasa time) to Mobile Money numbers other than the
   * phone of their SENGA account, in CDF. 0 = only the account's own number.
   */
  otherNumberDailyMaxCdf: number;
};

/** Off until the super admin sets a ceiling (a stolen session must not empty a wallet). */
export const DEFAULT_WALLET_WITHDRAW_CONFIG: WalletWithdrawConfig = { otherNumberDailyMaxCdf: 0 };

export const WALLET_WITHDRAW_OTHER_NUMBER_MAX_CDF = 50_000_000;

export function normalizeWalletWithdrawConfig(
  raw: unknown,
  fallback: WalletWithdrawConfig = DEFAULT_WALLET_WITHDRAW_CONFIG,
): WalletWithdrawConfig {
  const out = { ...fallback };
  if (!raw || typeof raw !== 'object') return out;
  const n = Math.round(Number((raw as Record<string, unknown>).otherNumberDailyMaxCdf));
  if (Number.isFinite(n) && n >= 0 && n <= WALLET_WITHDRAW_OTHER_NUMBER_MAX_CDF) out.otherNumberDailyMaxCdf = n;
  return out;
}

export type DriverVoiceConfig = {
  /** Micro opens by itself when an offer arrives (ride, delivery). */
  autoListenEnabled: boolean;
  /** How long it listens, in seconds (5–30). */
  autoListenSeconds: number;
  /** SENGA (passenger): micro opens by itself at key moments (booking, driver arrived, ride over). */
  passengerAutoListenEnabled: boolean;
};

export const DEFAULT_DRIVER_VOICE_CONFIG: DriverVoiceConfig = { autoListenEnabled: true, autoListenSeconds: 10, passengerAutoListenEnabled: true };

export function normalizeDriverVoiceConfig(
  raw: unknown,
  fallback: DriverVoiceConfig = DEFAULT_DRIVER_VOICE_CONFIG,
): DriverVoiceConfig {
  const out = { ...fallback };
  if (!raw || typeof raw !== 'object') return out;
  const o = raw as Record<string, unknown>;
  if (typeof o.autoListenEnabled === 'boolean') out.autoListenEnabled = o.autoListenEnabled;
  if (typeof o.passengerAutoListenEnabled === 'boolean') out.passengerAutoListenEnabled = o.passengerAutoListenEnabled;
  const n = Math.round(Number(o.autoListenSeconds));
  if (Number.isFinite(n) && n >= 5 && n <= 30) out.autoListenSeconds = n;
  return out;
}

export const DEFAULT_MAINTENANCE_MESSAGE_FR =
  'SENGA est actuellement en maintenance afin d’améliorer nos services et vous offrir une expérience encore meilleure. Merci pour votre patience et votre confiance — nous serons de retour très bientôt !';

/** OM hidden by default until SerdiPay / Orange Money payouts are reliable. */
function defaultMmForApp(): Record<MmOperatorId, MmOperatorChannels> {
  return {
    ORANGE_MONEY: { topup: false, withdraw: false },
    MPESA: { topup: true, withdraw: true },
    AIRTEL_MONEY: { topup: true, withdraw: true },
  };
}

function defaultPassengerServices(): Record<PassengerServiceId, boolean> {
  return {
    taxi: true,
    parcel: true,
    food: true,
    express: true,
    errand: true,
    scheduled: true,
    carpool: true,
    rental: true,
    moving: true,
    wallet: true,
  };
}

export const DEFAULT_CLIENT_APPS_CONFIG: ClientAppsConfig = {
  mobileMoney: {
    senga: defaultMmForApp(),
    senga_driver: defaultMmForApp(),
    resto: defaultMmForApp(),
    location: defaultMmForApp(),
  },
  maintenance: {
    messageFr: DEFAULT_MAINTENANCE_MESSAGE_FR,
    apps: {
      senga: false,
      senga_driver: false,
      resto: false,
      location: false,
    },
  },
  passengerServices: defaultPassengerServices(),
  homeTileOrder: [...HOME_TILE_IDS],
  features: { sengaPlusVisible: true, passengerCountEnabled: false, familialeEnabled: false, tricycleEnabled: false },
  sosAlertUserIds: [],
  sosAlertAudiences: [],
  sosEmergencyContacts: structuredClone(DEFAULT_SOS_EMERGENCY_CONTACTS),
  sosSms: { ...DEFAULT_SOS_SMS_CONFIG },
  languages: { ...DEFAULT_LANGUAGES_CONFIG },
  seatLimits: { ...DEFAULT_SEAT_LIMITS },
  ai: { enabled: true },
  driverVoice: { ...DEFAULT_DRIVER_VOICE_CONFIG },
  walletWithdraw: { ...DEFAULT_WALLET_WITHDRAW_CONFIG },
  currency: structuredClone(DEFAULT_CURRENCY_CONFIG),
  adminSecurity: { secondFactor: false },
};

export const CLIENT_APP_LABELS_FR: Record<ClientAppId, string> = {
  senga: 'Senga (passager)',
  senga_driver: 'Senga Driver',
  resto: 'Resto',
  location: 'Location véhicule',
};

export const MM_OPERATOR_LABELS_FR: Record<MmOperatorId, string> = {
  ORANGE_MONEY: 'Orange Money',
  MPESA: 'M-Pesa',
  AIRTEL_MONEY: 'Airtel Money',
};

export const PASSENGER_SERVICE_LABELS_FR: Record<PassengerServiceId, string> = {
  taxi: 'Taxi / Moto-taxi',
  parcel: 'Colis',
  food: 'Repas',
  express: 'Express',
  errand: 'Courses & commissions',
  scheduled: 'Course planifiée',
  carpool: 'Covoiturage',
  rental: 'Location',
  moving: 'Déménagement',
  wallet: 'Portefeuille',
};

function isClientAppId(value: string): value is ClientAppId {
  return (CLIENT_APP_IDS as readonly string[]).includes(value);
}

function isMmOperatorId(value: string): value is MmOperatorId {
  return (MM_OPERATOR_IDS as readonly string[]).includes(value);
}

function isPassengerServiceId(value: string): value is PassengerServiceId {
  return (PASSENGER_SERVICE_IDS as readonly string[]).includes(value);
}

function parseMmChannels(raw: unknown, fallback: MmOperatorChannels): MmOperatorChannels {
  if (typeof raw === 'boolean') {
    return { topup: raw, withdraw: raw };
  }
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    return {
      topup: typeof o.topup === 'boolean' ? o.topup : fallback.topup,
      withdraw: typeof o.withdraw === 'boolean' ? o.withdraw : fallback.withdraw,
    };
  }
  return { ...fallback };
}

export function mergeClientAppsConfig(raw: unknown): ClientAppsConfig {
  const base = structuredClone(DEFAULT_CLIENT_APPS_CONFIG);
  if (!raw || typeof raw !== 'object') return base;
  const src = raw as Partial<ClientAppsConfig> & {
    mobileMoney?: Record<string, Record<string, unknown>>;
  };

  if (src.mobileMoney && typeof src.mobileMoney === 'object') {
    for (const app of CLIENT_APP_IDS) {
      const row = src.mobileMoney[app];
      if (!row || typeof row !== 'object') continue;
      for (const op of MM_OPERATOR_IDS) {
        if (row[op] === undefined) continue;
        base.mobileMoney[app][op] = parseMmChannels(row[op], base.mobileMoney[app][op]);
      }
    }
  }

  if (src.maintenance && typeof src.maintenance === 'object') {
    const msg = src.maintenance.messageFr;
    if (typeof msg === 'string' && msg.trim()) {
      base.maintenance.messageFr = msg.trim();
    }
    if (src.maintenance.apps && typeof src.maintenance.apps === 'object') {
      for (const app of CLIENT_APP_IDS) {
        if (typeof src.maintenance.apps[app] === 'boolean') {
          base.maintenance.apps[app] = src.maintenance.apps[app];
        }
      }
    }
  }

  if (src.passengerServices && typeof src.passengerServices === 'object') {
    for (const id of PASSENGER_SERVICE_IDS) {
      if (typeof src.passengerServices[id] === 'boolean') {
        base.passengerServices[id] = src.passengerServices[id];
      }
    }
  }

  const featuresSrc = (src as { features?: Partial<ClientAppsFeatures> }).features;
  if (featuresSrc && typeof featuresSrc === 'object') {
    if (typeof featuresSrc.sengaPlusVisible === 'boolean') {
      base.features.sengaPlusVisible = featuresSrc.sengaPlusVisible;
    }
    if (typeof featuresSrc.passengerCountEnabled === 'boolean') {
      base.features.passengerCountEnabled = featuresSrc.passengerCountEnabled;
    }
    if (typeof featuresSrc.familialeEnabled === 'boolean') {
      base.features.familialeEnabled = featuresSrc.familialeEnabled;
    }
    if (typeof featuresSrc.tricycleEnabled === 'boolean') {
      base.features.tricycleEnabled = featuresSrc.tricycleEnabled;
    }
  }

  const sosIds = (src as { sosAlertUserIds?: unknown }).sosAlertUserIds;
  if (Array.isArray(sosIds)) {
    base.sosAlertUserIds = sosIds
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim())
      .slice(0, 200);
  }

  const sosAudiences = (src as { sosAlertAudiences?: unknown }).sosAlertAudiences;
  if (Array.isArray(sosAudiences)) {
    const allow = new Set<string>(SOS_ALERT_AUDIENCES);
    base.sosAlertAudiences = [
      ...new Set(
        sosAudiences
          .filter((a): a is string => typeof a === 'string')
          .map((a) => a.trim().toUpperCase())
          .filter((a): a is SosAlertAudience => allow.has(a)),
      ),
    ];
  }

  const sosContacts = (src as { sosEmergencyContacts?: unknown }).sosEmergencyContacts;
  if (Array.isArray(sosContacts)) {
    base.sosEmergencyContacts = normalizeSosEmergencyContacts(sosContacts);
  }

  base.sosSms = normalizeSosSmsConfig((src as { sosSms?: unknown }).sosSms, base.sosSms);
  base.languages = normalizeLanguagesConfig((src as { languages?: unknown }).languages, base.languages);
  base.seatLimits = normalizeSeatLimits((src as { seatLimits?: unknown }).seatLimits, base.seatLimits);
  const aiSrc = (src as { ai?: { enabled?: unknown } }).ai;
  base.ai = { enabled: typeof aiSrc?.enabled === 'boolean' ? aiSrc.enabled : base.ai.enabled };
  base.driverVoice = normalizeDriverVoiceConfig((src as { driverVoice?: unknown }).driverVoice, base.driverVoice);
  base.walletWithdraw = normalizeWalletWithdrawConfig(
    (src as { walletWithdraw?: unknown }).walletWithdraw,
    base.walletWithdraw,
  );
  base.currency = normalizeCurrencyConfig((src as { currency?: unknown }).currency, base.currency);
  const secondFactor = (src as { adminSecurity?: { secondFactor?: unknown } }).adminSecurity?.secondFactor;
  base.adminSecurity = { secondFactor: typeof secondFactor === 'boolean' ? secondFactor : base.adminSecurity.secondFactor };
  base.homeTileOrder = normalizeHomeTileOrder((src as { homeTileOrder?: unknown }).homeTileOrder);

  return base;
}

export function normalizeLanguagesConfig(
  raw: unknown,
  fallback: LanguagesConfig = DEFAULT_LANGUAGES_CONFIG,
): LanguagesConfig {
  const out = { ...fallback };
  if (!raw || typeof raw !== 'object') return out;
  const o = raw as Record<string, unknown>;
  for (const k of ['en', 'sw', 'ln', 'pickerVisible'] as const) {
    if (typeof o[k] === 'boolean') out[k] = o[k] as boolean;
  }
  return out;
}

/** Languages the apps may offer right now ('fr' always first). */
export function enabledAppLanguages(config: Pick<ClientAppsConfig, 'languages'>): Array<'fr' | 'en' | 'sw' | 'ln'> {
  const l = config.languages ?? DEFAULT_LANGUAGES_CONFIG;
  if (!l.pickerVisible) return ['fr'];
  return ['fr', ...(['en', 'sw', 'ln'] as const).filter((k) => l[k])];
}

/** Keeps known switches only; the SMS number is digits and + only. */
export function normalizeSosSmsConfig(raw: unknown, fallback: SosSmsConfig = DEFAULT_SOS_SMS_CONFIG): SosSmsConfig {
  const out = { ...fallback };
  if (!raw || typeof raw !== 'object') return out;
  const o = raw as Record<string, unknown>;
  for (const k of ['toStaffForSos', 'toStaffForIncidents', 'toTrustedContacts', 'escalationSms', 'notificationSms'] as const) {
    if (typeof o[k] === 'boolean') out[k] = o[k] as boolean;
  }
  if (typeof o.sosSmsNumber === 'string') {
    out.sosSmsNumber = o.sosSmsNumber.replace(/[^\d+]/g, '').slice(0, 20);
  }
  return out;
}

function normalizePhoneDigits(raw: string): string {
  return raw.replace(/[^\d+]/g, '').trim();
}

/** Parse + sanitize admin CRUD payload (max 20 contacts). */
export function normalizeSosEmergencyContacts(raw: unknown[]): SosEmergencyContact[] {
  const out: SosEmergencyContact[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length && out.length < 20; i++) {
    const row = raw[i];
    if (!row || typeof row !== 'object') continue;
    const o = row as Record<string, unknown>;
    const label = typeof o.label === 'string' ? o.label.trim().slice(0, 80) : '';
    const phone = typeof o.phone === 'string' ? normalizePhoneDigits(o.phone).slice(0, 24) : '';
    if (!label || !phone) continue;
    let id =
      typeof o.id === 'string' && o.id.trim()
        ? o.id.trim().slice(0, 64)
        : `sos-${Date.now().toString(36)}-${i}`;
    if (seen.has(id)) id = `${id}-${i}`;
    seen.add(id);
    const sortOrder =
      typeof o.sortOrder === 'number' && Number.isFinite(o.sortOrder)
        ? Math.trunc(o.sortOrder)
        : i;
    const enabled = o.enabled === false ? false : true;
    out.push({ id, label, phone, sortOrder, enabled });
  }
  out.sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, 'fr'));
  return out.map((c, idx) => ({ ...c, sortOrder: idx }));
}

/** Enabled contacts for mobile SOS screen (public). */
export function enabledSosEmergencyContacts(
  config: ClientAppsConfig,
): SosEmergencyContact[] {
  return (config.sosEmergencyContacts ?? [])
    .filter((c) => c.enabled && c.phone.trim().length > 0)
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, 'fr'));
}

/** Normalize header / query values to a known client app id. */
export function normalizeClientAppId(raw?: string | null): ClientAppId | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase().replace(/-/g, '_');
  if (v === 'passenger' || v === 'senga_passenger') return 'senga';
  if (v === 'driver' || v === 'senga-driver') return 'senga_driver';
  if (v === 'restaurant' || v === 'restaurants') return 'resto';
  if (v === 'rental' || v === 'rental_partner' || v === 'location_vehicule') return 'location';
  return isClientAppId(v) ? v : null;
}

/**
 * Resolve which client app a request belongs to.
 * Prefer `X-Senga-Client`, then path prefixes, then JWT role.
 */
export function resolveClientAppFromRequest(input: {
  header?: string | null;
  path?: string;
  jwtRole?: string | null;
}): ClientAppId | null {
  const fromHeader = normalizeClientAppId(input.header);
  if (fromHeader) return fromHeader;

  const path = (input.path ?? '').split('?')[0] ?? '';
  if (path.startsWith('/api/drivers')) return 'senga_driver';
  if (path.startsWith('/api/restaurant')) return 'resto';
  if (path.startsWith('/api/rental-partner')) return 'location';

  const role = (input.jwtRole ?? '').toUpperCase();
  if (role === 'DRIVER' || role === 'PENDING_KYC') return 'senga_driver';
  if (role === 'RESTAURANT') return 'resto';
  if (role === 'RENTAL_PARTNER') return 'location';
  if (role === 'PASSENGER') return 'senga';

  if (
    path.startsWith('/api/rides') ||
    path.startsWith('/api/deliveries') ||
    path.startsWith('/api/wallet') ||
    path.startsWith('/api/users') ||
    path.startsWith('/api/auth') ||
    path.startsWith('/api/errands') ||
    path.startsWith('/api/moving') ||
    path.startsWith('/api/carpool') ||
    path.startsWith('/api/rental') ||
    path.startsWith('/api/history') ||
    path.startsWith('/api/express') ||
    path.startsWith('/api/geo') ||
    path.startsWith('/api/poi-suggestions') ||
    path.startsWith('/api/promo') ||
    path.startsWith('/api/billing') ||
    path.startsWith('/api/ratings') ||
    path.startsWith('/api/uploads') ||
    path.startsWith('/api/subscriptions') ||
    path.startsWith('/api/payments') ||
    path.startsWith('/api/notifications') ||
    path.startsWith('/api/tracking') ||
    path.startsWith('/api/services')
  ) {
    return 'senga';
  }

  return null;
}

export function isMmOperatorEnabled(
  config: ClientAppsConfig,
  app: ClientAppId,
  operator: string,
  channel: 'topup' | 'withdraw' | 'any' = 'any',
): boolean {
  if (!isMmOperatorId(operator)) return false;
  const ch = config.mobileMoney[app][operator];
  if (channel === 'topup') return ch.topup === true;
  if (channel === 'withdraw') return ch.withdraw === true;
  return ch.topup === true || ch.withdraw === true;
}

export function enabledMmOperators(
  config: ClientAppsConfig,
  app: ClientAppId,
  channel: 'topup' | 'withdraw' | 'any' = 'any',
): MmOperatorId[] {
  return MM_OPERATOR_IDS.filter((op) => isMmOperatorEnabled(config, app, op, channel));
}

export function isAppInMaintenance(config: ClientAppsConfig, app: ClientAppId): boolean {
  return config.maintenance.apps[app] === true;
}

export function isPassengerServiceEnabled(
  config: ClientAppsConfig,
  serviceId: string,
): boolean {
  if (!isPassengerServiceId(serviceId)) return true;
  return config.passengerServices[serviceId] !== false;
}

export function isPassengerCountEnabled(config: ClientAppsConfig): boolean {
  return config.features?.passengerCountEnabled === true;
}

export function isFamilialeEnabled(config: ClientAppsConfig): boolean {
  return config.features?.familialeEnabled === true;
}

export function isTricycleEnabled(config: ClientAppsConfig): boolean {
  return config.features?.tricycleEnabled === true;
}

export function isSengaPlusVisible(config: ClientAppsConfig): boolean {
  return config.features?.sengaPlusVisible !== false;
}

/** Empty list means “all ops staff”; otherwise only listed user IDs. */
export function resolveSosAlertUserIds(
  config: ClientAppsConfig,
  allOpsStaffIds: string[],
): string[] {
  const selected = config.sosAlertUserIds ?? [];
  if (selected.length === 0) return allOpsStaffIds;
  const allow = new Set(selected);
  return allOpsStaffIds.filter((id) => allow.has(id));
}

/** Roles implied by SOS audience flags (PARTNER → commerce + location). */
export function rolesForSosAudiences(audiences: SosAlertAudience[]): string[] {
  const roles = new Set<string>();
  for (const a of audiences ?? []) {
    if (a === 'PASSENGER') roles.add('PASSENGER');
    else if (a === 'DRIVER') roles.add('DRIVER');
    else if (a === 'PARTNER') {
      roles.add('RESTAURANT');
      roles.add('RENTAL_PARTNER');
    }
  }
  return [...roles];
}
