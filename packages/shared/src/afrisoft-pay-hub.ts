/**
 * AfriSoft Payment Hub client + HMAC helpers.
 * Contract: docs/AFRISOFT_PAYMENT_HUB_API.md
 *
 * Render mova-payment MUST call this client (pay.afri-soft.com).
 * Never call serdipay.com from Render (IP not whitelisted — VPS hub only).
 *
 * Env (client / SENGA Render) — any alias works:
 *   PAY_HUB_URL | AFRISOFT_PAY_BASE_URL | AFRISOFT_PAY_HUB_URL = https://pay.afri-soft.com
 *   AFRISOFT_HUB_APP_ID | AFRISOFT_PAY_HUB_APP_ID = senga
 *   AFRISOFT_HUB_API_KEY | AFRISOFT_PAY_HUB_API_KEY
 *
 * Env (VPS hub process):
 *   AFRISOFT_PAY_HUB_MODE=true
 *   AFRISOFT_HUB_APPS=senga:<key>,...
 */

import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { mapSerdiPayPaymentFailure, serdiPayNormalizePhone, serdiPayTelecomCode } from './serdipay';
import type { EnvGetter, MobileMoneyOperator } from './africas-talking';

const DEFAULT_HUB_URL = 'https://pay.afri-soft.com';
const MAX_SKEW_SEC = 300;

function firstEnv(get: EnvGetter, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = get(key)?.trim();
    if (v) return v;
  }
  return undefined;
}

export function afrisoftPayHubBaseUrl(get: EnvGetter): string {
  return (
    firstEnv(get, 'PAY_HUB_URL', 'AFRISOFT_PAY_BASE_URL', 'AFRISOFT_PAY_HUB_URL') || DEFAULT_HUB_URL
  ).replace(/\/$/, '');
}

/** True when this process is the VPS hub (talks to SerdiPay). */
export function isAfrisoftPayHubMode(get: EnvGetter): boolean {
  const v = (get('AFRISOFT_PAY_HUB_MODE') ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** True when SENGA/app should call the hub over HTTPS+HMAC. */
export function isAfrisoftPayHubClientConfigured(get: EnvGetter): boolean {
  const url = firstEnv(get, 'PAY_HUB_URL', 'AFRISOFT_PAY_BASE_URL', 'AFRISOFT_PAY_HUB_URL');
  const appId = firstEnv(get, 'AFRISOFT_HUB_APP_ID', 'AFRISOFT_PAY_HUB_APP_ID');
  const apiKey = firstEnv(get, 'AFRISOFT_HUB_API_KEY', 'AFRISOFT_PAY_HUB_API_KEY');
  return Boolean(url && appId && apiKey);
}

export const isAfriSoftPayHubConfigured = isAfrisoftPayHubClientConfigured;

export function afrisoftHubAppId(get: EnvGetter): string {
  return (firstEnv(get, 'AFRISOFT_HUB_APP_ID', 'AFRISOFT_PAY_HUB_APP_ID') || 'senga').toLowerCase();
}

export function afrisoftHubApiKey(get: EnvGetter): string | undefined {
  return firstEnv(get, 'AFRISOFT_HUB_API_KEY', 'AFRISOFT_PAY_HUB_API_KEY');
}

export function afrisoftHubWebhookSecret(get: EnvGetter): string | undefined {
  return firstEnv(get, 'AFRISOFT_HUB_WEBHOOK_SECRET', 'AFRISOFT_PAY_HUB_WEBHOOK_SECRET') || afrisoftHubApiKey(get);
}

export function isAfrisoftHubAsyncRef(providerRef?: string | null): boolean {
  if (!providerRef) return false;
  return /^(sp_|cp_|at_|pay_|senga_)/i.test(providerRef);
}

export function afrisoftPayHubOperator(telecom: string): MobileMoneyOperator {
  const t = telecom.trim().toUpperCase();
  if (t === 'MP' || t === 'MPESA' || t === 'M-PESA') return 'MPESA';
  if (t === 'AM' || t === 'AIRTEL_MONEY' || t === 'AIRTEL') return 'AIRTEL_MONEY';
  if (t === 'AF' || t === 'AFRIMONEY') return 'AFRIMONEY';
  if (t === 'OM' || t === 'ORANGE_MONEY' || t === 'ORANGE') return 'ORANGE_MONEY';
  throw new Error(`Opérateur Mobile Money inconnu: ${telecom}`);
}

export function afrisoftHubReference(appId: string, purpose: string, uuid = randomUUID()): string {
  const app = appId.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'senga';
  const p = purpose.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'pay';
  return `${app}_${p}_${uuid.toLowerCase()}`;
}

export const afrisoftHubPaymentReference = afrisoftHubReference;

export function afrisoftHubPublicPath(originalUrl: string): string {
  const path = (originalUrl.split('?')[0] || '/').trim() || '/';
  if (path.startsWith('/api/v1/')) return path.slice(4);
  return path;
}

export function afrisoftHubSign(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  rawBody: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${method.toUpperCase()}.${path}.${rawBody}`)
    .digest('hex');
}

export function afrisoftPayHubSign(params: {
  apiKey: string;
  timestamp: string;
  method: string;
  path: string;
  rawBody: string;
}): string {
  return afrisoftHubSign(params.apiKey, params.timestamp, params.method, params.path, params.rawBody);
}

export function afrisoftHubTimestampFresh(
  timestamp: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(nowSec - ts) <= MAX_SKEW_SEC;
}

export function afrisoftHubVerifySignature(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  rawBody: string,
  providedHex: string,
): boolean {
  const expected = afrisoftHubSign(secret, timestamp, method, path, rawBody);
  const a = Buffer.from(providedHex.trim().toLowerCase(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function afrisoftPayHubVerifySignature(params: {
  secret: string;
  timestamp: string;
  method: string;
  path: string;
  rawBody: string;
  signature: string;
}): boolean {
  if (!afrisoftHubTimestampFresh(params.timestamp)) return false;
  const publicPath = afrisoftHubPublicPath(params.path);
  return (
    afrisoftHubVerifySignature(
      params.secret,
      params.timestamp,
      params.method,
      publicPath,
      params.rawBody,
      params.signature,
    ) ||
    (publicPath !== params.path &&
      afrisoftHubVerifySignature(
        params.secret,
        params.timestamp,
        params.method,
        params.path.split('?')[0],
        params.rawBody,
        params.signature,
      ))
  );
}

export type AfriSoftHubPaymentStatus = 'PENDING' | 'COMPLETED' | 'FAILED';

export interface AfriSoftHubInitiateParams {
  amountCdf: number;
  phone: string;
  operator?: MobileMoneyOperator | string;
  telecom?: string;
  reference?: string;
  purpose?: string;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  kind?: 'C2B' | 'B2C';
  /** Default CDF. With USD, `amountCdf` is in dollars. */
  currency?: 'CDF' | 'USD';
}

export interface AfriSoftHubPaymentResult {
  success: boolean;
  pending?: boolean;
  paymentId?: string;
  transactionId?: string;
  providerRef?: string;
  paymentUrl?: string;
  ussdCode?: string;
  status?: AfriSoftHubPaymentStatus;
  reference?: string;
  amountCdf?: number;
  telecom?: string;
  message?: string;
  completedAt?: string;
  /**
   * The hub may have accepted the request: no answer (network) or a server error (5xx).
   * Money must not be refunded before checking the payment on the hub.
   */
  ambiguous?: boolean;
  /** The hub answered 404: it has no payment with this id / reference. */
  notFound?: boolean;
}

function hubCreds(get: EnvGetter): { baseUrl: string; appId: string; apiKey: string } | null {
  const appId = afrisoftHubAppId(get);
  const apiKey = afrisoftHubApiKey(get);
  if (!appId || !apiKey) return null;
  if (!firstEnv(get, 'PAY_HUB_URL', 'AFRISOFT_PAY_BASE_URL', 'AFRISOFT_PAY_HUB_URL')) return null;
  return { baseUrl: afrisoftPayHubBaseUrl(get), appId, apiKey };
}

async function hubFetch(
  get: EnvGetter,
  method: 'GET' | 'POST',
  path: string,
  bodyObj?: Record<string, unknown>,
  /** Query string (without `?`): sent but not signed — the hub signs the path only. */
  query?: string,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const creds = hubCreds(get);
  if (!creds) {
    return {
      ok: false,
      status: 0,
      json: {
        message:
          'Hub AfriSoft non configuré (PAY_HUB_URL / AFRISOFT_PAY_HUB_URL, AFRISOFT_HUB_APP_ID, AFRISOFT_HUB_API_KEY).',
      },
    };
  }
  const rawBody = method === 'GET' || !bodyObj ? '' : JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = afrisoftHubSign(creds.apiKey, ts, method, path, rawBody);
  try {
    const res = await fetch(`${creds.baseUrl}${path}${query ? `?${query}` : ''}`, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-AfriSoft-App-Id': creds.appId,
        'X-AfriSoft-Api-Key': creds.apiKey,
        'X-AfriSoft-Timestamp': ts,
        'X-AfriSoft-Signature': sig,
      },
      ...(rawBody ? { body: rawBody } : {}),
    });
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { ok: res.ok, status: res.status, json };
  } catch {
    return {
      ok: false,
      status: 0,
      json: { message: 'Hub paiements AfriSoft temporairement indisponible.' },
    };
  }
}

function pickStr(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/** Hub errors are often `{ error: { message } }` (Nest filter), not a top-level string. */
function pickHubErrorMessage(
  json: Record<string, unknown>,
  fallback: string,
  kind?: 'c2b' | 'b2c',
): string {
  const top = pickStr(json, ['message', 'failure_reason']);
  const err = json.error;
  const nested =
    typeof err === 'string' && err.trim()
      ? err.trim()
      : err && typeof err === 'object'
        ? pickStr(err as Record<string, unknown>, ['message', 'error'])
        : undefined;
  const raw = top || nested;
  if (!raw) return fallback;
  return mapSerdiPayPaymentFailure(0, raw, raw, undefined, kind);
}

function mapHubJson(
  json: Record<string, unknown>,
  fallbackMsg: string,
  kind?: 'c2b' | 'b2c',
): AfriSoftHubPaymentResult {
  const statusRaw = pickStr(json, ['status'])?.toUpperCase();
  const status: AfriSoftHubPaymentStatus | undefined =
    statusRaw === 'COMPLETED' || statusRaw === 'FAILED' || statusRaw === 'PENDING'
      ? statusRaw
      : undefined;
  const paymentId = pickStr(json, ['payment_id', 'paymentId']);
  const aggregatorRef = pickStr(json, ['provider_ref', 'providerRef']);
  const providerRef = paymentId ?? aggregatorRef;
  const message = pickHubErrorMessage(json, fallbackMsg, kind);
  const amount = json.amount_cdf ?? json.amountCdf;
  return {
    success: status !== 'FAILED' && Boolean(paymentId || providerRef),
    pending: status === 'PENDING' || (!status && Boolean(paymentId || providerRef)),
    paymentId,
    transactionId: paymentId ?? providerRef,
    providerRef,
    paymentUrl: pickStr(json, ['payment_url', 'paymentUrl']),
    ussdCode: pickStr(json, ['ussd_code', 'ussdCode', 'ussd']),
    status: status ?? 'PENDING',
    reference: pickStr(json, ['reference']),
    amountCdf: typeof amount === 'number' ? amount : undefined,
    telecom: pickStr(json, ['telecom']),
    message,
    completedAt: pickStr(json, ['completed_at', 'completedAt']),
  };
}

export async function afrisoftPayHubInitiate(
  get: EnvGetter,
  params: AfriSoftHubInitiateParams,
): Promise<AfriSoftHubPaymentResult> {
  const creds = hubCreds(get);
  if (!creds) {
    return {
      success: false,
      message:
        'Hub AfriSoft non configuré. Définissez PAY_HUB_URL (ou AFRISOFT_PAY_HUB_URL), AFRISOFT_HUB_APP_ID, AFRISOFT_HUB_API_KEY.',
    };
  }
  const telecom = (params.telecom || serdiPayTelecomCode(params.operator ?? 'ORANGE_MONEY')).toUpperCase();
  const purpose = params.purpose || (params.kind === 'B2C' ? 'withdraw' : 'pay');
  const reference = params.reference || afrisoftHubReference(creds.appId, purpose);
  const path = params.kind === 'B2C' ? '/v1/payouts' : '/v1/payments';
  const body = {
    app_id: creds.appId,
    amount_cdf: params.amountCdf,
    currency: params.currency === 'USD' ? 'USD' : 'CDF',
    phone: serdiPayNormalizePhone(params.phone),
    telecom,
    reference,
    purpose,
    ...(params.metadata ? { metadata: params.metadata } : {}),
    ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
  };
  const mmKind = params.kind === 'B2C' ? 'b2c' : 'c2b';
  const { ok, status: httpStatus, json } = await hubFetch(get, 'POST', path, body);
  if (!ok) {
    return {
      success: false,
      ambiguous: httpStatus === 0 || httpStatus >= 500,
      message: pickHubErrorMessage(
        json,
        'Échec de l’initiation Mobile Money via le hub AfriSoft.',
        mmKind,
      ),
    };
  }
  const mapped = mapHubJson(
    json,
    'Confirmez le paiement sur votre téléphone Mobile Money.',
    mmKind,
  );
  if (!mapped.success) {
    return { ...mapped, success: false, message: mapped.message };
  }
  return {
    ...mapped,
    success: true,
    pending: mapped.status !== 'COMPLETED',
    reference: mapped.reference ?? reference,
  };
}

export const afrisoftPayHubInitiatePayment = afrisoftPayHubInitiate;

export async function afrisoftPayHubGetStatus(
  get: EnvGetter,
  lookup: { paymentId?: string; reference?: string },
): Promise<AfriSoftHubPaymentResult> {
  const path = lookup.paymentId
    ? `/v1/payments/${encodeURIComponent(lookup.paymentId)}`
    : lookup.reference
      ? `/v1/payments/by-reference/${encodeURIComponent(lookup.reference)}`
      : '';
  if (!path) {
    return { success: false, message: 'payment_id ou reference requis' };
  }
  const { ok, status: httpStatus, json } = await hubFetch(get, 'GET', path);
  if (!ok) {
    return {
      success: false,
      notFound: httpStatus === 404,
      message: pickHubErrorMessage(json, 'Paiement introuvable sur le hub.'),
    };
  }
  return mapHubJson(json, 'Statut hub');
}

export const afrisoftPayHubGetPayment = async (
  get: EnvGetter,
  lookup: { paymentId?: string; reference?: string } | string,
): Promise<AfriSoftHubPaymentResult> => {
  if (typeof lookup === 'string') {
    if (lookup.startsWith('pay_')) return afrisoftPayHubGetStatus(get, { paymentId: lookup });
    const byRef = await afrisoftPayHubGetStatus(get, { reference: lookup });
    if (byRef.success) return byRef;
    const byId = await afrisoftPayHubGetStatus(get, { paymentId: lookup });
    // « Not found » only when the hub knows neither the reference nor the id.
    return { ...byId, notFound: Boolean(byRef.notFound && byId.notFound) };
  }
  return afrisoftPayHubGetStatus(get, lookup);
};

export async function afrisoftPayHubDisburse(
  get: EnvGetter,
  params: Omit<AfriSoftHubInitiateParams, 'kind'>,
): Promise<AfriSoftHubPaymentResult> {
  return afrisoftPayHubInitiate(get, { ...params, kind: 'B2C', purpose: params.purpose || 'withdraw' });
}

export const afrisoftPayHubInitiatePayout = afrisoftPayHubDisburse;

/** Filters of the hub back office (all optional; dates YYYY-MM-DD, Kinshasa days). */
export type AfriSoftHubAdminQuery = {
  app?: string;
  status?: string;
  kind?: string;
  currency?: string;
  from?: string;
  to?: string;
  skip?: number;
  take?: number;
};

function hubAdminQueryString(q: AfriSoftHubAdminQuery): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') params.set(k, String(v).trim());
  }
  return params.toString();
}

/**
 * Hub back office (read-only), for the apps listed in the hub's AFRISOFT_HUB_ADMIN_APPS
 * (default `senga`): totals per app and per operator, or the payment list.
 */
export async function afrisoftPayHubAdminGet(
  get: EnvGetter,
  what: 'summary' | 'payments',
  q: AfriSoftHubAdminQuery = {},
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  return hubFetch(get, 'GET', `/v1/admin/${what}`, undefined, hubAdminQueryString(q));
}
