import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Logger, Post, Req, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  afrisoftHubWebhookSecret,
  afrisoftPayHubVerifySignature,
  cinetPayCheckTransaction,
  cinetPayVerifyXToken,
  isAfrisoftPayHubMode,
  isCinetPayConfigured,
} from '@mova/shared';
import { PaymentsService } from './payments.service';
import { HubPaymentsService } from '../hub/hub-payments.service';
import {
  asRecord,
  extractAggregatorOutcome,
  extractAggregatorProviderRef,
  parseConfirmedAmountCdf,
  pickString,
} from './provider-ref.util';
import { callbackClientIp, parseAllowedIps, UNKNOWN_REF_LIMIT, UnsignedCallbackShield } from './unsigned-callback-shield';

@ApiTags('payments-webhooks')
@Controller('payments')
export class PaymentsWebhookController {
  private readonly logger = new Logger(PaymentsWebhookController.name);
  private readonly unsignedShield = new UnsignedCallbackShield();

  constructor(
    private payments: PaymentsService,
    private config: ConfigService,
    private hub: HubPaymentsService,
  ) {}

  /** Aggregator callbacks (SerdiPay / CinetPay / AT) belong on the VPS hub only. */
  private isHubProcess(): boolean {
    return isAfrisoftPayHubMode((key) => this.config.get<string>(key));
  }

  private rejectAggregatorOnSenga(name: string) {
    this.logger.warn(`${name} webhook rejected on SENGA — use POST /api/payments/webhooks/afrisoft-hub`);
    return { success: false, message: 'Webhook agrégateur non accepté ici' };
  }

  private serdiPaySignatureHeader(
    headers: Record<string, string | string[] | undefined>,
  ): string {
    const raw =
      headers['x-serdipay-signature'] ?? headers['x-signature'] ?? headers['x-hub-signature-256'] ?? '';
    return (typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : '')
      .replace(/^sha256=/i, '')
      .trim();
  }

  /**
   * SerdiPay Public API callbacks are unsigned (no HMAC in their PDF/Word).
   * We still verify HMAC when a header is present. Missing header → `unsigned`
   * (finalize only if we already have a PENDING we initiated).
   */
  private classifySerdiPaySignature(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): 'ok' | 'unsigned' | 'invalid' {
    const secret = this.config.get<string>('SERDIPAY_WEBHOOK_SECRET')?.trim();
    const provided = this.serdiPaySignatureHeader(headers);
    if (!provided) return 'unsigned';
    if (!secret) {
      this.logger.error('SERDIPAY_WEBHOOK_SECRET unset — signed webhook rejected (fail-closed)');
      return 'invalid';
    }
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    try {
      const a = Buffer.from(provided, 'hex');
      const b = Buffer.from(expected, 'hex');
      return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'invalid';
    } catch {
      return 'invalid';
    }
  }

  /** Amount as the aggregator sent it (number or string), before any currency-specific parsing. */
  private extractConfirmedAmountRaw(payload: Record<string, unknown>): unknown {
    const nested =
      payload.payment && typeof payload.payment === 'object'
        ? (payload.payment as Record<string, unknown>)
        : undefined;
    return (
      payload.amount_cdf ??
      payload.amountCdf ??
      payload.amount ??
      nested?.amount_cdf ??
      nested?.amountCdf ??
      nested?.amount
    );
  }

  private extractConfirmedAmountCdf(payload: Record<string, unknown>): number | undefined {
    return parseConfirmedAmountCdf(this.extractConfirmedAmountRaw(payload));
  }

  private webhookRawBody(req: { rawBody?: Buffer | string }, body: unknown): string {
    const raw = req.rawBody;
    if (typeof raw === 'string') return raw;
    if (raw && Buffer.isBuffer(raw) && raw.length) return raw.toString('utf8');
    return JSON.stringify(body ?? {});
  }

  @Post('webhooks/serdipay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Webhook SerdiPay Mobile Money (public)' })
  async serdiPay(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: { rawBody?: Buffer | string; socket?: { remoteAddress?: string } },
  ) {
    if (!this.isHubProcess()) return this.rejectAggregatorOnSenga('SerdiPay');
    const raw = this.webhookRawBody(req, body);
    const sig = this.classifySerdiPaySignature(raw, headers);
    if (sig === 'invalid') {
      this.logger.warn('SerdiPay webhook: signature invalide');
      throw new UnauthorizedException({ success: false, message: 'Signature invalide' });
    }
    if (sig === 'unsigned') {
      const headerNames = Object.keys(headers)
        .filter((k) => k.startsWith('x-') || k === 'authorization')
        .join(',');
      this.logger.warn(
        `SerdiPay webhook unsigned (Public API n’envoie pas de HMAC) — finalize only if PENDING exists. headers=${headerNames || '(none)'}`,
      );
    }
    const payload = asRecord(body);
    const providerRef = extractAggregatorProviderRef(payload);
    const outcome = extractAggregatorOutcome(payload);
    if (!outcome) {
      this.logger.log(`SerdiPay webhook pending (102/unknown) ref=${providerRef ?? '?'}`);
      return { success: true, message: 'Transaction en cours' };
    }
    if (!providerRef) {
      this.logger.warn(`SerdiPay webhook sans référence: ${raw.slice(0, 300)}`);
      return { success: true, message: 'Référence manquante' };
    }
    this.logger.log(`SerdiPay webhook ${outcome} ref=${providerRef}`);
    const failure = pickString(payload, ['message', 'description', 'failureReason']);
    const confirmedAmountCdf = this.extractConfirmedAmountCdf(payload);
    const unsigned = sig === 'unsigned';
    const callerIp = callbackClientIp(headers, req.socket?.remoteAddress);
    if (unsigned) {
      const refusal = this.unsignedShield.refusal(
        callerIp,
        parseAllowedIps(this.config.get<string>('SERDIPAY_CALLBACK_IPS')),
      );
      if (refusal) {
        // ACK 200 so nobody learns which addresses or ids are accepted; nothing is finalized.
        this.logger.warn(`SerdiPay unsigned webhook ignored (${refusal}) ip=${callerIp} ref=${providerRef}`);
        return { success: true, message: 'Transaction en cours' };
      }
    }
    if (this.hub.isEnabled()) {
      const hubResult = await this.hub.finalizeFromAggregator(
        providerRef,
        outcome,
        failure,
        confirmedAmountCdf,
        // Raw amount: the hub reads it in the payment's currency (USD keeps cents).
        { aggregatorRefOnly: unsigned, confirmedAmountRaw: this.extractConfirmedAmountRaw(payload) },
      );
      if (hubResult.found) return { success: true, ...hubResult };
    }
    if (unsigned) {
      const unknownCount = this.unsignedShield.recordUnknown(callerIp);
      if (unknownCount === UNKNOWN_REF_LIMIT) {
        this.logger.error(`SerdiPay unsigned webhooks with unknown ids from ip=${callerIp}: now ignored for 15 min`);
      }
      // Local payments are keyed on ids end users can see — never finalize them unsigned.
      this.logger.warn(`SerdiPay unsigned webhook: no hub row for aggregator ref=${providerRef} — ACK 200`);
      return { success: true, message: 'Référence inconnue (ack)' };
    }
    const result = await this.payments.completeMobileMoneyFromWebhook(
      providerRef,
      outcome,
      failure,
      [],
      confirmedAmountCdf,
      this.extractConfirmedAmountRaw(payload),
    );
    if (!result.success) {
      this.logger.warn(`SerdiPay webhook unknown ref=${providerRef} — ACK 200 (no retry storm)`);
      return { success: true, message: result.message ?? 'Référence inconnue (ack)' };
    }
    return result;
  }

  @Post('africastalking/callback')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Callback Africa\'s Talking Mobile Money (public)' })
  async africasTalking(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined> = {},
  ) {
    if (!this.isHubProcess()) return this.rejectAggregatorOnSenga("Africa's Talking");
    const secret = this.config.get<string>('AFRICAS_TALKING_WEBHOOK_SECRET')?.trim();
    if (!secret) {
      this.logger.error('AFRICAS_TALKING_WEBHOOK_SECRET unset — callback rejected (fail-closed)');
      throw new UnauthorizedException({ success: false, message: 'AFRICAS_TALKING_WEBHOOK_SECRET requis' });
    }
    const provided =
      (typeof headers['x-at-signature'] === 'string' && headers['x-at-signature']) ||
      (typeof headers['x-api-key'] === 'string' && headers['x-api-key']) ||
      (typeof headers['authorization'] === 'string' && headers['authorization'].replace(/^Bearer\s+/i, '')) ||
      '';
    const a = Buffer.from(provided);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      this.logger.warn("Africa's Talking callback: secret invalide");
      throw new UnauthorizedException({ success: false, message: 'Signature invalide' });
    }
    const payload = asRecord(body);
    const providerRef = extractAggregatorProviderRef(payload);
    const outcome = extractAggregatorOutcome(payload);
    if (!providerRef) {
      this.logger.warn(`AT callback sans référence: ${JSON.stringify(body).slice(0, 300)}`);
      return { success: false, message: 'Référence manquante' };
    }
    if (!outcome) {
      this.logger.warn(`AT callback ignored (ambiguous status) ref=${providerRef}`);
      return { success: false, pending: true, message: 'Statut AT ambigu — pas de mouvement wallet' };
    }
    this.logger.log(`Africa's Talking callback ${outcome} ref=${providerRef}`);
    return this.payments.completeMobileMoneyFromWebhook(
      providerRef,
      outcome,
      pickString(payload, ['description', 'message', 'failureReason']),
    );
  }

  /**
   * CinetPay notify_url — GET ping (availability) + POST form-urlencoded.
   * Public hub path: https://pay.afri-soft.com/webhooks/cinetpay
   * (Caddy rewrites → /api/payments/webhooks/cinetpay)
   */
  @Get('webhooks/cinetpay')
  @ApiOperation({ summary: 'Ping CinetPay notify_url (GET)' })
  cinetPayPing() {
    if (!this.isHubProcess()) return this.rejectAggregatorOnSenga('CinetPay');
    return { success: true, message: 'ok' };
  }

  @Post('webhooks/cinetpay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Webhook CinetPay Mobile Money (public)' })
  async cinetPay(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    if (!this.isHubProcess()) return this.rejectAggregatorOnSenga('CinetPay');
    const payload = asRecord(body);
    const transId =
      pickString(payload, ['cpm_trans_id', 'transaction_id', 'transactionId']) ?? '';
    if (!transId) {
      this.logger.warn(`CinetPay webhook sans cpm_trans_id: ${JSON.stringify(body).slice(0, 300)}`);
      return { success: false, message: 'Référence manquante' };
    }

    const secret = this.config.get<string>('CINETPAY_SECRET_KEY')?.trim();
    const xTokenHeader = headers['x-token'];
    const xToken = typeof xTokenHeader === 'string' ? xTokenHeader : Array.isArray(xTokenHeader) ? xTokenHeader[0] : '';
    if (secret) {
      if (!xToken || !cinetPayVerifyXToken(secret, payload, xToken)) {
        this.logger.warn(`CinetPay webhook: x-token HMAC invalide trans=${transId}`);
        return { success: false, message: 'Signature invalide' };
      }
    } else {
      this.logger.warn('CINETPAY_SECRET_KEY unset — webhook accepted; status verified via check API');
    }

    const get = (key: string) => this.config.get<string>(key);
    if (!isCinetPayConfigured(get)) {
      this.logger.warn('CinetPay webhook reçu mais CINETPAY_API_KEY / SITE_ID absents');
      return { success: false, message: 'CinetPay non configuré' };
    }

    // Always re-check (CinetPay security guidance — do not trust notify body status alone)
    const checked = await cinetPayCheckTransaction(get, transId);
    if (checked.status === 'PENDING' || checked.status === 'UNKNOWN') {
      this.logger.log(`CinetPay webhook pending/unknown trans=${transId} status=${checked.status}`);
      return { success: true, message: 'Transaction en cours' };
    }

    const outcome = checked.status === 'ACCEPTED' ? 'COMPLETED' : 'FAILED';
    const providerRef = transId.startsWith('cp_') ? transId : `cp_${transId}`;
    const confirmedAmountCdf =
      checked.amount != null && Number.isFinite(checked.amount) && checked.amount > 0
        ? Math.round(checked.amount)
        : this.extractConfirmedAmountCdf(payload);
    this.logger.log(`CinetPay webhook ${outcome} ref=${providerRef}`);
    if (this.hub.isEnabled()) {
      const hubResult = await this.hub.finalizeFromAggregator(
        providerRef,
        outcome,
        checked.message ?? pickString(payload, ['cpm_error_message', 'message']),
        confirmedAmountCdf,
      );
      if (hubResult.found) return { success: true, ...hubResult };
    }
    return this.payments.completeMobileMoneyFromWebhook(
      providerRef,
      outcome,
      checked.message ?? pickString(payload, ['cpm_error_message', 'message']),
      [],
      confirmedAmountCdf,
    );
  }

  /**
   * Hub AfriSoft → SENGA (Render). SerdiPay never POSTs here.
   * Public: POST /api/payments/webhooks/afrisoft-hub
   */
  @Post('webhooks/afrisoft-hub')
  @ApiOperation({ summary: 'Webhook sortant hub AfriSoft (crédit wallet SENGA)' })
  async afrisoftHub(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: { rawBody?: string; originalUrl?: string; url?: string },
  ) {
    return this.handleAfriSoftHubWebhook(body, headers, req);
  }

  @Post('webhooks/afrisoft-pay')
  @ApiOperation({ summary: 'Alias webhook hub AfriSoft' })
  async afrisoftPayAlias(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: { rawBody?: string; originalUrl?: string; url?: string },
  ) {
    return this.handleAfriSoftHubWebhook(body, headers, req);
  }

  private handleAfriSoftHubWebhook(
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
    req: { rawBody?: string; originalUrl?: string; url?: string },
  ) {
    const get = (key: string) => this.config.get<string>(key);
    const secret = afrisoftHubWebhookSecret(get);
    const timestamp = typeof headers['x-afrisoft-timestamp'] === 'string' ? headers['x-afrisoft-timestamp'] : '';
    const signature = typeof headers['x-afrisoft-signature'] === 'string' ? headers['x-afrisoft-signature'] : '';
    const raw = req.rawBody ?? JSON.stringify(body ?? {});
    const path = (req.originalUrl ?? req.url ?? '/api/payments/webhooks/afrisoft-hub').split('?')[0];
    if (!secret || !afrisoftPayHubVerifySignature({ secret, timestamp, method: 'POST', path, rawBody: raw, signature })) {
      this.logger.warn('AfriSoft hub webhook: signature invalide');
      return { success: false, message: 'Signature invalide' };
    }
    const payload = asRecord(body);
    const statusRaw = pickString(payload, ['status'])?.toUpperCase();
    const eventRaw = pickString(payload, ['event'])?.toLowerCase() ?? '';
    // Fail-closed: never default unknown/missing status to COMPLETED (that minted
    // wallet credits on cancel after SerdiPay « Failed » collects).
    let outcome: 'COMPLETED' | 'FAILED' | null = null;
    if (statusRaw === 'COMPLETED' || statusRaw === 'FAILED') {
      outcome = statusRaw;
    } else if (eventRaw === 'payment.failed' || eventRaw.endsWith('.failed')) {
      outcome = 'FAILED';
    } else if (eventRaw === 'payment.completed' || eventRaw.endsWith('.completed')) {
      outcome = 'COMPLETED';
    }
    if (!outcome) {
      this.logger.warn(
        `AfriSoft hub webhook ignored (ambiguous status=${statusRaw ?? '?'} event=${eventRaw || '?'})`,
      );
      return { success: false, pending: true, message: 'Statut hub ambigu — pas de mouvement wallet' };
    }
    // Require COMPLETED status + completed event when both are present.
    if (
      outcome === 'COMPLETED' &&
      eventRaw &&
      eventRaw !== 'payment.completed' &&
      !eventRaw.endsWith('.completed')
    ) {
      this.logger.warn(`AfriSoft hub webhook rejected COMPLETED with event=${eventRaw}`);
      return { success: false, pending: true, message: 'Événement hub incohérent — pas de crédit wallet' };
    }
    const paymentId = pickString(payload, ['payment_id', 'paymentId']);
    const providerRef = pickString(payload, ['provider_ref', 'providerRef']) ?? paymentId;
    const reference = pickString(payload, ['reference']);
    if (!providerRef && !paymentId && !reference) {
      return { success: false, message: 'Référence manquante' };
    }
    this.logger.log(`AfriSoft hub webhook ${outcome} payment=${paymentId ?? '?'} provider=${providerRef ?? '?'}`);
    const confirmedAmountCdf = this.extractConfirmedAmountCdf(payload);
    return this.payments.completeMobileMoneyFromWebhook(
      providerRef ?? paymentId ?? reference ?? '',
      outcome,
      pickString(payload, ['failure_reason', 'message']),
      [paymentId ?? '', reference ?? ''],
      confirmedAmountCdf,
      this.extractConfirmedAmountRaw(payload),
    );
  }
}
