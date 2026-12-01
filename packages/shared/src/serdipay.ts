/** SerdiPay Public API — Mobile Money RDC (passerelle primaire SENGA).
 *
 * The PDF « API USSD - documentation » contains two products:
 * 1) Public API (pp. 1–15) — merchant Mobile Money. Word *SerdipayAPIKey* routes.
 * 2) SERDIPAY USSD (pp. 16–25) — wallet deposit/withdraw `{ username, password, account }`.
 *    Endpoints are placeholders (“Share the Endpoint”); not used for SENGA MM.
 *
 * Public API (this client) :
 * - Hosts:
 *   prod Public API https://apis.serdipay.com (POST allowed; IP whitelist).
 *   staging https://api.serdipay.cloud.
 *   https://serdipay.com is the marketing SPA (since ~2026-09-11): GET → HTML,
 *   POST → nginx 405 — never use it as SERDIPAY_BASE_URL.
 * - Auth : POST /api/public-api/v1/merchant/get-token  { email, password }
 *   Word field is Username (email). A `username`-only body is rejected (400).
 * - Word routes : C2B → …/payment-merchant ; B2C → …/payment-client
 *   body : api_id, api_password, merchantCode, merchant_pin, clientPhone,
 *          amount, currency, telecom (AM|OM|MP|AF)
 *   api_password : same as portal Password in the merchant credential sheet
 *   (no separate "API Password" field). SERDIPAY_API_PASSWORD overrides if set.
 * - Callback : { status, message, payment: { status, sessionId, transactionId } }
 *
 * SMS OTP — doc séparée « SerdiPay SMS API » (sms-api.pdf) :
 * - Auth dans le corps JSON : apiId + apiKey (pas de Bearer / get-token)
 * - POST /api/sms-api/v1/send  { apiId, apiKey, phone, senderId, text }
 * - Prod : https://apis.serdipay.com  | Staging : https://api.serdipay.cloud
 * - Credentials SMS distincts des credentials paiement (email/password).
 */

/** Client-safe OTP SMS copy. Keep under 180 chars — never leak env var names. */
export const SMS_UNAVAILABLE_USER_MESSAGE =
  "Impossible d'envoyer le code par SMS. Réessayez dans quelques minutes.";

/**
 * Merchant AfriMomo amount floor. Evidence (do not invent a lower public-doc min):
 * - Production C2B (recharge / payment-merchant) returned HTTP 402 with
 *   `error: "Payment Failed, The amount is not within allowed range! min: 2300 -  max : 5750000 CDF"`
 *   (commit 5c67b42, 2026-09-04). Official serdipay.com marketing sample uses `amount: 100` —
 *   that is NOT this merchant’s limit.
 * - 2026-11-30: SerdiPay lowered the merchant floor to 1000 CDF on our request
 *   (Yabiso WiFi 1000 FC bundles).
 * - B2C (withdraw / payment-client) uses the same Public API `amount` field and the same
 *   402 mapper. No separate captured B2C 402 payload is in-repo; do not lower either side.
 */
export const SERDIPAY_MIN_AMOUNT_CDF = 1000;
export const SERDIPAY_MAX_AMOUNT_CDF = 5_750_000;

export const SERDIPAY_ENV_KEYS = {
  baseUrl: 'SERDIPAY_BASE_URL',
  /** Merchant portal login email (get-token). Alias: SERDIPAY_CLIENT_ID */
  email: 'SERDIPAY_EMAIL',
  /** Merchant portal password (get-token). Alias: SERDIPAY_CLIENT_SECRET */
  password: 'SERDIPAY_PASSWORD',
  /** Legacy aliases kept for existing Render env / docs */
  clientId: 'SERDIPAY_CLIENT_ID',
  clientSecret: 'SERDIPAY_CLIENT_SECRET',
  apiId: 'SERDIPAY_API_ID',
  /** Payment body api_password. Optional: falls back to SERDIPAY_PASSWORD. */
  apiPassword: 'SERDIPAY_API_PASSWORD',
  merchantCode: 'SERDIPAY_MERCHANT_CODE',
  /** Alias for merchantCode */
  merchantId: 'SERDIPAY_MERCHANT_ID',
  merchantPin: 'SERDIPAY_MERCHANT_PIN',
  webhookSecret: 'SERDIPAY_WEBHOOK_SECRET',
  tokenPath: 'SERDIPAY_TOKEN_PATH',
  /** SMS API (doc sms-api.pdf) — distinct from payment SERDIPAY_API_ID */
  smsApiId: 'SERDIPAY_SMS_API_ID',
  smsApiKey: 'SERDIPAY_SMS_API_KEY',
  smsUsername: 'SERDIPAY_SMS_USERNAME',
  smsSenderId: 'SERDIPAY_SMS_SENDER_ID',
  /** Default prod https://apis.serdipay.com ; staging https://api.serdipay.cloud */
  smsBaseUrl: 'SERDIPAY_SMS_BASE_URL',
  /** Default /api/sms-api/v1/send */
  smsPath: 'SERDIPAY_SMS_PATH',
  c2bPath: 'SERDIPAY_C2B_PATH',
  b2cPath: 'SERDIPAY_B2C_PATH',
  smsProvider: 'SMS_PROVIDER',
  mobileMoneyGateway: 'MOBILE_MONEY_GATEWAY',
} as const;

import type { EnvGetter, MobileMoneyOperator } from './africas-talking';

function firstEnv(get: EnvGetter, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = get(key)?.trim();
    if (v) return v;
  }
  return undefined;
}

/** Auth credentials for get-token (email + password). */
export function isSerdiPayAuthConfigured(get: EnvGetter): boolean {
  return Boolean(serdiPayEmail(get) && serdiPayPassword(get));
}

/** Full merchant payment credentials (Public API payment body). */
export function isSerdiPayPaymentConfigured(get: EnvGetter): boolean {
  return Boolean(
    isSerdiPayAuthConfigured(get) &&
      firstEnv(get, SERDIPAY_ENV_KEYS.apiId) &&
      serdiPayApiPassword(get) &&
      serdiPayMerchantCode(get) &&
      firstEnv(get, SERDIPAY_ENV_KEYS.merchantPin),
  );
}

/**
 * True when SerdiPay can be used at all (auth present).
 * Prefer {@link isSerdiPayPaymentConfigured} / {@link isSerdiPaySmsConfigured}
 * for specific channels.
 */
export function isSerdiPayConfigured(get: EnvGetter): boolean {
  return isSerdiPayAuthConfigured(get);
}

/** SMS API credentials (sms-api.pdf: apiId + apiKey). Independent of payment auth. */
export function isSerdiPaySmsConfigured(get: EnvGetter): boolean {
  return Boolean(
    firstEnv(get, SERDIPAY_ENV_KEYS.smsApiId) && firstEnv(get, SERDIPAY_ENV_KEYS.smsApiKey),
  );
}

export function useSerdiPayMobileMoney(get: EnvGetter): boolean {
  const gateway = (get(SERDIPAY_ENV_KEYS.mobileMoneyGateway) ?? 'serdipay').trim().toLowerCase();
  return gateway === 'serdipay' && isSerdiPayPaymentConfigured(get);
}

function serdiPayEmail(get: EnvGetter): string | undefined {
  return firstEnv(get, SERDIPAY_ENV_KEYS.email, SERDIPAY_ENV_KEYS.clientId);
}

function serdiPayPassword(get: EnvGetter): string | undefined {
  return firstEnv(get, SERDIPAY_ENV_KEYS.password, SERDIPAY_ENV_KEYS.clientSecret);
}

function serdiPayMerchantCode(get: EnvGetter): string | undefined {
  return firstEnv(get, SERDIPAY_ENV_KEYS.merchantCode, SERDIPAY_ENV_KEYS.merchantId);
}

/**
 * Public API payment body `api_password`.
 * Merchant sheets (SerdipayAPIKey) list Password, not a separate API password —
 * default to the portal password used by get-token.
 */
function serdiPayApiPassword(get: EnvGetter): string | undefined {
  return firstEnv(
    get,
    SERDIPAY_ENV_KEYS.apiPassword,
    SERDIPAY_ENV_KEYS.password,
    SERDIPAY_ENV_KEYS.clientSecret,
  );
}

function baseUrl(get: EnvGetter): string {
  return (get(SERDIPAY_ENV_KEYS.baseUrl)?.trim() || 'https://apis.serdipay.com').replace(/\/$/, '');
}

function pathOr(get: EnvGetter, key: keyof typeof SERDIPAY_ENV_KEYS, fallback: string): string {
  const raw = get(SERDIPAY_ENV_KEYS[key])?.trim();
  if (!raw) return fallback;
  return raw.startsWith('/') ? raw : `/${raw}`;
}

/** Doc payment uses 243… without leading +. */
export function serdiPayNormalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('243')) return digits;
  if (digits.startsWith('0') && digits.length >= 9) return `243${digits.slice(1)}`;
  return digits;
}

/** E.164 with leading + — SerdiPay accepts it, but DreamDigital often rejects it. */
export function serdiPayNormalizeSmsPhone(phone: string): string {
  const digits = serdiPayNormalizePhone(phone);
  return digits.startsWith('+') ? digits : `+${digits}`;
}

/** Local CD MSISDN `0XXXXXXXXX` (DreamDigital accepts this for Orange/Airtel/Vodacom). */
export function serdiPayNormalizeSmsLocalCd(phone: string): string | undefined {
  const digits = serdiPayNormalizePhone(phone);
  if (digits.startsWith('243') && digits.length >= 12) return `0${digits.slice(3)}`;
  return undefined;
}

/**
 * SerdiPay HTTP 200 "SMS sent successfully" can still embed DreamDigital
 * `status:F` / `Invalid Destination Address` when phone used a leading `+`.
 */
export function serdiPaySmsUpstreamFailed(data: SerdiPaySmsJson): {
  failed: boolean;
  status?: string;
  remarks?: string;
} {
  const raw = data?.data;
  if (!raw || typeof raw !== 'object') return { failed: false };
  const resp = (raw as { response?: unknown }).response;
  let parsed: Record<string, unknown> | null = null;
  if (typeof resp === 'string') {
    try {
      parsed = JSON.parse(resp) as Record<string, unknown>;
    } catch {
      return { failed: false };
    }
  } else if (resp && typeof resp === 'object') {
    parsed = resp as Record<string, unknown>;
  }
  if (!parsed) return { failed: false };
  const status = String(parsed.status ?? '').toUpperCase();
  const remarks = String(parsed.remarks ?? '');
  if (status === 'F' || /invalid destination/i.test(remarks)) {
    return { failed: true, status, remarks };
  }
  return { failed: false, status, remarks };
}

/**
 * SerdiPay/Dream Digital returns HTTP 400 "An error occor while processing the sms"
 * when `text` contains sentence punctuation (`.` `:` `;` `!` `?`).
 * Keep decimals (`50.00`) and abbreviations (`No.Jeton`).
 */
export function serdiPaySanitizeSmsText(text: string): string {
  // SerdiPay answers 422 « only letters, digits, spaces and . , - : / ' are accepted »:
  // `·` `—` `&` `(` `+` `€`… made every « Nouvelle course » SMS fail. Accents are removed too
  // (« é » → « e »), since only plain letters are guaranteed.
  const plain = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’`´]/g, "'")
    .replace(/[·•‒-―]/g, '-')
    .replace(/&/g, ' et ')
    .replace(/³/g, '3')
    .replace(/²/g, '2')
    .replace(/[^A-Za-z0-9 \n.,\-:/'!?;]/g, ' ');
  // Keep newlines (Android SMS Retriever needs the app hash on its own last line).
  return plain
    .replace(/\.(\s|$)/g, ' $1')
    .replace(/[:;!?]/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

/** User-facing copy when SerdiPay SMS API returns the generic 400 processing error. */
export const SERDIPAY_SMS_REJECTED_FR =
  "Impossible d'envoyer le code SMS. Réessayez dans quelques minutes.";

export function isSerdiPaySmsProcessingError(status: number, raw?: string): boolean {
  const lower = (raw ?? '').toLowerCase();
  return (
    status === 400 &&
    (lower.includes('occor') ||
      lower.includes('processing the sms') ||
      lower.includes('api id') ||
      /\bapiid\b/.test(lower))
  );
}

function smsBaseUrl(get: EnvGetter): string {
  return (get(SERDIPAY_ENV_KEYS.smsBaseUrl)?.trim() || 'https://apis.serdipay.com').replace(/\/$/, '');
}

/** Telecom codes from SerdiPay Public API doc. */
export function serdiPayTelecomCode(operator: MobileMoneyOperator | string): string {
  switch (operator) {
    case 'ORANGE_MONEY':
    case 'OM':
      return 'OM';
    case 'MPESA':
    case 'MP':
      return 'MP';
    case 'AIRTEL_MONEY':
    case 'AM':
      return 'AM';
    case 'AFRIMONEY':
    case 'AF':
      return 'AF';
    default:
      return String(operator);
  }
}

let cachedToken: { accessToken: string; expiresAtMs: number } | null = null;

/** User-facing French when SerdiPay get-token rejects (often merchant not fully active). */
export function mapSerdiPayTokenFailure(status: number, raw?: string): string {
  const msg = (raw ?? '').trim();
  const lower = msg.toLowerCase();
  if (
    lower.includes('failed to get the token') ||
    lower.includes('something went wrong') ||
    status === 400 ||
    status === 401 ||
    status === 403
  ) {
    return (
      'Paiement Mobile Money temporairement indisponible. ' +
      'Réessayez dans un instant ou contactez le support SENGA.'
    );
  }
  if (msg && msg.length <= 160 && !/^https?:\/\//i.test(msg)) return msg;
  return 'Paiement Mobile Money indisponible. Réessayez plus tard.';
}

/** AfriMomo/SerdiPay concatenates channel id (`channel0`) — B2C product not enabled. */
export const SERDIPAY_B2C_CHANNEL_DISABLED_FR =
  'Le versement vers Mobile Money n’est pas encore activé. Votre solde reste dans le portefeuille SENGA. Contactez le support.';

/** C2B collect: Orange/M-Pesa/Airtel channel not enabled — no USSD is sent. */
export const SERDIPAY_C2B_CHANNEL_DISABLED_FR =
  'Le paiement Mobile Money n’est pas disponible pour le moment. Réessayez plus tard ou contactez le support SENGA.';

export const SERDIPAY_CHANNEL_DISABLED_FR = SERDIPAY_C2B_CHANNEL_DISABLED_FR;

/**
 * Laravel/SerdiPay payment-merchant 401 `{ "message": "Unauthenticated." }`.
 * Not Nest JWT (`Unauthorized`), not hub HMAC (`Invalid HMAC signature`).
 */
export const SERDIPAY_MERCHANT_UNAUTHENTICATED_FR =
  'Le paiement Mobile Money a rencontré un problème temporaire. Réessayez dans un instant.';
export const SERDIPAY_UNAUTHENTICATED_FR = SERDIPAY_MERCHANT_UNAUTHENTICATED_FR;

export function isSerdiPayUnauthenticatedError(raw?: string): boolean {
  const lower = (raw ?? '').trim().toLowerCase();
  if (!lower) return false;
  return /\bunauthenticated\b/.test(lower);
}

export function isAfriSoftHubHmacError(raw?: string): boolean {
  const lower = (raw ?? '').trim().toLowerCase();
  return /invalid hmac|missing afrisoft hub auth|invalid api key|hub_auth_/i.test(lower);
}

export const AFRISOFT_HUB_HMAC_FR =
  'Paiement temporairement indisponible. Réessayez dans un instant.';

/** SerdiPay payment-client (B2C) checks merchant float, not the user SENGA wallet. */
export const SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR =
  'Le versement Mobile Money est temporairement indisponible. Votre solde SENGA n’a pas été débité.';

/** C2B collect does not debit the user SENGA wallet. */
export const SERDIPAY_C2B_MERCHANT_FLOAT_LOW_FR =
  'Le paiement Mobile Money est temporairement indisponible. Votre portefeuille SENGA n’a pas été crédité.';

export const SERDIPAY_CHANNEL_DISABLED_GENERIC_FR =
  'Le paiement Mobile Money n’est pas disponible pour le moment. Contactez le support SENGA.';
export const SERDIPAY_MERCHANT_FLOAT_LOW_GENERIC_FR =
  'Paiement Mobile Money indisponible pour le moment. Réessayez plus tard ou contactez le support SENGA.';

export function isSerdiPayChannelDisabledError(raw?: string): boolean {
  const lower = (raw ?? '').toLowerCase();
  return (
    lower.includes('not allowed to use this channel') ||
    (lower.includes('merchant is not allowed') && lower.includes('channel'))
  );
}

/** Gateway English when the SerdiPay merchant disbursement wallet is empty / too low. */
export function isSerdiPayMerchantFloatLowError(raw?: string): boolean {
  const lower = (raw ?? '').toLowerCase();
  if (isSerdiPayChannelDisabledError(raw)) return false;
  return (
    lower.includes('your balance is low') ||
    lower.includes('balance is low') ||
    lower.includes('low balance') ||
    /\binsufficient (funds|balance|float)\b/.test(lower) ||
    lower.includes('not enough funds') ||
    lower.includes('not enough balance') ||
    (lower.includes('merchant') &&
      (lower.includes('float') || lower.includes('insufficient')))
  );
}

/** Prefer SerdiPay `error` detail over generic `message` ("Failed to process the payment"). */
export function mapSerdiPayPaymentFailure(
  status: number,
  message?: string,
  error?: string,
  description?: string,
  kind?: 'c2b' | 'b2c',
): string {
  const detail = (error ?? '').trim() || (description ?? '').trim() || (message ?? '').trim();
  const lower = detail.toLowerCase();
  if (isAfriSoftHubHmacError(detail)) {
    return AFRISOFT_HUB_HMAC_FR;
  }
  // Laravel « Unauthenticated. » only — never Nest JWT « Unauthorized » or hub HMAC.
  if (isSerdiPayUnauthenticatedError(detail)) {
    return SERDIPAY_MERCHANT_UNAUTHENTICATED_FR;
  }
  const range = lower.match(/min\s*:\s*(\d+)\s*-\s*max\s*:\s*(\d+)/i);
  if (lower.includes('not within allowed range') || (status === 402 && range)) {
    const min = range?.[1] ? Number(range[1]) : SERDIPAY_MIN_AMOUNT_CDF;
    const max = range?.[2] ? Number(range[2]) : SERDIPAY_MAX_AMOUNT_CDF;
    return `Montant hors plage Mobile Money : minimum ${min.toLocaleString('fr-FR')} FC, maximum ${max.toLocaleString('fr-FR')} FC.`;
  }
  if (isSerdiPayChannelDisabledError(detail)) {
    if (kind === 'c2b') return SERDIPAY_C2B_CHANNEL_DISABLED_FR;
    if (kind === 'b2c') return SERDIPAY_B2C_CHANNEL_DISABLED_FR;
    return SERDIPAY_CHANNEL_DISABLED_GENERIC_FR;
  }
  if (isSerdiPayMerchantFloatLowError(detail)) {
    if (kind === 'c2b') return SERDIPAY_C2B_MERCHANT_FLOAT_LOW_FR;
    if (kind === 'b2c') return SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR;
    return SERDIPAY_MERCHANT_FLOAT_LOW_GENERIC_FR;
  }
  if (lower.includes('failed to process the payment') && !error?.trim()) {
    return 'Le paiement Mobile Money a été refusé. Vérifiez le montant (≥ 2 300 FC) et réessayez.';
  }
  // AfriMomo/SerdiPay sometimes returns this English shell for C2B or B2C detail failures.
  if (
    lower.includes('b2c detail') ||
    lower.includes('c2b detail') ||
    /detail error notification/i.test(detail)
  ) {
    if (kind === 'b2c') {
      return (
        'Le versement Mobile Money a échoué chez l’opérateur. Votre solde SENGA n’a pas été perdu — réessayez ou contactez le support.'
      );
    }
    return (
      'Le paiement Mobile Money a échoué chez l’opérateur (aucun débit SENGA). ' +
      'Vérifiez le numéro M-Pesa/Airtel, le solde SIM, puis réessayez.'
    );
  }
  if (detail && detail.length <= 180 && !/^https?:\/\//i.test(detail)) {
    // Keep French as-is; translate common English shells.
    if (/^failed to process the payment$/i.test(detail)) {
      return 'Le paiement Mobile Money a été refusé. Vérifiez le montant (≥ 2 300 FC) et réessayez.';
    }
    return detail;
  }
  return 'Le paiement Mobile Money a échoué. Réessayez plus tard.';
}

/** Merchant get-token → Bearer access_token. */
export async function serdiPayGetAccessToken(
  get: EnvGetter,
): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
  if (!isSerdiPayAuthConfigured(get)) {
    return {
      ok: false,
      message:
        `SerdiPay non configuré. Définissez ${SERDIPAY_ENV_KEYS.email} / ${SERDIPAY_ENV_KEYS.password} ` +
        `(ou alias ${SERDIPAY_ENV_KEYS.clientId} / ${SERDIPAY_ENV_KEYS.clientSecret}).`,
    };
  }

  const now = Date.now();
  if (cachedToken && cachedToken.expiresAtMs > now + 30_000) {
    return { ok: true, token: cachedToken.accessToken };
  }

  const email = serdiPayEmail(get)!;
  const password = serdiPayPassword(get)!;
  const tokenUrl = `${baseUrl(get)}${pathOr(get, 'tokenPath', '/api/public-api/v1/merchant/get-token')}`;

  try {
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      token?: string;
      expires_in?: number;
      error?: string;
      message?: string;
    };
    const token = data.access_token ?? data.token;
    if (!res.ok || !token) {
      return {
        ok: false,
        message: mapSerdiPayTokenFailure(res.status, data.message ?? data.error),
      };
    }
    // Production (2026-09-08): payment-merchant returned Laravel « Unauthenticated. »
    // 98s after a successful C2B — a 50-minute cache reused a dead Bearer.
    // Cap even when expires_in is present; retry-on-401 is the safety net.
    const rawTtl = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 45;
    const ttlSec = Math.min(rawTtl, 45);
    cachedToken = { accessToken: String(token), expiresAtMs: now + ttlSec * 1000 };
    return { ok: true, token: String(token) };
  } catch {
    return { ok: false, message: 'Service SerdiPay temporairement indisponible (auth).' };
  }
}

/** @internal test helper */
export function __resetSerdiPayTokenCache(): void {
  cachedToken = null;
}

export type SerdiPaySmsResult = { success: boolean; message?: string };

type SerdiPaySmsJson = {
  success?: boolean;
  status?: string | number;
  message?: string;
  error?: string;
  data?: unknown;
};

async function postSerdiPaySms(
  url: string,
  body: Record<string, string>,
): Promise<{ status: number; data: SerdiPaySmsJson }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as SerdiPaySmsJson;
  return { status: res.status, data };
}

function mapSerdiPaySmsFailure(status: number, data: SerdiPaySmsJson): SerdiPaySmsResult {
  const combined = `${data.message ?? ''} ${data.error ?? ''}`.trim();
  // SerdiPay often returns HTTP 400 + message "An error occor…" with the real
  // cause in `error` (e.g. Insufficient SMS credits) — prefer that signal.
  if (status === 403 || /insufficient sms credits|crédit.*sms|sms.*insuffisant|not enough sms/i.test(combined)) {
    return {
      success: false,
      message: data.error ?? data.message ?? 'Crédit SMS SerdiPay insuffisant.',
    };
  }
  const detail = data.error ?? data.message ?? 'échec fournisseur';
  if (isSerdiPaySmsProcessingError(status, `${data.message ?? ''} ${detail}`)) {
    return { success: false, message: SERDIPAY_SMS_REJECTED_FR };
  }
  return {
    success: false,
    message: `Échec SMS SerdiPay (${status}): ${detail}`.slice(0, 180),
  };
}

/**
 * Envoi SMS — SerdiPay SMS API (sms-api.pdf) → DreamDigital.
 * POST {base}/api/sms-api/v1/send with { apiId, apiKey, phone, senderId, text }.
 * Does not use payment get-token / Bearer auth.
 *
 * DreamDigital rejects E.164 with leading `+` (`Invalid Destination Address`) while
 * SerdiPay still returns HTTP 200 — always prefer `243…` / `0…` and inspect upstream.
 * `senderId` is required (HTTP 422 without it).
 */
export async function serdiPaySendSms(
  get: EnvGetter,
  params: { to: string; message: string },
): Promise<SerdiPaySmsResult> {
  if (!isSerdiPaySmsConfigured(get)) {
    return {
      success: false,
      message: SMS_UNAVAILABLE_USER_MESSAGE,
    };
  }

  const apiId = firstEnv(get, SERDIPAY_ENV_KEYS.smsApiId)!;
  const apiKey = firstEnv(get, SERDIPAY_ENV_KEYS.smsApiKey)!;
  const senderId = firstEnv(get, SERDIPAY_ENV_KEYS.smsSenderId, 'SERDIPAY_SMS_SENDER');
  if (!senderId) {
    return {
      success: false,
      message: SERDIPAY_SMS_REJECTED_FR,
    };
  }
  const url = `${smsBaseUrl(get)}${pathOr(get, 'smsPath', '/api/sms-api/v1/send')}`;
  const phoneDigits = serdiPayNormalizePhone(params.to);
  const phoneLocal = serdiPayNormalizeSmsLocalCd(params.to);
  const text = serdiPaySanitizeSmsText(params.message);

  // Match working CD probes: one shot with `243…` only. Multi-format retries
  // (+243 / 0…) caused Submitted-without-delivery on the app path while a
  // single direct `243…` send arrived on the handset.
  const phones = [phoneDigits, phoneLocal].filter((p): p is string => Boolean(p));
  const seen = new Set<string>();

  try {
    let last: { status: number; data: SerdiPaySmsJson } | undefined;
    for (const phone of phones) {
      if (seen.has(phone)) continue;
      seen.add(phone);
      const { status, data } = await postSerdiPaySms(url, {
        apiId,
        apiKey,
        phone,
        text,
        senderId,
      });
      last = { status, data };
      // 2xx = accepted. SerdiPay now answers 202 « SMS accepted for delivery »: treating only
      // 200 as success resent the SMS in the 0… format (users got it twice) and told the app
      // « Impossible d'envoyer le code » although it arrived (auth logs, 2026-11-19/20).
      if (status >= 200 && status < 300 && data.success !== false) {
        const upstream = serdiPaySmsUpstreamFailed(data);
        if (upstream.failed) {
          continue;
        }
        return { success: true, message: data.message ?? 'SMS envoyé via SerdiPay' };
      }
      const detail = `${data.message ?? ''} ${data.error ?? ''}`;
      const senderMissing =
        status === 422 && /senderid|sender.?id/i.test(detail + JSON.stringify(data));
      if (senderMissing || isSerdiPaySmsProcessingError(status, detail)) {
        continue;
      }
      if (status === 403 || /insufficient sms|crédit.*sms|not enough sms/i.test(detail)) {
        return mapSerdiPaySmsFailure(status, data);
      }
      continue;
    }
    if (last && serdiPaySmsUpstreamFailed(last.data).failed) {
      return {
        success: false,
        message: SERDIPAY_SMS_REJECTED_FR,
      };
    }
    return last
      ? mapSerdiPaySmsFailure(last.status, last.data)
      : { success: false, message: SERDIPAY_SMS_REJECTED_FR };
  } catch {
    return { success: false, message: 'Service SMS SerdiPay temporairement indisponible.' };
  }
}

export type SerdiPayMmResult = {
  success: boolean;
  transactionId: string;
  providerRef: string;
  message?: string;
  /** Hosted checkout (rare on SerdiPay C2B; CinetPay / some OM rails). */
  paymentUrl?: string;
  /** USSD string to dial if the aggregator returns one — never invent *144#. */
  ussdCode?: string;
};

/** Copy payment_url / ussd from a SerdiPay JSON body only when present. Do not invent *144#. */
export function extractSerdiPayPaymentPrompt(data: Record<string, unknown>): {
  paymentUrl?: string;
  ussdCode?: string;
} {
  const payment = data.payment && typeof data.payment === 'object' ? (data.payment as Record<string, unknown>) : {};
  const urlKeys = ['payment_url', 'paymentUrl', 'checkout_url', 'checkoutUrl', 'redirect_url', 'redirectUrl'];
  const ussdKeys = ['ussd', 'ussd_code', 'ussdCode', 'ussd_string', 'ussdString', 'dial', 'dial_code'];
  const pick = (obj: Record<string, unknown>, keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  };
  const rawUssd = pick(data, ussdKeys) ?? pick(payment, ussdKeys);
  const ussdCode = rawUssd && (rawUssd.includes('*') || rawUssd.includes('#')) ? rawUssd : undefined;
  return {
    paymentUrl: pick(data, urlKeys) ?? pick(payment, urlKeys),
    ...(ussdCode ? { ussdCode } : {}),
  };
}

function paymentCredentials(get: EnvGetter):
  | { ok: true; apiId: string; apiPassword: string; merchantCode: string; merchantPin: string }
  | { ok: false; message: string } {
  if (!isSerdiPayPaymentConfigured(get)) {
    return {
      ok: false,
      message:
        'SerdiPay paiement non configuré. Définissez SERDIPAY_EMAIL, SERDIPAY_PASSWORD, ' +
        'SERDIPAY_API_ID, SERDIPAY_MERCHANT_CODE, SERDIPAY_MERCHANT_PIN ' +
        '(SERDIPAY_API_PASSWORD optionnel : défaut = SERDIPAY_PASSWORD).',
    };
  }
  return {
    ok: true,
    apiId: firstEnv(get, SERDIPAY_ENV_KEYS.apiId)!,
    apiPassword: serdiPayApiPassword(get)!,
    merchantCode: serdiPayMerchantCode(get)!,
    merchantPin: firstEnv(get, SERDIPAY_ENV_KEYS.merchantPin)!,
  };
}

/**
 * `amountCdf` is the amount in `currency` (default CDF). SerdiPay confirmed on 2026-12-01
 * that every operator also accepts USD on our merchant account.
 */
export type SerdiPayMerchantPaymentParams = {
  operator: MobileMoneyOperator;
  amountCdf: number;
  phone: string;
  reference: string;
  currency?: 'CDF' | 'USD';
};

async function postMerchantPayment(
  get: EnvGetter,
  pathKey: 'c2bPath' | 'b2cPath',
  defaultPath: string,
  params: SerdiPayMerchantPaymentParams,
  kind: 'c2b' | 'b2c',
  retryAuth = true,
): Promise<SerdiPayMmResult> {
  const creds = paymentCredentials(get);
  if (creds.ok === false) {
    return { success: false, transactionId: '', providerRef: '', message: creds.message };
  }

  const auth = await serdiPayGetAccessToken(get);
  if (auth.ok === false) {
    return { success: false, transactionId: '', providerRef: '', message: auth.message };
  }

  const url = `${baseUrl(get)}${pathOr(get, pathKey, defaultPath)}`;
  const currency = params.currency === 'USD' ? 'USD' : 'CDF';
  // USD keeps cents; CDF is whole francs.
  const amount = currency === 'USD' ? Math.round(params.amountCdf * 100) / 100 : Math.round(params.amountCdf);
  const clientPhone = serdiPayNormalizePhone(params.phone);
  const telecom = serdiPayTelecomCode(params.operator);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        api_id: creds.apiId,
        api_password: creds.apiPassword,
        merchantCode: creds.merchantCode,
        merchant_pin: creds.merchantPin,
        clientPhone,
        amount,
        currency,
        telecom,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
      success?: boolean;
      status?: string | number;
      message?: string;
      error?: string;
      description?: string;
      transactionId?: string;
      id?: string;
      payment?: {
        status?: string;
        sessionId?: string | number;
        transactionId?: string;
        payment_url?: string;
        ussd?: string;
      };
    };

    // 102 = in process (callback later); 200 = completed
    const accepted = res.status === 102 || res.status === 200 || (res.ok && data.success !== false);
    const failedStatus =
      res.status === 400 ||
      res.status === 401 ||
      res.status === 402 ||
      res.status === 403 ||
      res.status === 409 ||
      res.status === 429 ||
      data.success === false ||
      data.status === 'Failed' ||
      data.payment?.status === 'failed';

    if (!accepted || failedStatus) {
      const payloadMsg = [data.message, data.error, data.description].filter(Boolean).join(' | ');
      if (
        retryAuth &&
        (res.status === 401 || isSerdiPayUnauthenticatedError(payloadMsg))
      ) {
        cachedToken = null;
        return postMerchantPayment(get, pathKey, defaultPath, params, kind, false);
      }
      cachedToken = null;
      return {
        success: false,
        transactionId: '',
        providerRef: '',
        message: mapSerdiPayPaymentFailure(
          res.status,
          data.message,
          data.error,
          data.description,
          kind,
        ),
      };
    }

    const prompt = extractSerdiPayPaymentPrompt(data);
    cachedToken = null;
    const txId =
      data.payment?.transactionId ??
      data.transactionId ??
      data.id ??
      (typeof data.payment?.sessionId !== 'undefined' ? String(data.payment.sessionId) : undefined) ??
      params.reference;
    const prefix = kind === 'b2c' ? 'sp_payout_' : 'sp_';
    const providerRef = String(txId).startsWith('sp_') ? String(txId) : `${prefix}${txId}`;

    return {
      success: true,
      transactionId: String(txId),
      providerRef,
      ...(prompt.paymentUrl ? { paymentUrl: prompt.paymentUrl } : {}),
      ...(prompt.ussdCode ? { ussdCode: prompt.ussdCode } : {}),
      message:
        data.message ??
        data.description ??
        (res.status === 102
          ? 'Transaction SerdiPay en cours (callback)'
          : kind === 'b2c'
            ? 'Retrait SerdiPay initié'
            : 'Demande de paiement SerdiPay envoyée'),
    };
  } catch {
    return {
      success: false,
      transactionId: '',
      providerRef: '',
      message:
        kind === 'b2c'
          ? 'Service retrait SerdiPay temporairement indisponible.'
          : 'Service Mobile Money SerdiPay temporairement indisponible.',
    };
  }
}

/** C2B — encaissement (Word: payment-merchant) : push USSD vers le téléphone client. */
export async function serdiPayInitiateMobileMoney(
  get: EnvGetter,
  params: SerdiPayMerchantPaymentParams,
): Promise<SerdiPayMmResult> {
  return postMerchantPayment(
    get,
    'c2bPath',
    '/api/public-api/v1/merchant/payment-merchant',
    params,
    'c2b',
  );
}

/** B2C — décaissement (Word: payment-client). */
export async function serdiPayDisburseMobileMoney(
  get: EnvGetter,
  params: SerdiPayMerchantPaymentParams,
): Promise<SerdiPayMmResult> {
  return postMerchantPayment(
    get,
    'b2cPath',
    '/api/public-api/v1/merchant/payment-client',
    params,
    'b2c',
  );
}
