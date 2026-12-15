import { fetchAutomations } from '@mova/shared';
import { Injectable, Logger } from '@nestjs/common';
import { CashDebtCashRequestStatus, CashDebtCategory, CashDebtStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';

export type RecordDebtInput = {
  driverUserId: string;
  referenceType: string;
  referenceId: string;
  category: CashDebtCategory;
  amountCdf: number;
  description?: string;
  beneficiaryUserId?: string;
  /** Distingue deux dettes sans bénéficiaire sur la même commande (ex. avance SENGA par partenaire). */
  referenceSuffix?: string;
};

/** Stable key of a set of debts (ids + amounts): the same set always gives the same key. */
export function debtSetKey(debts: Array<{ id: string; amountCdf: number }>): string {
  const canonical = debts
    .map((d) => `${d.id}:${d.amountCdf}`)
    .sort()
    .join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

@Injectable()
export class DriverDebtLedgerService {
  private readonly logger = new Logger(DriverDebtLedgerService.name);

  constructor(
    private prisma: PrismaService,
    private wallet: WalletService,
  ) {}

  private debtReference(
    category: CashDebtCategory,
    referenceType: string,
    referenceId: string,
    beneficiaryUserId?: string,
    referenceSuffix?: string,
  ) {
    const suffix = beneficiaryUserId ? `:${beneficiaryUserId}` : referenceSuffix ? `:${referenceSuffix}` : '';
    return `CASH_DEBT:${category}:${referenceType.toUpperCase()}:${referenceId}${suffix}`;
  }

  /** Crédit trésorerie quand une commission espèces est encaissée au guichet. */
  private async creditPlatformOnCashFeeCollect(debt: {
    category: CashDebtCategory;
    referenceType: string;
    referenceId: string;
    amountCdf: number;
  }) {
    if (debt.category !== CashDebtCategory.PLATFORM_FEE || debt.amountCdf <= 0) return;
    const collectRef = `PLATFORM_FEE_CASH_COLLECT:${debt.referenceType}:${debt.referenceId}`;
    await this.wallet.creditPlatformFee(
      debt.amountCdf,
      `Encaissement commission espèces ${debt.referenceType} ${debt.referenceId.slice(0, 8)}`,
      collectRef,
    );
  }

  /**
   * Après règlement guichet / wallet : verse la part restaurant (ou partenaire)
   * qui était physiquement chez le livreur en espèces.
   */
  private async creditBeneficiaryOnShareCollect(debt: {
    category: CashDebtCategory;
    referenceType: string;
    referenceId: string;
    amountCdf: number;
    beneficiaryUserId?: string | null;
  }) {
    const isShare =
      debt.category === CashDebtCategory.RESTAURANT_SHARE ||
      debt.category === CashDebtCategory.PARTNER_SHARE;
    if (!isShare || !debt.beneficiaryUserId || debt.amountCdf <= 0) return;

    const kind = debt.category === CashDebtCategory.RESTAURANT_SHARE ? 'restaurant' : 'partenaire';
    const collectRef = `CASH_SHARE_COLLECT:${debt.category}:${debt.referenceType}:${debt.referenceId}:${debt.beneficiaryUserId}`;
    const existing = await this.prisma.walletTransaction.findFirst({
      where: { reference: collectRef, type: 'CREDIT' },
    });
    if (existing) return;

    await this.wallet.credit(
      debt.beneficiaryUserId,
      debt.amountCdf,
      `Part ${kind} encaissée (espèces) ${debt.referenceType} ${debt.referenceId.slice(0, 8)}`,
      collectRef,
    );
  }

  private async applyCashDebtSettlementCredits(
    debts: Array<{
      category: CashDebtCategory;
      referenceType: string;
      referenceId: string;
      amountCdf: number;
      beneficiaryUserId?: string | null;
    }>,
  ) {
    for (const debt of debts) {
      await this.creditPlatformOnCashFeeCollect(debt);
      await this.creditBeneficiaryOnShareCollect(debt);
    }
  }

  async recordDebt(input: RecordDebtInput) {
    const amount = Math.round(input.amountCdf);
    if (amount <= 0) return { recorded: false as const, reason: 'zero_amount' as const };

    const reference = this.debtReference(
      input.category,
      input.referenceType,
      input.referenceId,
      input.beneficiaryUserId,
      input.referenceSuffix,
    );
    const existing = await this.prisma.driverCashDebt.findUnique({ where: { reference } });
    if (existing) return { recorded: false as const, reason: 'already_recorded' as const, debt: existing };

    const debt = await this.prisma.driverCashDebt.create({
      data: {
        driverUserId: input.driverUserId,
        referenceType: input.referenceType.toUpperCase(),
        referenceId: input.referenceId,
        category: input.category,
        amountCdf: amount,
        description: input.description,
        beneficiaryUserId: input.beneficiaryUserId,
        reference,
      },
    });
    this.logger.log(
      `Cash debt recorded for driver ${input.driverUserId}: ${amount} CDF (${input.category} ${input.referenceType}/${input.referenceId})`,
    );
    return { recorded: true as const, debt };
  }

  async getSummary(driverUserId: string) {
    const debts = await this.prisma.driverCashDebt.findMany({
      where: { driverUserId, status: CashDebtStatus.OPEN },
      orderBy: { createdAt: 'desc' },
    });
    const totalOpenCdf = debts.reduce((sum, row) => sum + row.amountCdf, 0);
    const platformFeeCdf = debts
      .filter((row) => row.category === CashDebtCategory.PLATFORM_FEE)
      .reduce((sum, row) => sum + row.amountCdf, 0);
    const restaurantShareCdf = debts
      .filter((row) => row.category === CashDebtCategory.RESTAURANT_SHARE)
      .reduce((sum, row) => sum + row.amountCdf, 0);
    const partnerShareCdf = debts
      .filter((row) => row.category === CashDebtCategory.PARTNER_SHARE)
      .reduce((sum, row) => sum + row.amountCdf, 0);

    return {
      driverUserId,
      totalOpenCdf,
      openCount: debts.length,
      byCategory: { platformFeeCdf, restaurantShareCdf, partnerShareCdf },
      debts: debts.map((row) => ({
        id: row.id,
        referenceType: row.referenceType,
        referenceId: row.referenceId,
        category: row.category,
        amountCdf: row.amountCdf,
        description: row.description,
        beneficiaryUserId: row.beneficiaryUserId,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async settleFromWallet(driverUserId: string) {
    const openDebts = await this.prisma.driverCashDebt.findMany({
      where: { driverUserId, status: CashDebtStatus.OPEN },
    });
    const total = openDebts.reduce((sum, d) => sum + d.amountCdf, 0);
    if (total <= 0) {
      return { settled: false as const, message: 'Aucune dette espèces ouverte' };
    }

    // Same debts (and amounts) → same reference: a double tap debits once (the wallet
    // de-duplicates on the reference under its row lock).
    const settlementRef = `CASH_DEBT_SETTLE:${driverUserId}:${debtSetKey(openDebts)}`;
    await this.wallet.debit(driverUserId, total, 'Règlement dettes espèces SENGA', settlementRef);

    // Only the debts that were debited — one recorded meanwhile stays open.
    const updated = await this.prisma.driverCashDebt.updateMany({
      where: { id: { in: openDebts.map((d) => d.id) }, status: CashDebtStatus.OPEN },
      data: {
        status: CashDebtStatus.SETTLED,
        settledAt: new Date(),
        settlementRef,
      },
    });

    await this.applyCashDebtSettlementCredits(openDebts);

    return {
      settled: true as const,
      amountCdf: total,
      settledCount: updated.count,
      settlementRef,
      message: 'Dettes espèces réglées depuis le portefeuille',
    };
  }

  /**
   * Applique le solde wallet disponible sur les dettes ouvertes (FIFO).
   * Partiel OK : réduit amountCdf ou marque SETTLED. Utilisé après top-up promo cash.
   */
  async settleAvailableFromWallet(driverUserId: string) {
    const openDebts = await this.prisma.driverCashDebt.findMany({
      where: { driverUserId, status: CashDebtStatus.OPEN },
      orderBy: { createdAt: 'asc' },
    });
    if (openDebts.length === 0) {
      return { settled: false as const, amountCdf: 0, settledCount: 0, message: 'Aucune dette ouverte' };
    }

    const wallet = await this.wallet.getWallet(driverUserId);
    let available = Math.max(
      0,
      Math.round(Number(wallet.availableBalanceCdf ?? wallet.balanceCdf - (wallet.heldBalanceCdf ?? 0))),
    );
    if (available <= 0) {
      return { settled: false as const, amountCdf: 0, settledCount: 0, message: 'Solde insuffisant' };
    }

    let settledTotal = 0;
    let settledCount = 0;
    const fullySettled: typeof openDebts = [];

    for (const debt of openDebts) {
      if (available <= 0) break;
      const portion = Math.min(debt.amountCdf, available);
      if (portion <= 0) continue;

      const settlementRef = `CASH_DEBT_PARTIAL:${debt.id}:${Date.now()}:${portion}`;
      try {
        await this.wallet.debit(
          driverUserId,
          portion,
          `Règlement dette espèces (${debt.category}) ${debt.referenceId.slice(0, 8)}`,
          settlementRef,
        );
      } catch (e) {
        this.logger.warn(`settleAvailableFromWallet debit failed for debt ${debt.id}`, e);
        break;
      }

      available -= portion;
      settledTotal += portion;

      if (portion >= debt.amountCdf) {
        const updated = await this.prisma.driverCashDebt.update({
          where: { id: debt.id },
          data: {
            status: CashDebtStatus.SETTLED,
            settledAt: new Date(),
            settlementRef,
          },
        });
        fullySettled.push(updated);
        settledCount += 1;
      } else {
        await this.prisma.driverCashDebt.update({
          where: { id: debt.id },
          data: {
            amountCdf: debt.amountCdf - portion,
            description: [debt.description, `Partiel −${portion} CDF`].filter(Boolean).join(' · '),
          },
        });
        // Crédit trésorerie / partenaire au prorata de la part encaissée.
        await this.applyCashDebtSettlementCredits([
          {
            category: debt.category,
            referenceType: debt.referenceType,
            referenceId: `${debt.referenceId}:partial:${portion}`,
            amountCdf: portion,
            beneficiaryUserId: debt.beneficiaryUserId,
          },
        ]);
      }
    }

    if (fullySettled.length > 0) {
      await this.applyCashDebtSettlementCredits(fullySettled);
    }

    return {
      settled: settledTotal > 0,
      amountCdf: settledTotal,
      settledCount,
      message:
        settledTotal > 0
          ? `Dettes réduites de ${settledTotal} CDF depuis le portefeuille`
          : 'Aucun règlement effectué',
    };
  }

  async adminSettleDebt(debtId: string, settlementRef?: string) {
    const debt = await this.prisma.driverCashDebt.findUnique({ where: { id: debtId } });
    if (!debt) return { settled: false as const, message: 'Dette introuvable' };
    if (debt.status === CashDebtStatus.SETTLED) {
      return { settled: false as const, message: 'Dette déjà réglée', debt };
    }
    const ref = settlementRef ?? `CASH_DEBT_ADMIN_SETTLE:${debtId}:${Date.now()}`;
    const updated = await this.prisma.driverCashDebt.update({
      where: { id: debtId },
      data: { status: CashDebtStatus.SETTLED, settledAt: new Date(), settlementRef: ref },
    });
    await this.applyCashDebtSettlementCredits([updated]);
    return { settled: true as const, debt: updated };
  }

  async getAdminOverview(driverUserId?: string) {
    const where = {
      status: CashDebtStatus.OPEN,
      ...(driverUserId ? { driverUserId } : {}),
    };
    const debts = await this.prisma.driverCashDebt.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });

    const byDriver = new Map<
      string,
      {
        totalCdf: number;
        platformFeeCdf: number;
        restaurantShareCdf: number;
        partnerShareCdf: number;
        openCount: number;
      }
    >();

    let platformFeeCdf = 0;
    let restaurantShareCdf = 0;
    let partnerShareCdf = 0;

    for (const row of debts) {
      platformFeeCdf += row.category === CashDebtCategory.PLATFORM_FEE ? row.amountCdf : 0;
      restaurantShareCdf += row.category === CashDebtCategory.RESTAURANT_SHARE ? row.amountCdf : 0;
      partnerShareCdf += row.category === CashDebtCategory.PARTNER_SHARE ? row.amountCdf : 0;

      const current = byDriver.get(row.driverUserId) ?? {
        totalCdf: 0,
        platformFeeCdf: 0,
        restaurantShareCdf: 0,
        partnerShareCdf: 0,
        openCount: 0,
      };
      current.totalCdf += row.amountCdf;
      current.openCount += 1;
      if (row.category === CashDebtCategory.PLATFORM_FEE) current.platformFeeCdf += row.amountCdf;
      if (row.category === CashDebtCategory.RESTAURANT_SHARE) current.restaurantShareCdf += row.amountCdf;
      if (row.category === CashDebtCategory.PARTNER_SHARE) current.partnerShareCdf += row.amountCdf;
      byDriver.set(row.driverUserId, current);
    }

    const debtors = [...byDriver.entries()]
      .map(([id, stats]) => ({ driverUserId: id, ...stats }))
      .sort((a, b) => b.totalCdf - a.totalCdf);

    return {
      totalOpenCdf: debts.reduce((sum, row) => sum + row.amountCdf, 0),
      openDebtCount: debts.length,
      debtorCount: debtors.length,
      platformFeeCdf,
      restaurantShareCdf,
      partnerShareCdf,
      debtors,
      debts: debts.map((row) => ({
        id: row.id,
        driverUserId: row.driverUserId,
        referenceType: row.referenceType,
        referenceId: row.referenceId,
        category: row.category,
        amountCdf: row.amountCdf,
        description: row.description,
        beneficiaryUserId: row.beneficiaryUserId,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async getPolicy() {
    let policy = await this.prisma.driverDebtPolicy.findUnique({ where: { id: 'default' } });
    if (!policy) {
      policy = await this.prisma.driverDebtPolicy.create({
        data: {
          id: 'default',
          maxOpenDebtCdf: 50_000,
          blockOffers: true,
          isActive: true,
          requirePositiveWalletBalance: false,
        },
      });
    }
    return policy;
  }

  async updatePolicy(data: {
    maxOpenDebtCdf?: number;
    blockOffers?: boolean;
    isActive?: boolean;
    requirePositiveWalletBalance?: boolean;
  }) {
    await this.getPolicy();
    return this.prisma.driverDebtPolicy.update({
      where: { id: 'default' },
      data: {
        ...(data.maxOpenDebtCdf != null ? { maxOpenDebtCdf: Math.max(0, Math.round(data.maxOpenDebtCdf)) } : {}),
        ...(data.blockOffers != null ? { blockOffers: data.blockOffers } : {}),
        ...(data.isActive != null ? { isActive: data.isActive } : {}),
        ...(data.requirePositiveWalletBalance != null
          ? { requirePositiveWalletBalance: data.requirePositiveWalletBalance }
          : {}),
      },
    });
  }

  /**
   * Cash owed for too long (Admin → Automatisations, « bloquer après N jours »): offers stop
   * until the driver settles at the counter. Off when the setting is 0.
   */
  async debtTooOld(driverUserId: string): Promise<boolean> {
    const cfg = (await fetchAutomations()).cashDebt;
    if (!cfg.enabled || cfg.blockAfterDays <= 0) return false;
    const oldest = await this.prisma.driverCashDebt.findFirst({
      where: { driverUserId, status: CashDebtStatus.OPEN },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    return Boolean(oldest && Date.now() - oldest.createdAt.getTime() > cfg.blockAfterDays * 24 * 3600 * 1000);
  }

  async getDebtStatus(driverUserId: string) {
    const [summary, policy, wallet] = await Promise.all([
      this.getSummary(driverUserId),
      this.getPolicy(),
      this.wallet.createWallet(driverUserId),
    ]);
    const availableCdf = Math.max(0, (wallet.balanceCdf ?? 0) - (wallet.heldBalanceCdf ?? 0));
    const ageBlocked = await this.debtTooOld(driverUserId);
    const debtBlocked =
      ageBlocked ||
      (policy.isActive &&
        policy.blockOffers &&
        policy.maxOpenDebtCdf > 0 &&
        summary.totalOpenCdf > policy.maxOpenDebtCdf);
    const walletBlocked =
      policy.requirePositiveWalletBalance === true && availableCdf <= 0;
    return {
      debtBlocked,
      walletBlocked,
      ageBlocked,
      offersBlocked: debtBlocked || walletBlocked,
      openDebtCdf: summary.totalOpenCdf,
      debtThresholdCdf: policy.maxOpenDebtCdf,
      walletBalanceCdf: availableCdf,
      policyActive: policy.isActive,
      blockOffers: policy.blockOffers,
      requirePositiveWalletBalance: policy.requirePositiveWalletBalance === true,
    };
  }

  async filterDriversNotDebtBlocked(driverUserIds: string[]): Promise<string[]> {
    if (driverUserIds.length === 0) return [];
    const policy = await this.getPolicy();
    const debtGate =
      policy.isActive && policy.blockOffers && policy.maxOpenDebtCdf > 0;
    const walletGate = policy.requirePositiveWalletBalance === true;
    const ageGate = (await fetchAutomations()).cashDebt;
    if (!debtGate && !walletGate && !(ageGate.enabled && ageGate.blockAfterDays > 0)) {
      return driverUserIds;
    }
    const allowed: string[] = [];
    for (const id of driverUserIds) {
      if (await this.debtTooOld(id)) continue;
      if (debtGate) {
        const summary = await this.getSummary(id);
        if (summary.totalOpenCdf > policy.maxOpenDebtCdf) continue;
      }
      if (walletGate) {
        const wallet = await this.wallet.createWallet(id);
        const available = Math.max(0, (wallet.balanceCdf ?? 0) - (wallet.heldBalanceCdf ?? 0));
        if (available <= 0) continue;
      }
      allowed.push(id);
    }
    return allowed;
  }

  private cashRequestTtlMs() {
    return 2 * 60 * 60 * 1000;
  }

  private buildCashQrPayload(request: { id: string; code: string; amountCdf: number; driverUserId: string }) {
    return JSON.stringify({
      type: 'MOVA_CASH_DEBT',
      requestId: request.id,
      code: request.code,
      amountCdf: request.amountCdf,
      driverUserId: request.driverUserId,
    });
  }

  private async expireStaleCashRequests() {
    await this.prisma.driverCashDebtCashRequest.updateMany({
      where: { status: CashDebtCashRequestStatus.PENDING, expiresAt: { lte: new Date() } },
      data: { status: CashDebtCashRequestStatus.EXPIRED },
    });
  }

  private async uniqueCashCode(): Promise<string> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const code = crypto.randomInt(100000, 999999).toString();
      const existing = await this.prisma.driverCashDebtCashRequest.findUnique({ where: { code } });
      if (!existing) return code;
    }
    throw new Error('Impossible de générer un code de paiement unique');
  }

  async createCashPaymentRequest(driverUserId: string) {
    await this.expireStaleCashRequests();
    const summary = await this.getSummary(driverUserId);
    if (summary.totalOpenCdf <= 0) {
      return { created: false as const, message: 'Aucune dette espèces ouverte' };
    }

    await this.prisma.driverCashDebtCashRequest.updateMany({
      where: { driverUserId, status: CashDebtCashRequestStatus.PENDING },
      data: { status: CashDebtCashRequestStatus.CANCELLED },
    });

    const expiresAt = new Date(Date.now() + this.cashRequestTtlMs());
    const code = await this.uniqueCashCode();
    const request = await this.prisma.driverCashDebtCashRequest.create({
      data: {
        driverUserId,
        amountCdf: summary.totalOpenCdf,
        code,
        expiresAt,
      },
    });

    this.logger.log(`Cash debt payment request ${request.id} for driver ${driverUserId} (${summary.totalOpenCdf} CDF)`);

    return {
      created: true as const,
      requestId: request.id,
      code: request.code,
      amountCdf: summary.totalOpenCdf,
      openCount: summary.openCount,
      expiresAt: expiresAt.toISOString(),
      qrPayload: this.buildCashQrPayload(request),
    };
  }

  async getActiveCashPaymentRequest(driverUserId: string) {
    await this.expireStaleCashRequests();
    const pending = await this.prisma.driverCashDebtCashRequest.findFirst({
      where: {
        driverUserId,
        status: CashDebtCashRequestStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!pending) return null;
    return {
      requestId: pending.id,
      code: pending.code,
      amountCdf: pending.amountCdf,
      expiresAt: pending.expiresAt.toISOString(),
      qrPayload: this.buildCashQrPayload(pending),
    };
  }

  async getCashPaymentRequestStatus(driverUserId: string, requestId: string) {
    await this.expireStaleCashRequests();
    const request = await this.prisma.driverCashDebtCashRequest.findFirst({
      where: { id: requestId, driverUserId },
    });
    if (!request) return { found: false as const };
    return {
      found: true as const,
      status: request.status,
      confirmedAt: request.confirmedAt?.toISOString() ?? null,
      amountCdf: request.amountCdf,
    };
  }

  async confirmCashPaymentRequest(code: string, confirmedByUserId?: string) {
    await this.expireStaleCashRequests();
    const normalized = code.replace(/\s/g, '').trim();
    if (!/^\d{6}$/.test(normalized)) {
      return { confirmed: false as const, message: 'Code à 6 chiffres requis' };
    }

    const request = await this.prisma.driverCashDebtCashRequest.findFirst({
      where: {
        code: normalized,
        status: CashDebtCashRequestStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
    });
    if (!request) {
      return { confirmed: false as const, message: 'Code invalide ou expiré' };
    }

    // Only the debts that existed when the code was made: the counter collects the amount
    // shown with the code, and debts recorded afterwards stay open.
    const openDebts = await this.prisma.driverCashDebt.findMany({
      where: {
        driverUserId: request.driverUserId,
        status: CashDebtStatus.OPEN,
        createdAt: { lte: request.createdAt },
      },
    });
    const total = openDebts.reduce((sum, d) => sum + d.amountCdf, 0);
    if (total <= 0) {
      await this.prisma.driverCashDebtCashRequest.update({
        where: { id: request.id },
        data: { status: CashDebtCashRequestStatus.CANCELLED },
      });
      return { confirmed: false as const, message: 'Aucune dette ouverte pour ce chauffeur' };
    }

    // Claim the code first so two counters cannot confirm it twice.
    const claimed = await this.prisma.driverCashDebtCashRequest.updateMany({
      where: { id: request.id, status: CashDebtCashRequestStatus.PENDING },
      data: {
        status: CashDebtCashRequestStatus.CONFIRMED,
        confirmedAt: new Date(),
        confirmedBy: confirmedByUserId ?? null,
      },
    });
    if (claimed.count !== 1) {
      return { confirmed: false as const, message: 'Code déjà utilisé' };
    }

    const settlementRef = `CASH_DEBT_CASH:${request.id}`;
    const updated = await this.prisma.driverCashDebt.updateMany({
      where: { id: { in: openDebts.map((d) => d.id) }, status: CashDebtStatus.OPEN },
      data: { status: CashDebtStatus.SETTLED, settledAt: new Date(), settlementRef },
    });
    const summary = { totalOpenCdf: total };

    await this.prisma.driverCashDebtCashRequest.update({
      where: { id: request.id },
      data: { settlementRef, amountCdf: total },
    });

    await this.applyCashDebtSettlementCredits(openDebts);

    this.logger.log(
      `Cash debt payment confirmed for driver ${request.driverUserId}: ${summary.totalOpenCdf} CDF (${updated.count} ligne(s))`,
    );

    return {
      confirmed: true as const,
      driverUserId: request.driverUserId,
      amountCdf: summary.totalOpenCdf,
      settledCount: updated.count,
      settlementRef,
      message: 'Paiement espèces confirmé — dettes soldées',
    };
  }
}
