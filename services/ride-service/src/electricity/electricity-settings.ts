import { HttpStatus } from '@nestjs/common';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { kinshasaNowParts } from '../common/restaurant-hours.util';

/** Frais SENGA ajoutés au montant du courant. */
export type ElectricityFeeMode = 'FIXED' | 'PERCENT' | 'FREE';
/** Hors heures du guichet : la commande est acceptée (traitée à l'ouverture) ou refusée. */
export type ElectricityHoursMode = 'OPEN_WITH_NOTICE' | 'BLOCK_OUTSIDE';
/** Plusieurs agents : chacun « prend » une commande avant le guichet ; un seul : pas besoin. */
export type ElectricityAgentsMode = 'MULTIPLE' | 'SINGLE';
/** Salaire hors application, ou part des frais versée sur le wallet de l'agent. */
export type ElectricityAgentPayMode = 'SALARY' | 'FEE_SHARE';
/** Avance de caisse confiée à l'agent, ou l'agent avance l'argent et SENGA le rembourse. */
export type ElectricityCashFloatMode = 'ADVANCE' | 'REIMBURSE';

/**
 * Recharge par SENGA (après accord avec Enka) :
 * PORTAL = l'agent génère le code sur le portail revendeur Enka, payé par le solde SENGA ;
 * API = le code est généré automatiquement par la connexion Enka, sans agent.
 */
export type ElectricityResellerMode = 'PORTAL' | 'API';

/** Où l'app affiche la tuile : dans « Livraisons » (défaut) ou directement sur l'accueil. */
export type ElectricityTilePlacement = 'DELIVERY' | 'HOME';

/** Réglages du courant prépayé (Admin → Courant Enka → Réglages). */
export type ElectricityConfig = {
  /** Service visible et commandable dans l'app. */
  enabled: boolean;
  /** Emplacement de la tuile « Sombela nga Courant » dans l'app passager. */
  tilePlacement: ElectricityTilePlacement;
  providerName: string;
  feeMode: ElectricityFeeMode;
  feeFixedCdf: number;
  feePercent: number;
  minAmountCdf: number;
  maxAmountCdf: number;
  hoursMode: ElectricityHoursMode;
  /** Jours d'ouverture du guichet : 1 = lundi … 7 = dimanche. */
  openDays: number[];
  /** Heures d'ouverture (heure de Kinshasa), ex. 8 → 17. */
  openHour: number;
  closeHour: number;
  agentsMode: ElectricityAgentsMode;
  agentPayMode: ElectricityAgentPayMode;
  /** Part des frais SENGA versée à l'agent (FEE_SHARE), en %. */
  agentSharePercent: number;
  cashFloatMode: ElectricityCashFloatMode;
  /** Montant de l'avance confiée chaque jour à l'agent (ADVANCE), pour le point de caisse. */
  dailyAdvanceCdf: number;
  /** Recharge par SENGA depuis son solde chez Enka (désactivée tant que l'accord n'est pas signé). */
  resellerEnabled: boolean;
  resellerMode: ElectricityResellerMode;
  /** Alerte quand le solde SENGA chez Enka passe sous ce montant. */
  resellerLowThresholdCdf: number;
};

export const ELECTRICITY_DEFAULTS: ElectricityConfig = {
  enabled: false,
  tilePlacement: 'DELIVERY',
  providerName: 'Enka',
  feeMode: 'FIXED',
  feeFixedCdf: 1000,
  feePercent: 5,
  minAmountCdf: 5000,
  maxAmountCdf: 500_000,
  hoursMode: 'OPEN_WITH_NOTICE',
  openDays: [1, 2, 3, 4, 5, 6],
  openHour: 8,
  closeHour: 17,
  agentsMode: 'MULTIPLE',
  agentPayMode: 'SALARY',
  agentSharePercent: 50,
  cashFloatMode: 'ADVANCE',
  dailyAdvanceCdf: 0,
  resellerEnabled: false,
  resellerMode: 'PORTAL',
  resellerLowThresholdCdf: 100_000,
};

const PLACEMENTS: ElectricityTilePlacement[] = ['DELIVERY', 'HOME'];
const FEE_MODES: ElectricityFeeMode[] = ['FIXED', 'PERCENT', 'FREE'];
const HOURS_MODES: ElectricityHoursMode[] = ['OPEN_WITH_NOTICE', 'BLOCK_OUTSIDE'];
const AGENTS_MODES: ElectricityAgentsMode[] = ['MULTIPLE', 'SINGLE'];
const PAY_MODES: ElectricityAgentPayMode[] = ['SALARY', 'FEE_SHARE'];
const RESELLER_MODES: ElectricityResellerMode[] = ['PORTAL', 'API'];
const FLOAT_MODES: ElectricityCashFloatMode[] = ['ADVANCE', 'REIMBURSE'];

function pick<T extends string>(allowed: T[], value: unknown, fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

/** Fusionne des réglages partiels (base de données / formulaire admin) avec une base complète. */
export function mergeElectricity(
  base: ElectricityConfig,
  patch?: Partial<ElectricityConfig> | null,
): ElectricityConfig {
  if (!patch) return { ...base, openDays: [...base.openDays] };
  const openDays = Array.isArray(patch.openDays)
    ? [...new Set(patch.openDays.map((d) => Math.round(Number(d))).filter((d) => d >= 1 && d <= 7))].sort()
    : [...base.openDays];
  return {
    enabled: patch.enabled !== undefined ? patch.enabled === true : base.enabled,
    tilePlacement: pick(PLACEMENTS, patch.tilePlacement, base.tilePlacement),
    providerName:
      typeof patch.providerName === 'string' && patch.providerName.trim()
        ? patch.providerName.trim().slice(0, 40)
        : base.providerName,
    feeMode: pick(FEE_MODES, patch.feeMode, base.feeMode),
    feeFixedCdf: Math.round(num(patch.feeFixedCdf, base.feeFixedCdf)),
    feePercent: num(patch.feePercent, base.feePercent),
    minAmountCdf: Math.round(num(patch.minAmountCdf, base.minAmountCdf)),
    maxAmountCdf: Math.round(num(patch.maxAmountCdf, base.maxAmountCdf)),
    hoursMode: pick(HOURS_MODES, patch.hoursMode, base.hoursMode),
    openDays,
    openHour: Math.round(num(patch.openHour, base.openHour)),
    closeHour: Math.round(num(patch.closeHour, base.closeHour)),
    agentsMode: pick(AGENTS_MODES, patch.agentsMode, base.agentsMode),
    agentPayMode: pick(PAY_MODES, patch.agentPayMode, base.agentPayMode),
    agentSharePercent: num(patch.agentSharePercent, base.agentSharePercent),
    cashFloatMode: pick(FLOAT_MODES, patch.cashFloatMode, base.cashFloatMode),
    dailyAdvanceCdf: Math.round(num(patch.dailyAdvanceCdf, base.dailyAdvanceCdf)),
    resellerEnabled: patch.resellerEnabled !== undefined ? patch.resellerEnabled === true : base.resellerEnabled,
    resellerMode: pick(RESELLER_MODES, patch.resellerMode, base.resellerMode),
    resellerLowThresholdCdf: Math.round(num(patch.resellerLowThresholdCdf, base.resellerLowThresholdCdf)),
  };
}

function invalid(message: string): never {
  throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, message);
}

/** Refuse les réglages incohérents (montants, pourcentages, horaires). */
export function validateElectricity(c: ElectricityConfig): void {
  if (c.feeFixedCdf < 0 || c.feeFixedCdf > 100_000) invalid('Courant Enka : frais fixes entre 0 et 100 000 FC.');
  if (c.feePercent < 0 || c.feePercent > 50) invalid('Courant Enka : frais en pourcentage entre 0 et 50 %.');
  if (c.minAmountCdf < 500) invalid('Courant Enka : montant minimum d’au moins 500 FC.');
  if (c.maxAmountCdf < c.minAmountCdf) invalid('Courant Enka : le maximum doit être supérieur ou égal au minimum.');
  if (c.maxAmountCdf > 10_000_000) invalid('Courant Enka : montant maximum de 10 000 000 FC au plus.');
  if (c.openDays.length === 0) invalid('Courant Enka : choisissez au moins un jour d’ouverture du guichet.');
  if (c.openHour < 0 || c.openHour > 23 || c.closeHour < 1 || c.closeHour > 24 || c.closeHour <= c.openHour) {
    invalid('Courant Enka : l’heure de fermeture doit venir après l’heure d’ouverture (0 à 24 h).');
  }
  if (c.agentSharePercent < 0 || c.agentSharePercent > 100) {
    invalid('Courant Enka : part de l’agent entre 0 et 100 % des frais.');
  }
  if (c.dailyAdvanceCdf < 0) invalid('Courant Enka : avance de caisse invalide.');
  if (c.resellerLowThresholdCdf < 0 || c.resellerLowThresholdCdf > 100_000_000) {
    invalid('Courant Enka : seuil d’alerte du solde revendeur invalide.');
  }
}

/** Frais SENGA pour un montant de courant donné. */
export function electricityFeeCdf(c: ElectricityConfig, amountCdf: number): number {
  if (c.feeMode === 'FREE') return 0;
  if (c.feeMode === 'PERCENT') return Math.ceil((amountCdf * c.feePercent) / 100);
  return Math.max(0, Math.round(c.feeFixedCdf));
}

/** Part des frais versée à l'agent (0 en mode salaire). */
export function electricityAgentShareCdf(c: ElectricityConfig, feeCdf: number): number {
  if (c.agentPayMode !== 'FEE_SHARE' || feeCdf <= 0) return 0;
  return Math.floor((feeCdf * c.agentSharePercent) / 100);
}

const DAY_NUMBER: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
const DAY_LABELS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

/** Le guichet est-il ouvert maintenant (heure de Kinshasa) ? */
export function isElectricityCounterOpen(c: ElectricityConfig, now = new Date()): boolean {
  const { dayKey, minuteOfDay } = kinshasaNowParts(now);
  const day = DAY_NUMBER[dayKey] ?? 1;
  if (!c.openDays.includes(day)) return false;
  return minuteOfDay >= c.openHour * 60 && minuteOfDay < c.closeHour * 60;
}

/** « lundi au samedi, 8 h – 17 h » */
export function electricityHoursLabel(c: ElectricityConfig): string {
  const days = [...c.openDays].sort();
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  const dayText =
    days.length === 7
      ? 'tous les jours'
      : days.length === 1
        ? `le ${DAY_LABELS[days[0]]}`
        : contiguous
          ? `du ${DAY_LABELS[days[0]]} au ${DAY_LABELS[days[days.length - 1]]}`
          : days.map((d) => DAY_LABELS[d]).join(', ');
  return `${dayText}, ${c.openHour} h – ${c.closeHour} h`;
}

/** Montant valide ? Renvoie le message d'erreur ou null. */
export function electricityAmountError(c: ElectricityConfig, amountCdf: number): string | null {
  if (!Number.isInteger(amountCdf) || amountCdf <= 0) return 'Indiquez un montant de courant en FC.';
  if (amountCdf < c.minAmountCdf) {
    return `Montant minimum : ${c.minAmountCdf.toLocaleString('fr-CD')} FC.`;
  }
  if (amountCdf > c.maxAmountCdf) {
    return `Montant maximum : ${c.maxAmountCdf.toLocaleString('fr-CD')} FC.`;
  }
  return null;
}

/** Numéro de compteur : chiffres seulement (espaces / tirets tolérés à la saisie). */
export function normalizeMeterNumber(raw: string): string {
  return String(raw ?? '').replace(/[\s-]/g, '');
}

export function isValidMeterNumber(meter: string): boolean {
  return /^\d{6,20}$/.test(meter);
}

/** Code de recharge Enka (souvent 20 chiffres) — chiffres, espaces et tirets acceptés. */
export function normalizeRechargeCode(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 80);
}

export function isValidRechargeCode(code: string): boolean {
  return /^[0-9A-Za-z][0-9A-Za-z -]{3,79}$/.test(code);
}
