import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { hubAmount, hubAmountDecision, hubAmountMismatchMessage, hubCurrency, parseHubConfirmedAmount } from './hub-amount';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import {
  afrisoftHubPublicPath,
  afrisoftPayHubOperator,
  afrisoftPayHubSign,
  cinetPayInitiateMobileMoney,
  isCinetPayConfigured,
  isSerdiPayPaymentConfigured,
  serdiPayDisburseMobileMoney,
  serdiPayInitiateMobileMoney,
  serdiPayNormalizePhone,
  rdcMobileMoneyOperatorMismatchFr,
} from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { isPrismaUniqueViolation } from '../prisma/prisma-errors';
import { HubAppsRegistry } from './hub-apps.registry';
import { CreateHubPaymentDto } from './hub-payments.dto';
import {
  expandProviderRefKeys,
} from '../payments/provider-ref.util';

type HubKind = 'COLLECT' | 'PAYOUT';

@Injectable()
export class HubPaymentsService {
  private readonly logger = new Logger(HubPaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly apps: HubAppsRegistry,
  ) {}

  isEnabled(): boolean {
    return this.apps.isEnabled();
  }

  private envGetter = (key: string) => this.config.get<string>(key);

  private newPaymentId(): string {
    return `pay_${randomBytes(12).toString('hex')}`;
  }

  private toView(row: {
    id: string;
    status: string;
    reference: string;
    providerRef: string | null;
    amountCdf: unknown;
    currency?: string;
    completedAt: Date | null;
    failureReason: string | null;
    telecom: string;
    metadata?: unknown;
  }) {
    const meta = row.metadata && typeof row.metadata === 'object' ? (row.metadata as Record<string, unknown>) : {};
    const paymentUrl = typeof meta.paymentUrl === 'string' ? meta.paymentUrl : undefined;
    const ussdCode = typeof meta.ussdCode === 'string' ? meta.ussdCode : undefined;
    return {
      payment_id: row.id,
      status: row.status,
      reference: row.reference,
      provider_ref: row.providerRef ?? undefined,
      amount_cdf: hubAmount(row.amountCdf),
      currency: hubCurrency(row.currency),
      telecom: row.telecom,
      completed_at: row.completedAt?.toISOString() ?? null,
      message: row.failureReason ?? undefined,
      ...(paymentUrl ? { paymentUrl } : {}),
      ...(ussdCode ? { ussdCode } : {}),
    };
  }

  async createCollect(appId: string, dto: CreateHubPaymentDto) {
    return this.create(appId, dto, 'COLLECT');
  }

  async createPayout(appId: string, dto: CreateHubPaymentDto) {
    return this.create(appId, dto, 'PAYOUT');
  }

  private async create(appId: string, dto: CreateHubPaymentDto, kind: HubKind) {
    if (dto.app_id.trim().toLowerCase() !== appId) {
      throw new HttpException({ message: 'app_id mismatch', code: 'HUB_APP_MISMATCH' }, HttpStatus.FORBIDDEN);
    }
    if (!['CDF', 'USD'].includes((dto.currency || 'CDF').toUpperCase())) {
      throw new HttpException({ message: 'currency CDF ou USD uniquement', code: 'HUB_CURRENCY' }, HttpStatus.BAD_REQUEST);
    }

    const idem = dto.idempotency_key?.trim();
    if (idem) {
      const existing = await this.prisma.hubPayment.findFirst({
        where: { appId, idempotencyKey: idem },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) return { statusCode: HttpStatus.OK, body: this.toView(existing) };
    }

    const dup = await this.prisma.hubPayment.findUnique({
      where: { appId_reference: { appId, reference: dto.reference } },
    });
    if (dup) return { statusCode: HttpStatus.OK, body: this.toView(dup) };

    const gateway = (this.config.get<string>('MOBILE_MONEY_GATEWAY') ?? 'serdipay').trim().toLowerCase();
    let operator: ReturnType<typeof afrisoftPayHubOperator>;
    try {
      operator = afrisoftPayHubOperator(dto.telecom);
    } catch {
      throw new HttpException(
        { message: `Opérateur inconnu: ${dto.telecom}. Utilisez OM, MP, AM ou AF (AfriMoney).`, code: 'HUB_TELECOM' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const phone = serdiPayNormalizePhone(dto.phone);
    const msisdnMismatch = rdcMobileMoneyOperatorMismatchFr(operator, phone);
    if (msisdnMismatch) {
      throw new HttpException({ message: msisdnMismatch, code: 'HUB_TELECOM_MSISDN' }, HttpStatus.BAD_REQUEST);
    }
    const purpose = dto.purpose?.trim() || (kind === 'PAYOUT' ? 'withdraw' : 'pay');
    const currency: 'CDF' | 'USD' = (dto.currency || '').toUpperCase() === 'USD' ? 'USD' : 'CDF';
    if (currency === 'CDF' && !Number.isInteger(dto.amount_cdf)) {
      throw new HttpException(
        { message: 'En francs (CDF), le montant doit être un nombre entier.', code: 'HUB_AMOUNT' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (currency === 'CDF' && dto.amount_cdf < 500) {
      throw new HttpException({ message: 'Montant minimum : 500 FC.', code: 'HUB_AMOUNT' }, HttpStatus.BAD_REQUEST);
    }
    // The DTO allows at most 2 decimals; USD keeps cents, CDF is whole francs (checked above).
    const amount = currency === 'USD' ? hubAmount(dto.amount_cdf) : dto.amount_cdf;

    // Reserve the unique (appId, reference) row BEFORE the aggregator call so a
    // concurrent retry cannot open a second C2B / B2C for the same invoice.
    const id = this.newPaymentId();
    let reserved: { id: string };
    try {
      reserved = await this.prisma.hubPayment.create({
        data: {
          id,
          appId,
          kind,
          reference: dto.reference,
          purpose,
          amountCdf: amount,
          currency,
          phone,
          telecom: dto.telecom,
          status: 'PENDING',
          providerRef: id,
          idempotencyKey: idem || null,
          metadata: (dto.metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
    } catch (e) {
      if (!isPrismaUniqueViolation(e)) throw e;
      const existing =
        (idem
          ? await this.prisma.hubPayment.findFirst({
              where: { appId, idempotencyKey: idem },
              orderBy: { createdAt: 'desc' },
            })
          : null) ??
        (await this.prisma.hubPayment.findUnique({
          where: { appId_reference: { appId, reference: dto.reference } },
        }));
      if (existing) return { statusCode: HttpStatus.OK, body: this.toView(existing) };
      throw e;
    }

    let mm: {
      success: boolean;
      providerRef?: string;
      paymentUrl?: string;
      ussdCode?: string;
      message?: string;
    };

    try {
      if (gateway === 'cinetpay') {
        if (!isCinetPayConfigured(this.envGetter)) {
          throw new HttpException(
            { message: 'CinetPay non configuré sur le hub.', code: 'HUB_GATEWAY' },
            HttpStatus.SERVICE_UNAVAILABLE,
          );
        }
        if (currency === 'USD') {
          throw new HttpException(
            { message: 'Paiements en USD non supportés avec CinetPay sur le hub.', code: 'HUB_CURRENCY' },
            HttpStatus.BAD_REQUEST,
          );
        }
        if (kind === 'PAYOUT') {
          throw new HttpException(
            { message: 'Retraits CinetPay non supportés sur le hub.', code: 'HUB_PAYOUT_UNSUPPORTED' },
            HttpStatus.BAD_REQUEST,
          );
        }
        mm = await cinetPayInitiateMobileMoney(this.envGetter, {
          operator,
          amountCdf: amount,
          phone,
          reference: dto.reference,
        });
      } else {
        if (!isSerdiPayPaymentConfigured(this.envGetter)) {
          throw new HttpException(
            { message: 'SerdiPay non configuré sur le hub VPS.', code: 'HUB_GATEWAY' },
            HttpStatus.SERVICE_UNAVAILABLE,
          );
        }
        mm =
          kind === 'PAYOUT'
            ? await serdiPayDisburseMobileMoney(this.envGetter, {
                operator,
                amountCdf: amount,
                phone,
                reference: dto.reference,
                currency,
              })
            : await serdiPayInitiateMobileMoney(this.envGetter, {
                operator,
                amountCdf: amount,
                phone,
                reference: dto.reference,
                currency,
              });
      }
    } catch (e) {
      const raw =
        e instanceof HttpException
          ? typeof e.getResponse() === 'string'
            ? e.getResponse()
            : (e.getResponse() as { message?: string })?.message ?? e.message
          : (e as Error).message;
      await this.markReservedFailed(reserved.id, typeof raw === 'string' ? raw : undefined);
      throw e;
    }

    if (!mm.success) {
      const reason =
        mm.message?.trim() ||
        (kind === 'PAYOUT'
          ? 'Retrait Mobile Money échoué.'
          : 'Recharge / encaissement Mobile Money échoué.');
      this.logger.warn(`Hub ${kind} provider failed app=${appId} ref=${dto.reference}: ${reason}`);
      await this.markReservedFailed(reserved.id, reason);
      throw new HttpException(
        { message: reason, code: 'HUB_PROVIDER_FAILED' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const metadata = {
      ...(dto.metadata ?? {}),
      ...(mm.paymentUrl ? { paymentUrl: mm.paymentUrl } : {}),
      ...(mm.ussdCode ? { ussdCode: mm.ussdCode } : {}),
    };
    const row = await this.prisma.hubPayment.update({
      where: { id: reserved.id },
      data: {
        providerRef: mm.providerRef ?? reserved.id,
        metadata,
      },
    });
    this.logger.log(
      `Hub ${kind} ${row.id} app=${appId} ref=${dto.reference} provider=${row.providerRef} ` +
        `ussd=${mm.ussdCode ? 'yes' : 'no'} url=${mm.paymentUrl ? 'yes' : 'no'}`,
    );
    return {
      statusCode: HttpStatus.CREATED,
      body: {
        ...this.toView(row),
        message: mm.message ?? 'Confirmez le paiement sur votre téléphone Mobile Money.',
      },
    };
  }

  private async markReservedFailed(id: string, reason?: string) {
    try {
      await this.prisma.hubPayment.update({
        where: { id },
        data: {
          status: 'FAILED',
          failureReason: reason?.slice(0, 500) || 'Échec initiateur Mobile Money',
          completedAt: new Date(),
        },
      });
    } catch (e) {
      this.logger.warn(`markReservedFailed ${id}: ${(e as Error).message}`);
    }
  }

  async getById(appId: string, paymentId: string) {
    const row = await this.prisma.hubPayment.findUnique({ where: { id: paymentId } });
    if (!row || row.appId !== appId) {
      throw new HttpException({ message: 'Paiement introuvable', code: 'HUB_NOT_FOUND' }, HttpStatus.NOT_FOUND);
    }
    return this.toView(row);
  }

  async getByReference(appId: string, reference: string) {
    const row = await this.prisma.hubPayment.findUnique({
      where: { appId_reference: { appId, reference } },
    });
    if (!row) {
      throw new HttpException({ message: 'Paiement introuvable', code: 'HUB_NOT_FOUND' }, HttpStatus.NOT_FOUND);
    }
    return this.toView(row);
  }

  async finalizeFromAggregator(
    providerRef: string,
    outcome: 'COMPLETED' | 'FAILED',
    message?: string,
    confirmedAmountCdf?: number,
    options?: { aggregatorRefOnly?: boolean; confirmedAmountRaw?: unknown },
  ): Promise<{ found: boolean; notified?: boolean; payment_id?: string; status?: string }> {
    const ref = providerRef.trim();
    if (!ref) return { found: false };

    const keys = expandProviderRefKeys(ref);
    // Unsigned callbacks: match only the aggregator transaction id (known to the hub and
    // the aggregator). Hub ids / merchant references are returned to end-user apps, so a
    // forged unsigned « success » keyed on them would mint wallet credit.
    const where = options?.aggregatorRefOnly
      ? { providerRef: { in: keys } }
      : { OR: [{ providerRef: { in: keys } }, { id: { in: keys } }, { reference: { in: keys } }] };
    const row =
      (await this.prisma.hubPayment.findFirst({
        where,
        orderBy: { updatedAt: 'desc' },
      })) ?? null;
    if (!row) return { found: false };
    // providerRef falls back to the hub id when the aggregator returned none.
    if (options?.aggregatorRefOnly && row.providerRef === row.id) return { found: false };
    // Unsigned « success » only in the hours after we started the payment (security audit):
    // a leaked aggregator id cannot be replayed later.
    if (options?.aggregatorRefOnly && outcome === 'COMPLETED' && unsignedCallbackTooLate(row.createdAt)) {
      this.logger.warn(`Unsigned aggregator success ignored (too late) payment=${row.id}`);
      return { found: true, payment_id: row.id, status: row.status };
    }

    if (row.status === 'COMPLETED' || row.status === 'FAILED') {
      if (!row.notifiedAt) {
        const notified = await this.notifyApp(row.id);
        return { found: true, notified, payment_id: row.id, status: row.status };
      }
      return { found: true, notified: true, payment_id: row.id, status: row.status };
    }

    let finalOutcome = outcome;
    let failureReason =
      outcome === 'FAILED' ? message ?? 'Paiement Mobile Money refusé' : null;

    // Fail-closed underpay / large overpay. Small C2B operator/merchant fee above the
    // intention (e.g. 2366 vs 2300) still completes — credit the intended amount.
    if (outcome === 'COMPLETED') {
      const currency = hubCurrency(row.currency);
      const expected = hubAmount(row.amountCdf);
      // The shared parser reads small numbers as thousands of francs ("2.3" → 2 300 FC):
      // dollars must be read from the raw value. Without it, a USD amount is unknown.
      const confirmed =
        options && 'confirmedAmountRaw' in options
          ? parseHubConfirmedAmount(options.confirmedAmountRaw, currency)
          : currency === 'CDF'
            ? confirmedAmountCdf
            : undefined;
      const decision = hubAmountDecision(expected, confirmed, currency);
      if (decision === 'under' || decision === 'over') {
        const paid = confirmed as number;
        this.logger.error(
          `Hub amount mismatch payment=${row.id} ref=${row.reference} expected=${expected} ${currency} paid=${paid} purpose=${row.purpose} decision=${decision}`,
        );
        finalOutcome = 'FAILED';
        failureReason = hubAmountMismatchMessage(expected, paid, decision, currency);
      }
    }

    const claimed = await this.prisma.hubPayment.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: {
        status: finalOutcome,
        failureReason,
        completedAt: finalOutcome === 'COMPLETED' ? new Date() : row.completedAt,
      },
    });
    if (claimed.count !== 1) {
      const current = await this.prisma.hubPayment.findUnique({ where: { id: row.id } });
      return { found: true, notified: Boolean(current?.notifiedAt), payment_id: row.id, status: current?.status };
    }
    const notified = await this.notifyApp(row.id);
    return { found: true, notified, payment_id: row.id, status: finalOutcome };
  }

  async notifyApp(paymentId: string): Promise<boolean> {
    const row = await this.prisma.hubPayment.findUnique({ where: { id: paymentId } });
    if (!row) return false;
    const app = this.apps.get(row.appId);
    if (!app?.webhookUrl) {
      this.logger.warn(`Hub notify skipped: webhook_url empty for app=${row.appId}`);
      return false;
    }
    const event = row.status === 'FAILED' ? 'payment.failed' : 'payment.completed';
    const payload = {
      event,
      payment_id: row.id,
      app_id: row.appId,
      status: row.status,
      reference: row.reference,
      provider_ref: row.providerRef,
      amount_cdf: hubAmount(row.amountCdf),
      currency: hubCurrency(row.currency),
      phone: row.phone,
      telecom: row.telecom,
      purpose: row.purpose,
      metadata: row.metadata ?? {},
      occurred_at: (row.completedAt ?? new Date()).toISOString(),
      ...(row.failureReason ? { failure_reason: row.failureReason } : {}),
    };
    const rawBody = JSON.stringify(payload);
    let url: URL;
    try {
      url = new URL(app.webhookUrl);
    } catch {
      this.logger.warn(`Hub notify invalid webhook_url for app=${row.appId}`);
      return false;
    }
    const path = afrisoftHubPublicPath(url.pathname);
    const secret = app.webhookSecret || app.apiKey;
    if (!app.webhookSecret) {
      this.logger.warn(`Hub notify: webhook_secret empty for app=${row.appId} — signing with api_key`);
    }

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const ts = Math.floor(Date.now() / 1000).toString();
      const signature = afrisoftPayHubSign({
        apiKey: secret,
        timestamp: ts,
        method: 'POST',
        path,
        rawBody,
      });
      try {
        const res = await fetch(app.webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-AfriSoft-App-Id': row.appId,
            'X-AfriSoft-Event': event,
            'X-AfriSoft-Timestamp': ts,
            'X-AfriSoft-Signature': signature,
          },
          body: rawBody,
        });
        if (res.ok) {
          await this.prisma.hubPayment.update({
            where: { id: row.id },
            data: { notifiedAt: new Date() },
          });
          this.logger.log(`Hub notify ${event} ${row.id} → ${row.appId} HTTP ${res.status}`);
          return true;
        }
        this.logger.warn(`Hub notify ${row.id} attempt ${attempt} HTTP ${res.status}`);
      } catch (e) {
        this.logger.warn(`Hub notify ${row.id} attempt ${attempt} failed: ${(e as Error).message}`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
    return false;
  }
}

/** Unsigned aggregator success accepted only within 6 hours of the payment (pure, tested). */
export function unsignedCallbackTooLate(createdAt: Date, now = new Date()): boolean {
  return now.getTime() - createdAt.getTime() > 6 * 3600 * 1000;
}
