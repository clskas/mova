import { INTERNAL_API_KEY, serviceUrl } from '@mova/shared';

export async function sendPlatformSms(phone: string | undefined | null, text: string, purpose = 'notify') {
  const dest = phone?.trim();
  if (!dest || !text.trim()) return { sent: false as const };
  try {
    const res = await fetch(serviceUrl('auth', '/internal/sms'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': INTERNAL_API_KEY,
      },
      body: JSON.stringify({ phone: dest, text, purpose }),
    });
    if (!res.ok) return { sent: false as const };
    // auth-service answers 200/201 with { success: false } when the SMS did not leave
    // (purpose not allowed, SMS hub down…): that is not « sent ».
    const body = (await res.json().catch(() => null)) as { success?: unknown } | null;
    return { sent: body?.success !== false };
  } catch {
    return { sent: false as const };
  }
}

export function deliveryPinSms(pin: string, kind: 'colis' | 'repas' | 'express' | 'course' = 'colis') {
  return `SENGA: votre code de réception (${kind}) est ${pin}. Donnez-le uniquement au livreur à la livraison. Ne le communiquez à personne d'autre.`;
}
