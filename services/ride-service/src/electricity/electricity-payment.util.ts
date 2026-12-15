import { INTERNAL_API_KEY, MovaErrorCode, MovaHttpException, serviceUrl } from '@mova/shared';

export const ELECTRICITY_REFERENCE_TYPE = 'ELECTRICITY';

/**
 * Rembourse sur le wallet SENGA un paiement de service déjà encaissé (Wallet ou Mobile Money confirmé).
 * Idempotent côté payment-service (crédit par référence) : on peut réessayer sans double crédit.
 */
export async function refundServiceToWallet(referenceId: string, reason: string) {
  const res = await fetch(
    serviceUrl('payment', `/internal/services/${ELECTRICITY_REFERENCE_TYPE}/${referenceId}/refund-to-wallet`),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
      body: JSON.stringify({ reason }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    refunded?: boolean;
    already?: boolean;
    message?: string;
  };
  if (!res.ok || body.success === false) {
    throw new MovaHttpException(
      MovaErrorCode.PAYMENT_FAILED,
      undefined,
      body.message ?? 'Remboursement impossible pour le moment — réessayez dans un instant.',
    );
  }
  return body;
}

/** Verse la part des frais à l'agent (idempotent : une seule fois par commande). */
export async function creditAgentShare(agentUserId: string, amountCdf: number, orderId: string) {
  const res = await fetch(serviceUrl('payment', `/internal/wallets/${agentUserId}/platform-bonus`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
    body: JSON.stringify({
      amountCdf,
      description: `Part agent — courant prépayé ${orderId.slice(0, 8)}`,
      reference: `ELECTRICITY_AGENT_SHARE:${orderId}`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`platform-bonus HTTP ${res.status}`);
}
