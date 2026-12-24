import { GrowthService } from './growth.service';
import { CorporateService } from '../corporate/corporate.service';
import { planDriverPayout } from '../payouts/payout-plan';
import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CashDebtCategory, PaymentMethod, PaymentStatus } from '@prisma/client';
import {
  MOVA_EVENTS,
  MovaErrorCode,
  MovaHttpException,
  CashDisputedPayload,
  PaymentCompletedPayload,
  RideCashPendingPayload,
  INTERNAL_API_KEY,
  afrisoftPayHubGetPayment,
  fromMobileRideStatus,
  isAfrisoftPayHubClientConfigured,
  normalizePhoneRdc,
  rdcMobileMoneyOperatorMismatchFr,
  serviceUrl,
  validatePhoneRdc,
} from '@mova/shared';
import { RedisService } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { pendingCashLookup } from './pending-cash-lookup-cache';
import { WalletService } from '../wallet/wallet.service';
import { DriverPayoutService } from '../payouts/driver-payout.service';
import { FoodDeliveryPayoutService } from '../payouts/food-delivery-payout.service';
import { RentalPayoutService } from '../payouts/rental-payout.service';
import { DriverDebtLedgerService } from '../ledger/driver-debt-ledger.service';
import { HubPaymentsService } from '../hub/hub-payments.service';
import { AirtelMoneyProvider, MockPaymentProvider, MpesaProvider, OrangeMoneyProvider, isAsyncMobileMoneyRef } from './payment-providers';
import { PaymentProvider } from './payment-provider.interface';
import { hubAmountDecision, hubAmountMismatchMessage, parseHubConfirmedAmount } from '../hub/hub-amount';
import { CDF_MONEY_FIELDS, quoteUsdPayment, usdMoneyFields, wantsUsd, type MoneyChoice, type UsdCharge } from './pay-in-usd';
import {
  expandProviderRefKeys,
  mobileMoneyAmountDecision,
  mobileMoneyAmountMismatchMessage,
  isMobileMoneyAmountMismatchReason,
} from './provider-ref.util';

const MOBILE_MONEY_METHODS = new Set<PaymentMethod>([
  PaymentMethod.ORANGE_MONEY,
  PaymentMethod.MPESA,
  PaymentMethod.AIRTEL_MONEY,
]);

const PAY_LOCK_PREFIX = 'pay:intent:';
const PAY_LOCK_TTL_SEC = 60;

/** Défauts si platform-config indisponible. */
const CASH_AUTO_CONFIRM_HOURS_DEFAULT = 24;
const CASH_AUTO_CONFIRM_MAX_CDF_DEFAULT = 150_000;

/**
 * Only forward hosted checkout URLs (CinetPay). SerdiPay/AfriMomo already push
 * STK — returning their payment_url makes old clients open it and re-trigger
 * the PIN dialog (Cancel loop).
 */
function clientSafePaymentUrl(url?: string | null): string | undefined {
  const raw = url?.trim() ?? '';
  if (!raw) return undefined;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (host.includes('cinetpay')) return raw;
  } catch {
    /* ignore */
  }
  return undefined;
}

/** Result of a late Mobile Money success (same shape as the other webhook outcomes). */
type LateMobileMoneyResult = {
  success: boolean;
  kind: 'RIDE' | 'SERVICE';
  status: PaymentStatus;
  alreadyFinal?: boolean;
  lateSuccess?: boolean;
  rideId?: string;
  referenceType?: string;
  referenceId?: string;
  message?: string;
};

/** Services payés d'avance par le client (pas d'espèces, remboursement wallet possible). */
export const PREPAID_ONLY_SERVICE_TYPES: ReadonlySet<string> = new Set(['ELECTRICITY']);

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private providers: Map<PaymentMethod, PaymentProvider>;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private walletService: WalletService,
    private driverPayouts: DriverPayoutService,
    private foodPayouts: FoodDeliveryPayoutService,
    private rentalPayouts: RentalPayoutService,
    private debtLedger: DriverDebtLedgerService,
    private redis: RedisService,
    mock: MockPaymentProvider,
    orange: OrangeMoneyProvider,
    mpesa: MpesaProvider,
    airtel: AirtelMoneyProvider,
    @Optional() private readonly hubPayments?: HubPaymentsService,
    @Optional() private readonly corporate?: CorporateService,
    @Optional() private readonly growth?: GrowthService,
  ) {
    this.providers = new Map<PaymentMethod, PaymentProvider>([
      [PaymentMethod.ORANGE_MONEY, orange],
      [PaymentMethod.MPESA, mpesa],
      [PaymentMethod.AIRTEL_MONEY, airtel],
    ]);
    if (config.get('MOCK_PAYMENTS') === 'true') this.providers.set(PaymentMethod.WALLET, mock);
  }

  private getProvider(method: PaymentMethod): PaymentProvider {
    const prodLike =
      this.config.get('NODE_ENV') === 'production' ||
      /afri-soft\.com|onrender\.com|serdipay\.com/i.test(
        [
          this.config.get<string>('RENDER_EXTERNAL_URL'),
          this.config.get<string>('RENDER_EXTERNAL_HOSTNAME'),
          this.config.get<string>('AFRISOFT_PAY_HUB_URL'),
          this.config.get<string>('PAY_HUB_URL'),
        ]
          .filter(Boolean)
          .join(' '),
      );
    if (prodLike && this.config.get('MOCK_PAYMENTS') === 'true') {
      throw new MovaHttpException(MovaErrorCode.INTERNAL_ERROR, undefined, 'MOCK_PAYMENTS interdit en production.');
    }
    if (method === PaymentMethod.WALLET) return this.providers.get(PaymentMethod.WALLET) ?? new MockPaymentProvider(this.config);
    const provider = this.providers.get(method);
    if (!provider) throw new MovaHttpException(MovaErrorCode.PAYMENT_INVALID_METHOD);
    if (this.config.get('MOCK_PAYMENTS') === 'true') return new MockPaymentProvider(this.config);
    return provider;
  }

  private resolveRideStatus(ride: { status?: string; internalStatus?: string }): string {
    const raw = ride.internalStatus ?? ride.status ?? '';
    try {
      return fromMobileRideStatus(raw);
    } catch {
      return raw;
    }
  }

  private payLockKey(kind: string, id: string) {
    return `${PAY_LOCK_PREFIX}${kind}:${id}`;
  }

  /** Prevents two concurrent C2B / wallet debits for the same ride or service. */
  private async acquirePayLock(kind: string, id: string) {
    const client = this.redis?.client;
    if (!client) return;
    try {
      const ok = await client.set(this.payLockKey(kind, id), '1', 'EX', PAY_LOCK_TTL_SEC, 'NX');
      if (!ok) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.TOO_MANY_REQUESTS,
          'Paiement déjà en cours — confirmez sur votre téléphone ou patientez une minute.',
        );
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Paiement temporairement indisponible. Réessayez.',
      );
    }
  }

  private async releasePayLock(kind: string, id: string) {
    const client = this.redis?.client;
    if (!client) return;
    try {
      await client.del(this.payLockKey(kind, id));
    } catch (e) {
      this.logger.warn(`releasePayLock ${kind}/${id} failed: ${(e as Error).message}`);
    }
  }

  private resolvePaymentPhone(method: PaymentMethod, phone?: string): string {
    if (!MOBILE_MONEY_METHODS.has(method)) return phone?.trim() ?? '';
    const normalized = phone?.trim() ? normalizePhoneRdc(phone.trim()) : '';
    if (!normalized) throw new MovaHttpException(MovaErrorCode.PAYMENT_PHONE_REQUIRED);
    if (!validatePhoneRdc(normalized)) throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE);
    const mismatch = rdcMobileMoneyOperatorMismatchFr(method, normalized);
    if (mismatch) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, mismatch);
    }
    return normalized;
  }

  private async fetchRide(rideId: string) {
    try {
      const res = await fetch(serviceUrl('ride', `/internal/rides/${rideId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (res.status === 404) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);
      if (!res.ok) {
        this.logger.warn(`fetchRide ${rideId} failed: HTTP ${res.status}`);
        throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.BAD_GATEWAY);
      }
      return res.json();
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      this.logger.error(`fetchRide ${rideId} unreachable`, e);
      throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.BAD_GATEWAY);
    }
  }

  private async publishPaymentCompleted(payload: PaymentCompletedPayload) {
    // Loyalty points for the ride paid (Automatisations → Points de fidélité), once per ride.
    void this.growth?.awardLoyalty(payload.userId, payload.amountCdf, `RIDE:${payload.rideId}`);
    try {
      await this.redis.publish(MOVA_EVENTS.PAYMENT_COMPLETED, payload);
    } catch (e) {
      this.logger.warn(`Redis publish PAYMENT_COMPLETED failed for ride ${payload.rideId}`, e);
    }
  }

  private async publishRideCashPending(payload: RideCashPendingPayload) {
    try {
      this.logger.log(`Publishing RIDE_CASH_PENDING for ride ${payload.rideId} (driver ${payload.driverId ?? 'n/a'})`);
      await this.redis.publish(MOVA_EVENTS.RIDE_CASH_PENDING, payload);
    } catch (e) {
      this.logger.warn(`Redis publish RIDE_CASH_PENDING failed for ride ${payload.rideId}`, e);
    }
  }

  private async publishServiceCashPending(payload: {
    referenceType: string;
    referenceId: string;
    driverId?: string;
    userId?: string;
    amountCdf: number;
    rideId?: string;
  }) {
    try {
      this.logger.log(
        `Publishing SERVICE_CASH_PENDING for ${payload.referenceType}/${payload.referenceId} (driver ${payload.driverId ?? 'n/a'})`,
      );
      await this.redis.publish(MOVA_EVENTS.SERVICE_CASH_PENDING, payload);
    } catch (e) {
      this.logger.warn(
        `Redis publish SERVICE_CASH_PENDING failed for ${payload.referenceType}/${payload.referenceId}`,
        e,
      );
    }
  }

  /** Ouvre un litige admin distinct (CASH_NOT_RECEIVED), pas un SOS. */
  private async openCashNotReceivedIncident(input: {
    userId: string;
    amountCdf: number;
    rideId?: string;
    referenceType: string;
    referenceId: string;
    counterpartyUserId?: string;
  }) {
    try {
      const res = await fetch(serviceUrl('driver', '/internal/incidents'), {
        method: 'POST',
        headers: {
          'x-internal-api-key': INTERNAL_API_KEY,
          'content-type': 'application/json',
        },
        // The driver / courier REPORTS the dispute (they are told when it is handled);
        // the customer is the other party (never told « votre signalement… »).
        body: JSON.stringify({
          userId: input.counterpartyUserId ?? input.userId,
          type: 'CASH_NOT_RECEIVED',
          description:
            `Espèces non reçues — ${input.amountCdf} FC, déclaré par le chauffeur/livreur. ` +
            `Ce n’est pas une alerte SOS.`,
          rideId: input.rideId,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          counterpartyUserId: input.counterpartyUserId ? input.userId : undefined,
        }),
      });
      if (!res.ok) {
        this.logger.warn(`cash dispute incident HTTP ${res.status}`);
      }
    } catch (e) {
      this.logger.warn(`cash dispute incident failed`, e);
    }
  }

  private async publishCashDisputed(payload: CashDisputedPayload) {
    try {
      this.logger.warn(
        `Publishing CASH_DISPUTED for user=${payload.userId} amount=${payload.amountCdf}`,
      );
      await this.redis.publish(MOVA_EVENTS.CASH_DISPUTED, payload);
    } catch (e) {
      this.logger.warn(`Redis publish CASH_DISPUTED failed`, e);
    }
  }

  /** Lit les paramètres admin (Règles plateforme → Paiements espèces). */
  private async resolveCashAutoConfirmPolicy(): Promise<{
    enabled: boolean;
    hours: number;
    maxCdf: number;
  }> {
    try {
      const res = await fetch(serviceUrl('ride', '/internal/platform-config'), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) {
        return {
          enabled: true,
          hours: CASH_AUTO_CONFIRM_HOURS_DEFAULT,
          maxCdf: CASH_AUTO_CONFIRM_MAX_CDF_DEFAULT,
        };
      }
      const data = (await res.json()) as {
        config?: {
          cashPayment?: {
            autoConfirmEnabled?: boolean;
            autoConfirmHours?: number;
            autoConfirmMaxCdf?: number;
          };
        };
      };
      const c = data.config?.cashPayment;
      const hours = Math.max(1, Math.min(168, Math.floor(Number(c?.autoConfirmHours) || CASH_AUTO_CONFIRM_HOURS_DEFAULT)));
      const maxCdf = Math.max(
        0,
        Math.floor(Number(c?.autoConfirmMaxCdf) || CASH_AUTO_CONFIRM_MAX_CDF_DEFAULT),
      );
      return {
        enabled: c?.autoConfirmEnabled !== false,
        hours,
        maxCdf,
      };
    } catch {
      return {
        enabled: true,
        hours: CASH_AUTO_CONFIRM_HOURS_DEFAULT,
        maxCdf: CASH_AUTO_CONFIRM_MAX_CDF_DEFAULT,
      };
    }
  }

  /**
   * Répartition chauffeur / SENGA.
   * - Net chauffeur = calculé sur tarif plein (promo plateforme absorbée côté SENGA).
   * - Commission = montant réellement encaissé du client − net chauffeur
   *   (pas gross − net : sinon le cash promo ferait payer la remise au chauffeur).
   * - Espèces : cash en main = encaissé ; dette = max(0, encaissé − net) ;
   *   si promo > commission, top-up wallet du manque (SENGA finance).
   */
  private async settleDriverPayout(
    referenceType: string,
    referenceId: string,
    driverId: string,
    driverNetCdf: number,
    grossCdf: number,
    paymentMethod: PaymentMethod,
    passengerPaidCdf?: number | null,
    customerRefund?: { userId: string; amountCdf: number },
  ) {
    const paid =
      passengerPaidCdf != null && Number.isFinite(passengerPaidCdf)
        ? Math.max(0, Math.round(passengerPaidCdf))
        : Math.max(0, Math.round(grossCdf ?? driverNetCdf));
    const cash = paymentMethod === PaymentMethod.CASH;
    // Who gets what: see payouts/payout-plan.ts (checked by the balance tests).
    const plan = planDriverPayout({
      driverNetCdf,
      paidCdf: paid,
      refundCdf: customerRefund?.amountCdf,
      cash,
    });
    const type = referenceType.toUpperCase();

    // Errand budget paid upfront but not spent belongs to the customer, not to SENGA.
    if (plan.customerRefundCredit > 0 && customerRefund) {
      await this.walletService.credit(
        customerRefund.userId,
        plan.customerRefundCredit,
        `Budget non dépensé rendu — ${referenceType} ${referenceId.slice(0, 8)}`,
        `BUDGET_REFUND:${type}:${referenceId}`,
      );
    }
    if (plan.driverWalletCredit > 0) {
      await this.driverPayouts.creditPayout(driverId, {
        referenceType: type,
        referenceId,
        driverNetCdf: plan.driverWalletCredit,
      });
    }
    if (plan.driverPromoTopUp > 0) {
      // Promo > marge commission : le cash reçu ne couvre pas le net — SENGA complète.
      // Réf. PROMO_TOPUP (pas *_PAYOUT) pour éviter le clawback sync espèces.
      await this.driverPayouts.creditCashPromoTopUp(driverId, {
        referenceType: type,
        referenceId,
        amountCdf: plan.driverPromoTopUp,
      });
      // Si dettes ouvertes : le top-up réduit la dette (FIFO, partiel OK).
      try {
        await this.debtLedger.settleAvailableFromWallet(driverId);
      } catch (e) {
        this.logger.warn(
          `settleAvailableFromWallet after promo top-up failed for ${driverId}`,
          e,
        );
      }
    }
    // SENGA-funded promo larger than its commission: the extra paid to the driver is a cost.
    if (plan.promoCost > 0) {
      await this.walletService.recordPlatformPromoCost(
        plan.promoCost,
        `Promo financée par SENGA — ${referenceType} ${referenceId.slice(0, 8)}`,
        `PROMO_COST:${type}:${referenceId}`,
      );
    }
    if (plan.driverDebt > 0) {
      // Espèces : dette seulement — la trésorerie est créditée au règlement guichet.
      await this.debtLedger.recordDebt({
        driverUserId: driverId,
        referenceType,
        referenceId,
        category: CashDebtCategory.PLATFORM_FEE,
        amountCdf: plan.driverDebt,
        description: `Commission espèces à reverser — ${referenceType} ${referenceId.slice(0, 8)}`,
      });
    }
    if (plan.platformFeeCredit > 0) {
      await this.walletService.creditPlatformFee(
        plan.platformFeeCredit,
        `Commission SENGA ${referenceType} ${referenceId}`,
        `PLATFORM_FEE:${referenceType}:${referenceId}`,
      );
    }
  }

  private async creditDriverAfterRidePayment(rideId: string) {
    const payout = await this.driverPayouts.fetchRidePayout(rideId);
    if (!payout?.driverId || payout.driverNetCdf <= 0) return;
    const payment = await this.prisma.payment.findUnique({ where: { rideId } });
    const method = payment?.method ?? PaymentMethod.WALLET;
    await this.settleDriverPayout(
      'RIDE',
      rideId,
      payout.driverId,
      payout.driverNetCdf,
      payout.grossCdf ?? payout.driverNetCdf,
      method,
      payment?.amountCdf,
    );
  }

  private async creditDriverAfterServicePayment(
    referenceType: string,
    referenceId: string,
    opts?: { releaseEscrow?: boolean },
  ) {
    const type = referenceType.toUpperCase();
    try {
      const gate = await this.prisma.servicePayment.findUnique({
        where: { referenceType_referenceId: { referenceType: type, referenceId } },
      });
      if (gate?.fundsFrozen) {
        this.logger.warn(`skip payout ${type}/${referenceId} — funds frozen`);
        return;
      }
      if (gate?.escrowHeld && !gate.payoutReleased && !opts?.releaseEscrow) {
        this.logger.log(`skip payout ${type}/${referenceId} — escrow held until receipt PIN`);
        return;
      }
      if (type === 'RENTAL') {
        await this.syncRentalPaidStatus(referenceId);
        const rentalPayment = await this.prisma.servicePayment.findUnique({
          where: { referenceType_referenceId: { referenceType: type, referenceId } },
        });
        const rentalMethod = rentalPayment?.method ?? PaymentMethod.WALLET;
        const rentalResult = await this.rentalPayouts.creditRentalSettlement(referenceId, rentalMethod);
        if (rentalResult.handled) return;
      }
      if (type === 'DELIVERY') {
        const foodPayment = await this.prisma.servicePayment.findUnique({
          where: { referenceType_referenceId: { referenceType: type, referenceId } },
        });
        const foodMethod = foodPayment?.method ?? PaymentMethod.WALLET;
        const foodResult = await this.foodPayouts.creditFoodDeliverySettlement(referenceId, foodMethod);
        if (foodResult.handled) return;
      }
      const res = await fetch(
        serviceUrl('ride', `/internal/services/${type}/${referenceId}/payout`),
        { headers: { 'x-internal-api-key': INTERNAL_API_KEY } },
      );
      if (!res.ok) return;
      const payout = (await res.json()) as {
        driverId?: string;
        driverNetCdf?: number;
        grossCdf?: number;
        customerRefundCdf?: number;
      };
      if (!payout?.driverId || (payout.driverNetCdf ?? 0) <= 0) return;
      const payment = await this.prisma.servicePayment.findUnique({
        where: { referenceType_referenceId: { referenceType: type, referenceId } },
      });
      const method = payment?.method ?? PaymentMethod.WALLET;
      await this.settleDriverPayout(
        type,
        referenceId,
        payout.driverId,
        payout.driverNetCdf ?? 0,
        payout.grossCdf ?? payout.driverNetCdf ?? 0,
        method,
        payment?.amountCdf,
        payment?.userId && (payout.customerRefundCdf ?? 0) > 0
          ? { userId: payment.userId, amountCdf: payout.customerRefundCdf ?? 0 }
          : undefined,
      );
    } catch (e) {
      this.logger.warn(`creditDriverAfterServicePayment ${referenceType}/${referenceId} failed`, e);
    }
  }

  private async syncRentalPaidStatus(referenceId: string) {
    try {
      const res = await fetch(
        serviceUrl('ride', `/internal/rental-inquiries/${referenceId}/mark-paid`),
        { method: 'POST', headers: { 'x-internal-api-key': INTERNAL_API_KEY } },
      );
      if (!res.ok) {
        this.logger.warn(`syncRentalPaidStatus ${referenceId}: HTTP ${res.status}`);
      }
    } catch (e) {
      this.logger.warn(`syncRentalPaidStatus ${referenceId} failed`, e);
    }
  }

  private isAsyncMobileMoney(provider: PaymentProvider, result: { providerRef?: string; pending?: boolean }): boolean {
    if (provider.name === 'MOCK') return false;
    // Hub may return an already-settled pay_* (idempotent replay). Do not force PENDING.
    if (result.pending === false) return false;
    return Boolean(result.pending) || isAsyncMobileMoneyRef(result.providerRef);
  }

  async processPayment(
    rideId: string,
    userId: string,
    amountCdf: number,
    method: PaymentMethod,
    phone: string,
    usd?: UsdCharge | null,
  ) {
    const provider = this.getProvider(method);
    const moneyFields = usd ? usdMoneyFields(usd) : CDF_MONEY_FIELDS;
    const result = usd
      ? await provider.initiatePayment(usd.amountUsdCents / 100, phone, rideId, { currency: 'USD' })
      : await provider.initiatePayment(amountCdf, phone, rideId);
    if (!result.success) {
      const payment = await this.prisma.payment.upsert({
        where: { rideId },
        create: {
          rideId,
          userId,
          amountCdf,
          ...moneyFields,
          method,
          status: PaymentStatus.FAILED,
          providerRef: result.providerRef,
          failureReason: result.message,
        },
        update: {
          status: PaymentStatus.FAILED,
          ...moneyFields,
          providerRef: result.providerRef,
          failureReason: result.message,
        },
      });
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, result.message);
    }

    const asyncMm = this.isAsyncMobileMoney(provider, result);
    const status = asyncMm ? PaymentStatus.PENDING : PaymentStatus.COMPLETED;
    const payment = await this.prisma.payment.upsert({
      where: { rideId },
      create: {
        rideId,
        userId,
        amountCdf,
        ...moneyFields,
        method,
        status,
        providerRef: result.providerRef,
        failureReason: null,
      },
      update: {
        status,
        method,
        amountCdf,
        ...moneyFields,
        providerRef: result.providerRef,
        failureReason: null,
      },
    });

    if (asyncMm) {
      return {
        success: true,
        pendingMobileMoney: true,
        payment,
        providerRef: result.providerRef,
        message: result.message ?? 'Confirmez le paiement sur votre téléphone Mobile Money.',
        ...(clientSafePaymentUrl(result.paymentUrl) ? { paymentUrl: clientSafePaymentUrl(result.paymentUrl) } : {}),
        // Never return ussdCode — clients must not tel:-dial (Cancel loop on all MM ops).
      };
    }

    await this.publishPaymentCompleted({ rideId, userId, amountCdf, method } as PaymentCompletedPayload);
    await this.creditDriverAfterRidePayment(rideId);
    return { success: true, payment, message: result.message ?? 'Paiement effectué' };
  }

  async payRide(rideId: string, userId: string, method: PaymentMethod, phone?: string, _amountOverride?: number, money?: MoneyChoice) {
    const ride = await this.fetchRide(rideId);
    if (ride.passengerId !== userId) throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    if (ride.isShared === true || ride.shared === true || ride.type === 'RIDE_SHARE') {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_INVALID_STATUS,
        undefined,
        'Course partagée (Pool) : payez votre place via le paiement booking, pas la course entière.',
      );
    }
    if (this.resolveRideStatus(ride) !== 'COMPLETED') {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }
    // Idempotence : ne jamais rétrograder un paiement déjà réglé (ex. cash confirmé
    // par le chauffeur) en re-créant un PENDING lors d'un double clic « Payer ».
    const existingPayment = await this.prisma.payment.findUnique({ where: { rideId } });
    if (existingPayment?.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existingPayment, alreadyPaid: true, message: 'Course déjà payée' };
    }
    if (
      existingPayment?.status === PaymentStatus.PENDING &&
      MOBILE_MONEY_METHODS.has(existingPayment.method) &&
      MOBILE_MONEY_METHODS.has(method)
    ) {
      return {
        success: true,
        pendingMobileMoney: true,
        payment: existingPayment,
        providerRef: existingPayment.providerRef,
        message: 'Paiement Mobile Money déjà en cours — confirmez sur votre téléphone.',
      };
    }
    const amountCdf = ride.finalFareCdf ?? ride.estimatedFareCdf ?? ride.priceCdf ?? 0;
    if (!Number.isInteger(amountCdf) || amountCdf <= 0) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED);
    }
    // C2B : le montant envoyé à SerdiPay/hub est exclusivement le tarif serveur (jamais le client).
    const paymentPhone = this.resolvePaymentPhone(method, phone);
    const usd = await this.usdChargeFor(method, amountCdf, money);

    await this.acquirePayLock('RIDE', rideId);
    const lockedExisting = await this.prisma.payment.findUnique({ where: { rideId } });
    if (lockedExisting?.status === PaymentStatus.COMPLETED) {
      await this.releasePayLock('RIDE', rideId);
      return { success: true, payment: lockedExisting, alreadyPaid: true, message: 'Course déjà payée' };
    }
    if (
      lockedExisting?.status === PaymentStatus.PENDING &&
      MOBILE_MONEY_METHODS.has(lockedExisting.method) &&
      MOBILE_MONEY_METHODS.has(method)
    ) {
      await this.releasePayLock('RIDE', rideId);
      return {
        success: true,
        pendingMobileMoney: true,
        payment: lockedExisting,
        providerRef: lockedExisting.providerRef,
        message: 'Paiement Mobile Money déjà en cours — confirmez sur votre téléphone.',
      };
    }

    try {
      if (method === PaymentMethod.CORPORATE) {
        if (!this.corporate) throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED);
        const charged = await this.corporate.chargeRide(userId, rideId, amountCdf);
        const payment = await this.prisma.payment.upsert({
          where: { rideId },
          create: { rideId, userId, amountCdf, method, status: PaymentStatus.COMPLETED, providerRef: `corporate_${rideId}` },
          update: { status: PaymentStatus.COMPLETED, method, amountCdf, ...CDF_MONEY_FIELDS },
        });
        await this.publishPaymentCompleted({ rideId, userId, amountCdf, method: method.toString() });
        await this.creditDriverAfterRidePayment(rideId);
        await this.releasePayLock('RIDE', rideId);
        return { success: true, payment, message: `Course payée par ${charged.accountName}` };
      }
      if (method === PaymentMethod.WALLET) {
        await this.walletService.debit(userId, amountCdf, `Paiement course ${rideId}`, `RIDE:${rideId}`);
        const payment = await this.prisma.payment.upsert({
          where: { rideId },
          create: { rideId, userId, amountCdf, method, status: PaymentStatus.COMPLETED, providerRef: `wallet_${rideId}` },
          update: { status: PaymentStatus.COMPLETED, method, amountCdf, ...CDF_MONEY_FIELDS },
        });
        await this.publishPaymentCompleted({ rideId, userId, amountCdf, method: method.toString() });
        await this.creditDriverAfterRidePayment(rideId);
        await this.releasePayLock('RIDE', rideId);
        return { success: true, payment, message: 'Paiement portefeuille effectué' };
      }
      if (method === PaymentMethod.CASH) {
        const payment = await this.prisma.payment.upsert({
          where: { rideId },
          create: { rideId, userId, amountCdf, method, status: PaymentStatus.PENDING, providerRef: `cash_pending_${rideId}` },
          update: { status: PaymentStatus.PENDING, method, amountCdf, ...CDF_MONEY_FIELDS },
        });
        await this.publishRideCashPending({
          rideId,
          driverId: ride.driverId ?? undefined,
          passengerId: ride.passengerId ?? undefined,
          amountCdf,
        });
        await this.releasePayLock('RIDE', rideId);
        return {
          success: true,
          payment,
          pendingCash: true,
          message: 'Paiement espèces en attente — remettez l\'argent au chauffeur ; il confirmera « Cash reçu ».',
        };
      }
      const mm = await this.processPayment(rideId, userId, amountCdf, method, paymentPhone, usd);
      if (!(mm as { pendingMobileMoney?: boolean }).pendingMobileMoney) {
        await this.releasePayLock('RIDE', rideId);
      }
      return mm;
    } catch (e) {
      await this.releasePayLock('RIDE', rideId);
      throw e;
    }
  }

  /**
   * Dollars to collect when the customer chose « $ » (admin switch « Payer en dollars »), or
   * null for francs. Mobile Money only: the SENGA wallet and cash stay in francs.
   */
  private async usdChargeFor(method: PaymentMethod, amountCdf: number, money?: MoneyChoice): Promise<UsdCharge | null> {
    if (!wantsUsd(money)) return null;
    if (!MOBILE_MONEY_METHODS.has(method)) throw this.usdNeedsMobileMoney();
    return quoteUsdPayment('senga', amountCdf, money ?? {});
  }

  private usdNeedsMobileMoney() {
    return new MovaHttpException(
      MovaErrorCode.PAYMENT_INVALID_METHOD,
      undefined,
      'Paiement en dollars : choisissez M-Pesa, Airtel Money ou Orange Money (le portefeuille SENGA est en francs).',
    );
  }

  private async fetchServicePaymentInfo(referenceType: string, referenceId: string) {
    try {
      const res = await fetch(
        serviceUrl('ride', `/internal/services/${referenceType}/${referenceId}/payment-info`),
        { headers: { 'x-internal-api-key': INTERNAL_API_KEY } },
      );
      if (res.status === 404) throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
      if (!res.ok) {
        this.logger.warn(`fetchServicePaymentInfo ${referenceType}/${referenceId} failed: HTTP ${res.status}`);
        throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.BAD_GATEWAY);
      }
      return res.json() as Promise<{
        userId: string;
        amountCdf: number;
        paymentReady: boolean;
        status?: string;
        referenceType: string;
        referenceId: string;
        title?: string;
        driverId?: string | null;
        ownerUserId?: string | null;
        cashPin?: string | null;
        guaranteed?: boolean;
        escrowCollect?: boolean;
        cashAllowed?: boolean;
        parentRideId?: string | null;
        /** USD: Mobile Money in dollars (amountUsd); amountCdf stays the FC equivalent. */
        currency?: string;
        amountUsd?: number;
      }>;
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      this.logger.error(`fetchServicePaymentInfo ${referenceType}/${referenceId} unreachable`, e);
      throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.BAD_GATEWAY);
    }
  }

  private escrowCollectSuccessMessage(type: string): string {
    if (type === 'RENTAL') {
      return 'Montant sécurisé. La remise du véhicule est débloquée — le loueur est payé après le retour.';
    }
    return 'Montant sécurisé. Le livreur part dès confirmation du paiement — il n\'est payé qu\'après votre confirmation.';
  }

  private servicePaymentNotReadyMessage(type: string, status?: string): string {
    if (type === 'RENTAL') {
      if (status === 'CONFIRMED') {
        return 'Prépayez la location pour séquestrer le montant avant la remise du véhicule.';
      }
      if (status && status !== 'RETURNED' && status !== 'PAID') {
        return 'Le paiement sera disponible après confirmation de la réservation par le propriétaire.';
      }
      return 'La location n\'est pas encore prête pour le paiement.';
    }
    return 'Le service n\'est pas prêt pour le paiement.';
  }

  async getServicePaymentPreview(referenceType: string, referenceId: string, userId: string) {
    const type = referenceType.toUpperCase();
    const info = await this.fetchServicePaymentInfo(type, referenceId);
    if (info.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    return {
      referenceType: type,
      referenceId,
      amountCdf: info.amountCdf,
      paymentReady: info.paymentReady,
      cashPin: info.cashPin ?? null,
      title: info.title ?? null,
      guaranteed: Boolean(info.guaranteed),
      escrowCollect: Boolean(info.escrowCollect),
      cashAllowed: info.cashAllowed !== false,
      ...(this.serviceUsdCents(info) ? { currency: 'USD', amountUsd: this.serviceUsdCents(info)! / 100 } : { currency: 'CDF' }),
    };
  }

  private async switchServiceToCashCod(referenceType: string, referenceId: string, userId: string) {
    try {
      const res = await fetch(
        serviceUrl('ride', `/internal/services/${referenceType}/${referenceId}/switch-to-cash`),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-api-key': INTERNAL_API_KEY,
          },
          body: JSON.stringify({ userId }),
        },
      );
      if (!res.ok) {
        this.logger.warn(`switch-to-cash ${referenceType}/${referenceId} failed: HTTP ${res.status}`);
        return false;
      }
      return true;
    } catch (e) {
      this.logger.warn(`switch-to-cash ${referenceType}/${referenceId} unreachable`, e);
      return false;
    }
  }

  async payService(
    referenceType: string,
    referenceId: string,
    userId: string,
    method: PaymentMethod,
    phone?: string,
    _amountOverride?: number,
    money?: MoneyChoice,
  ) {
    const type = referenceType.toUpperCase();
    if (type === 'RIDE') return this.payRide(referenceId, userId, method, phone, undefined, money);

    let info = await this.fetchServicePaymentInfo(type, referenceId);
    if (info.userId !== userId) throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    if (!info.paymentReady) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        this.servicePaymentNotReadyMessage(type, info.status),
      );
    }
    const amountCdf = info.amountCdf;
    if (amountCdf <= 0) throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED);
    if (method === PaymentMethod.CASH && PREPAID_ONLY_SERVICE_TYPES.has(type)) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_INVALID_METHOD,
        undefined,
        'Ce service est prépayé : payez par portefeuille SENGA ou Mobile Money.',
      );
    }
    // Paiement en dollars (ex. courant Enka) : Mobile Money USD seulement, le portefeuille est en FC.
    const orderUsdCents = this.serviceUsdCents(info);
    if (orderUsdCents && !MOBILE_MONEY_METHODS.has(method)) throw this.usdNeedsMobileMoney();
    // Autres services : le client a choisi « $ » sur l'écran de paiement (taux du jour, figé ici).
    const usdChoice = orderUsdCents ? null : await this.usdChargeFor(method, amountCdf, money);
    const amountUsdCents = orderUsdCents ?? usdChoice?.amountUsdCents ?? null;
    const moneyFields = usdChoice
      ? usdMoneyFields(usdChoice)
      : orderUsdCents
        ? { currency: 'USD', amountUsdCents: orderUsdCents }
        : CDF_MONEY_FIELDS;
    let escrowCollect = Boolean(info.escrowCollect);
    if (method === PaymentMethod.CASH && escrowCollect) {
      const switched = await this.switchServiceToCashCod(type, referenceId, userId);
      if (!switched) {
        throw new MovaHttpException(
          MovaErrorCode.PAYMENT_INVALID_METHOD,
          undefined,
          'Impossible de basculer en espèces pour cette livraison.',
        );
      }
      info = await this.fetchServicePaymentInfo(type, referenceId);
      escrowCollect = Boolean(info.escrowCollect);
      if (escrowCollect) {
        throw new MovaHttpException(
          MovaErrorCode.PAYMENT_INVALID_METHOD,
          undefined,
          'Livraison garantie : payez par portefeuille ou Mobile Money. Les espèces ne sont pas couvertes par le séquestre.',
        );
      }
    }
    const paymentPhone = this.resolvePaymentPhone(method, phone);
    const refKey = `${type}:${referenceId}`;

    const existingServicePayment = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (existingServicePayment?.status === PaymentStatus.COMPLETED) {
      return {
        success: true,
        payment: existingServicePayment,
        alreadyPaid: true,
        message: 'Service déjà payé',
        amountCdf,
        currency: 'CDF',
      };
    }
    if (
      existingServicePayment?.status === PaymentStatus.PENDING &&
      MOBILE_MONEY_METHODS.has(existingServicePayment.method) &&
      MOBILE_MONEY_METHODS.has(method)
    ) {
      return {
        success: true,
        pendingMobileMoney: true,
        payment: existingServicePayment,
        providerRef: existingServicePayment.providerRef,
        message: 'Paiement Mobile Money déjà en cours — confirmez sur votre téléphone.',
        amountCdf,
        currency: 'CDF',
      };
    }

    await this.acquirePayLock(type, referenceId);
    const lockedService = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (lockedService?.status === PaymentStatus.COMPLETED) {
      await this.releasePayLock(type, referenceId);
      return {
        success: true,
        payment: lockedService,
        alreadyPaid: true,
        message: 'Service déjà payé',
        amountCdf,
        currency: 'CDF',
      };
    }
    if (
      lockedService?.status === PaymentStatus.PENDING &&
      MOBILE_MONEY_METHODS.has(lockedService.method) &&
      MOBILE_MONEY_METHODS.has(method)
    ) {
      await this.releasePayLock(type, referenceId);
      return {
        success: true,
        pendingMobileMoney: true,
        payment: lockedService,
        providerRef: lockedService.providerRef,
        message: 'Paiement Mobile Money déjà en cours — confirmez sur votre téléphone.',
        amountCdf,
        currency: 'CDF',
      };
    }

    try {
    if (method === PaymentMethod.WALLET) {
      if (escrowCollect) {
        // Débit immédiat : l'argent est sur la plateforme (comme un C2B MM).
        // Pas de hold — sinon on ne pourrait pas créditer le resto à l'enlèvement
        // sans libérer le reliquat livreur. Remboursement = crédit wallet.
        await this.walletService.consumeHoldOrDebit(
          userId,
          amountCdf,
          type,
          referenceId,
          `Séquestre ${type} ${referenceId}`,
        );
      } else {
        await this.walletService.consumeHoldOrDebit(
          userId,
          amountCdf,
          type,
          referenceId,
          `Paiement ${type} ${referenceId}`,
        );
      }
      const payment = await this.prisma.servicePayment.upsert({
        where: { referenceType_referenceId: { referenceType: type, referenceId } },
        create: {
          referenceType: type,
          referenceId,
          userId,
          amountCdf,
          method,
          status: PaymentStatus.COMPLETED,
          providerRef: escrowCollect ? `wallet_escrow_${refKey}` : `wallet_${refKey}`,
          escrowHeld: escrowCollect,
          payoutReleased: false,
        },
        update: {
          status: PaymentStatus.COMPLETED,
          method,
          amountCdf,
          ...CDF_MONEY_FIELDS,
          escrowHeld: escrowCollect || undefined,
          failureReason: null,
        },
      });
      await this.publishPaymentCompleted({
        referenceType: type,
        referenceId,
        rideId: info.parentRideId ?? undefined,
        userId,
        amountCdf,
        method: method.toString(),
      });
      await this.creditDriverAfterServicePayment(type, referenceId);
      await this.releasePayLock(type, referenceId);
      return {
        success: true,
        payment,
        escrowHeld: escrowCollect,
        message: escrowCollect
          ? this.escrowCollectSuccessMessage(type)
          : 'Paiement portefeuille effectué',
        amountCdf,
        currency: 'CDF',
      };
    }
    if (method === PaymentMethod.CASH) {
      const payment = await this.prisma.servicePayment.upsert({
        where: { referenceType_referenceId: { referenceType: type, referenceId } },
        create: { referenceType: type, referenceId, userId, amountCdf, method, status: PaymentStatus.PENDING, providerRef: `cash_pending_${refKey}` },
        update: { status: PaymentStatus.PENDING, method, amountCdf, ...CDF_MONEY_FIELDS },
      });
      await this.publishServiceCashPending({
        referenceType: type,
        referenceId,
        driverId: info.driverId ?? undefined,
        userId,
        amountCdf,
        rideId: info.parentRideId ?? undefined,
      });
      await this.releasePayLock(type, referenceId);
      return {
        success: true,
        payment,
        pendingCash: true,
        message:
          type === 'RIDE_SHARE'
            ? 'Paiement espèces en attente — remettez l\'argent au chauffeur ; il confirmera « Cash reçu ».'
            : 'Paiement espèces en attente — remettez l\'argent au livreur ; il confirmera « Cash reçu ».',
        amountCdf,
        currency: 'CDF',
      };
    }

    const provider = this.getProvider(method);
    const result = amountUsdCents
      ? await provider.initiatePayment(amountUsdCents / 100, paymentPhone, refKey, { currency: 'USD' })
      : await provider.initiatePayment(amountCdf, paymentPhone, refKey);
    if (!result.success) {
      await this.prisma.servicePayment.upsert({
        where: { referenceType_referenceId: { referenceType: type, referenceId } },
        create: {
          referenceType: type,
          referenceId,
          userId,
          amountCdf,
          ...moneyFields,
          method,
          status: PaymentStatus.FAILED,
          providerRef: result.providerRef,
          failureReason: result.message,
        },
        update: {
          status: PaymentStatus.FAILED,
          ...moneyFields,
          providerRef: result.providerRef,
          failureReason: result.message,
        },
      });
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, result.message);
    }

    const asyncMm = this.isAsyncMobileMoney(provider, result);
    const status = asyncMm ? PaymentStatus.PENDING : PaymentStatus.COMPLETED;
    const payment = await this.prisma.servicePayment.upsert({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      create: {
        referenceType: type,
        referenceId,
        userId,
        amountCdf,
        ...moneyFields,
        method,
        status,
        providerRef: result.providerRef,
        failureReason: null,
        escrowHeld: escrowCollect,
        payoutReleased: false,
      },
      update: {
        status,
        method,
        amountCdf,
        ...moneyFields,
        providerRef: result.providerRef,
        failureReason: null,
        escrowHeld: escrowCollect || undefined,
      },
    });

    if (asyncMm) {
      return {
        success: true,
        pendingMobileMoney: true,
        payment,
        providerRef: result.providerRef,
        message: result.message ?? 'Confirmez le paiement sur votre téléphone Mobile Money.',
        amountCdf,
        ...(amountUsdCents ? { currency: 'USD', amountUsd: amountUsdCents / 100 } : { currency: 'CDF' }),
        ...(clientSafePaymentUrl(result.paymentUrl) ? { paymentUrl: clientSafePaymentUrl(result.paymentUrl) } : {}),
        // Never return ussdCode — clients must not tel:-dial (Cancel loop on all MM ops).
      };
    }

    await this.publishPaymentCompleted({
      referenceType: type,
      referenceId,
      userId,
      amountCdf,
      method: method.toString(),
    });
    await this.creditDriverAfterServicePayment(type, referenceId);
    await this.releasePayLock(type, referenceId);
    return { success: true, payment, message: result.message ?? 'Paiement effectué', amountCdf, currency: 'CDF' };
    } catch (e) {
      await this.releasePayLock(type, referenceId);
      throw e;
    }
  }

  /**
   * Rembourse sur le wallet SENGA un service déjà encaissé (COMPLETED : wallet débité ou
   * Mobile Money confirmé par l'opérateur), ex. courant prépayé impossible à acheter.
   * Même mécanisme que le paiement Mobile Money tardif (#227) : crédit idempotent par référence,
   * puis COMPLETED → REFUNDED. Rejouable sans double crédit.
   */
  async refundServiceToWallet(referenceType: string, referenceId: string, reason?: string) {
    const type = referenceType.toUpperCase();
    if (!PREPAID_ONLY_SERVICE_TYPES.has(type)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Remboursement non prévu pour ce service.');
    }
    const row = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (!row) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Aucun paiement pour ce service.');
    }
    if (row.status === PaymentStatus.REFUNDED) {
      return { success: true, refunded: true, already: true, amountCdf: row.amountCdf };
    }
    if (row.status !== PaymentStatus.COMPLETED || row.method === PaymentMethod.CASH) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        'Paiement non encaissé : rien à rembourser sur le portefeuille.',
      );
    }
    const label = reason?.trim() || `Remboursement ${type} ${referenceId.slice(0, 8)}`;
    await this.walletService.credit(row.userId, row.amountCdf, label, `SERVICE_REFUND:${type}:${referenceId}`);
    await this.prisma.servicePayment.updateMany({
      where: { id: row.id, status: PaymentStatus.COMPLETED },
      data: { status: PaymentStatus.REFUNDED, failureReason: label },
    });
    this.logger.warn(`Service ${type}/${referenceId}: ${row.amountCdf} CDF refunded to wallet (${label})`);
    return { success: true, refunded: true, amountCdf: row.amountCdf };
  }

  async confirmCashService(referenceType: string, referenceId: string, driverUserId: string) {
    const type = referenceType.toUpperCase();
    if (type === 'RIDE') return this.confirmCashRide(referenceId, driverUserId);

    const info = await this.fetchServicePaymentInfo(type, referenceId);
    const actorAllowed =
      type === 'RENTAL'
        ? [info.driverId, info.ownerUserId].filter(Boolean).includes(driverUserId)
        : info.driverId === driverUserId;
    if (!actorAllowed) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (!info.paymentReady) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        this.servicePaymentNotReadyMessage(type, info.status),
      );
    }
    const existing = await this.ensureCashServicePayment(type, referenceId, info);
    if (existing.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existing, message: 'Paiement déjà confirmé' };
    }
    const payment = await this.prisma.servicePayment.update({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      data: {
        status: PaymentStatus.COMPLETED,
        providerRef: `cash_confirmed_${type}:${referenceId}`,
        cashDisputedAt: null,
        cashDisputeReason: null,
      },
    });
    await this.publishPaymentCompleted({
      referenceType: type,
      referenceId,
      rideId: info.parentRideId ?? undefined,
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      method: 'CASH',
    });
    await this.creditDriverAfterServicePayment(type, referenceId);
    return { success: true, payment, message: 'Paiement espèces confirmé' };
  }

  /** Confirmation espèces location par le loueur (sans paiement CASH préalable côté passager). */
  async confirmRentalCashByPartner(referenceId: string, ownerUserId: string) {
    const type = 'RENTAL';
    const info = await this.fetchServicePaymentInfo(type, referenceId);
    const ownerId = info.ownerUserId ?? info.driverId;
    if (!ownerId || ownerId !== ownerUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (!info.paymentReady) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        this.servicePaymentNotReadyMessage(type, info.status),
      );
    }
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (existing?.status === PaymentStatus.COMPLETED) {
      await this.syncRentalPaidStatus(referenceId);
      return { success: true, payment: existing, message: 'Paiement déjà confirmé' };
    }
    const refKey = `${type}:${referenceId}`;
    const payment = await this.prisma.servicePayment.upsert({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      create: {
        referenceType: type,
        referenceId,
        userId: info.userId,
        amountCdf: info.amountCdf,
        method: PaymentMethod.CASH,
        status: PaymentStatus.COMPLETED,
        providerRef: `cash_partner_${refKey}`,
      },
      update: {
        status: PaymentStatus.COMPLETED,
        method: PaymentMethod.CASH,
        amountCdf: info.amountCdf,
        providerRef: `cash_partner_${refKey}`,
      },
    });
    await this.publishPaymentCompleted({
      referenceType: type,
      referenceId,
      userId: info.userId,
      amountCdf: info.amountCdf,
      method: 'CASH',
    });
    await this.creditDriverAfterServicePayment(type, referenceId);
    await this.syncRentalPaidStatus(referenceId);
    return { success: true, payment, message: 'Paiement espèces confirmé' };
  }

  /**
   * The ride's cash payment, created when the passenger never chose how to pay. A payment
   * already made another way (wallet, Mobile Money done or in progress) is never turned into cash.
   */
  private async ensureCashRidePayment(rideId: string, ride: Record<string, unknown>) {
    const existing = await this.prisma.payment.findUnique({ where: { rideId } });
    if (existing?.method === PaymentMethod.CASH) return existing;
    if (existing && existing.status !== PaymentStatus.FAILED) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        existing.status === PaymentStatus.COMPLETED
          ? 'Cette course est déjà payée (hors espèces).'
          : 'Un paiement Mobile Money est en cours pour cette course.',
      );
    }
    const amountCdf = Math.round(
      Number(ride.finalFareCdf ?? ride.estimatedFareCdf ?? ride.priceCdf ?? ride.totalCdf ?? 0),
    );
    const userId = String(ride.passengerId ?? '');
    if (!userId || amountCdf <= 0) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Montant de la course introuvable.');
    }
    return existing
      ? this.prisma.payment.update({
          where: { rideId },
          data: { method: PaymentMethod.CASH, status: PaymentStatus.PENDING, failureReason: null },
        })
      : this.prisma.payment.create({
          data: { rideId, userId, amountCdf, method: PaymentMethod.CASH, status: PaymentStatus.PENDING },
        });
  }

  private async ensureCashServicePayment(
    type: string,
    referenceId: string,
    info: { userId: string; amountCdf: number; cashAllowed?: boolean },
  ) {
    const key = { referenceType_referenceId: { referenceType: type, referenceId } };
    const existing = await this.prisma.servicePayment.findUnique({ where: key });
    if (existing?.method === PaymentMethod.CASH) return existing;
    if (existing && existing.status !== PaymentStatus.FAILED) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        existing.status === PaymentStatus.COMPLETED
          ? 'Ce service est déjà payé (hors espèces).'
          : 'Un paiement est en cours pour ce service.',
      );
    }
    if (info.cashAllowed === false) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Ce service est prépayé : pas d’espèces.');
    }
    return existing
      ? this.prisma.servicePayment.update({
          where: key,
          data: { method: PaymentMethod.CASH, status: PaymentStatus.PENDING },
        })
      : this.prisma.servicePayment.create({
          data: {
            referenceType: type,
            referenceId,
            userId: info.userId,
            amountCdf: Math.round(info.amountCdf),
            method: PaymentMethod.CASH,
            status: PaymentStatus.PENDING,
          },
        });
  }

  /**
   * 24 h after the end of a ride nobody settled: neither paid, nor declared paid by the passenger,
   * nor confirmed by the driver → automatic cash dispute (passenger blocked, SENGA alerted).
   */
  async autoDisputeUnpaidRide(rideId: string) {
    const ride = await this.fetchRide(rideId);
    if (this.resolveRideStatus(ride) !== 'COMPLETED' || ride.isShared === true || !ride.driverId) {
      return { disputed: false, reason: 'not_applicable' };
    }
    const current = await this.prisma.payment.findUnique({ where: { rideId } });
    if (current?.status === PaymentStatus.COMPLETED) return { disputed: false, reason: 'paid' };
    if (current?.cashDisputedAt) return { disputed: false, reason: 'already_disputed' };
    if (current?.passengerClaimedPaidAt) return { disputed: false, reason: 'passenger_claimed' };
    if (current && current.method !== PaymentMethod.CASH && current.status === PaymentStatus.PENDING) {
      return { disputed: false, reason: 'payment_in_progress' };
    }
    const existing = await this.ensureCashRidePayment(rideId, ride);
    await this.prisma.payment.update({
      where: { rideId },
      data: { cashDisputedAt: new Date(), cashDisputeReason: 'UNPAID_24H', autoConfirmedAt: null },
    });
    await this.publishCashDisputed({
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      reason: 'UNPAID_24H',
      rideId,
      referenceType: 'RIDE',
      referenceId: rideId,
    });
    await this.openCashNotReceivedIncident({
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      rideId,
      referenceType: 'RIDE',
      referenceId: rideId,
      counterpartyUserId: String(ride.driverId),
    });
    this.logger.warn(`Auto cash dispute ride=${rideId} (unpaid 24 h)`);
    return { disputed: true };
  }

  async confirmCashRide(rideId: string, driverUserId: string) {
    const ride = await this.fetchRide(rideId);
    if (ride.isShared === true || ride.shared === true || ride.type === 'RIDE_SHARE') {
      // Apps anciennes appellent encore cash/confirm sur le ride parent — confirmer
      // chaque booking Pool avec espèces PENDING.
      return this.confirmCashRideSharePool(ride, driverUserId);
    }
    if (ride.driverId !== driverUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (this.resolveRideStatus(ride) !== 'COMPLETED') {
      throw new MovaHttpException(MovaErrorCode.RIDE_INVALID_STATUS);
    }
    // The passenger paid cash and left without choosing « Espèces » in the app: the driver can
    // still confirm (it used to answer « Aucun paiement espèces en attente »).
    const existing = await this.ensureCashRidePayment(rideId, ride);
    if (existing.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existing, message: 'Paiement déjà confirmé' };
    }
    const payment = await this.prisma.payment.update({
      where: { rideId },
      data: {
        status: PaymentStatus.COMPLETED,
        providerRef: `cash_confirmed_${rideId}`,
        cashDisputedAt: null,
        cashDisputeReason: null,
      },
    });
    await this.publishPaymentCompleted({
      rideId,
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      method: 'CASH',
    });
    await this.creditDriverAfterRidePayment(rideId);
    return { success: true, payment, message: 'Paiement espèces confirmé' };
  }

  /** Chauffeur : espèces non reçues — ouvre un litige et rebloque le passager. */
  async disputeCashRide(rideId: string, driverUserId: string, reason?: string) {
    const ride = await this.fetchRide(rideId);
    if (ride.isShared === true || ride.shared === true || ride.type === 'RIDE_SHARE') {
      return this.disputeCashRideSharePool(ride, driverUserId, reason);
    }
    if (ride.driverId !== driverUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    // « Cash non reçu » also when the passenger left without choosing a payment.
    const existing = await this.ensureCashRidePayment(rideId, ride);
    if (existing.status === PaymentStatus.COMPLETED) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Ce paiement est déjà confirmé.');
    }
    const payment = await this.prisma.payment.update({
      where: { rideId },
      data: {
        cashDisputedAt: new Date(),
        cashDisputeReason: (reason ?? 'CASH_NOT_RECEIVED').slice(0, 200),
        autoConfirmedAt: null,
      },
    });
    this.logger.warn(`Cash dispute ride=${rideId} by driver=${driverUserId}`);
    await this.publishCashDisputed({
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      reason: reason ?? 'CASH_NOT_RECEIVED',
      rideId,
      referenceType: 'RIDE',
      referenceId: rideId,
    });
    await this.openCashNotReceivedIncident({
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      rideId,
      referenceType: 'RIDE',
      referenceId: rideId,
      counterpartyUserId: driverUserId,
    });
    return {
      success: true,
      payment,
      cashDisputed: true,
      message: 'Litige enregistré — le passager est notifié et bloqué jusqu’à résolution.',
    };
  }

  private async disputeCashRideSharePool(
    ride: Record<string, unknown>,
    driverUserId: string,
    reason?: string,
  ) {
    if (ride.driverId !== driverUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const rawPassengers =
      (ride.sharePassengers as Array<{ id?: string; bookingId?: string; status?: string }> | undefined) ??
      (ride.passengers as Array<{ id?: string; bookingId?: string; status?: string }> | undefined) ??
      [];
    const bookingIds = [
      ...new Set(
        rawPassengers
          .filter((p) => (p.status ?? '').toUpperCase() !== 'CANCELLED')
          .map((p) => p.bookingId ?? p.id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    let disputed = 0;
    for (const bookingId of bookingIds) {
      try {
        await this.disputeCashService('RIDE_SHARE', bookingId, driverUserId, reason);
        disputed += 1;
      } catch {
        /* skip bookings without pending cash */
      }
    }
    if (disputed === 0) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        'Aucun paiement espèces Pool à contester.',
      );
    }
    return {
      success: true,
      disputedCount: disputed,
      cashDisputed: true,
      message: `Litige espèces enregistré (${disputed} passager${disputed > 1 ? 's' : ''}).`,
    };
  }

  async disputeCashService(
    referenceType: string,
    referenceId: string,
    driverUserId: string,
    reason?: string,
  ) {
    const type = referenceType.toUpperCase();
    if (type === 'RIDE') return this.disputeCashRide(referenceId, driverUserId, reason);
    const info = await this.fetchServicePaymentInfo(type, referenceId);
    if (info.driverId !== driverUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (!existing || existing.method !== PaymentMethod.CASH) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Aucun paiement espèces en attente.');
    }
    if (existing.status === PaymentStatus.COMPLETED) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Ce paiement est déjà confirmé.');
    }
    const payment = await this.prisma.servicePayment.update({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      data: {
        cashDisputedAt: new Date(),
        cashDisputeReason: (reason ?? 'CASH_NOT_RECEIVED').slice(0, 200),
        autoConfirmedAt: null,
      },
    });
    this.logger.warn(`Cash dispute ${type}/${referenceId} by driver=${driverUserId}`);
    await this.publishCashDisputed({
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      reason: reason ?? 'CASH_NOT_RECEIVED',
      rideId: type === 'RIDE_SHARE' ? (info.parentRideId ?? undefined) : undefined,
      referenceType: type,
      referenceId,
    });
    await this.openCashNotReceivedIncident({
      userId: existing.userId,
      amountCdf: existing.amountCdf,
      rideId: type === 'RIDE' || type === 'RIDE_SHARE' ? (info.parentRideId ?? referenceId) : undefined,
      referenceType: type,
      referenceId,
      counterpartyUserId: driverUserId,
    });
    return {
      success: true,
      payment,
      cashDisputed: true,
      message: 'Litige enregistré — le client est notifié et bloqué jusqu’à résolution.',
    };
  }

  /** Passager : « J’ai payé » — horodatage + traçabilité (n’auto-valide pas). */
  async claimCashPaidRide(rideId: string, passengerId: string) {
    const ride = await this.fetchRide(rideId);
    if (ride.isShared === true || ride.shared === true || ride.type === 'RIDE_SHARE') {
      const bookingId = await this.resolveShareBookingIdForPassenger(ride, passengerId);
      if (!bookingId) {
        throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
      }
      return this.claimCashPaidService('RIDE_SHARE', bookingId, passengerId);
    }
    if (ride.passengerId !== passengerId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const existing = await this.prisma.payment.findUnique({ where: { rideId } });
    if (!existing || existing.method !== PaymentMethod.CASH) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Aucun paiement espèces en attente.');
    }
    if (existing.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existing, message: 'Paiement déjà confirmé' };
    }
    if (existing.userId !== passengerId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const payment = await this.prisma.payment.update({
      where: { rideId },
      data: { passengerClaimedPaidAt: existing.passengerClaimedPaidAt ?? new Date() },
    });
    return {
      success: true,
      payment,
      passengerClaimedPaid: true,
      message: 'Déclaration enregistrée — le chauffeur confirmera « Cash reçu ».',
    };
  }

  async claimCashPaidService(referenceType: string, referenceId: string, passengerId: string) {
    const type = referenceType.toUpperCase();
    if (type === 'RIDE') return this.claimCashPaidRide(referenceId, passengerId);
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (!existing || existing.method !== PaymentMethod.CASH) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Aucun paiement espèces en attente.');
    }
    if (existing.userId !== passengerId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (existing.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existing, message: 'Paiement déjà confirmé' };
    }
    const payment = await this.prisma.servicePayment.update({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      data: { passengerClaimedPaidAt: existing.passengerClaimedPaidAt ?? new Date() },
    });
    return {
      success: true,
      payment,
      passengerClaimedPaid: true,
      message: 'Déclaration enregistrée — le chauffeur confirmera « Cash reçu ».',
    };
  }

  private async resolveShareBookingIdForPassenger(
    ride: Record<string, unknown>,
    passengerId: string,
  ): Promise<string | null> {
    const rawPassengers =
      (ride.sharePassengers as Array<{ id?: string; bookingId?: string; userId?: string; status?: string }> | undefined) ??
      (ride.passengers as Array<{ id?: string; bookingId?: string; userId?: string; status?: string }> | undefined) ??
      [];
    const mine = rawPassengers.find(
      (p) =>
        p.userId === passengerId && (p.status ?? '').toUpperCase() !== 'CANCELLED',
    );
    return (mine?.bookingId ?? mine?.id) ?? null;
  }

  /**
   * Auto-clôture espèces après 24 h sans litige (considéré payé).
   * Plafond montant ; litige chauffeur → skip.
   */
  async autoConfirmStaleCashPayments(): Promise<number> {
    const policy = await this.resolveCashAutoConfirmPolicy();
    if (!policy.enabled) {
      this.logger.debug('Cash auto-confirm désactivé (platform-config)');
      return 0;
    }
    const cutoff = new Date(Date.now() - policy.hours * 60 * 60 * 1000);
    let confirmed = 0;

    const ridePending = await this.prisma.payment.findMany({
      where: {
        method: PaymentMethod.CASH,
        status: PaymentStatus.PENDING,
        cashDisputedAt: null,
        createdAt: { lte: cutoff },
        amountCdf: { lte: policy.maxCdf },
      },
      take: 40,
      orderBy: { createdAt: 'asc' },
    });
    for (const row of ridePending) {
      try {
        const payment = await this.prisma.payment.update({
          where: { id: row.id },
          data: {
            status: PaymentStatus.COMPLETED,
            providerRef: `cash_auto_${row.rideId}`,
            autoConfirmedAt: new Date(),
          },
        });
        await this.publishPaymentCompleted({
          rideId: row.rideId,
          userId: row.userId,
          amountCdf: row.amountCdf,
          method: 'CASH',
        });
        await this.creditDriverAfterRidePayment(row.rideId);
        confirmed += 1;
        this.logger.log(`Cash auto-confirmed ride=${row.rideId} amount=${row.amountCdf}`);
        void payment;
      } catch (err) {
        this.logger.warn(`Cash auto-confirm ride=${row.rideId}: ${(err as Error).message}`);
      }
    }

    const servicePending = await this.prisma.servicePayment.findMany({
      where: {
        method: PaymentMethod.CASH,
        status: PaymentStatus.PENDING,
        cashDisputedAt: null,
        createdAt: { lte: cutoff },
        amountCdf: { lte: policy.maxCdf },
      },
      take: 40,
      orderBy: { createdAt: 'asc' },
    });
    for (const row of servicePending) {
      try {
        const payment = await this.prisma.servicePayment.update({
          where: { id: row.id },
          data: {
            status: PaymentStatus.COMPLETED,
            providerRef: `cash_auto_${row.referenceType}_${row.referenceId}`,
            autoConfirmedAt: new Date(),
          },
        });
        await this.publishPaymentCompleted({
          referenceType: row.referenceType,
          referenceId: row.referenceId,
          userId: row.userId,
          amountCdf: row.amountCdf,
          method: 'CASH',
        });
        await this.creditDriverAfterServicePayment(row.referenceType, row.referenceId);
        if (row.referenceType.toUpperCase() === 'RENTAL') {
          await this.syncRentalPaidStatus(row.referenceId);
        }
        confirmed += 1;
        this.logger.log(
          `Cash auto-confirmed ${row.referenceType}/${row.referenceId} amount=${row.amountCdf}`,
        );
        void payment;
      } catch (err) {
        this.logger.warn(
          `Cash auto-confirm ${row.referenceType}/${row.referenceId}: ${(err as Error).message}`,
        );
      }
    }

    return confirmed;
  }

  /** Pool : confirmer les ServicePayment CASH PENDING des bookings de la course. */
  private async confirmCashRideSharePool(ride: Record<string, unknown>, driverUserId: string) {
    if (ride.driverId !== driverUserId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const rawPassengers =
      (ride.sharePassengers as Array<{ id?: string; bookingId?: string; status?: string }> | undefined) ??
      (ride.passengers as Array<{ id?: string; bookingId?: string; status?: string }> | undefined) ??
      [];
    const bookingIds = [
      ...new Set(
        rawPassengers
          .filter((p) => (p.status ?? '').toUpperCase() !== 'CANCELLED')
          .map((p) => p.bookingId ?? p.id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (bookingIds.length === 0) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        'Course Pool : aucun booking passager à confirmer.',
      );
    }
    const confirmed: unknown[] = [];
    let lastError: unknown;
    for (const bookingId of bookingIds) {
      try {
        const result = await this.confirmCashService('RIDE_SHARE', bookingId, driverUserId);
        confirmed.push(result);
      } catch (e) {
        lastError = e;
      }
    }
    if (confirmed.length === 0) {
      if (lastError instanceof MovaHttpException) throw lastError;
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        'Aucun paiement espèces Pool en attente pour cette course.',
      );
    }
    return {
      success: true,
      confirmedCount: confirmed.length,
      message: `Paiement espèces confirmé (${confirmed.length} passager${confirmed.length > 1 ? 's' : ''})`,
    };
  }

  /**
   * Admin / SuperAdmin: mark a ride as paid without driver PIN
   * (cash confirmation or force-complete pending MM).
   */
  async adminMarkRidePaid(rideId: string, confirmedBy?: string) {
    const ride = await this.fetchRide(rideId);
    if (ride.isShared === true || ride.shared === true || ride.type === 'RIDE_SHARE') {
      throw new MovaHttpException(
        MovaErrorCode.RIDE_INVALID_STATUS,
        undefined,
        'Course Pool : marquez le paiement de chaque booking séparément.',
      );
    }
    const amountCdf = Number(ride.finalFareCdf ?? ride.estimatedFareCdf ?? ride.priceCdf ?? 0);
    if (!Number.isFinite(amountCdf) || amountCdf <= 0) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Montant de course invalide.');
    }
    const userId = String(ride.passengerId ?? '');
    if (!userId) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Passager manquant sur la course.');
    }
    const existing = await this.prisma.payment.findUnique({ where: { rideId } });
    if (existing?.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existing, isPaid: true, message: 'Paiement déjà confirmé' };
    }
    const payment = await this.prisma.payment.upsert({
      where: { rideId },
      create: {
        rideId,
        userId,
        amountCdf,
        method: PaymentMethod.CASH,
        status: PaymentStatus.COMPLETED,
        providerRef: `admin_mark_paid_${rideId}`,
      },
      update: {
        status: PaymentStatus.COMPLETED,
        amountCdf: existing?.amountCdf ?? amountCdf,
        providerRef: `admin_mark_paid_${rideId}${confirmedBy ? `_${confirmedBy}` : ''}`,
      },
    });
    await this.publishPaymentCompleted({
      rideId,
      userId: payment.userId,
      amountCdf: payment.amountCdf,
      method: payment.method.toString(),
    });
    await this.creditDriverAfterRidePayment(rideId);
    return { success: true, payment, isPaid: true, message: 'Course marquée payée par l\'administration.' };
  }

  /** Admin / SuperAdmin: mark a service (livraison / course) as paid. */
  async adminMarkServicePaid(referenceType: string, referenceId: string, confirmedBy?: string) {
    const type = referenceType.toUpperCase();
    const info = await this.fetchServicePaymentInfo(type, referenceId);
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (existing?.status === PaymentStatus.COMPLETED) {
      return { success: true, payment: existing, isPaid: true, message: 'Paiement déjà confirmé' };
    }
    const amountCdf = existing?.amountCdf ?? info.amountCdf;
    if (!Number.isFinite(amountCdf) || amountCdf <= 0) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Montant invalide.');
    }
    const payment = await this.prisma.servicePayment.upsert({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      create: {
        referenceType: type,
        referenceId,
        userId: info.userId,
        amountCdf,
        method: PaymentMethod.CASH,
        status: PaymentStatus.COMPLETED,
        providerRef: `admin_mark_paid_${type}:${referenceId}`,
      },
      update: {
        status: PaymentStatus.COMPLETED,
        amountCdf,
        providerRef: `admin_mark_paid_${type}:${referenceId}${confirmedBy ? `_${confirmedBy}` : ''}`,
      },
    });
    await this.publishPaymentCompleted({
      referenceType: type,
      referenceId,
      userId: payment.userId,
      amountCdf: payment.amountCdf,
      method: payment.method.toString(),
    });
    await this.creditDriverAfterServicePayment(type, referenceId, { releaseEscrow: true });
    return { success: true, payment, isPaid: true, message: 'Livraison marquée payée par l\'administration.' };
  }

  async getRidePaymentStatus(rideId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { rideId } });
    const isPaid = payment?.status === PaymentStatus.COMPLETED;
    return {
      rideId,
      isPaid,
      paymentStatus: payment?.status ?? null,
      paymentMethod: payment?.method ?? null,
      amountCdf: payment?.amountCdf ?? null,
      cashDisputed: Boolean(payment?.cashDisputedAt),
      passengerClaimedPaid: Boolean(payment?.passengerClaimedPaidAt),
    };
  }

  async getRidePaymentStatuses(rideIds: string[]) {
    const unique = [...new Set(rideIds.filter(Boolean))];
    const payments = await this.prisma.payment.findMany({
      where: { rideId: { in: unique } },
    });
    const byRide = new Map(payments.map((p) => [p.rideId, p]));
    const result: Record<
      string,
      {
        rideId: string;
        isPaid: boolean;
        paymentStatus: string | null;
        paymentMethod: string | null;
        amountCdf: number | null;
        cashDisputed: boolean;
        passengerClaimedPaid: boolean;
      }
    > = {};
    for (const rideId of unique) {
      const payment = byRide.get(rideId);
      result[rideId] = {
        rideId,
        isPaid: payment?.status === PaymentStatus.COMPLETED,
        paymentStatus: payment?.status ?? null,
        paymentMethod: payment?.method ?? null,
        amountCdf: payment?.amountCdf ?? null,
        cashDisputed: Boolean(payment?.cashDisputedAt),
        passengerClaimedPaid: Boolean(payment?.passengerClaimedPaidAt),
      };
    }
    return result;
  }

  async getServicePaymentStatus(referenceType: string, referenceId: string) {
    const type = referenceType.toUpperCase();
    const payment = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    const isPaid = payment?.status === PaymentStatus.COMPLETED;
    return {
      referenceType: type,
      referenceId,
      isPaid,
      paymentStatus: payment?.status ?? null,
      paymentMethod: payment?.method ?? null,
      amountCdf: payment?.amountCdf ?? null,
      escrowHeld: payment?.escrowHeld ?? false,
      payoutReleased: payment?.payoutReleased ?? false,
      fundsFrozen: payment?.fundsFrozen ?? false,
      cashDisputed: Boolean(payment?.cashDisputedAt),
      passengerClaimedPaid: Boolean(payment?.passengerClaimedPaidAt),
    };
  }

  async getServicePaymentStatuses(referenceType: string, referenceIds: string[]) {
    const type = referenceType.toUpperCase();
    const unique = [...new Set(referenceIds.filter(Boolean))];
    const payments = await this.prisma.servicePayment.findMany({
      where: { referenceType: type, referenceId: { in: unique } },
    });
    const byId = new Map(payments.map((p) => [p.referenceId, p]));
    const result: Record<
      string,
      {
        referenceType: string;
        referenceId: string;
        isPaid: boolean;
        paymentStatus: string | null;
        paymentMethod: string | null;
        amountCdf: number | null;
        escrowHeld: boolean;
        payoutReleased: boolean;
        fundsFrozen: boolean;
        cashDisputed: boolean;
        passengerClaimedPaid: boolean;
      }
    > = {};
    for (const referenceId of unique) {
      const payment = byId.get(referenceId);
      result[referenceId] = {
        referenceType: type,
        referenceId,
        isPaid: payment?.status === PaymentStatus.COMPLETED,
        paymentStatus: payment?.status ?? null,
        paymentMethod: payment?.method ?? null,
        amountCdf: payment?.amountCdf ?? null,
        escrowHeld: payment?.escrowHeld ?? false,
        payoutReleased: payment?.payoutReleased ?? false,
        fundsFrozen: payment?.fundsFrozen ?? false,
        cashDisputed: Boolean(payment?.cashDisputedAt),
        passengerClaimedPaid: Boolean(payment?.passengerClaimedPaidAt),
      };
    }
    return result;
  }

  private formatPaymentDetail(payment: {
    method: PaymentMethod;
    status: PaymentStatus;
    amountCdf: number;
    providerRef: string | null;
    updatedAt: Date;
    currency?: string | null;
    amountUsdCents?: number | null;
  }) {
    return {
      method: payment.method,
      status: payment.status,
      amountCdf: payment.amountCdf,
      ...(payment.currency === 'USD' && payment.amountUsdCents
        ? { currency: 'USD', amountUsd: payment.amountUsdCents / 100 }
        : {}),
      providerRef: payment.providerRef,
      paidAt: payment.status === PaymentStatus.COMPLETED ? payment.updatedAt.toISOString() : null,
    };
  }

  async getRidePaymentDetail(rideId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { rideId } });
    if (!payment) return null;
    return this.formatPaymentDetail(payment);
  }

  async getServicePaymentDetail(referenceType: string, referenceId: string) {
    const type = referenceType.toUpperCase();
    const payment = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (!payment) return null;
    return this.formatPaymentDetail(payment);
  }

  async findPassengerUnpaidRide(passengerId: string) {
    try {
      const res = await fetch(serviceUrl('ride', `/internal/passengers/${passengerId}/unpaid-ride`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { ride: Record<string, unknown> | null };
      return data.ride;
    } catch {
      return null;
    }
  }

  /** Paiements espèces en attente de confirmation PIN (chauffeur) — courses et services. */
  async findDriverPendingCashRide(driverUserId: string) {
    const ridePending = await this.prisma.payment.findMany({
      where: { method: PaymentMethod.CASH, status: PaymentStatus.PENDING },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });
    for (const payment of ridePending) {
      const rideId = payment.rideId;
      if (!rideId) continue;
      try {
        const ride = await pendingCashLookup(`ride:${rideId}`, () => this.fetchRide(rideId));
        if (ride.driverId !== driverUserId) continue;
        if (this.resolveRideStatus(ride) !== 'COMPLETED') continue;
        return {
          rideId,
          referenceType: 'RIDE',
          referenceId: rideId,
          pendingCash: true,
          paymentMethod: 'CASH',
          amountCdf: payment.amountCdf,
          ride: {
            id: rideId,
            status: 'COMPLETED',
            pickupAddress: ride.pickupAddress,
            dropoffAddress: ride.dropoffAddress,
            priceCdf: ride.finalFareCdf ?? ride.estimatedFareCdf ?? ride.priceCdf ?? payment.amountCdf,
            isPaid: false,
            paymentStatus: payment.status,
          },
        };
      } catch {
        continue;
      }
    }

    const servicePending = await this.prisma.servicePayment.findMany({
      where: { method: PaymentMethod.CASH, status: PaymentStatus.PENDING },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });
    for (const payment of servicePending) {
      try {
        const info = await pendingCashLookup(`svc:${payment.referenceType}:${payment.referenceId}`, () =>
          this.fetchServicePaymentInfo(payment.referenceType, payment.referenceId),
        );
        if (info.driverId !== driverUserId) continue;
        // Cancelled / return-to-sender / non-delivered must not prompt « Cash reçu ».
        const status = String(info.status ?? '').toUpperCase();
        if (status === 'CANCELLED' || !info.paymentReady) continue;
        const type = String(payment.referenceType ?? '').toUpperCase();
        if (type === 'DELIVERY' && status !== 'DELIVERED') continue;
        if (type === 'ERRAND' && status !== 'COMPLETED') continue;
        return {
          referenceType: payment.referenceType,
          referenceId: payment.referenceId,
          pendingCash: true,
          paymentMethod: 'CASH',
          amountCdf: payment.amountCdf,
          service: {
            id: payment.referenceId,
            type: payment.referenceType,
            title: info.title ?? payment.referenceType,
            amountCdf: payment.amountCdf,
            isPaid: false,
            paymentStatus: payment.status,
          },
        };
      } catch {
        continue;
      }
    }

    return { ride: null, pendingCash: false };
  }

  /**
   * Void leftover CASH PENDING after cancel / return-to-sender so the driver
   * is not prompted to collect the full order amount.
   */
  async cancelPendingCashService(referenceType: string, referenceId: string, reason?: string) {
    const type = referenceType.toUpperCase();
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (!existing) return { success: true, cancelled: false };
    if (existing.method !== PaymentMethod.CASH || existing.status !== PaymentStatus.PENDING) {
      return { success: true, cancelled: false, status: existing.status };
    }
    const payment = await this.prisma.servicePayment.update({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      data: {
        status: PaymentStatus.FAILED,
        failureReason: reason?.slice(0, 240) || 'Livraison annulée — encaissement espèces annulé.',
      },
    });
    return { success: true, cancelled: true, payment };
  }

  /** Void leftover ride Payment CASH PENDING after cancel (hygiene / race). */
  async cancelPendingCashRide(rideId: string, reason?: string) {
    const existing = await this.prisma.payment.findUnique({ where: { rideId } });
    if (!existing) return { success: true, cancelled: false };
    if (existing.method !== PaymentMethod.CASH || existing.status !== PaymentStatus.PENDING) {
      return { success: true, cancelled: false, status: existing.status };
    }
    const payment = await this.prisma.payment.update({
      where: { rideId },
      data: {
        status: PaymentStatus.FAILED,
        failureReason: reason?.slice(0, 240) || 'Course annulée — encaissement espèces annulé.',
      },
    });
    return { success: true, cancelled: true, payment };
  }

  /**
   * Passenger cancelled the STK PIN sheet (or gave up waiting). Mark MM PENDING
   * as FAILED so a later retry can start a fresh C2B (no sticky Cancel loop).
   */
  async cancelPendingMobileMoneyRide(rideId: string, userId: string, reason?: string) {
    const existing = await this.prisma.payment.findUnique({ where: { rideId } });
    if (!existing || existing.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (!MOBILE_MONEY_METHODS.has(existing.method) || existing.status !== PaymentStatus.PENDING) {
      return { success: true, cancelled: false, status: existing.status };
    }
    const payment = await this.prisma.payment.update({
      where: { rideId },
      data: {
        status: PaymentStatus.FAILED,
        failureReason:
          reason?.slice(0, 240) ||
          'Paiement Mobile Money annulé par le passager (PIN refusé ou attente stoppée).',
      },
    });
    await this.releasePayLock('RIDE', rideId).catch(() => undefined);
    return { success: true, cancelled: true, payment };
  }

  async cancelPendingMobileMoneyService(
    referenceType: string,
    referenceId: string,
    userId: string,
    reason?: string,
  ) {
    const type = referenceType.toUpperCase();
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (!existing || existing.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    if (!MOBILE_MONEY_METHODS.has(existing.method) || existing.status !== PaymentStatus.PENDING) {
      return { success: true, cancelled: false, status: existing.status };
    }
    const payment = await this.prisma.servicePayment.update({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
      data: {
        status: PaymentStatus.FAILED,
        failureReason:
          reason?.slice(0, 240) ||
          'Paiement Mobile Money annulé par le passager (PIN refusé ou attente stoppée).',
      },
    });
    await this.releasePayLock(type, referenceId).catch(() => undefined);
    return { success: true, cancelled: true, payment };
  }

  getDriverCashDebtSummary(driverUserId: string) {
    return this.debtLedger.getSummary(driverUserId);
  }

  settleDriverCashDebtFromWallet(driverUserId: string) {
    return this.debtLedger.settleFromWallet(driverUserId);
  }

  createCashDebtCashRequest(driverUserId: string) {
    return this.debtLedger.createCashPaymentRequest(driverUserId);
  }

  getActiveCashDebtCashRequest(driverUserId: string) {
    return this.debtLedger.getActiveCashPaymentRequest(driverUserId);
  }

  getCashDebtCashRequestStatus(driverUserId: string, requestId: string) {
    return this.debtLedger.getCashPaymentRequestStatus(driverUserId, requestId);
  }

  /**
   * Webhook / poll completion for async Mobile Money (SerdiPay / Africa's Talking).
   * Idempotent: already COMPLETED/FAILED returns without side effects.
   */
  async completeMobileMoneyFromWebhook(
    providerRef: string,
    outcome: 'COMPLETED' | 'FAILED',
    message?: string,
    altRefs: string[] = [],
    confirmedAmountCdf?: number,
    /** Montant brut de l'agrégateur : lu en dollars pour un paiement de service en USD. */
    confirmedAmountRaw?: unknown,
  ) {
    const refs = [
      ...new Set(
        [providerRef, ...altRefs]
          .flatMap((r) => expandProviderRefKeys(r ?? ''))
          .filter(Boolean),
      ),
    ];
    if (refs.length === 0) {
      return { success: false, message: 'providerRef manquant' };
    }

    if (this.hubPayments?.isEnabled()) {
      for (const ref of refs) {
        const hub = await this.hubPayments.finalizeFromAggregator(
          ref,
          outcome,
          message,
          confirmedAmountCdf,
        );
        if (hub.found) {
          return { success: true, kind: 'HUB', ...hub };
        }
      }
    }

    const ridePayment = await this.prisma.payment.findFirst({
      where: { providerRef: { in: refs } },
      orderBy: { updatedAt: 'desc' },
    });
    if (ridePayment && MOBILE_MONEY_METHODS.has(ridePayment.method)) {
      if (ridePayment.status === PaymentStatus.FAILED && outcome === 'COMPLETED') {
        return this.recoverLateRideMobileMoney(ridePayment, confirmedAmountCdf, confirmedAmountRaw);
      }
      if (ridePayment.status === PaymentStatus.COMPLETED || ridePayment.status === PaymentStatus.FAILED) {
        return {
          success: true,
          kind: 'RIDE',
          alreadyFinal: true,
          status: ridePayment.status,
          rideId: ridePayment.rideId,
        };
      }
      if (ridePayment.status !== PaymentStatus.PENDING) {
        return { success: false, message: `Statut course inattendu: ${ridePayment.status}` };
      }

      const amountReject = this.paidAmountMismatchReason(
        'course',
        ridePayment,
        confirmedAmountCdf,
        confirmedAmountRaw,
        ridePayment.rideId,
      );
      const effectiveOutcome = amountReject ? 'FAILED' : outcome;
      const failureReason = amountReject
        ? amountReject
        : outcome === 'FAILED'
          ? message ?? 'Paiement Mobile Money refusé'
          : null;
      const nextStatus = effectiveOutcome === 'COMPLETED' ? PaymentStatus.COMPLETED : PaymentStatus.FAILED;
      const claimed = await this.prisma.payment.updateMany({
        where: { id: ridePayment.id, status: PaymentStatus.PENDING },
        data: {
          status: nextStatus,
          failureReason,
        },
      });
      if (claimed.count !== 1) {
        return {
          success: true,
          kind: 'RIDE',
          alreadyFinal: true,
          status: ridePayment.status,
          rideId: ridePayment.rideId,
        };
      }
      if (effectiveOutcome === 'COMPLETED') {
        await this.publishPaymentCompleted({
          rideId: ridePayment.rideId,
          userId: ridePayment.userId,
          amountCdf: ridePayment.amountCdf,
          method: ridePayment.method,
        } as PaymentCompletedPayload);
        await this.creditDriverAfterRidePayment(ridePayment.rideId);
      }
      return { success: true, kind: 'RIDE', status: nextStatus, rideId: ridePayment.rideId };
    }

    const servicePayment = await this.prisma.servicePayment.findFirst({
      where: { providerRef: { in: refs } },
      orderBy: { updatedAt: 'desc' },
    });
    if (servicePayment && MOBILE_MONEY_METHODS.has(servicePayment.method)) {
      if (servicePayment.status === PaymentStatus.FAILED && outcome === 'COMPLETED') {
        return this.recoverLateServiceMobileMoney(servicePayment, confirmedAmountCdf, confirmedAmountRaw);
      }
      if (servicePayment.status === PaymentStatus.COMPLETED || servicePayment.status === PaymentStatus.FAILED) {
        return {
          success: true,
          kind: 'SERVICE',
          alreadyFinal: true,
          status: servicePayment.status,
          referenceType: servicePayment.referenceType,
          referenceId: servicePayment.referenceId,
        };
      }
      if (servicePayment.status !== PaymentStatus.PENDING) {
        return { success: false, message: `Statut service inattendu: ${servicePayment.status}` };
      }

      const amountReject = this.paidAmountMismatchReason(
        'service',
        servicePayment,
        confirmedAmountCdf,
        confirmedAmountRaw,
        `${servicePayment.referenceType}/${servicePayment.referenceId}`,
      );
      const effectiveOutcome = amountReject ? 'FAILED' : outcome;
      const failureReason = amountReject
        ? amountReject
        : outcome === 'FAILED'
          ? message ?? 'Paiement Mobile Money refusé'
          : null;
      const nextStatus = effectiveOutcome === 'COMPLETED' ? PaymentStatus.COMPLETED : PaymentStatus.FAILED;
      const claimed = await this.prisma.servicePayment.updateMany({
        where: { id: servicePayment.id, status: PaymentStatus.PENDING },
        data: {
          status: nextStatus,
          failureReason,
        },
      });
      if (claimed.count !== 1) {
        return {
          success: true,
          kind: 'SERVICE',
          alreadyFinal: true,
          status: servicePayment.status,
          referenceType: servicePayment.referenceType,
          referenceId: servicePayment.referenceId,
        };
      }
      if (effectiveOutcome === 'COMPLETED') {
        let parentRideId: string | undefined;
        if (servicePayment.referenceType.toUpperCase() === 'RIDE_SHARE') {
          const info = await this.fetchServicePaymentInfo(
            servicePayment.referenceType,
            servicePayment.referenceId,
          ).catch(() => null);
          parentRideId = info?.parentRideId ?? undefined;
        }
        await this.publishPaymentCompleted({
          referenceType: servicePayment.referenceType,
          referenceId: servicePayment.referenceId,
          rideId: parentRideId,
          userId: servicePayment.userId,
          amountCdf: servicePayment.amountCdf,
          method: servicePayment.method.toString(),
        });
        await this.creditDriverAfterServicePayment(servicePayment.referenceType, servicePayment.referenceId);
      }
      return {
        success: true,
        kind: 'SERVICE',
        status: nextStatus,
        referenceType: servicePayment.referenceType,
        referenceId: servicePayment.referenceId,
      };
    }

    const topUp = await this.walletService.completePendingTopUp(
      refs[0],
      outcome,
      message,
      refs.slice(1),
      confirmedAmountCdf,
      confirmedAmountRaw,
    );
    if (topUp.found) {
      return { success: true, kind: 'TOPUP', ...topUp };
    }

    if (outcome === 'FAILED') {
      const payout = await this.walletService.refundFailedPayout(refs, message);
      if (payout.found) {
        return { success: true, kind: 'PAYOUT', ...payout };
      }
    }

    this.logger.warn(`Webhook Mobile Money: aucune intention pour providerRef=${refs.join(',')}`);
    return { success: false, message: 'Référence Mobile Money inconnue' };
  }

  /**
   * The operator confirms a ride payment that SENGA already marked FAILED — typically the
   * passenger tapped « Annuler » in the app, then still entered the PIN on the phone. The
   * money did arrive, so the ride becomes paid and the driver is credited as usual.
   * Only signed callbacks reach this path (unsigned ones never finalize local payments).
   * Not recovered: a payment refused by the amount check, or a wrong amount now.
   */
  private async recoverLateRideMobileMoney(
    row: {
      id: string;
      rideId: string;
      userId: string;
      amountCdf: number;
      method: PaymentMethod;
      status: PaymentStatus;
      providerRef: string | null;
      failureReason: string | null;
      currency?: string | null;
      amountUsdCents?: number | null;
    },
    confirmedAmountCdf?: number,
    confirmedAmountRaw?: unknown,
  ): Promise<LateMobileMoneyResult> {
    const unchanged: LateMobileMoneyResult = { success: true, kind: 'RIDE', alreadyFinal: true, status: row.status, rideId: row.rideId };
    if (isMobileMoneyAmountMismatchReason(row.failureReason)) return unchanged;
    if (this.paidAmountMismatchReason('course', row, confirmedAmountCdf, confirmedAmountRaw, row.rideId)) {
      return unchanged;
    }
    // Same attempt only: a retry since then carries a new providerRef.
    const claimed = await this.prisma.payment.updateMany({
      where: { id: row.id, status: PaymentStatus.FAILED, providerRef: row.providerRef },
      data: { status: PaymentStatus.COMPLETED, failureReason: null },
    });
    if (claimed.count !== 1) return unchanged;
    this.logger.warn(
      `Late Mobile Money success recovered ride=${row.rideId} amount=${row.amountCdf} (was: ${row.failureReason ?? 'FAILED'})`,
    );
    await this.publishPaymentCompleted({
      rideId: row.rideId,
      userId: row.userId,
      amountCdf: row.amountCdf,
      method: row.method,
    } as PaymentCompletedPayload);
    await this.creditDriverAfterRidePayment(row.rideId);
    return { success: true, kind: 'RIDE', status: PaymentStatus.COMPLETED, rideId: row.rideId, lateSuccess: true };
  }

  /** Same as recoverLateRideMobileMoney for delivery, rental, moving, carpool seats… */
  private async recoverLateServiceMobileMoney(
    row: {
      id: string;
      referenceType: string;
      referenceId: string;
      userId: string;
      amountCdf: number;
      method: PaymentMethod;
      status: PaymentStatus;
      providerRef: string | null;
      failureReason: string | null;
      currency?: string | null;
      amountUsdCents?: number | null;
    },
    confirmedAmountCdf?: number,
    confirmedAmountRaw?: unknown,
  ): Promise<LateMobileMoneyResult> {
    const unchanged: LateMobileMoneyResult = {
      success: true,
      kind: 'SERVICE',
      alreadyFinal: true,
      status: row.status,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
    };
    if (isMobileMoneyAmountMismatchReason(row.failureReason)) return unchanged;
    const label = `${row.referenceType}/${row.referenceId}`;
    if (this.paidAmountMismatchReason('service', row, confirmedAmountCdf, confirmedAmountRaw, label)) {
      return unchanged;
    }
    // Unreachable ride-service → throw: the callback is answered with an error and retried.
    const info = await this.fetchServicePaymentInfo(row.referenceType, row.referenceId);
    if (/CANCEL|REJECT|EXPIRE/i.test(info.status ?? '')) {
      // The service no longer exists: the money goes back to the customer's SENGA wallet.
      const refunded = await this.prisma.servicePayment.updateMany({
        where: { id: row.id, status: PaymentStatus.FAILED, providerRef: row.providerRef },
        data: {
          status: PaymentStatus.REFUNDED,
          failureReason: 'Paiement Mobile Money reçu après annulation — remboursé sur le portefeuille SENGA.',
        },
      });
      if (refunded.count !== 1) return unchanged;
      await this.walletService.credit(
        row.userId,
        row.amountCdf,
        `Remboursement paiement reçu après annulation — ${row.referenceType} ${row.referenceId.slice(0, 8)}`,
        `MM_LATE_REFUND:${row.referenceType.toUpperCase()}:${row.referenceId}`,
      );
      this.logger.warn(`Late Mobile Money success on cancelled ${label}: ${row.amountCdf} CDF refunded to wallet`);
      return { ...unchanged, alreadyFinal: false, status: PaymentStatus.REFUNDED, lateSuccess: true };
    }
    const claimed = await this.prisma.servicePayment.updateMany({
      where: { id: row.id, status: PaymentStatus.FAILED, providerRef: row.providerRef },
      data: { status: PaymentStatus.COMPLETED, failureReason: null },
    });
    if (claimed.count !== 1) return unchanged;
    this.logger.warn(
      `Late Mobile Money success recovered ${label} amount=${row.amountCdf} (was: ${row.failureReason ?? 'FAILED'})`,
    );
    const parentRideId =
      row.referenceType.toUpperCase() === 'RIDE_SHARE' ? info.parentRideId ?? undefined : undefined;
    await this.publishPaymentCompleted({
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      rideId: parentRideId,
      userId: row.userId,
      amountCdf: row.amountCdf,
      method: row.method.toString(),
    });
    await this.creditDriverAfterServicePayment(row.referenceType, row.referenceId);
    return {
      success: true,
      kind: 'SERVICE',
      status: PaymentStatus.COMPLETED,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      lateSuccess: true,
    };
  }

  /** USD service payment (ex. courant Enka) : montant à encaisser en centimes, sinon null. */
  private serviceUsdCents(info: { currency?: string; amountUsd?: number }): number | null {
    if (String(info.currency ?? '').toUpperCase() !== 'USD') return null;
    const cents = Math.round(Number(info.amountUsd) * 100);
    return Number.isFinite(cents) && cents > 0 ? cents : null;
  }

  /** Contrôle du montant payé : en dollars (montant brut) pour un paiement USD, sinon en FC. */
  private paidAmountMismatchReason(
    kind: 'course' | 'service',
    row: { amountCdf: number; currency?: string | null; amountUsdCents?: number | null },
    confirmedAmountCdf: number | undefined,
    confirmedAmountRaw: unknown,
    refLabel: string,
  ): string | null {
    if (row.currency !== 'USD' || !row.amountUsdCents) {
      return this.mobileMoneyAmountMismatchReason(kind, row.amountCdf, confirmedAmountCdf, refLabel);
    }
    const expected = row.amountUsdCents / 100;
    const confirmed = parseHubConfirmedAmount(confirmedAmountRaw, 'USD');
    const decision = hubAmountDecision(expected, confirmed, 'USD');
    if (decision === 'ok' || decision === 'unknown') return null;
    this.logger.error(`Ride/service MM USD amount mismatch kind=${kind} ref=${refLabel} expected=${expected} paid=${confirmed} decision=${decision}`);
    return hubAmountMismatchMessage(expected, confirmed as number, decision, 'USD');
  }

  /**
   * Fail-closed amount check for ride/service MM webhooks (same policy as top-ups).
   * Missing confirmed amount → allow; underpay / large overpay → reject; small
   * operator fee above the intention → allow (no extra credit).
   */
  private mobileMoneyAmountMismatchReason(
    kind: 'course' | 'service',
    expectedCdf: number,
    confirmedAmountCdf: number | undefined,
    refLabel: string,
  ): string | null {
    const decision = mobileMoneyAmountDecision(expectedCdf, confirmedAmountCdf);
    if (decision === 'ok' || decision === 'unknown') return null;
    const paid = Math.round(confirmedAmountCdf as number);
    this.logger.error(
      `Ride/service MM amount mismatch kind=${kind} ref=${refLabel} expected=${expectedCdf} paid=${paid} decision=${decision}`,
    );
    return mobileMoneyAmountMismatchMessage(expectedCdf, paid, decision, `tarif ${kind}`);
  }

  async getPassengerRidePaymentStatus(rideId: string, userId: string) {
    const ride = await this.fetchRide(rideId);
    if (ride.passengerId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    const payment = await this.prisma.payment.findUnique({ where: { rideId } });
    return {
      rideId,
      status: payment?.status ?? null,
      method: payment?.method ?? null,
      providerRef: payment?.providerRef ?? null,
      isPaid: payment?.status === PaymentStatus.COMPLETED,
      pendingMobileMoney:
        payment?.status === PaymentStatus.PENDING && MOBILE_MONEY_METHODS.has(payment.method),
      pendingCash:
        payment?.status === PaymentStatus.PENDING && payment.method === PaymentMethod.CASH,
      cashDisputed: Boolean(payment?.cashDisputedAt),
      passengerClaimedPaid: Boolean(payment?.passengerClaimedPaidAt),
      failureReason: payment?.failureReason ?? null,
      amountCdf: payment?.amountCdf ?? null,
    };
  }

  async getPassengerServicePaymentStatus(referenceType: string, referenceId: string, userId: string) {
    const type = referenceType.toUpperCase();
    const payment = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (payment && payment.userId !== userId) {
      throw new MovaHttpException(MovaErrorCode.AUTH_UNAUTHORIZED, HttpStatus.FORBIDDEN);
    }
    return {
      referenceType: type,
      referenceId,
      status: payment?.status ?? null,
      method: payment?.method ?? null,
      providerRef: payment?.providerRef ?? null,
      isPaid: payment?.status === PaymentStatus.COMPLETED,
      pendingMobileMoney:
        !!payment &&
        payment.status === PaymentStatus.PENDING &&
        MOBILE_MONEY_METHODS.has(payment.method),
      pendingCash:
        !!payment &&
        payment.status === PaymentStatus.PENDING &&
        payment.method === PaymentMethod.CASH,
      cashDisputed: Boolean(payment?.cashDisputedAt),
      passengerClaimedPaid: Boolean(payment?.passengerClaimedPaidAt),
      failureReason: payment?.failureReason ?? null,
      amountCdf: payment?.amountCdf ?? null,
      escrowHeld: payment?.escrowHeld ?? false,
      payoutReleased: payment?.payoutReleased ?? false,
      fundsFrozen: payment?.fundsFrozen ?? false,
    };
  }

  /**
   * Escrow ledger: collect is already on ServicePayment.
   * RELEASE = PIN/receipt split. REFUND = cancel before pickup.
   * PARTIAL = cancel after pickup / return-to-sender (courier fee only, no restaurant).
   * FREEZE = PIN timeout / dispute — no auto-payout.
   * RECORD = errand wallet hold already taken; mark COMPLETED + escrowHeld.
   */
  async settleEscrow(
    referenceType: string,
    referenceId: string,
    body: {
      action: 'RELEASE' | 'REFUND' | 'PARTIAL' | 'FREEZE' | 'RECORD' | 'CREDIT_RESTAURANT';
      userId?: string;
      amountCdf?: number;
      method?: PaymentMethod | string;
      courierFeeCdf?: number;
      refundCdf?: number;
      reason?: string;
    },
  ) {
    const type = referenceType.toUpperCase();
    const existing = await this.prisma.servicePayment.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });

    if (body.action === 'RECORD') {
      const amountCdf = Math.round(body.amountCdf ?? existing?.amountCdf ?? 0);
      const userId = body.userId ?? existing?.userId;
      if (!userId || amountCdf <= 0) {
        throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Séquestre : montant ou utilisateur manquant.');
      }
      const payment = await this.prisma.servicePayment.upsert({
        where: { referenceType_referenceId: { referenceType: type, referenceId } },
        create: {
          referenceType: type,
          referenceId,
          userId,
          amountCdf,
          method: PaymentMethod.WALLET,
          status: PaymentStatus.COMPLETED,
          providerRef: `wallet_escrow_${type}:${referenceId}`,
          escrowHeld: true,
          payoutReleased: false,
        },
        update: {
          status: PaymentStatus.COMPLETED,
          amountCdf,
          escrowHeld: true,
          failureReason: null,
        },
      });
      return { success: true, action: 'RECORD', payment };
    }

    if (!existing) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Aucun séquestre pour cette commande.');
    }
    if (existing.fundsFrozen && body.action !== 'FREEZE') {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_FAILED,
        undefined,
        'Fonds gelés — intervention support requise. Aucun versement automatique.',
      );
    }

    if (body.action === 'CREDIT_RESTAURANT') {
      if (existing.status !== PaymentStatus.COMPLETED) {
        throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Séquestre non confirmé.');
      }
      const result = await this.foodPayouts.creditRestaurantSharesOnly(referenceId);
      return { success: true, action: 'CREDIT_RESTAURANT', ...result };
    }

    if (body.action === 'FREEZE') {
      const payment = await this.prisma.servicePayment.update({
        where: { id: existing.id },
        data: { fundsFrozen: true, failureReason: body.reason ?? 'Fonds gelés (délai PIN / litige)' },
      });
      return { success: true, action: 'FREEZE', payment };
    }

    if (body.action === 'RELEASE') {
      if (existing.payoutReleased) {
        return { success: true, action: 'RELEASE', already: true, payment: existing };
      }
      if (existing.status !== PaymentStatus.COMPLETED) {
        throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Séquestre non confirmé.');
      }
      if (existing.method === PaymentMethod.WALLET) {
        await this.walletService.captureHold(type, referenceId);
      }
      await this.creditDriverAfterServicePayment(type, referenceId, { releaseEscrow: true });
      const payment = await this.prisma.servicePayment.update({
        where: { id: existing.id },
        data: { payoutReleased: true, fundsFrozen: false },
      });
      return { success: true, action: 'RELEASE', payment };
    }

    if (body.action === 'REFUND') {
      if (existing.payoutReleased) {
        throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, 'Le versement a déjà été libéré.');
      }
      if (existing.method === PaymentMethod.WALLET) {
        const released = await this.walletService.releaseHold(type, referenceId);
        if (!released.released) {
          await this.walletService.credit(
            existing.userId,
            existing.amountCdf,
            body.reason ?? `Remboursement ${type} ${referenceId}`,
            `ESCROW_REFUND:${type}:${referenceId}`,
          );
        }
      } else if (MOBILE_MONEY_METHODS.has(existing.method)) {
        // Only credit SENGA wallet when the hub/aggregator actually collected funds.
        // SerdiPay « Failed » + local COMPLETED previously minted free wallet balance on cancel.
        const mmCollected = await this.assertMobileMoneyCollectSucceeded(
          existing.providerRef,
          existing.status,
        );
        if (mmCollected) {
          await this.walletService.credit(
            existing.userId,
            existing.amountCdf,
            body.reason ?? `Remboursement ${type} ${referenceId}`,
            `ESCROW_REFUND:${type}:${referenceId}`,
          );
        } else {
          this.logger.warn(
            `Escrow REFUND ${type}/${referenceId}: MM not confirmed COMPLETED on hub — no wallet credit ` +
              `(providerRef=${existing.providerRef ?? 'n/a'} localStatus=${existing.status})`,
          );
        }
      } else {
        // CASH / other: no wallet movement on cancel before pickup.
      }
      const payment = await this.prisma.servicePayment.update({
        where: { id: existing.id },
        data: { status: PaymentStatus.REFUNDED, payoutReleased: false, failureReason: body.reason ?? 'Remboursé' },
      });
      return { success: true, action: 'REFUND', payment };
    }

    if (body.action === 'PARTIAL') {
      if (existing.payoutReleased) {
        return { success: true, action: 'PARTIAL', already: true, payment: existing };
      }
      const courierFeeCdf = Math.max(0, Math.round(body.courierFeeCdf ?? 0));
      const refundCdf = Math.max(0, Math.round(body.refundCdf ?? existing.amountCdf - courierFeeCdf));
      if (existing.method === PaymentMethod.WALLET) {
        if (courierFeeCdf > 0) {
          await this.walletService.captureHold(type, referenceId, courierFeeCdf);
        } else {
          await this.walletService.releaseHold(type, referenceId);
        }
      } else if (refundCdf > 0 && MOBILE_MONEY_METHODS.has(existing.method)) {
        const mmCollected = await this.assertMobileMoneyCollectSucceeded(
          existing.providerRef,
          existing.status,
        );
        if (mmCollected) {
          await this.walletService.credit(
            existing.userId,
            refundCdf,
            body.reason ?? `Remboursement partiel ${type} ${referenceId}`,
            `ESCROW_REFUND:${type}:${referenceId}`,
          );
        } else {
          this.logger.warn(
            `Escrow PARTIAL ${type}/${referenceId}: MM not confirmed COMPLETED — no wallet credit`,
          );
        }
      }
      // CASH : le livreur a déjà l'argent en main — pas de crédit wallet retirable.
      if (courierFeeCdf > 0 && existing.method !== PaymentMethod.CASH) {
        const info = await this.fetchServicePaymentInfo(type, referenceId).catch(() => null);
        if (info?.driverId) {
          await this.driverPayouts.creditPayout(info.driverId, {
            referenceType: type,
            referenceId,
            driverNetCdf: courierFeeCdf,
          });
        }
      }
      const payment = await this.prisma.servicePayment.update({
        where: { id: existing.id },
        data: {
          payoutReleased: true,
          failureReason: body.reason ?? 'Règlement partiel (annulation après enlèvement)',
        },
      });
      return { success: true, action: 'PARTIAL', courierFeeCdf, refundCdf, payment };
    }

    throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Action séquestre inconnue.');
  }

  /**
   * MM escrow refund may credit the SENGA wallet only if funds were actually collected.
   * Prefer live hub status; fall back to local COMPLETED only when hub is unreachable
   * is not allowed — fail closed (no credit) unless hub confirms COMPLETED.
   */
  private async assertMobileMoneyCollectSucceeded(
    providerRef: string | null | undefined,
    localStatus: PaymentStatus,
  ): Promise<boolean> {
    const ref = providerRef?.trim();
    if (!ref || ref.startsWith('cash_') || ref.startsWith('wallet_')) return false;
    const get = (key: string) => this.config.get<string>(key);
    if (!isAfrisoftPayHubClientConfigured(get)) {
      this.logger.warn('MM escrow refund: hub client not configured — refusing wallet credit');
      return false;
    }
    try {
      const remote = await afrisoftPayHubGetPayment(get, ref);
      if (remote.status === 'COMPLETED') return true;
      this.logger.warn(
        `MM escrow refund: hub status=${remote.status ?? '?'} success=${remote.success} for ${ref}`,
      );
      return false;
    } catch (e) {
      this.logger.warn(
        `MM escrow refund: hub lookup failed for ${ref} — refusing wallet credit (${(e as Error).message})`,
      );
      // Even if local said COMPLETED, do not mint wallet without hub confirmation.
      void localStatus;
      return false;
    }
  }
}
