import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomInt, randomUUID } from 'crypto';
import {
  MOVA_PLATFORM_USER_ID,
  MovaErrorCode,
  MovaHttpException,
  RedisService,
  ADMIN_CLEAR_VIRTUAL_APPORT_3000_REF,
  CLAWBACK_OPEN_CASH_FEE_ACCRUAL_REF,
  INTERNAL_API_KEY,
  REVERSE_VIRTUAL_TREASURY_FLOAT_REF,
  SMS_UNAVAILABLE_USER_MESSAGE,
  TEST_OTP_CODE,
  afrisoftHubReference,
  afrisoftPayHubGetPayment,
  afrisoftPayHubInitiatePayout,
  afrisoftSmsHubSendSms,
  currentRequestLanguage,
  translateServerText,
  formatCdf,
  isAfrisoftHubAsyncRef,
  isAfrisoftPayHubClientConfigured,
  isAfrisoftPayHubMode,
  isAfrisoftSmsHubClientConfigured,
  isMockOtpAllowed,
  isTestOtpAllowedForPhone,
  mapSmsDeliveryFailureToUserMessage,
  maskEmail,
  normalizePhoneRdc,
  rdcC2bPendingUserMessageFr,
  rdcMobileMoneyOperatorMismatchFr,
  SERDIPAY_MIN_AMOUNT_CDF,
  serdiPaySanitizeSmsText,
  serviceUrl,
  timingSafeEqualString,
  validatePhoneRdc,
  type MobileMoneyOperator,
  fetchDemoAccountIds,
  isProductionRuntime,
  kinshasaClock,
  MOVA_EVENTS,
  normalizeWalletWithdrawConfig,
  type PaymentReminderPayload,
  formatUsdCentsFr,
  type ClientAppId,
} from '@mova/shared';
import { platformCreditsNotVoided, treasuryShares } from '../ledger/platform-income.util';
import { PaymentMethod, PaymentStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isPrismaUniqueViolation } from '../prisma/prisma-errors';
import { initiateViaGateway } from '../payments/payment-providers';
import {
  mobileMoneyAmountDecision,
  mobileMoneyAmountMismatchMessage,
} from '../payments/provider-ref.util';
import { hubAmountDecision, hubAmountMismatchMessage, parseHubConfirmedAmount } from '../hub/hub-amount';
import { CDF_MONEY_FIELDS, quoteUsdTopUp, usdMoneyFields, wantsUsd, type MoneyChoice } from '../payments/pay-in-usd';

const TOPUP_LOCK_PREFIX = 'wallet:topup:';
const TOPUP_LOCK_TTL_SEC = 60;
const WITHDRAW_LOCK_PREFIX = 'wallet:withdraw:';
const WITHDRAW_LOCK_TTL_SEC = 45;
const WITHDRAW_OTP_PREFIX = 'wallet:withdraw-otp:';
const WITHDRAW_OTP_CD_PREFIX = 'wallet:withdraw-otp-cd:';
const WITHDRAW_OTP_PHONE_CD_PREFIX = 'wallet:withdraw-otp-phone-cd:';
/** Withdrawals to another number: PIN failures (lock) and the amount already sent today. */
const WITHDRAW_PIN_FAIL_PREFIX = 'wallet:withdraw-pin-fail:';
const WITHDRAW_PIN_MAX_FAILS = 5;
const WITHDRAW_PIN_LOCK_SEC = 30 * 60;
const OTHER_NUMBER_DAY_PREFIX = 'wallet:withdraw-other-number:';
const WITHDRAW_OTP_HOUR_PREFIX = 'wallet:withdraw-otp-hr:';
const WITHDRAW_OTP_TTL_SEC = 10 * 60;
const WITHDRAW_OTP_COOLDOWN_SEC = 45;
const WITHDRAW_OTP_HOUR_LIMIT = 5;
const STALE_PAYOUT_MIN_AGE_MS = 15 * 60 * 1000;
/** Marks a withdrawal whose hub answer was lost: refunded only once the hub confirms it failed or never got it. */
export const PAYOUT_UNCONFIRMED_MARK = '(à vérifier auprès du hub)';
/** Marks a top-up the user cancelled in the app: a late operator success still credits it. */
export const TOPUP_USER_CANCEL_MARK = "— annulée par l'utilisateur";

/**
 * Temporary founder mode while SMS credits are unavailable:
 * skip real SMS OTP for ALL accounts (passengers, drivers, partners).
 * Default OFF. Re-enable OTP: WITHDRAW_SKIP_OTP=false (or unset) + restart payment-service.
 * Optional WITHDRAW_STANDING_OTP (default 000000) — code clients may type when the UI asks for OTP.
 */
function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

let withdrawSkipOtpLogged = false;

/** @internal test helper */
export function __resetWithdrawSkipOtpLogForTests(): void {
  withdrawSkipOtpLogged = false;
}

type WithdrawOtpChallenge = {
  h: string;
  p: string;
  a: number;
  v: string;
};

const withdrawOtpMemory = new Map<string, { value: string; expiresAtMs: number }>();

/** @internal test helper */
export function __resetWithdrawOtpMemoryForTests(): void {
  withdrawOtpMemory.clear();
}

function hashWithdrawOtp(code: string): string {
  return createHash('sha256').update(String(code ?? '').replace(/\s/g, '')).digest('hex');
}

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private envGetter = (key: string) => this.config.get<string>(key);

  private isMockPayments() {
    return this.config.get('MOCK_PAYMENTS') === 'true';
  }

  /** Env WITHDRAW_SKIP_OTP=true — temporary production bypass for every account (until SMS credits). */
  isWithdrawOtpSkipped(): boolean {
    const skip = envTruthy(this.config.get<string>('WITHDRAW_SKIP_OTP'));
    if (skip && !withdrawSkipOtpLogged) {
      withdrawSkipOtpLogged = true;
      this.logger.warn(
        'WITHDRAW_SKIP_OTP=true — retraits sans SMS pour TOUS les clients (code de secours 000000). ' +
          'Réactiver l’OTP SMS : WITHDRAW_SKIP_OTP=false ou unset, puis redémarrer payment-service.',
      );
    }
    return skip;
  }

  /** Standing 6-digit code while SMS is down (only when WITHDRAW_SKIP_OTP is on). */
  getWithdrawStandingOtp(): string | null {
    if (!this.isWithdrawOtpSkipped()) return null;
    const raw = (this.config.get<string>('WITHDRAW_STANDING_OTP') ?? '000000').trim();
    return /^\d{6}$/.test(raw) ? raw : '000000';
  }

  /** NODE_ENV=production or a real AfriSoft / Render host — never simulate money. */
  private isProductionLike(): boolean {
    if (this.config.get('NODE_ENV') === 'production') return true;
    const hosts = [
      this.config.get<string>('RENDER_EXTERNAL_URL'),
      this.config.get<string>('RENDER_EXTERNAL_HOSTNAME'),
      this.config.get<string>('AFRISOFT_PAY_HUB_URL'),
      this.config.get<string>('PAY_HUB_URL'),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return /afri-soft\.com|onrender\.com|serdipay\.com/.test(hosts);
  }

  private assertMockAllowed() {
    if (this.isProductionLike() || this.config.get('NODE_ENV') === 'production') {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        undefined,
        'Crédit simulé / MOCK interdit en production. Le portefeuille n’est crédité qu’après confirmation hub/webhook.',
      );
    }
    if (this.isMockPayments()) return;
    throw new MovaHttpException(
      MovaErrorCode.INTERNAL_ERROR,
      undefined,
      'MOCK_PAYMENTS n’est pas activé — recharge simulée refusée.',
    );
  }

  private assertPositiveIntAmount(amountCdf: number, label = 'Montant') {
    if (!Number.isInteger(amountCdf) || amountCdf < 1) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        `${label} invalide : entier ≥ 1 requis.`,
      );
    }
  }

  private async findExistingLedger(reference: string, type: string) {
    if (!reference.trim()) return null;
    return this.prisma.walletTransaction.findFirst({
      where: { reference, type },
      orderBy: { createdAt: 'desc' },
    });
  }

  async ensurePlatformWallet() {
    return this.createWallet(MOVA_PLATFORM_USER_ID);
  }

  async createWallet(userId: string) {
    return this.prisma.wallet.upsert({ where: { userId }, create: { userId, balanceCdf: 0 }, update: {} });
  }

  async purgeUserData(userId: string) {
    await this.prisma.userSubscription.deleteMany({ where: { userId } });
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return { frozen: false, heldCdf: 0, userId };
    const available = wallet.balanceCdf - (wallet.heldBalanceCdf ?? 0);
    if (available > 0) {
      await this.holdFunds(userId, available, 'DELETED_USER', userId, 'Compte supprimé — solde gelé');
    }
    return { frozen: true, heldCdf: Math.max(0, available), userId };
  }

  /** Money that must be settled before an account closes. Reads only: no wallet is created. */
  async moneyLeft(userId: string) {
    const recent = { gt: new Date(Date.now() - 24 * 3600_000) };
    const disputed = { userId, status: PaymentStatus.PENDING, cashDisputedAt: { not: null } };
    const pending = {
      userId,
      status: PaymentStatus.PENDING,
      cashDisputedAt: null,
      method: { in: [PaymentMethod.ORANGE_MONEY, PaymentMethod.MPESA, PaymentMethod.AIRTEL_MONEY] },
      createdAt: recent,
    };
    const [wallet, debts, topUps, payouts, ridePayments, servicePayments, rideDisputes, serviceDisputes] = await Promise.all([
      this.prisma.wallet.findUnique({ where: { userId } }),
      this.prisma.driverCashDebt.aggregate({ where: { driverUserId: userId, status: 'OPEN' }, _sum: { amountCdf: true } }),
      this.prisma.walletTransaction.count({ where: { wallet: { userId }, type: 'TOPUP_PENDING', createdAt: recent } }),
      // A failed withdrawal comes back on the balance.
      this.prisma.walletTransaction.count({
        where: { wallet: { userId }, type: 'DEBIT', description: { contains: 'Retrait' }, createdAt: recent },
      }),
      this.prisma.payment.count({ where: pending }),
      this.prisma.servicePayment.count({ where: pending }),
      this.prisma.payment.count({ where: disputed }),
      this.prisma.servicePayment.count({ where: { OR: [disputed, { userId, fundsFrozen: true, payoutReleased: false }] } }),
    ]);
    const balance = wallet?.balanceCdf ?? 0;
    return {
      balanceCdf: Math.max(0, balance),
      debtCdf: (debts._sum.amountCdf ?? 0) + Math.max(0, -balance),
      inProgress: topUps + payouts + ridePayments + servicePayments + (wallet?.heldBalanceCdf > 0 ? 1 : 0),
      disputes: rideDisputes + serviceDisputes,
    };
  }

  async getWallet(userId: string) {
    const id = userId?.trim();
    if (!id) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'userId requis');
    }
    try {
      await this.reconcilePendingTopUps(id);
    } catch (e) {
      this.logger.warn(`reconcilePendingTopUps failed: ${(e as Error).message}`);
    }
    try {
      await this.reconcileStalePayouts(id);
    } catch (e) {
      this.logger.warn(`reconcileStalePayouts failed: ${(e as Error).message}`);
    }
    let wallet = await this.prisma.wallet.findUnique({
      where: { userId: id },
      include: { transactions: { orderBy: { createdAt: 'desc' }, take: 20 } },
    });
    if (!wallet) {
      await this.createWallet(id);
      wallet = await this.prisma.wallet.findUnique({
        where: { userId: id },
        include: { transactions: { orderBy: { createdAt: 'desc' }, take: 20 } },
      });
    }
    if (!wallet) {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        undefined,
        'Impossible de créer le portefeuille.',
      );
    }
    return {
      ...wallet,
      formattedBalance: formatCdf(wallet.balanceCdf),
      availableBalanceCdf: wallet.balanceCdf - (wallet.heldBalanceCdf ?? 0),
      heldBalanceCdf: wallet.heldBalanceCdf ?? 0,
      currency: 'CDF',
    };
  }

  async getTransactions(userId: string, limit = 20, offset = 0) {
    const wallet = await this.getWallet(userId);
    const take = Math.min(Math.max(limit, 1), 100);
    const skip = Math.max(offset, 0);
    const [transactions, total] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where: { walletId: wallet.id },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.walletTransaction.count({ where: { walletId: wallet.id } }),
    ]);
    return { data: transactions, total, limit: take, offset: skip, currency: 'CDF' };
  }

  async searchPartnerTransactions(
    userId: string,
    opts?: {
      descriptionPrefix?: string;
      from?: Date;
      to?: Date;
      q?: string;
      skip?: number;
      take?: number;
    },
  ) {
    const wallet = await this.getWallet(userId);
    const take = Math.min(Math.max(opts?.take ?? 50, 1), 500);
    const skip = Math.max(opts?.skip ?? 0, 0);
    const q = opts?.q?.trim().toLowerCase();
    const where = {
      walletId: wallet.id,
      type: 'CREDIT' as const,
      ...(opts?.descriptionPrefix ? { description: { startsWith: opts.descriptionPrefix } } : {}),
      ...(opts?.from || opts?.to
        ? {
            createdAt: {
              ...(opts.from ? { gte: opts.from } : {}),
              ...(opts.to ? { lte: opts.to } : {}),
            },
          }
        : {}),
      ...(q
        ? {
            OR: [
              { description: { contains: q, mode: 'insensitive' as const } },
              { reference: { contains: q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [transactions, total, aggregate] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.walletTransaction.count({ where }),
      this.prisma.walletTransaction.aggregate({ where, _sum: { amountCdf: true } }),
    ]);
    return {
      balanceCdf: wallet.balanceCdf,
      formattedBalance: formatCdf(wallet.balanceCdf),
      periodTotalCdf: aggregate._sum.amountCdf ?? 0,
      data: transactions.map((tx) => ({
        id: tx.id,
        amountCdf: tx.amountCdf,
        type: tx.type,
        description: tx.description ?? undefined,
        reference: tx.reference ?? undefined,
        createdAt: tx.createdAt.toISOString(),
      })),
      pagination: { skip, take, total },
      currency: 'CDF',
    };
  }

  async credit(userId: string, amountCdf: number, description: string, reference?: string) {
    this.assertPositiveIntAmount(amountCdf, 'Crédit');
    if (reference) {
      const existing = await this.findExistingLedger(reference, 'CREDIT');
      if (existing) {
        return this.prisma.wallet.findUnique({ where: { userId } });
      }
    }
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM wallets WHERE "userId" = ${userId} FOR UPDATE
      `;
      let walletId = locked[0]?.id;
      if (!walletId) {
        const created = await tx.wallet.upsert({
          where: { userId },
          create: { userId, balanceCdf: 0 },
          update: {},
        });
        walletId = created.id;
      }
      if (reference) {
        const dup = await tx.walletTransaction.findFirst({
          where: { reference, type: 'CREDIT' },
        });
        if (dup) {
          return tx.wallet.findUnique({ where: { id: walletId } });
        }
      }
      const updated = await tx.wallet.update({
        where: { id: walletId },
        data: { balanceCdf: { increment: amountCdf } },
      });
      await tx.walletTransaction.create({
        data: { walletId, amountCdf, type: 'CREDIT', description, reference },
      });
      return updated;
    }).catch(async (e) => {
      if (reference && isPrismaUniqueViolation(e)) {
        return this.prisma.wallet.findUnique({ where: { userId } });
      }
      throw e;
    });
  }

  async debit(
    userId: string,
    amountCdf: number,
    description: string,
    reference?: string,
    db?: { $queryRaw: PrismaService['$queryRaw']; wallet: PrismaService['wallet']; walletTransaction: PrismaService['walletTransaction'] },
  ) {
    this.assertPositiveIntAmount(amountCdf, 'Débit');
    const run = async (
      tx: { $queryRaw: PrismaService['$queryRaw']; wallet: PrismaService['wallet']; walletTransaction: PrismaService['walletTransaction'] },
    ) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string; balanceCdf: number; heldBalanceCdf: number }>
      >`
        SELECT id, "balanceCdf", "heldBalanceCdf" FROM wallets WHERE "userId" = ${userId} FOR UPDATE
      `;
      let wallet = rows[0];
      if (!wallet) {
        const created = await tx.wallet.upsert({
          where: { userId },
          create: { userId, balanceCdf: 0 },
          update: {},
        });
        wallet = { id: created.id, balanceCdf: created.balanceCdf, heldBalanceCdf: created.heldBalanceCdf ?? 0 };
      }
      if (reference) {
        const dup = await tx.walletTransaction.findFirst({
          where: { reference, type: 'DEBIT' },
        });
        if (dup) {
          return tx.wallet.findUnique({ where: { id: wallet.id } });
        }
      }
      const available = wallet.balanceCdf - (wallet.heldBalanceCdf ?? 0);
      if (available < amountCdf) {
        throw new MovaHttpException(MovaErrorCode.PAYMENT_INSUFFICIENT_BALANCE);
      }
      const updated = await tx.wallet.update({
        where: { id: wallet.id },
        data: { balanceCdf: { decrement: amountCdf } },
      });
      await tx.walletTransaction.create({
        data: { walletId: wallet.id, amountCdf: -amountCdf, type: 'DEBIT', description, reference },
      });
      return updated;
    };
    if (db) return run(db);
    if (reference) {
      const existing = await this.findExistingLedger(reference, 'DEBIT');
      if (existing) {
        return this.prisma.wallet.findUnique({ where: { userId } });
      }
    }
    try {
      return await this.prisma.$transaction(async (tx) => run(tx));
    } catch (e) {
      if (reference && isPrismaUniqueViolation(e)) {
        return this.prisma.wallet.findUnique({ where: { userId } });
      }
      throw e;
    }
  }

  async creditPlatformFee(amountCdf: number, description: string, reference: string) {
    if (amountCdf <= 0) return null;
    if (reference) {
      const already = await this.findExistingLedger(reference, 'CREDIT');
      if (already) return null;
    }
    await this.ensurePlatformWallet();
    return this.credit(MOVA_PLATFORM_USER_ID, amountCdf, description, reference);
  }

  /**
   * A promo funded by SENGA: the extra paid to a driver / partner leaves the treasury.
   * The treasury may go below zero (it is SENGA's own account); idempotent on `reference`.
   */
  /**
   * Bonus paid by SENGA (driver daily bonus, referral): credit to the user, the same amount out
   * of the treasury. Idempotent on `reference`.
   */
  async grantPlatformBonus(userId: string, amountCdf: number, description: string, reference: string) {
    const amount = Math.round(amountCdf);
    if (amount <= 0 || !reference) return { granted: false };
    if (await this.findExistingLedger(reference, 'CREDIT')) return { granted: false, alreadyGranted: true };
    await this.createWallet(userId);
    await this.credit(userId, amount, description, reference);
    await this.recordPlatformPromoCost(amount, description, `COST:${reference}`);
    return { granted: true, amountCdf: amount };
  }

  async recordPlatformPromoCost(amountCdf: number, description: string, reference: string) {
    const amount = Math.round(amountCdf);
    if (amount <= 0) return null;
    if (await this.findExistingLedger(reference, 'DEBIT')) return null;
    await this.ensurePlatformWallet();
    return this.prisma
      .$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM wallets WHERE "userId" = ${MOVA_PLATFORM_USER_ID} FOR UPDATE
        `;
        const walletId = rows[0]?.id;
        if (!walletId) return null;
        const dup = await tx.walletTransaction.findFirst({ where: { reference, type: 'DEBIT' } });
        if (dup) return null;
        const updated = await tx.wallet.update({
          where: { id: walletId },
          data: { balanceCdf: { decrement: amount } },
        });
        await tx.walletTransaction.create({
          data: { walletId, amountCdf: -amount, type: 'DEBIT', description, reference },
        });
        return updated;
      })
      .catch((e) => {
        if (isPrismaUniqueViolation(e)) return null;
        throw e;
      });
  }

  async holdFunds(
    userId: string,
    amountCdf: number,
    referenceType: string,
    referenceId: string,
    description?: string,
  ) {
    if (amountCdf <= 0) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Montant de séquestre invalide.');
    const wallet = await this.getWallet(userId);
    const available = wallet.balanceCdf - (wallet.heldBalanceCdf ?? 0);
    if (available < amountCdf) throw new MovaHttpException(MovaErrorCode.PAYMENT_INSUFFICIENT_BALANCE);

    const existing = await this.prisma.walletHold.findUnique({
      where: { referenceType_referenceId: { referenceType, referenceId } },
    });
    if (existing?.status === 'ACTIVE') {
      return { holdId: existing.id, amountCdf: existing.amountCdf, status: existing.status };
    }

    const hold = await this.prisma.$transaction(async (tx) => {
      const created = await tx.walletHold.create({
        data: { walletId: wallet.id, amountCdf, referenceType, referenceId, status: 'ACTIVE' },
      });
      await tx.wallet.update({
        where: { id: wallet.id },
        data: { heldBalanceCdf: { increment: amountCdf } },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          amountCdf: 0,
          type: 'HOLD',
          description: description ?? `Séquestre ${referenceType} ${referenceId}`,
          reference: `${referenceType}:${referenceId}`,
        },
      });
      return created;
    });
    return { holdId: hold.id, amountCdf: hold.amountCdf, status: hold.status };
  }

  async releaseHold(referenceType: string, referenceId: string) {
    const hold = await this.prisma.walletHold.findUnique({
      where: { referenceType_referenceId: { referenceType, referenceId } },
    });
    if (!hold || hold.status !== 'ACTIVE') return { released: false };
    const released = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.walletHold.updateMany({
        where: { id: hold.id, status: 'ACTIVE' },
        data: { status: 'RELEASED' },
      });
      if (claimed.count !== 1) return false;
      await tx.wallet.update({
        where: { id: hold.walletId },
        data: { heldBalanceCdf: { decrement: hold.amountCdf } },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: hold.walletId,
          amountCdf: 0,
          type: 'HOLD_RELEASE',
          description: `Libération séquestre ${referenceType} ${referenceId}`,
          reference: `${referenceType}:${referenceId}`,
        },
      });
      return true;
    }).catch((e) => {
      if (isPrismaUniqueViolation(e)) return false;
      throw e;
    });
    if (!released) return { released: false };
    return { released: true, amountCdf: hold.amountCdf };
  }

  async captureHold(referenceType: string, referenceId: string, captureAmountCdf?: number) {
    const hold = await this.prisma.walletHold.findUnique({
      where: { referenceType_referenceId: { referenceType, referenceId } },
    });
    if (!hold || hold.status !== 'ACTIVE') return { captured: false };
    const capture = Math.min(captureAmountCdf ?? hold.amountCdf, hold.amountCdf);
    const releaseRemainder = hold.amountCdf - capture;
    const captured = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.walletHold.updateMany({
        where: { id: hold.id, status: 'ACTIVE' },
        data: { status: 'CAPTURED' },
      });
      if (claimed.count !== 1) return false;
      await tx.wallet.update({
        where: { id: hold.walletId },
        data: {
          heldBalanceCdf: { decrement: hold.amountCdf },
          balanceCdf: { decrement: capture },
        },
      });
      if (capture > 0) {
        await tx.walletTransaction.create({
          data: {
            walletId: hold.walletId,
            amountCdf: -capture,
            type: 'DEBIT',
            description: `Débit séquestre ${referenceType} ${referenceId}`,
            reference: `${referenceType}:${referenceId}`,
          },
        });
      }
      if (releaseRemainder > 0) {
        await tx.walletTransaction.create({
          data: {
            walletId: hold.walletId,
            amountCdf: 0,
            type: 'HOLD_RELEASE',
            description: `Reliquat séquestre ${referenceType} ${referenceId}`,
            reference: `${referenceType}:${referenceId}`,
          },
        });
      }
      return true;
    }).catch((e) => {
      if (isPrismaUniqueViolation(e)) return false;
      throw e;
    });
    if (!captured) return { captured: false };
    return { captured: true, amountCdf: capture };
  }

  /**
   * Ride cancellation fee: taken from the passenger's wallet and paid to the driver (or to
   * SENGA when there is no driver). Idempotent per ride. Not enough balance → nothing taken,
   * collected: false (the ride service asks the passenger to top up and retries).
   */
  async collectCancelFee(params: { passengerId: string; driverId?: string | null; amountCdf: number; rideId: string }) {
    const amount = Math.round(params.amountCdf);
    this.assertPositiveIntAmount(amount, 'Frais d’annulation');
    const ref = `cancel_fee:${params.rideId}`;
    if (await this.findExistingLedger(ref, 'DEBIT')) return { collected: true, already: true, amountCdf: amount };
    const wallet = await this.prisma.wallet.findUnique({ where: { userId: params.passengerId } });
    const available = (wallet?.balanceCdf ?? 0) - (wallet?.heldBalanceCdf ?? 0);
    if (available < amount) {
      return { collected: false, amountCdf: amount, availableCdf: Math.max(0, available) };
    }
    await this.debit(params.passengerId, amount, 'Frais d’annulation de course', ref);
    if (params.driverId) {
      await this.credit(params.driverId, amount, 'Dédommagement : course annulée par le passager', ref);
    } else {
      await this.creditPlatformFee(amount, 'Frais d’annulation de course', ref);
    }
    return { collected: true, amountCdf: amount };
  }

  /**
   * Trip insurance (Automatisations → Assurance trajet): fee from the passenger's wallet,
   * credited to SENGA's wallet to be paid to the partner insurer. Once per ride.
   */
  async collectInsurance(params: { passengerId: string; rideId: string; amountCdf: number; partnerName?: string }) {
    const amount = Math.round(params.amountCdf);
    this.assertPositiveIntAmount(amount, 'Assurance');
    const ref = `INSURANCE:${params.rideId}`;
    if (await this.findExistingLedger(ref, 'DEBIT')) return { collected: true, already: true, amountCdf: amount };
    const wallet = await this.prisma.wallet.findUnique({ where: { userId: params.passengerId } });
    const available = (wallet?.balanceCdf ?? 0) - (wallet?.heldBalanceCdf ?? 0);
    if (available < amount) return { collected: false, amountCdf: amount, availableCdf: Math.max(0, available) };
    await this.debit(params.passengerId, amount, 'Assurance trajet', ref);
    const partner = params.partnerName?.trim() ? ` (${params.partnerName.trim()})` : '';
    await this.creditPlatformFee(amount, `Assurance trajet à reverser à l’assureur${partner}`, ref);
    return { collected: true, amountCdf: amount };
  }

  async internalDebit(userId: string, amountCdf: number, description: string, reference?: string) {
    return this.debit(userId, amountCdf, description, reference);
  }

  private mapProvider(provider: string): MobileMoneyOperator {
    const p = provider.trim().toUpperCase();
    if (p === 'MPESA' || p === 'M-PESA' || p === 'MP') return 'MPESA';
    if (p === 'AIRTEL_MONEY' || p === 'AIRTEL' || p === 'AM') return 'AIRTEL_MONEY';
    if (p === 'AFRIMONEY' || p === 'AF') return 'AFRIMONEY';
    if (p === 'ORANGE_MONEY' || p === 'ORANGE' || p === 'OM') return 'ORANGE_MONEY';
    throw new MovaHttpException(
      MovaErrorCode.PAYMENT_INVALID_METHOD,
      undefined,
      `Opérateur inconnu: ${provider}. Utilisez ORANGE_MONEY, MPESA, AIRTEL_MONEY ou AFRIMONEY.`,
    );
  }

  /** `money`: top-up paid in dollars (admin switch); `amountCdf` is then the credit shown in the app. */
  async topUp(userId: string, amountCdf: number, provider: string, phone?: string, money?: MoneyChoice) {
    this.assertPositiveIntAmount(amountCdf, 'Montant de recharge');
    // SerdiPay Public API floor (402 below min) — see SERDIPAY_MIN_AMOUNT_CDF.
    if (amountCdf < SERDIPAY_MIN_AMOUNT_CDF) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        `Montant minimum : ${SERDIPAY_MIN_AMOUNT_CDF.toLocaleString('fr-FR')} FC.`,
      );
    }
    const providerKey = (provider ?? '').trim().toUpperCase();
    if (!providerKey) {
      throw new MovaHttpException(
        MovaErrorCode.PAYMENT_INVALID_METHOD,
        undefined,
        'Opérateur Mobile Money requis (ORANGE_MONEY, MPESA, AIRTEL_MONEY ou AFRIMONEY).',
      );
    }
    await this.assertMmOperatorAllowed(userId, providerKey, 'topup');
    // Dollars: the rate is read again here and frozen on the top-up. The wallet stays in FC.
    const usd = wantsUsd(money) ? await this.quoteTopUpInUsd(userId, amountCdf, money ?? {}) : null;
    const moneyFields = usd ? usdMoneyFields(usd) : CDF_MONEY_FIELDS;
    const usdLabel = usd ? ` ${formatUsdCentsFr(usd.amountUsdCents)} (1 $ = ${usd.rateCdfPerUsd} FC)` : '';
    await this.acquireTopUpLock(userId, amountCdf, providerKey);

    // Reuse an in-flight top-up so Cancel on STK + retry does not fire a 2nd C2B push.
    const existingPending = await this.findReusableTopUpPending(userId, amountCdf, providerKey, moneyFields.currency);
    if (existingPending) {
      const wallet = await this.createWallet(userId);
      return {
        success: true,
        simulated: false,
        pendingMobileMoney: true,
        reusedPending: true,
        message:
          `Une confirmation Mobile Money est déjà en cours pour ${formatCdf(amountCdf)}. ` +
          `Validez ou annulez le PIN sur votre téléphone — ne relancez pas tout de suite.`,
        amountCdf,
        provider: providerKey,
        balanceCdf: wallet.balanceCdf,
        formattedBalance: formatCdf(wallet.balanceCdf),
        providerRef: existingPending.reference,
      };
    }

    const ref = afrisoftHubReference('senga', 'topup', randomUUID());

    if (providerKey === 'MOCK') {
      this.assertMockAllowed();
      const wallet = await this.credit(userId, amountCdf, 'Recharge test SENGA (simulation)', ref);
      return {
        success: true,
        simulated: true,
        message: `Recharge test de ${formatCdf(amountCdf)} — crédit instantané (mode simulation).`,
        amountCdf,
        provider: 'MOCK',
        balanceCdf: wallet.balanceCdf,
        formattedBalance: formatCdf(wallet.balanceCdf),
        providerRef: ref,
      };
    }

    const operator = this.mapProvider(provider);
    const phoneTrimmed = phone?.trim();
    if (!phoneTrimmed) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Numéro Mobile Money requis.');
    }
    const normalizedPhone = normalizePhoneRdc(phoneTrimmed);
    if (!validatePhoneRdc(normalizedPhone)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
    }
    const mismatch = rdcMobileMoneyOperatorMismatchFr(operator, normalizedPhone);
    if (mismatch) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_INVALID_METHOD, undefined, mismatch);
    }

    const mm = usd
      ? await initiateViaGateway(this.config, operator, usd.amountUsdCents / 100, normalizedPhone, ref, 'topup', 'USD')
      : await initiateViaGateway(this.config, operator, amountCdf, normalizedPhone, ref, 'topup');
    if (!mm) {
      this.assertMockAllowed();
      const wallet = await this.credit(userId, amountCdf, `Recharge ${provider} (simulation)`, ref);
      return {
        success: true,
        simulated: true,
        message: `Recharge simulée de ${formatCdf(amountCdf)} — configurez le hub AfriSoft (AFRISOFT_PAY_HUB_URL).`,
        amountCdf,
        provider,
        balanceCdf: wallet.balanceCdf,
        formattedBalance: formatCdf(wallet.balanceCdf),
        providerRef: ref,
      };
    }
    if (!mm.success) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, mm.message ?? 'Recharge Mobile Money échouée.');
    }

    const providerRef = mm.providerRef ?? ref;
    const paymentUrl = mm.paymentUrl;
    const isAsync = isAfrisoftHubAsyncRef(providerRef) || Boolean(mm.pending);
    const isTreasury = userId === MOVA_PLATFORM_USER_ID;
    const rechargeLabel = (isTreasury ? `Recharge trésorerie ${provider}` : `Recharge ${provider}`) + usdLabel;
    if (isAsync) {
      const wallet = await this.createWallet(userId);
      await this.prisma.walletTransaction.create({
        data: {
          walletId: wallet.id,
          amountCdf,
          ...moneyFields,
          type: 'TOPUP_PENDING',
          description: `${rechargeLabel} en attente`,
          reference: providerRef,
        },
      });
      return {
        success: true,
        simulated: false,
        pendingMobileMoney: true,
        message: rdcC2bPendingUserMessageFr({
          operator,
          amountLabel: usd ? formatUsdCentsFr(usd.amountUsdCents) : formatCdf(amountCdf),
          phone: normalizedPhone,
          gatewayMessage: mm.message,
          paymentUrl,
          ussdCode: mm.ussdCode,
        }),
        amountCdf,
        provider,
        balanceCdf: wallet.balanceCdf,
        formattedBalance: formatCdf(wallet.balanceCdf),
        providerRef,
        // Only CinetPay hosted checkout — SerdiPay/AfriMomo STK already pushed (Cancel loop if opened).
        ...(paymentUrl && /cinetpay/i.test(paymentUrl) ? { paymentUrl } : {}),
      };
    }

    const wallet = await this.credit(userId, amountCdf, rechargeLabel, providerRef);
    return {
      success: true,
      simulated: false,
      message:
        mm.message ??
        (isTreasury
          ? `Trésorerie créditée de ${formatCdf(amountCdf)} via Mobile Money`
          : `Recharge de ${formatCdf(amountCdf)} effectuée`),
      amountCdf,
      provider,
      balanceCdf: wallet.balanceCdf,
      formattedBalance: formatCdf(wallet.balanceCdf),
      providerRef,
    };
  }

  async payFromWallet(_userId: string, _amountCdf: number, _referenceType: string, _referenceId: string, _description?: string) {
    throw new MovaHttpException(
      MovaErrorCode.AUTH_UNAUTHORIZED,
      undefined,
      'POST /wallet/pay est fermé. Utilisez POST /payments/rides/:id ou /payments/services/:type/:id (montant serveur).',
    );
  }

  /**
   * Wallet payment for a service: consume an ACTIVE hold if present (one debit),
   * otherwise debit. Never capture then debit again.
   */
  async consumeHoldOrDebit(
    userId: string,
    amountCdf: number,
    referenceType: string,
    referenceId: string,
    description: string,
  ) {
    this.assertPositiveIntAmount(amountCdf, 'Montant');
    const type = referenceType.toUpperCase();
    const hold = await this.prisma.walletHold.findUnique({
      where: { referenceType_referenceId: { referenceType: type, referenceId } },
    });
    if (hold?.status === 'CAPTURED') {
      return { consumed: true, via: 'HOLD' as const, already: true, amountCdf: hold.amountCdf };
    }
    if (hold?.status === 'ACTIVE') {
      const captured = await this.captureHold(type, referenceId, amountCdf);
      if (captured.captured) {
        return { consumed: true, via: 'HOLD' as const, already: false, amountCdf: captured.amountCdf };
      }
    }
    const wallet = await this.debit(userId, amountCdf, description, `${type}:${referenceId}`);
    return {
      consumed: true,
      via: 'DEBIT' as const,
      already: false,
      amountCdf,
      balanceCdf: wallet.balanceCdf,
    };
  }

  async requestWithdrawOtp(
    userId: string,
    amountCdf: number,
    provider: string,
    phone: string,
    accountPhone?: string | null,
  ) {
    const { amount, normalizedProvider, normalizedPhone } = this.assertWithdrawParams(
      amountCdf,
      provider,
      phone,
    );

    if (this.isWithdrawOtpSkipped()) {
      if (this.needsPinWithoutSms(normalizedPhone, accountPhone)) {
        // No SMS: the account's PIN proves the owner agrees (typed in the same code box,
        // so apps already installed work as they are).
        await this.assertPinNotLocked(userId);
        await this.assertOtherNumberQuota(userId, amount);
        return {
          success: true,
          skipOtp: false,
          otpRequired: true,
          pinRequired: true,
          message: accountPhone?.trim()
            ? 'Retrait vers un autre numéro : saisissez le code PIN de votre compte SENGA (6 chiffres) pour confirmer.'
            : 'Votre compte n\'a pas de numéro de téléphone : saisissez le code PIN de votre compte SENGA (6 chiffres) pour confirmer le retrait.',
          channel: 'pin' as const,
          phone: normalizedPhone,
          amountCdf: amount,
          provider: normalizedProvider,
          expiresInSec: WITHDRAW_OTP_TTL_SEC,
        };
      }
      this.assertWithdrawToAccountPhone(normalizedPhone, accountPhone);
      const standing = this.getWithdrawStandingOtp() ?? '000000';
      const challenge: WithdrawOtpChallenge = {
        h: hashWithdrawOtp(standing),
        p: normalizedPhone,
        a: amount,
        v: normalizedProvider,
      };
      await this.storeWithdrawOtp(userId, challenge);
      return {
        success: true,
        skipOtp: true,
        otpRequired: false,
        standingOtp: standing,
        message: `SMS temporairement indisponibles. Tous les clients : confirmez avec ${standing} (ou validez directement).`,
        channel: 'none' as const,
        phone: normalizedPhone,
        amountCdf: amount,
        provider: normalizedProvider,
        expiresInSec: WITHDRAW_OTP_TTL_SEC,
      };
    }

    await this.assertWithdrawOtpRateLimit(userId, normalizedPhone);

    // The code proves the account owner agrees: it goes to the account's phone (or e-mail),
    // never to the payout number, which a stolen session could choose freely.
    const accountNormalized = accountPhone?.trim() ? normalizePhoneRdc(accountPhone) : '';
    const smsTo = accountNormalized && validatePhoneRdc(accountNormalized) ? accountNormalized : null;

    const useTestOtp =
      (smsTo != null && isTestOtpAllowedForPhone(smsTo)) ||
      isMockOtpAllowed() ||
      (this.isMockPayments() && !this.isProductionLike());
    const liveCode = useTestOtp ? TEST_OTP_CODE : randomInt(100000, 999999).toString();
    const challenge: WithdrawOtpChallenge = {
      h: hashWithdrawOtp(liveCode),
      p: normalizedPhone,
      a: amount,
      v: normalizedProvider,
    };
    await this.storeWithdrawOtp(userId, challenge);

    if (useTestOtp) {
      this.logger.warn(`TEST OTP retrait pour ${(smsTo ?? normalizedPhone).slice(0, 6)}…`);
      return {
        success: true,
        skipOtp: false,
        otpRequired: true,
        message: `Code envoyé au ${smsTo ?? normalizedPhone} pour confirmer le retrait.`,
        channel: 'sms' as const,
        phone: normalizedPhone,
        amountCdf: amount,
        provider: normalizedProvider,
        expiresInSec: WITHDRAW_OTP_TTL_SEC,
        ...(this.isProductionLike() ? {} : { mockCode: TEST_OTP_CODE }),
      };
    }

    const amountLabel = amount.toLocaleString('fr-FR');
    let smsError: string | undefined;

    if (smsTo && isAfrisoftSmsHubClientConfigured(this.envGetter)) {
      const text = serdiPaySanitizeSmsText(
        translateServerText(
          smsTo === normalizedPhone
            ? `SENGA : code ${liveCode} pour confirmer le retrait de ${amountLabel} FC vers ce numero Valable 10 min`
            : `SENGA : code ${liveCode} pour confirmer le retrait de ${amountLabel} FC vers le ${normalizedPhone} Valable 10 min`,
          currentRequestLanguage(),
        ),
      );
      const sms = await afrisoftSmsHubSendSms(this.envGetter, {
        phone: smsTo,
        text,
        purpose: 'withdraw-otp',
        idempotencyKey: `senga:withdraw-otp:${userId}:${normalizedPhone}:${amount}`,
      });
      if (sms.success) {
        return {
          success: true,
          skipOtp: false,
          otpRequired: true,
          message: `Code envoyé au ${smsTo} pour confirmer le retrait.`,
          channel: 'sms' as const,
          phone: normalizedPhone,
          amountCdf: amount,
          provider: normalizedProvider,
          expiresInSec: WITHDRAW_OTP_TTL_SEC,
        };
      }
      smsError = sms.message;
      this.logger.error(`Withdraw OTP SMS failed: ${sms.message}`);
    } else if (!smsTo) {
      smsError = 'Ajoutez votre numéro de téléphone au compte (profil) pour recevoir le code de retrait.';
      this.logger.warn('Withdraw OTP: compte sans téléphone — tentative e-mail');
    } else {
      smsError = SMS_UNAVAILABLE_USER_MESSAGE;
      this.logger.warn('Withdraw OTP: hub SMS non configuré — tentative e-mail');
    }

    const emailFallback = await this.trySendWithdrawOtpByEmail(userId, liveCode, amountLabel);
    if (emailFallback) {
      return {
        success: true,
        skipOtp: false,
        otpRequired: true,
        message: `SMS indisponible — code envoyé par e-mail à ${emailFallback.masked} pour confirmer le retrait.`,
        channel: 'email' as const,
        deliveryHint: emailFallback.masked,
        phone: normalizedPhone,
        amountCdf: amount,
        provider: normalizedProvider,
        expiresInSec: WITHDRAW_OTP_TTL_SEC,
      };
    }

    throw new MovaHttpException(
      MovaErrorCode.VALIDATION_ERROR,
      HttpStatus.SERVICE_UNAVAILABLE,
      this.withdrawOtpDeliveryFailureMessage(smsError),
    );
  }

  async withdrawToMobileMoney(
    userId: string,
    amountCdf: number,
    provider: string,
    phone: string,
    opts: {
      otp?: string;
      skipOtp?: boolean;
      accountPhone?: string | null;
      /** Without a code, pay out only to the account's own phone (older driver apps). */
      ownNumberWithoutOtp?: boolean;
    } = {},
  ) {
    const { amount, normalizedProvider, normalizedPhone } = this.assertWithdrawParams(
      amountCdf,
      provider,
      phone,
    );
    // Demo accounts (store review, code 123456) can never take real money out.
    if (isProductionRuntime() && (await fetchDemoAccountIds()).has(userId)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN, 'Compte de démonstration : retrait impossible.');
    }
    await this.assertMmOperatorAllowed(userId, normalizedProvider, 'withdraw');
    const standing = this.getWithdrawStandingOtp();
    const otpDigits = String(opts.otp ?? '').replace(/\s/g, '');
    // End-user withdrawal to a number other than the account's: capped per day (admin), and
    // without SMS codes the 6 digits are the account's PIN (never the shared standing code).
    const toOtherNumber =
      !opts.skipOtp &&
      (this.isOtherNumber(normalizedPhone, opts.accountPhone) ||
        this.needsPinWithoutSms(normalizedPhone, opts.accountPhone));
    let pinChecked = false;
    if (toOtherNumber && this.isWithdrawOtpSkipped()) {
      await this.verifyWithdrawPin(userId, otpDigits);
      pinChecked = true;
    }
    const ownNumberNoCode =
      Boolean(opts.ownNumberWithoutOtp) &&
      !otpDigits &&
      Boolean(opts.accountPhone?.trim()) &&
      normalizePhoneRdc(opts.accountPhone as string) === normalizedPhone;
    const skipOtp =
      Boolean(opts.skipOtp) ||
      this.isWithdrawOtpSkipped() ||
      ownNumberNoCode ||
      (standing != null && otpDigits === standing);
    // Server-side callers (opts.skipOtp) pick the destination themselves; end-user
    // withdrawals without a real OTP may only pay out to the account's own number.
    if (skipOtp && !opts.skipOtp && !pinChecked) {
      this.assertWithdrawToAccountPhone(normalizedPhone, opts.accountPhone);
    }
    if (!skipOtp) {
      await this.consumeWithdrawOtp(userId, amount, normalizedProvider, normalizedPhone, opts.otp);
    } else if (standing && otpDigits === standing) {
      // Clear any stored challenge so a later real-OTP deploy cannot reuse it.
      await this.readAndDeleteWithdrawOtp(userId);
    }

    const lockKey = `${WITHDRAW_LOCK_PREFIX}${userId}`;
    await this.acquireMoneyLock(
      lockKey,
      WITHDRAW_LOCK_TTL_SEC,
      'Retrait déjà en cours — patientez quelques secondes.',
    );
    try {
      if (!toOtherNumber) {
        return await this.executeWithdraw(userId, amount, normalizedProvider, normalizedPhone);
      }
      await this.reserveOtherNumberQuota(userId, amount);
      let result: Awaited<ReturnType<WalletService['executeWithdraw']>>;
      try {
        result = await this.executeWithdraw(userId, amount, normalizedProvider, normalizedPhone);
      } catch (e) {
        await this.releaseOtherNumberQuota(userId, amount);
        throw e;
      }
      this.notifyOtherNumberWithdraw(userId, amount, normalizedPhone);
      return result;
    } finally {
      await this.releaseMoneyLock(lockKey);
    }
  }

  private isOtherNumber(normalizedPhone: string, accountPhone?: string | null): boolean {
    const account = accountPhone?.trim() ? normalizePhoneRdc(accountPhone) : '';
    return Boolean(account) && account !== normalizedPhone;
  }

  /**
   * Without SMS codes, the account PIN confirms the withdrawal when the payout number is
   * not the account's phone — including accounts with no phone at all (signed up with an
   * e-mail), which could not withdraw before. Daily ceiling and notification apply.
   */
  private needsPinWithoutSms(normalizedPhone: string, accountPhone?: string | null): boolean {
    return this.isWithdrawOtpSkipped() && (!accountPhone?.trim() || this.isOtherNumber(normalizedPhone, accountPhone));
  }

  private redisOrUnavailable() {
    const client = this.redis?.client;
    if (!client) {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Retrait vers un autre numéro temporairement indisponible. Réessayez ou utilisez le numéro de votre compte.',
      );
    }
    return client;
  }

  private async assertPinNotLocked(userId: string) {
    const client = this.redisOrUnavailable();
    const fails = Number((await client.get(`${WITHDRAW_PIN_FAIL_PREFIX}${userId}`).catch(() => null)) ?? 0);
    if (fails >= WITHDRAW_PIN_MAX_FAILS) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.TOO_MANY_REQUESTS,
        'Trop de codes PIN incorrects : retrait vers un autre numéro bloqué 30 minutes.',
      );
    }
  }

  /** Account PIN (auth-service), with a lock after 5 wrong codes. */
  private async verifyWithdrawPin(userId: string, pin: string) {
    await this.assertPinNotLocked(userId);
    if (!/^\d{6}$/.test(pin)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_PIN,
        HttpStatus.UNAUTHORIZED,
        'Saisissez le code PIN de votre compte SENGA (6 chiffres).',
      );
    }
    let res: Response;
    try {
      res = await fetch(serviceUrl('auth', `/internal/users/${userId}/verify-login-pin`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY },
        body: JSON.stringify({ pin }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Vérification du code PIN indisponible. Réessayez.',
      );
    }
    const key = `${WITHDRAW_PIN_FAIL_PREFIX}${userId}`;
    const client = this.redisOrUnavailable();
    if (res.ok) {
      await client.del(key).catch(() => undefined);
      return;
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const fails = await client.incr(key).catch(() => WITHDRAW_PIN_MAX_FAILS);
      await client.expire(key, WITHDRAW_PIN_LOCK_SEC).catch(() => undefined);
      const left = Math.max(0, WITHDRAW_PIN_MAX_FAILS - fails);
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_PIN,
        HttpStatus.UNAUTHORIZED,
        left > 0
          ? `Code PIN incorrect (${left} essai${left > 1 ? 's' : ''} restant${left > 1 ? 's' : ''}).`
          : 'Trop de codes PIN incorrects : retrait vers un autre numéro bloqué 30 minutes.',
      );
    }
    throw new MovaHttpException(
      MovaErrorCode.INTERNAL_ERROR,
      HttpStatus.SERVICE_UNAVAILABLE,
      'Vérification du code PIN indisponible. Réessayez.',
    );
  }

  /** Daily ceiling set by the super admin (Administration → Opérateurs Mobile Money). */
  private async otherNumberDailyMaxCdf(): Promise<number> {
    try {
      const res = await fetch(serviceUrl('ride', '/internal/client-apps-config'), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(String(res.status));
      const cfg = (await res.json()) as { walletWithdraw?: unknown };
      return normalizeWalletWithdrawConfig(cfg.walletWithdraw).otherNumberDailyMaxCdf;
    } catch {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Retrait vers un autre numéro temporairement indisponible. Réessayez ou utilisez le numéro de votre compte.',
      );
    }
  }

  private otherNumberDayKey(userId: string) {
    return `${OTHER_NUMBER_DAY_PREFIX}${userId}:${kinshasaClock().day}`;
  }

  private quotaExceeded(max: number, used: number): MovaHttpException {
    if (max <= 0) {
      return new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Retrait possible uniquement vers le numéro de votre compte SENGA pour le moment.',
      );
    }
    const left = Math.max(0, max - used);
    return new MovaHttpException(
      MovaErrorCode.VALIDATION_ERROR,
      HttpStatus.BAD_REQUEST,
      `Plafond journalier des retraits vers un autre numéro : ${formatCdf(max)}. Reste aujourd'hui : ${formatCdf(left)}.`,
    );
  }

  private async assertOtherNumberQuota(userId: string, amount: number) {
    const max = await this.otherNumberDailyMaxCdf();
    const client = this.redisOrUnavailable();
    const used = Number((await client.get(this.otherNumberDayKey(userId)).catch(() => null)) ?? 0);
    if (max <= 0 || used + amount > max) throw this.quotaExceeded(max, used);
  }

  /** Counts the amount against today's ceiling atomically (two taps cannot both pass). */
  private async reserveOtherNumberQuota(userId: string, amount: number) {
    const max = await this.otherNumberDailyMaxCdf();
    if (max <= 0) throw this.quotaExceeded(max, 0);
    const client = this.redisOrUnavailable();
    const key = this.otherNumberDayKey(userId);
    let total: number;
    try {
      total = await client.incrby(key, amount);
      await client.expire(key, 2 * 24 * 3600);
    } catch {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Retrait vers un autre numéro temporairement indisponible. Réessayez.',
      );
    }
    if (total > max) {
      await client.decrby(key, amount).catch(() => undefined);
      throw this.quotaExceeded(max, total - amount);
    }
  }

  private async releaseOtherNumberQuota(userId: string, amount: number) {
    await this.redis?.client?.decrby(this.otherNumberDayKey(userId), amount).catch(() => undefined);
  }

  /** Push + in-app to the account holder (no SMS: no cost). */
  private notifyOtherNumberWithdraw(userId: string, amount: number, phone: string) {
    const masked = phone.length > 6 ? `${phone.slice(0, 6)}…${phone.slice(-2)}` : phone;
    void this.redis
      ?.publish(MOVA_EVENTS.PAYMENT_REMINDER, {
        userId,
        title: 'Retrait vers un autre numéro',
        body: `Retrait de ${formatCdf(amount)} demandé vers le ${masked}. Si ce n'est pas vous, contactez le support SENGA et changez votre code PIN.`,
        kind: 'WALLET_WITHDRAW_OTHER_NUMBER',
        sms: false,
      } satisfies PaymentReminderPayload)
      .catch(() => undefined);
  }


  /**
   * Without SMS OTP, possession of the session is the only proof — a stolen token must
   * not be able to send the balance to an arbitrary number.
   */
  private assertWithdrawToAccountPhone(normalizedPhone: string, accountPhone?: string | null) {
    const account = accountPhone?.trim() ? normalizePhoneRdc(accountPhone) : '';
    if (!account) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Ajoutez votre numéro de téléphone au compte (profil) pour effectuer un retrait.',
      );
    }
    if (account !== normalizedPhone) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Retrait possible uniquement vers le numéro de votre compte SENGA pour le moment.',
      );
    }
  }

  private assertWithdrawParams(amountCdf: number, provider: string, phone: string) {
    this.assertPositiveIntAmount(amountCdf, 'Montant de retrait');
    const normalizedProvider = provider?.trim().toUpperCase() || '';
    this.mapProvider(normalizedProvider);
    const rawPhone = phone?.trim();
    if (!rawPhone) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Numéro Mobile Money requis.');
    }
    const normalizedPhone = normalizePhoneRdc(rawPhone);
    if (!validatePhoneRdc(normalizedPhone)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
    }
    const mismatch = rdcMobileMoneyOperatorMismatchFr(normalizedProvider, normalizedPhone);
    if (mismatch) {
      throw new MovaHttpException(MovaErrorCode.PAYMENT_INVALID_METHOD, undefined, mismatch);
    }
    if (amountCdf < SERDIPAY_MIN_AMOUNT_CDF) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        `Minimum SerdiPay : ${SERDIPAY_MIN_AMOUNT_CDF.toLocaleString('fr-FR')} FC.`,
      );
    }
    return { amount: amountCdf, normalizedProvider, normalizedPhone };
  }

  private async consumeWithdrawOtp(
    userId: string,
    amountCdf: number,
    provider: string,
    phone: string,
    otp?: string,
  ) {
    const digits = String(otp ?? '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(digits)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_OTP,
        HttpStatus.BAD_REQUEST,
        'Code OTP requis (6 chiffres — SMS ou e-mail).',
      );
    }
    const raw = await this.readAndDeleteWithdrawOtp(userId);
    if (!raw) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_EXPIRED_OTP,
        HttpStatus.BAD_REQUEST,
        'Code OTP expiré ou manquant. Demandez un nouveau code envoyé au numéro de versement.',
      );
    }
    let challenge: WithdrawOtpChallenge;
    try {
      challenge = JSON.parse(raw) as WithdrawOtpChallenge;
    } catch {
      throw new MovaHttpException(MovaErrorCode.AUTH_EXPIRED_OTP, HttpStatus.BAD_REQUEST);
    }
    if (challenge.p !== phone || challenge.a !== amountCdf || challenge.v !== provider) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_OTP,
        HttpStatus.BAD_REQUEST,
        'Le code ne correspond pas à ce numéro ou ce montant. Demandez un nouveau code.',
      );
    }
    if (!timingSafeEqualString(challenge.h, hashWithdrawOtp(digits))) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_OTP, HttpStatus.BAD_REQUEST);
    }
  }

  private async storeWithdrawOtp(userId: string, challenge: WithdrawOtpChallenge) {
    const key = `${WITHDRAW_OTP_PREFIX}${userId}`;
    const payload = JSON.stringify(challenge);
    const client = this.redis?.client;
    if (client) {
      try {
        await client.set(key, payload, 'EX', WITHDRAW_OTP_TTL_SEC);
        return;
      } catch (e) {
        if (this.isProductionLike()) {
          throw new MovaHttpException(
            MovaErrorCode.INTERNAL_ERROR,
            HttpStatus.SERVICE_UNAVAILABLE,
            'Opération temporairement indisponible. Réessayez.',
          );
        }
        this.logger.warn(`storeWithdrawOtp Redis failed: ${(e as Error).message}`);
      }
    } else if (this.isProductionLike()) {
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Opération temporairement indisponible. Réessayez.',
      );
    }
    withdrawOtpMemory.set(key, { value: payload, expiresAtMs: Date.now() + WITHDRAW_OTP_TTL_SEC * 1000 });
  }

  private async readAndDeleteWithdrawOtp(userId: string): Promise<string | null> {
    const key = `${WITHDRAW_OTP_PREFIX}${userId}`;
    const client = this.redis?.client;
    if (client) {
      try {
        const raw = await client.get(key);
        if (raw) await client.del(key);
        return raw;
      } catch (e) {
        if (this.isProductionLike()) {
          throw new MovaHttpException(
            MovaErrorCode.INTERNAL_ERROR,
            HttpStatus.SERVICE_UNAVAILABLE,
            'Opération temporairement indisponible. Réessayez.',
          );
        }
        this.logger.warn(`readWithdrawOtp Redis failed: ${(e as Error).message}`);
      }
    }
    const mem = withdrawOtpMemory.get(key);
    withdrawOtpMemory.delete(key);
    if (!mem || mem.expiresAtMs < Date.now()) return null;
    return mem.value;
  }

  private withdrawOtpDeliveryFailureMessage(smsError?: string): string {
    const smsPart = mapSmsDeliveryFailureToUserMessage(smsError);
    return `${smsPart} Ajoutez un e-mail au compte (profil) pour recevoir le code sans SMS, ou réessayez après recharge des crédits SMS.`;
  }

  private async fetchUserEmail(userId: string): Promise<string | undefined> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return undefined;
      const user = (await res.json()) as { email?: string | null };
      const email = user.email?.trim();
      return email && email.includes('@') ? email : undefined;
    } catch (e) {
      this.logger.warn(`fetchUserEmail failed: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** When SerdiPay SMS credits are empty, deliver the same challenge by e-mail. */
  private async trySendWithdrawOtpByEmail(
    userId: string,
    code: string,
    amountLabel: string,
  ): Promise<{ masked: string } | null> {
    const email = await this.fetchUserEmail(userId);
    if (!email) {
      this.logger.warn(`Withdraw OTP e-mail fallback skipped: no email for user ${userId.slice(0, 8)}…`);
      return null;
    }
    const masked = maskEmail(email);
    const subject = 'SENGA — code de confirmation de retrait';
    const text = [
      'Bonjour,',
      '',
      `Votre code SENGA pour confirmer le retrait de ${amountLabel} FC : ${code}`,
      '',
      'Valable 10 minutes. Si vous n’êtes pas à l’origine de cette demande, ignorez ce message.',
      '',
      '— L’équipe SENGA',
    ].join('\n');
    try {
      const res = await fetch(serviceUrl('notification', '/internal/email'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': INTERNAL_API_KEY,
        },
        body: JSON.stringify({ to: email, subject, text }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        this.logger.error(`Withdraw OTP e-mail failed (${res.status}): ${body.slice(0, 200)}`);
        return null;
      }
      const json = (await res.json().catch(() => null)) as { success?: boolean; message?: string } | null;
      if (json && json.success === false) {
        this.logger.error(`Withdraw OTP e-mail rejected: ${json.message ?? 'unknown'}`);
        return null;
      }
      this.logger.warn(`Withdraw OTP delivered by e-mail to ${masked} (SMS unavailable)`);
      return { masked };
    } catch (e) {
      this.logger.error(`Withdraw OTP e-mail threw: ${(e as Error).message}`);
      return null;
    }
  }

  private async assertWithdrawOtpRateLimit(userId: string, phone: string) {
    const client = this.redis?.client;
    if (!client) return;
    try {
      const userCd = `${WITHDRAW_OTP_CD_PREFIX}${userId}`;
      const phoneCd = `${WITHDRAW_OTP_PHONE_CD_PREFIX}${phone}`;
      const hourKey = `${WITHDRAW_OTP_HOUR_PREFIX}${userId}`;
      const [userOk, phoneOk] = await Promise.all([
        client.set(userCd, '1', 'EX', WITHDRAW_OTP_COOLDOWN_SEC, 'NX'),
        client.set(phoneCd, '1', 'EX', WITHDRAW_OTP_COOLDOWN_SEC, 'NX'),
      ]);
      if (!userOk || !phoneOk) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.TOO_MANY_REQUESTS,
          'Patientez avant de demander un nouveau code (toutes les 45 secondes).',
        );
      }
      const count = await client.incr(hourKey);
      if (count === 1) await client.expire(hourKey, 3600);
      if (count > WITHDRAW_OTP_HOUR_LIMIT) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de codes demandés. Réessayez dans une heure.',
        );
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      if (this.isProductionLike()) {
        throw new MovaHttpException(
          MovaErrorCode.INTERNAL_ERROR,
          HttpStatus.SERVICE_UNAVAILABLE,
          'Opération temporairement indisponible. Réessayez.',
        );
      }
    }
  }

  private async executeWithdraw(
    userId: string,
    amountCdf: number,
    normalizedProvider: string,
    normalizedPhone: string,
  ) {
    const reference = afrisoftHubReference('senga', 'withdraw', randomUUID());
    const operator = this.mapProvider(normalizedProvider);
    const hubClient = isAfrisoftPayHubClientConfigured(this.envGetter) && !isAfrisoftPayHubMode(this.envGetter);

    if (hubClient) {
      const wallet = await this.debit(
        userId,
        amountCdf,
        `Retrait ${normalizedProvider} vers ${normalizedPhone}`,
        reference,
      );
      const mm = await afrisoftPayHubInitiatePayout(this.envGetter, {
        operator,
        amountCdf,
        phone: normalizedPhone,
        reference,
        purpose: 'withdraw',
        idempotencyKey: `senga:withdraw:${reference}`,
      });
      if (!mm.success && mm.ambiguous) {
        // No answer / hub error: the payout may still go through. Refunding now could pay
        // twice; reconcileStalePayouts refunds once the hub says FAILED or never got it.
        this.logger.error(`Withdraw ${reference}: hub answer lost (${mm.message ?? '?'}) — kept for reconciliation`);
        await this.prisma.walletTransaction.updateMany({
          where: { reference, type: 'DEBIT' },
          data: { description: `Retrait ${normalizedProvider} vers ${normalizedPhone} ${PAYOUT_UNCONFIRMED_MARK}` },
        });
        return {
          success: true,
          simulated: false,
          pendingMobileMoney: true,
          unconfirmed: true,
          message:
            `Retrait de ${formatCdf(amountCdf)} en cours de vérification. ` +
            `S'il n'aboutit pas, le montant revient automatiquement sur votre solde.`,
          amountCdf,
          provider: normalizedProvider,
          phone: normalizedPhone,
          balanceCdf: wallet.balanceCdf,
          formattedBalance: formatCdf(wallet.balanceCdf),
          reference,
          providerRef: reference,
        };
      }
      if (!mm.success) {
        await this.credit(userId, amountCdf, `Annulation retrait échoué ${reference}`, `rollback_${reference}`);
        throw new MovaHttpException(MovaErrorCode.PAYMENT_FAILED, undefined, mm.message ?? 'Retrait Mobile Money échoué.');
      }
      const providerRef = mm.providerRef ?? reference;
      if (providerRef !== reference) {
        await this.prisma.walletTransaction.updateMany({
          where: { reference, type: 'DEBIT' },
          data: { reference: providerRef },
        });
      }
      return {
        success: true,
        simulated: false,
        pendingMobileMoney: Boolean(mm.pending),
        message: mm.message ?? `Retrait de ${formatCdf(amountCdf)} vers ${normalizedPhone} initié`,
        amountCdf,
        provider: normalizedProvider,
        phone: normalizedPhone,
        balanceCdf: wallet.balanceCdf,
        formattedBalance: formatCdf(wallet.balanceCdf),
        reference: mm.providerRef ?? reference,
        providerRef: mm.providerRef ?? reference,
      };
    }

    this.assertMockAllowed();
    const wallet = await this.debit(
      userId,
      amountCdf,
      `Retrait simulé ${normalizedProvider} vers ${normalizedPhone}`,
      reference,
    );
    return {
      success: true,
      simulated: true,
      message: `Retrait simulé de ${formatCdf(amountCdf)} — configurez AFRISOFT_PAY_HUB_URL pour un vrai virement.`,
      amountCdf,
      provider: normalizedProvider,
      phone: normalizedPhone,
      balanceCdf: wallet.balanceCdf,
      formattedBalance: formatCdf(wallet.balanceCdf),
      reference,
    };
  }

  async listTransactionsAdmin(skip = 0, take = 50, userId?: string, kind?: string) {
    // Same rules as the admin « Recharges » / « Retraits » buttons, applied to every row.
    const kindWhere =
      kind === 'recharge'
        ? {
            OR: [
              { type: { in: ['TOPUP_PENDING', 'TOPUP_COMPLETED', 'TOPUP_FAILED'] } },
              { description: { startsWith: 'Recharge' } },
              { reference: { startsWith: 'topup_' } },
              { reference: { startsWith: 'senga_topup_' } },
              { description: { contains: 'Annulation retrait' } },
            ],
          }
        : kind === 'withdraw'
          ? {
              OR: [
                { description: { startsWith: 'Retrait' } },
                { reference: { startsWith: 'withdraw_' } },
                { reference: { startsWith: 'senga_withdraw_' } },
              ],
            }
          : {};
    const where = { ...(userId ? { wallet: { userId } } : {}), ...kindWhere };
    const [data, total] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: { wallet: { select: { userId: true, balanceCdf: true } } },
      }),
      this.prisma.walletTransaction.count({ where }),
    ]);
    return { data, total, skip, take, currency: 'CDF' };
  }

  async overview() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const [balanceAgg, platformWallet, transactionsToday, walletCount, withdrawToday] = await Promise.all([
      this.prisma.wallet.aggregate({ _sum: { balanceCdf: true } }),
      this.prisma.wallet.findUnique({ where: { userId: MOVA_PLATFORM_USER_ID } }),
      this.prisma.walletTransaction.count({ where: { createdAt: { gte: startOfDay } } }),
      this.prisma.wallet.count(),
      this.prisma.walletTransaction.aggregate({
        where: {
          createdAt: { gte: startOfDay },
          type: 'DEBIT',
          description: { contains: 'Retrait' },
        },
        _sum: { amountCdf: true },
      }),
    ]);
    const totalBalance = balanceAgg._sum.balanceCdf ?? 0;
    const platformBalanceCdf = platformWallet?.balanceCdf ?? 0;

    let deskCashCollectedCdf = 0;
    let prepaidCommissionCdf = 0;
    if (platformWallet) {
      const [deskCdf, prepaidCdf] = await Promise.all([
      platformCreditsNotVoided(this.prisma, platformWallet.id, 'PLATFORM_FEE_CASH_COLLECT:'),
      platformCreditsNotVoided(this.prisma, platformWallet.id, 'PLATFORM_FEE:'),
    ]);
      ({ deskCashCollectedCdf, prepaidCommissionCdf } = treasuryShares(platformBalanceCdf, deskCdf, prepaidCdf));
    }

    return {
      totalBalanceCdf: totalBalance,
      platformBalanceCdf,
      /** Commissions encaissées au guichet (espèces) — info, déjà dans la trésorerie. */
      deskCashCollectedCdf,
      /** Commissions prépayées (wallet/MM) créditées en trésorerie. */
      prepaidCommissionCdf,
      userLiabilitiesCdf: Math.max(0, totalBalance - platformBalanceCdf),
      pendingPayoutsCdf: Math.abs(withdrawToday._sum.amountCdf ?? 0),
      transactionsToday,
      walletCount,
      currency: 'CDF',
    };
  }

  /**
   * Deleted account: its balance was frozen (hold DELETED_USER) and could not be debited.
   * Super admin writes it off: the hold is released, then the whole balance is debited
   * (test accounts, or a balance nobody will claim). Idempotent.
   */
  async writeOffDeletedUser(userId: string, reason: string) {
    const ref = `DELETED_USER_WRITEOFF:${userId}`;
    const already = await this.findExistingLedger(ref, 'DEBIT');
    if (already) {
      const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
      return { alreadyApplied: true, amountCdf: 0, balanceCdf: wallet?.balanceCdf ?? 0, message: 'Compte déjà soldé.' };
    }
    const hold = await this.prisma.walletHold.findUnique({
      where: { referenceType_referenceId: { referenceType: 'DELETED_USER', referenceId: userId } },
    });
    if (!hold) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Ce portefeuille n’appartient pas à un compte supprimé : utilisez l’ajustement manuel.',
      );
    }
    await this.releaseHold('DELETED_USER', userId);
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    const balance = Math.max(0, (wallet?.balanceCdf ?? 0) - (wallet?.heldBalanceCdf ?? 0));
    if (balance <= 0) {
      return { alreadyApplied: false, amountCdf: 0, balanceCdf: wallet?.balanceCdf ?? 0, message: 'Aucun solde à solder.' };
    }
    const label = `Compte supprimé soldé — ${reason.trim() || 'décision super admin'}`;
    const after = await this.debit(userId, balance, label.slice(0, 180), ref);
    this.logger.warn(`Deleted account written off user=${userId} amount=${balance}`);
    return {
      alreadyApplied: false,
      amountCdf: balance,
      balanceCdf: after.balanceCdf,
      message: `Compte supprimé soldé : ${formatCdf(balance)} retirés du passif.`,
    };
  }

  async adminAdjust(userId: string, amountCdf: number, type: 'CREDIT' | 'DEBIT', description: string) {
    this.assertPositiveIntAmount(amountCdf, 'Ajustement');
    const auditRef = `admin_adjust_${type}_${Date.now()}`;
    if (type === 'CREDIT') {
      const wallet = await this.credit(userId, amountCdf, description, auditRef);
      return { wallet, message: `Crédit manuel de ${formatCdf(amountCdf)} appliqué.` };
    }
    const wallet = await this.debit(userId, amountCdf, description, auditRef);
    return { wallet, message: `Débit manuel de ${formatCdf(amountCdf)} appliqué.` };
  }

  /**
   * Idempotent: reverse ledger-only admin CREDITS on the SENGA treasury wallet
   * (apport virtuel / float). Does not touch commission credits or MM top-ups.
   * Safe if already reversed or if balance is already 0.
   */
  async reverseVirtualTreasuryFloat() {
    const REVERSE_REF = REVERSE_VIRTUAL_TREASURY_FLOAT_REF;
    const clearRefs = [REVERSE_REF, ADMIN_CLEAR_VIRTUAL_APPORT_3000_REF];
    for (const ref of clearRefs) {
      const already = await this.findExistingLedger(ref, 'DEBIT');
      if (already) {
        const wallet = await this.prisma.wallet.findUnique({ where: { userId: MOVA_PLATFORM_USER_ID } });
        return {
          alreadyApplied: true,
          amountCdf: 0,
          balanceCdf: wallet?.balanceCdf ?? 0,
          message: 'Annulation de l’apport virtuel déjà appliquée.',
        };
      }
    }

    await this.ensurePlatformWallet();
    const wallet = await this.prisma.wallet.findUnique({ where: { userId: MOVA_PLATFORM_USER_ID } });
    if (!wallet || wallet.balanceCdf <= 0) {
      return {
        alreadyApplied: false,
        amountCdf: 0,
        balanceCdf: wallet?.balanceCdf ?? 0,
        message: 'Trésorerie déjà à zéro — rien à annuler.',
      };
    }

    const [virtualCredits, priorClears] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where: {
          walletId: wallet.id,
          type: 'CREDIT',
          reference: { startsWith: 'admin_adjust_CREDIT' },
        },
        select: { amountCdf: true },
      }),
      this.prisma.walletTransaction.findMany({
        where: {
          walletId: wallet.id,
          type: 'DEBIT',
          OR: [
            { reference: { in: clearRefs } },
            { reference: { startsWith: 'admin_adjust_DEBIT' } },
            { description: { contains: 'Annulation apport virtuel' } },
          ],
        },
        select: { amountCdf: true },
      }),
    ]);
    const virtualSum = virtualCredits.reduce((s, t) => s + Math.abs(t.amountCdf), 0);
    const alreadyCleared = priorClears.reduce((s, t) => s + Math.abs(t.amountCdf), 0);
    const outstandingVirtual = Math.max(0, virtualSum - alreadyCleared);
    const amountCdf = Math.min(wallet.balanceCdf, outstandingVirtual);
    if (amountCdf <= 0) {
      return {
        alreadyApplied: false,
        amountCdf: 0,
        balanceCdf: wallet.balanceCdf,
        message:
          'Aucun crédit admin (apport virtuel) trouvé sur la trésorerie — solde inchangé (commissions / recharges MM conservées).',
      };
    }

    const updated = await this.debit(
      MOVA_PLATFORM_USER_ID,
      amountCdf,
      'Annulation apport virtuel trésorerie (remplacé par recharge Mobile Money)',
      REVERSE_REF,
    );
    return {
      alreadyApplied: false,
      amountCdf,
      balanceCdf: updated?.balanceCdf ?? 0,
      message: `Apport virtuel de ${formatCdf(amountCdf)} annulé. Solde trésorerie : ${formatCdf(updated?.balanceCdf ?? 0)}.`,
    };
  }

  /**
   * Idempotent: debit treasury for PLATFORM_FEE amounts that were credited early
   * while the matching cash debt is still OPEN (money not yet at SENGA).
   */
  async clawbackOpenCashFeeAccruals() {
    const REF = CLAWBACK_OPEN_CASH_FEE_ACCRUAL_REF;
    const already = await this.findExistingLedger(REF, 'DEBIT');
    if (already) {
      const wallet = await this.prisma.wallet.findUnique({ where: { userId: MOVA_PLATFORM_USER_ID } });
      return {
        alreadyApplied: true,
        amountCdf: 0,
        balanceCdf: wallet?.balanceCdf ?? 0,
        message: 'Clawback commissions espèces déjà appliqué.',
      };
    }

    const openFees = await this.prisma.driverCashDebt.aggregate({
      where: { status: 'OPEN', category: 'PLATFORM_FEE' },
      _sum: { amountCdf: true },
    });
    const amountCdf = Math.max(0, openFees._sum.amountCdf ?? 0);
    if (amountCdf <= 0) {
      const wallet = await this.prisma.wallet.findUnique({ where: { userId: MOVA_PLATFORM_USER_ID } });
      return {
        alreadyApplied: false,
        amountCdf: 0,
        balanceCdf: wallet?.balanceCdf ?? 0,
        message: 'Aucune commission espèces ouverte à retirer de la trésorerie.',
      };
    }

    await this.ensurePlatformWallet();
    const wallet = await this.prisma.wallet.findUnique({ where: { userId: MOVA_PLATFORM_USER_ID } });
    const debitAmount = Math.min(wallet?.balanceCdf ?? 0, amountCdf);
    if (debitAmount <= 0) {
      return {
        alreadyApplied: false,
        amountCdf: 0,
        balanceCdf: wallet?.balanceCdf ?? 0,
        message: 'Trésorerie insuffisante pour le clawback.',
      };
    }

    const updated = await this.debit(
      MOVA_PLATFORM_USER_ID,
      debitAmount,
      `Correction: commissions espèces non encaissées retirées de la trésorerie (${debitAmount} FC)`,
      REF,
    );
    return {
      alreadyApplied: false,
      amountCdf: debitAmount,
      balanceCdf: updated?.balanceCdf ?? 0,
      message: `Trésorerie corrigée −${formatCdf(debitAmount)}. Solde : ${formatCdf(updated?.balanceCdf ?? 0)}.`,
    };
  }

  async completePendingTopUp(
    providerRef: string,
    outcome: 'COMPLETED' | 'FAILED',
    message?: string,
    altRefs: string[] = [],
    confirmedAmountCdf?: number,
    /** Raw amount from the hub: read in dollars for a top-up paid in USD. */
    confirmedAmountRaw?: unknown,
  ): Promise<{ found: boolean; status?: string; balanceCdf?: number; alreadyFinal?: boolean }> {
    const refs = [...new Set([providerRef, ...altRefs].map((r) => r?.trim()).filter(Boolean) as string[])];
    const pending = await this.prisma.walletTransaction.findFirst({
      where: { reference: { in: refs }, type: 'TOPUP_PENDING' },
      orderBy: { createdAt: 'desc' },
      include: { wallet: true },
    });
    if (!pending) {
      const done = await this.prisma.walletTransaction.findFirst({
        where: {
          reference: { in: refs },
          type: { in: ['TOPUP_COMPLETED', 'TOPUP_FAILED', 'CREDIT'] },
        },
        orderBy: { createdAt: 'desc' },
        include: { wallet: true },
      });
      if (
        done &&
        outcome === 'COMPLETED' &&
        done.type === 'TOPUP_FAILED' &&
        done.description?.endsWith(TOPUP_USER_CANCEL_MARK)
      ) {
        // The user tapped « Annuler » in the app but still validated the PIN: the money was
        // taken, so the top-up is credited (amount checks as for a normal completion).
        if (!this.topUpMismatchReason(done, confirmedAmountCdf, confirmedAmountRaw)) {
          const lateWallet = await this.prisma.$transaction(async (tx) => {
            const claimed = await tx.walletTransaction.updateMany({
              where: { id: done.id, type: 'TOPUP_FAILED' },
              data: {
                type: 'TOPUP_COMPLETED',
                description: done.description!.replace(TOPUP_USER_CANCEL_MARK, '— confirmée après annulation').trim(),
              },
            });
            if (claimed.count !== 1) return null;
            return tx.wallet.update({
              where: { id: done.walletId },
              data: { balanceCdf: { increment: done.amountCdf } },
            });
          });
          if (lateWallet) {
            this.logger.warn(`Top-up ${done.reference} confirmed after user cancel — credited`);
            return { found: true, status: 'COMPLETED', balanceCdf: lateWallet.balanceCdf };
          }
        }
      }
      if (done) {
        return {
          found: true,
          alreadyFinal: true,
          status: done.type === 'TOPUP_FAILED' ? 'FAILED' : 'COMPLETED',
          balanceCdf: done.wallet.balanceCdf,
        };
      }
      return { found: false };
    }

    if (outcome === 'FAILED') {
      const failed = await this.prisma.walletTransaction.updateMany({
        where: { id: pending.id, type: 'TOPUP_PENDING' },
        data: {
          type: 'TOPUP_FAILED',
          description: message ?? pending.description ?? 'Recharge Mobile Money échouée',
        },
      });
      if (failed.count !== 1) {
        return { found: true, alreadyFinal: true, status: 'FAILED', balanceCdf: pending.wallet.balanceCdf };
      }
      return { found: true, status: 'FAILED', balanceCdf: pending.wallet.balanceCdf };
    }

    const mismatch = this.topUpMismatchReason(pending, confirmedAmountCdf, confirmedAmountRaw);
    if (mismatch) {
      this.logger.error(`Top-up amount mismatch ref=${pending.reference}: ${mismatch}`);
      const failed = await this.prisma.walletTransaction.updateMany({
        where: { id: pending.id, type: 'TOPUP_PENDING' },
        data: {
          type: 'TOPUP_FAILED',
          description: mismatch,
        },
      });
      if (failed.count !== 1) {
        return { found: true, alreadyFinal: true, status: 'FAILED', balanceCdf: pending.wallet.balanceCdf };
      }
      return { found: true, status: 'FAILED', balanceCdf: pending.wallet.balanceCdf };
    }

    const description =
      pending.description?.replace(/\s+en attente$/i, '') ?? 'Recharge Mobile Money';
    const wallet = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.walletTransaction.updateMany({
        where: { id: pending.id, type: 'TOPUP_PENDING' },
        data: { type: 'TOPUP_COMPLETED', description },
      });
      if (claimed.count !== 1) return null;
      return tx.wallet.update({
        where: { id: pending.walletId },
        data: { balanceCdf: { increment: pending.amountCdf } },
      });
    });
    if (!wallet) {
      const current = await this.prisma.wallet.findUnique({ where: { id: pending.walletId } });
      return {
        found: true,
        alreadyFinal: true,
        status: 'COMPLETED',
        balanceCdf: current?.balanceCdf ?? pending.wallet.balanceCdf,
      };
    }
    return { found: true, status: 'COMPLETED', balanceCdf: wallet.balanceCdf };
  }

  /** Top-up refused by the amount check (in dollars for a USD top-up), or null when it is right. */
  private topUpMismatchReason(
    row: { amountCdf: number; currency?: string | null; amountUsdCents?: number | null },
    confirmedAmountCdf: number | undefined,
    confirmedAmountRaw: unknown,
  ): string | null {
    if (row.currency === 'USD' && row.amountUsdCents) {
      const expected = row.amountUsdCents / 100;
      const paid = parseHubConfirmedAmount(confirmedAmountRaw, 'USD');
      const usdDecision = hubAmountDecision(expected, paid, 'USD');
      if (usdDecision !== 'under' && usdDecision !== 'over') return null;
      return hubAmountMismatchMessage(expected, paid as number, usdDecision, 'USD');
    }
    const decision = mobileMoneyAmountDecision(row.amountCdf, confirmedAmountCdf);
    if (decision !== 'under' && decision !== 'over') return null;
    return mobileMoneyAmountMismatchMessage(
      row.amountCdf,
      Math.round(confirmedAmountCdf as number),
      decision,
      'montant en attente',
    );
  }

  /** Top-up in dollars: only in SENGA and SENGA Driver, each with its own admin switch. */
  private async quoteTopUpInUsd(userId: string, shownCdf: number, money: MoneyChoice) {
    const app = userId === MOVA_PLATFORM_USER_ID ? null : await this.clientAppOf(userId).catch(() => null);
    if (!app) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Paiement en dollars indisponible pour le moment : payez en francs (FC).',
      );
    }
    return quoteUsdTopUp(app, shownCdf, money);
  }

  /** The client app of an account, from its role; null when the account cannot be read. */
  private async clientAppOf(userId: string): Promise<ClientAppId | null> {
    const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
      headers: { 'x-internal-api-key': INTERNAL_API_KEY },
    });
    if (!res.ok) return null;
    const role = (((await res.json()) as { role?: string }).role ?? '').toUpperCase();
    if (role === 'DRIVER' || role === 'PENDING_KYC') return 'senga_driver';
    if (role === 'RESTAURANT') return 'resto';
    if (role === 'RENTAL_PARTNER') return 'location';
    return 'senga';
  }

  private topUpLockKey(userId: string, amountCdf: number, providerKey: string) {
    return `${TOPUP_LOCK_PREFIX}${userId}:${providerKey}:${amountCdf}`;
  }

  /** User cancelled STK / stopped waiting — free the pending so retry can start clean. */
  async cancelPendingTopUp(userId: string, providerRef: string) {
    const ref = providerRef?.trim();
    if (!ref) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Référence recharge requise.');
    }
    const wallet = await this.createWallet(userId);
    const pending = await this.prisma.walletTransaction.findFirst({
      where: { walletId: wallet.id, reference: ref, type: 'TOPUP_PENDING' },
    });
    if (!pending) {
      return { success: true, cancelled: false, balanceCdf: wallet.balanceCdf };
    }
    await this.prisma.walletTransaction.update({
      where: { id: pending.id },
      data: {
        type: 'TOPUP_FAILED',
        description: `${pending.description ?? 'Recharge'} ${TOPUP_USER_CANCEL_MARK}`,
      },
    });
    return { success: true, cancelled: true, balanceCdf: wallet.balanceCdf };
  }

  /** Recent pending C2B for same user/amount/operator — avoid a second STK push. */
  private async findReusableTopUpPending(
    userId: string,
    amountCdf: number,
    providerKey: string,
    currency = 'CDF',
  ): Promise<{ reference: string } | null> {
    const since = new Date(Date.now() - 10 * 60 * 1000);
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return null;
    const rows = await this.prisma.walletTransaction.findMany({
      where: {
        walletId: wallet.id,
        type: 'TOPUP_PENDING',
        amountCdf,
        currency,
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: 8,
    });
    const needle = providerKey.toUpperCase();
    const match = rows.find((r) => (r.description ?? '').toUpperCase().includes(needle));
    if (!match?.reference) return null;
    return { reference: match.reference };
  }

  /** Enforce SUPER_ADMIN MM visibility (topup vs withdraw) from ride-service client-apps config. */
  private async assertMmOperatorAllowed(
    userId: string,
    providerKey: string,
    channel: 'topup' | 'withdraw',
  ) {
    if (providerKey === 'MOCK' || providerKey === 'AFRIMONEY') return;
    try {
      const res = await fetch(serviceUrl('ride', '/internal/client-apps-config'), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      });
      if (!res.ok) return;
      const cfg = (await res.json()) as {
        mobileMoney?: Record<string, Record<string, boolean | { topup?: boolean; withdraw?: boolean }>>;
      };
      const app = (await this.clientAppOf(userId)) ?? 'senga';
      const raw = cfg.mobileMoney?.[app]?.[providerKey];
      let ok = false;
      if (typeof raw === 'boolean') ok = raw;
      else if (raw && typeof raw === 'object') ok = raw[channel] === true;
      if (!ok) {
        throw new MovaHttpException(
          MovaErrorCode.PAYMENT_INVALID_METHOD,
          HttpStatus.BAD_REQUEST,
          `Opérateur ${providerKey} indisponible pour ${channel === 'topup' ? 'la recharge' : 'le retrait'}.`,
        );
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      // Fail open if config unreachable — mobile already filters.
    }
  }

  /** Short Redis lock so a double-tap cannot open two C2B / B2C. Fail-closed if Redis is down. */
  private async acquireMoneyLock(key: string, ttlSec: number, busyMessage: string) {
    const client = this.redis?.client;
    if (!client) return;
    try {
      const ok = await client.set(key, '1', 'EX', ttlSec, 'NX');
      if (!ok) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.TOO_MANY_REQUESTS,
          busyMessage,
        );
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Opération temporairement indisponible. Réessayez.',
      );
    }
  }

  private async releaseMoneyLock(key: string) {
    const client = this.redis?.client;
    if (!client) return;
    try {
      await client.del(key);
    } catch (e) {
      this.logger.warn(`releaseMoneyLock ${key} failed: ${(e as Error).message}`);
    }
  }

  /** Short Redis lock (60s) so a double-tap cannot open two C2B. Fail-closed if Redis is down. */
  private async acquireTopUpLock(userId: string, amountCdf: number, providerKey: string) {
    await this.acquireMoneyLock(
      this.topUpLockKey(userId, amountCdf, providerKey),
      TOPUP_LOCK_TTL_SEC,
      'Recharge déjà en cours — patientez une minute.',
    );
  }

  /**
   * Poll the AfriSoft hub for stuck TOPUP_PENDING rows (webhook missed / unsigned
   * callback rejected). Completes via {@link completePendingTopUp} (idempotent).
   */
  private async reconcilePendingTopUps(userId: string) {
    if (!isAfrisoftPayHubClientConfigured(this.envGetter) || isAfrisoftPayHubMode(this.envGetter)) {
      return;
    }
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return;
    const cutoff = new Date(Date.now() - 20_000);
    const pending = await this.prisma.walletTransaction.findMany({
      where: {
        walletId: wallet.id,
        type: 'TOPUP_PENDING',
        createdAt: { lte: cutoff },
      },
      take: 5,
      orderBy: { createdAt: 'desc' },
    });
    for (const tx of pending) {
      if (!tx.reference) continue;
      await this.applyHubTopUpStatus(tx.reference);
    }
  }

  private async applyHubTopUpStatus(providerRef: string) {
    const remote = await afrisoftPayHubGetPayment(this.envGetter, providerRef);
    if (remote.status === 'COMPLETED' || remote.status === 'FAILED') {
      return this.completePendingTopUp(
        providerRef,
        remote.status,
        remote.message,
        [remote.paymentId ?? '', remote.providerRef ?? '', remote.reference ?? ''],
        remote.amountCdf,
        // The hub answers in the payment's currency: dollars for a USD top-up.
        remote.amountCdf,
      );
    }
    return { found: false as const, remoteStatus: remote.status };
  }

  /**
   * Ops / user poll: ask the hub, then credit once if COMPLETED.
   * Safe to replay — {@link completePendingTopUp} is idempotent.
   */
  async reconcileTopUpFromHub(userId: string, providerRef: string) {
    if (!providerRef.trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'providerRef requis');
    }
    if (isAfrisoftPayHubClientConfigured(this.envGetter) && !isAfrisoftPayHubMode(this.envGetter)) {
      await this.applyHubTopUpStatus(providerRef);
    }
    return this.getTopUpStatus(userId, providerRef);
  }

  /**
   * User-triggered reconcile: refund a debit-then-B2C withdraw only when the hub says FAILED.
   * PENDING-stuck is not auto-refunded (would race a late B2C success).
   */
  private async reconcileStalePayouts(userId: string) {
    if (!isAfrisoftPayHubClientConfigured(this.envGetter) || isAfrisoftPayHubMode(this.envGetter)) {
      return;
    }
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return;
    const cutoff = new Date(Date.now() - STALE_PAYOUT_MIN_AGE_MS);
    const debits = await this.prisma.walletTransaction.findMany({
      where: {
        walletId: wallet.id,
        type: 'DEBIT',
        description: { contains: 'Retrait' },
        createdAt: { lte: cutoff },
      },
      take: 8,
      orderBy: { createdAt: 'desc' },
    });
    for (const debit of debits) {
      if (!debit.reference) continue;
      const already = await this.prisma.walletTransaction.findFirst({
        where: {
          walletId: wallet.id,
          type: 'CREDIT',
          OR: [{ reference: `rollback_${debit.reference}` }, { reference: debit.reference }],
        },
      });
      if (already) continue;
      const remote = await afrisoftPayHubGetPayment(this.envGetter, debit.reference);
      const neverReachedHub = Boolean(remote.notFound) && Boolean(debit.description?.includes(PAYOUT_UNCONFIRMED_MARK));
      if ((remote.success && remote.status === 'FAILED') || neverReachedHub) {
        await this.refundFailedPayout(
          [debit.reference],
          neverReachedHub ? `Annulation retrait non transmis ${debit.reference}` : remote.message,
        );
      }
    }
  }

  async refundFailedPayout(
    refs: string[],
    message?: string,
  ): Promise<{ found: boolean; refunded?: boolean }> {
    const debit = await this.prisma.walletTransaction.findFirst({
      where: {
        reference: { in: refs },
        type: 'DEBIT',
        description: { contains: 'Retrait' },
      },
      orderBy: { createdAt: 'desc' },
      include: { wallet: true },
    });
    if (!debit) return { found: false };
    const rollbackRef = `rollback_${debit.reference}`;
    const already = await this.prisma.walletTransaction.findFirst({
      where: {
        walletId: debit.walletId,
        OR: [{ reference: rollbackRef }, { reference: { in: refs.map((r) => `rollback_${r}`) } }],
        type: 'CREDIT',
      },
    });
    if (already) return { found: true, refunded: false };
    await this.credit(
      debit.wallet.userId,
      Math.abs(debit.amountCdf),
      message ?? `Annulation retrait échoué ${debit.reference}`,
      rollbackRef,
    );
    return { found: true, refunded: true };
  }

  async getTopUpStatus(userId: string, providerRef: string) {
    if (!providerRef.trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'providerRef requis');
    }
    if (isAfrisoftPayHubClientConfigured(this.envGetter) && !isAfrisoftPayHubMode(this.envGetter)) {
      await this.applyHubTopUpStatus(providerRef);
    }
    const wallet = await this.createWallet(userId);
    const tx = await this.prisma.walletTransaction.findFirst({
      where: { walletId: wallet.id, reference: providerRef },
      orderBy: { createdAt: 'desc' },
    });
    if (!tx) {
      return {
        providerRef,
        status: null,
        pendingMobileMoney: false,
        isPaid: false,
        balanceCdf: wallet.balanceCdf,
      };
    }
    const pending = tx.type === 'TOPUP_PENDING';
    const failed = tx.type === 'TOPUP_FAILED';
    const completed = tx.type === 'TOPUP_COMPLETED' || tx.type === 'CREDIT';
    return {
      providerRef,
      status: pending ? 'PENDING' : failed ? 'FAILED' : completed ? 'COMPLETED' : tx.type,
      pendingMobileMoney: pending,
      isPaid: completed,
      amountCdf: tx.amountCdf,
      balanceCdf: wallet.balanceCdf,
      formattedBalance: formatCdf(wallet.balanceCdf),
    };
  }
}
