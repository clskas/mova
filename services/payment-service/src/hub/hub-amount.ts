import { parseConfirmedAmountCdf } from '../payments/provider-ref.util';

/**
 * Hub amounts are in the payment's currency: whole francs (CDF) or dollars with cents (USD).
 * Stored as DECIMAL(14,2); everything leaving the hub is a plain JS number.
 */
export type HubCurrency = 'CDF' | 'USD';

export function hubCurrency(raw: unknown): HubCurrency {
  return String(raw ?? '').trim().toUpperCase() === 'USD' ? 'USD' : 'CDF';
}

/** Decimal / string / number → number rounded to the cent. */
export function hubAmount(raw: unknown): number {
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

/** Amount in the smallest unit: cents for USD, francs for CDF. */
function minor(amount: number, currency: HubCurrency): number {
  return currency === 'USD' ? Math.round(amount * 100) : Math.round(amount);
}

/**
 * Amount the aggregator says was paid, read in the payment's currency.
 * CDF keeps the historical parser (it reads "2.3" as 2 300 FC, a thousands separator).
 * USD reads dollars with up to 2 decimals ("1.50", "1,50", 1.5); anything else is unknown.
 */
export function parseHubConfirmedAmount(raw: unknown, currency: HubCurrency): number | undefined {
  if (currency === 'CDF') return parseConfirmedAmountCdf(raw);
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? hubAmount(raw) : undefined;
  }
  if (typeof raw === 'string') {
    const s = raw.trim().replace(/[\s  ]/g, '').replace(/\$|USD/gi, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return undefined;
    const n = Number(s);
    return n > 0 ? hubAmount(n) : undefined;
  }
  return undefined;
}

/**
 * C2B collect check, in the payment's currency: missing amount → allow; underpay → reject;
 * a small operator/merchant fee above the intention → allow; more → reject.
 * Fee allowance: CDF max(200 FC, 5 %) as before; USD max(0,10 $, 5 %).
 */
export function hubAmountDecision(
  expected: number,
  confirmed: number | undefined,
  currency: HubCurrency,
): 'ok' | 'under' | 'over' | 'unknown' {
  if (confirmed == null || !Number.isFinite(confirmed)) return 'unknown';
  const exp = minor(expected, currency);
  const paid = minor(confirmed, currency);
  if (paid === exp) return 'ok';
  if (paid < exp) return 'under';
  const feeCap = Math.max(currency === 'USD' ? 10 : 200, Math.ceil(exp * 0.05));
  return paid <= exp + feeCap ? 'ok' : 'over';
}

export function formatHubAmount(amount: number, currency: HubCurrency): string {
  return currency === 'USD'
    ? `${hubAmount(amount).toFixed(2)} USD`
    : `${Math.round(amount)} CDF`;
}

export function hubAmountMismatchMessage(
  expected: number,
  paid: number,
  decision: 'under' | 'over',
  currency: HubCurrency,
): string {
  const p = formatHubAmount(paid, currency);
  const e = formatHubAmount(expected, currency);
  return decision === 'under'
    ? `Montant Mobile Money insuffisant (${p}) — attendu ${e}. Paiement non validé.`
    : `Montant Mobile Money supérieur (${p}) — attendu ${e}. Paiement non validé (aucun crédit).`;
}
