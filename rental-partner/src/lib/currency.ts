import { fetchProfile } from "@/lib/api";
import { PUBLIC_API_BASE } from "@/lib/public-api-base";

/** Dual currency FC + $ for the rental portal (super admin switch « location »). Off by default. */
export type DualCurrency = { enabled: boolean; usdToCdfRate: number };

export const DUAL_CURRENCY_OFF: DualCurrency = { enabled: false, usdToCdfRate: 0 };

export async function fetchDualCurrency(): Promise<DualCurrency> {
  try {
    const res = await fetch(`${PUBLIC_API_BASE}/api/public/client-config`);
    if (!res.ok) return DUAL_CURRENCY_OFF;
    const data = (await res.json()) as {
      currency?: { usdToCdfRate?: number; dualCurrency?: Record<string, boolean> };
    };
    const rate = Number(data.currency?.usdToCdfRate ?? 0);
    const on = data.currency?.dualCurrency?.location === true;
    return on && rate > 0 ? { enabled: true, usdToCdfRate: rate } : DUAL_CURRENCY_OFF;
  } catch {
    return DUAL_CURRENCY_OFF;
  }
}

/** Dollar prices for the signed-in partner: at their own rate when they set one. */
export async function fetchMyDualCurrency(): Promise<DualCurrency> {
  const mine = await fetchProfile()
    .then((p) => p.usdRate)
    .catch(() => undefined);
  if (!mine) return fetchDualCurrency();
  return mine.enabled && mine.effective > 0
    ? { enabled: true, usdToCdfRate: mine.effective }
    : DUAL_CURRENCY_OFF;
}

/** Same rounding as the server: up to the franc. */
export function usdToCdf(usd: number, rate: number): number {
  if (!(usd > 0) || !(rate > 0)) return 0;
  return Math.ceil(Math.round(usd * rate * 100) / 100);
}

export function formatUsd(usd: number): string {
  return `${usd.toLocaleString("fr-FR", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} $`;
}
