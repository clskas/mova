import { HttpStatus } from '@nestjs/common';
import {
  cdfToUsdCents,
  formatUsdCentsFr,
  INTERNAL_API_KEY,
  isUsdPaymentEnabled,
  mergeClientAppsConfig,
  MovaErrorCode,
  MovaHttpException,
  serviceUrl,
  USD_PAY_MAX_CENTS,
  USD_PAY_MIN_CENTS,
  usdCentsToWalletCdf,
  type ClientAppId,
} from '@mova/shared';

/** What the customer chose in the app: currency, and the dollar amount shown on the screen. */
export type MoneyChoice = { currency?: string; amountUsd?: number };

/** A Mobile Money collection in dollars: exact cents and the rate frozen on the operation. */
export type UsdCharge = { amountUsdCents: number; rateCdfPerUsd: number };

export const CDF_MONEY_FIELDS = { currency: 'CDF', amountUsdCents: null, rateCdfPerUsd: null };

export function usdMoneyFields(charge: UsdCharge) {
  return { currency: 'USD', amountUsdCents: charge.amountUsdCents, rateCdfPerUsd: charge.rateCdfPerUsd };
}

export function wantsUsd(money?: MoneyChoice): boolean {
  return String(money?.currency ?? '').trim().toUpperCase() === 'USD';
}

function refuse(message: string): MovaHttpException {
  return new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, message);
}

/** Admin switch and rate. Fail closed: no dollar collection without a rate read from the server. */
async function usdRate(app: ClientAppId): Promise<number> {
  let config;
  try {
    const res = await fetch(serviceUrl('ride', '/internal/client-apps-config'), {
      headers: { 'x-internal-api-key': INTERNAL_API_KEY },
    });
    if (res.ok) config = mergeClientAppsConfig(await res.json());
  } catch {
    config = undefined;
  }
  if (!config || !isUsdPaymentEnabled(config, app)) {
    throw refuse('Paiement en dollars indisponible pour le moment : payez en francs (FC).');
  }
  return config.currency.usdToCdfRate;
}

function assertRange(cents: number) {
  if (cents < USD_PAY_MIN_CENTS) {
    throw refuse(`Montant minimum en dollars : ${formatUsdCentsFr(USD_PAY_MIN_CENTS)}. Payez en francs (FC).`);
  }
  if (cents > USD_PAY_MAX_CENTS) {
    throw refuse(`Montant maximum en dollars : ${formatUsdCentsFr(USD_PAY_MAX_CENTS)}.`);
  }
}

/**
 * Dollars to collect for a price in francs, at today's rate (rounded up to the cent). The
 * price always comes from the server; the amount shown in the app must match it, so nobody
 * pays another amount than the one read on the screen when the rate has just changed.
 */
export async function quoteUsdPayment(app: ClientAppId, amountCdf: number, money: MoneyChoice): Promise<UsdCharge> {
  const rate = await usdRate(app);
  const cents = cdfToUsdCents(amountCdf, rate);
  assertRange(cents);
  if (money.amountUsd != null && Math.round(Number(money.amountUsd) * 100) !== cents) {
    throw refuse(`Le taux du dollar a changé : le montant est maintenant ${formatUsdCentsFr(cents)}. Vérifiez puis réessayez.`);
  }
  return { amountUsdCents: cents, rateCdfPerUsd: rate };
}

/** Wallet top-up in dollars: the francs credited, at today's rate (rounded down to the franc). */
export async function quoteUsdTopUp(
  app: ClientAppId,
  shownCdf: number,
  money: MoneyChoice,
): Promise<UsdCharge & { amountCdf: number }> {
  const rate = await usdRate(app);
  const cents = Math.round(Number(money.amountUsd) * 100);
  if (!Number.isFinite(cents) || cents <= 0) throw refuse('Montant en dollars invalide.');
  assertRange(cents);
  const amountCdf = usdCentsToWalletCdf(cents, rate);
  if (shownCdf !== amountCdf) {
    throw refuse(
      `Le taux du dollar a changé : ${formatUsdCentsFr(cents)} donnent maintenant ${amountCdf} FC. Vérifiez puis réessayez.`,
    );
  }
  return { amountUsdCents: cents, rateCdfPerUsd: rate, amountCdf };
}
