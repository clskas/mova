import { HttpStatus } from '@nestjs/common';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';

/** Same bounds as the Enka rate: catches a missing or an extra zero. */
export const PARTNER_USD_RATE_MIN = 500;
export const PARTNER_USD_RATE_MAX = 20_000;

export type PartnerUsdRate = {
  /** FC for 1 $ chosen by the partner; null = follows the SENGA rate. */
  own: number | null;
  /** FC for 1 $ set by the super admin (0 = not set). */
  senga: number;
  /** The rate their dollar prices are converted with. */
  effective: number;
  /** Dollar prices are switched on for this portal. */
  enabled: boolean;
};

/** The partner's own rate when there is one, else the SENGA rate. */
export function effectiveUsdRate(own: number | null | undefined, sengaRate: number): number {
  return typeof own === 'number' && Number.isFinite(own) && own > 0 ? own : sengaRate;
}

export function partnerUsdRate(own: number | null | undefined, sengaRate: number, enabled: boolean): PartnerUsdRate {
  return {
    own: typeof own === 'number' && own > 0 ? own : null,
    senga: sengaRate,
    effective: effectiveUsdRate(own, sengaRate),
    enabled,
  };
}

/** null = back to the SENGA rate. Throws on anything that is not a plausible rate. */
export function parsePartnerUsdRate(raw: unknown): number | null {
  if (raw === null) return null;
  const rate = typeof raw === 'number' ? Math.round(raw * 100) / 100 : NaN;
  if (!Number.isFinite(rate) || rate < PARTNER_USD_RATE_MIN || rate > PARTNER_USD_RATE_MAX) {
    throw new MovaHttpException(
      MovaErrorCode.VALIDATION_ERROR,
      HttpStatus.BAD_REQUEST,
      'Le taux doit être compris entre 500 et 20 000 FC pour 1 $.',
    );
  }
  return rate;
}
