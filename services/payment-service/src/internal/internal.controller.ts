import { SerdiPayUsdTestService } from './serdipay-usd-test.service';
import { HubAdminProxyService } from './hub-admin-proxy.service';
import { SERDIPAY_MIN_AMOUNT_CDF } from '@mova/shared';
import { CorporateService } from '../corporate/corporate.service';
import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { TestVoidService } from '../wallet/test-void.service';
import { ApiTags } from '@nestjs/swagger';
import { SubscriptionStatus, SubscriptionTarget } from '@prisma/client';
import { IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { InternalApiGuard } from '../common/internal-api.guard';
import { WalletService } from '../wallet/wallet.service';
import { listWalletTopUps } from '../wallet/wallet-topups-admin';
import { PrismaService } from '../prisma/prisma.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { RentalPayoutService } from '../payouts/rental-payout.service';
import { MoneyControlService } from '../controls/money-control.service';
import { DriverPayoutService } from '../payouts/driver-payout.service';
import { PaymentsService } from '../payments/payments.service';
import { DriverDebtLedgerService } from '../ledger/driver-debt-ledger.service';
import { CashVirtualEarningsService } from '../ledger/cash-virtual-earnings.service';

class CreateWalletDto {
  @IsString() userId: string;
}

class CreatePlanDto {
  @IsString() code: string;
  @IsString() name: string;
  @IsEnum(SubscriptionTarget) target: SubscriptionTarget;
  @IsInt() @Min(0) monthlyPriceCdf: number;
  @IsOptional() @Min(0) feeReductionPercent?: number;
  @IsOptional() @IsBoolean() priorityMatching?: boolean;
  @IsOptional() @IsString() description?: string;
}

class UpdatePlanDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsInt() @Min(0) monthlyPriceCdf?: number;
  @IsOptional() @Min(0) feeReductionPercent?: number;
  @IsOptional() @IsBoolean() priorityMatching?: boolean;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class AdminAdjustDto {
  @Type(() => Number) @IsNumber() amountCdf: number;
  @IsEnum(['CREDIT', 'DEBIT']) type: 'CREDIT' | 'DEBIT';
  @IsString() description: string;
}

class InternalWithdrawDto {
  /** SerdiPay Public API floor — see SERDIPAY_MIN_AMOUNT_CDF (1000). */
  @Type(() => Number) @IsInt() @Min(SERDIPAY_MIN_AMOUNT_CDF) amountCdf: number;
  @IsString() provider: string;
  @IsString() phone: string;
  /**
   * true = asked by the user through another service (driver app): the same rules as
   * /wallet/withdraw — code sent to the account phone, or payout to the account's own number.
   * false/absent = ops (admin) payout, no code.
   */
  @IsOptional() @IsBoolean() userInitiated?: boolean;
  @IsOptional() @IsString() otp?: string;
  @IsOptional() @IsString() accountPhone?: string;
}

class RentalDepositDto {
  @IsString() customerUserId: string;
  @IsString() ownerUserId: string;
  @Type(() => Number) @IsInt() @Min(0) depositCdf: number;
  @Type(() => Number) @IsInt() @Min(0) retainedCdf: number;
}

class InternalTopUpDto {
  @Type(() => Number) @IsInt() @Min(SERDIPAY_MIN_AMOUNT_CDF) amountCdf: number;
  @IsString() provider: string;
  @IsOptional() @IsString() phone?: string;
}

class UsdTestDto {
  @Type(() => Number) @IsInt() @Min(1) amountUsd: number;
  @IsString() provider: string;
  @IsString() phone: string;
  @IsOptional() @IsEnum(['COLLECT', 'PAYOUT']) direction?: 'COLLECT' | 'PAYOUT';
}

class UsdWithdrawDto {
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) amountUsd: number;
  @IsString() provider: string;
  @IsString() phone: string;
}

class ReconcileMobileMoneyDto {
  @IsString() providerRef: string;
  @IsEnum(['COMPLETED', 'FAILED']) outcome: 'COMPLETED' | 'FAILED';
  @IsOptional() @IsString() message?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) altRefs?: string[];
  @IsOptional() @Type(() => Number) confirmedAmountCdf?: number;
}

@ApiTags('internal')
@Controller('internal')
@UseGuards(InternalApiGuard)
export class InternalController {
  constructor(
    private wallet: WalletService,
    private testVoidService: TestVoidService,
    private subscriptions: SubscriptionsService,
    private corporate: CorporateService,
    private driverPayouts: DriverPayoutService,
    private payments: PaymentsService,
    private debtLedger: DriverDebtLedgerService,
    private cashVirtual: CashVirtualEarningsService,
    private rentalPayouts: RentalPayoutService,
    private moneyControl: MoneyControlService,
    private usdTest: SerdiPayUsdTestService,
    private hubAdmin: HubAdminProxyService,
    private prisma: PrismaService,
  ) {}

  @Get('money-control/latest')
  async moneyControlLatest() {
    // An empty body would break JSON parsing in the admin proxy.
    return (await this.moneyControl.latest()) ?? { none: true };
  }

  @Get('money-control/history')
  moneyControlHistory() {
    return this.moneyControl.history();
  }

  @Post('money-control/run')
  moneyControlRun() {
    return this.moneyControl.run();
  }

  @Post('rentals/:bookingId/deposit')
  settleRentalDeposit(@Param('bookingId') bookingId: string, @Body() dto: RentalDepositDto) {
    return this.rentalPayouts.settleDeposit(bookingId, dto);
  }

  @Get('earnings/driver/:userId/cash-virtual')
  driverCashVirtual(@Param('userId') userId: string) {
    return this.cashVirtual.getDriverCashVirtual(userId);
  }

  @Get('earnings/partner/:userId/cash-virtual')
  partnerCashVirtual(@Param('userId') userId: string) {
    return this.cashVirtual.getPartnerCashVirtual(userId);
  }

  @Get('earnings/platform/cash-virtual')
  platformCashVirtual() {
    return this.cashVirtual.getPlatformCashVirtual();
  }

  @Post('wallets')
  create(@Body() dto: CreateWalletDto) {
    return this.wallet.createWallet(dto.userId);
  }

  /** Account deletion from the Compte AfriSoft (auth-service): what still ties this user to SENGA? */
  @Get('users/:userId/money-left')
  moneyLeft(@Param('userId') userId: string) {
    return this.wallet.moneyLeft(userId);
  }

  @Delete('users/:userId/data')
  purgeUserData(@Param('userId') userId: string) {
    return this.wallet.purgeUserData(userId);
  }

  @Get('wallets/overview')
  overview() {
    return this.wallet.overview();
  }

  @Get('wallets/:userId')
  getWallet(@Param('userId') userId: string) {
    return this.wallet.getWallet(userId);
  }

  @Get('transactions')
  listTransactions(
    @Query('skip') skip?: string,
    @Query('take') take?: string,
    @Query('userId') userId?: string,
    @Query('kind') kind?: string,
  ) {
    return this.wallet.listTransactionsAdmin(Number(skip ?? 0), Number(take ?? 50), userId, kind);
  }

  /** Super admin : recharges du portefeuille de tous les utilisateurs, filtres et totaux. */
  @Get('wallet-topups')
  walletTopUps(@Query() q: Record<string, string | undefined>) {
    const num = (v?: string) => (v != null && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
    return listWalletTopUps(this.prisma, {
      from: q.from,
      to: q.to,
      status: q.status,
      operator: q.operator,
      userIds: q.userIds != null ? q.userIds.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      minCdf: num(q.minCdf),
      maxCdf: num(q.maxCdf),
      skip: num(q.skip),
      take: num(q.take),
    });
  }

  /** Revenu SENGA hors commission de course (ex. frais du courant prépayé), idempotent par référence. */
  @Post('platform/fee')
  async platformFee(@Body() body: { amountCdf?: number; description?: string; reference?: string }) {
    const amount = Math.round(Number(body?.amountCdf ?? 0));
    const reference = String(body?.reference ?? '').trim();
    if (!(amount > 0) || !reference.startsWith('PLATFORM_FEE:')) {
      throw new BadRequestException('Montant positif et référence PLATFORM_FEE:… requis.');
    }
    const tx = await this.wallet.creditPlatformFee(amount, String(body?.description ?? 'Frais SENGA'), reference);
    return { credited: Boolean(tx), amountCdf: amount };
  }

  @Post('wallets/:userId/platform-bonus')
  platformBonus(
    @Param('userId') userId: string,
    @Body() body: { amountCdf?: number; description?: string; reference?: string },
  ) {
    return this.wallet.grantPlatformBonus(
      userId,
      Number(body?.amountCdf ?? 0),
      String(body?.description ?? 'Bonus SENGA'),
      String(body?.reference ?? ''),
    );
  }

  @Post('wallets/:userId/write-off-deleted')
  writeOffDeleted(@Param('userId') userId: string, @Body() body: { reason?: string }) {
    return this.wallet.writeOffDeletedUser(userId, String(body?.reason ?? ''));
  }

  @Post('wallets/:userId/adjust')
  adjust(@Param('userId') userId: string, @Body() dto: AdminAdjustDto) {
    return this.wallet.adminAdjust(userId, dto.amountCdf, dto.type, dto.description);
  }

  @Post('wallets/:userId/top-up')
  topUp(@Param('userId') userId: string, @Body() dto: InternalTopUpDto) {
    return this.wallet.topUp(userId, dto.amountCdf, dto.provider, dto.phone);
  }

  @Get('wallets/:userId/top-up/status')
  topUpStatus(@Param('userId') userId: string, @Query('providerRef') providerRef?: string) {
    return this.wallet.getTopUpStatus(userId, providerRef?.trim() ?? '');
  }

  /** Super admin test: one real 1–5 $ collection through the hub (no wallet movement). */
  @Post('serdipay/usd-test')
  startUsdTest(@Body() dto: UsdTestDto) {
    return this.usdTest.start(dto);
  }

  /** Super admin: real withdrawal from the merchant USD balance (no wallet movement). */
  @Post('serdipay/usd-withdraw')
  usdWithdraw(@Body() dto: UsdWithdrawDto) {
    return this.usdTest.withdrawTreasury(dto);
  }

  /** Payment hub back office: every connected app's payments (read-only). */
  @Get('hub-admin/summary')
  hubAdminSummary(@Query() q: Record<string, string>) {
    return this.hubAdmin.fetch('summary', q);
  }

  @Get('hub-admin/payments')
  hubAdminPayments(@Query() q: Record<string, string>) {
    return this.hubAdmin.fetch('payments', q);
  }

  @Get('serdipay/usd-test/status')
  usdTestStatus(@Query('reference') reference?: string) {
    return this.usdTest.status(reference ?? '');
  }

  @Post('wallets/platform/reverse-virtual-float')
  reverseVirtualTreasuryFloat() {
    return this.wallet.reverseVirtualTreasuryFloat();
  }

  @Post('wallets/platform/clawback-open-cash-fees')
  clawbackOpenCashFeeAccruals() {
    return this.wallet.clawbackOpenCashFeeAccruals();
  }

  @Post('wallets/:userId/withdraw/otp')
  withdrawOtp(@Param('userId') userId: string, @Body() dto: InternalWithdrawDto) {
    return this.wallet.requestWithdrawOtp(userId, dto.amountCdf, dto.provider, dto.phone, dto.accountPhone);
  }

  @Post('wallets/:userId/withdraw')
  withdraw(@Param('userId') userId: string, @Body() dto: InternalWithdrawDto) {
    if (dto.userInitiated) {
      return this.wallet.withdrawToMobileMoney(userId, dto.amountCdf, dto.provider, dto.phone, {
        otp: dto.otp,
        accountPhone: dto.accountPhone ?? null,
        ownNumberWithoutOtp: true,
      });
    }
    return this.wallet.withdrawToMobileMoney(userId, dto.amountCdf, dto.provider, dto.phone, {
      skipOtp: true,
    });
  }

  /**
   * Idempotent ops replay: hub finalize (VPS) and/or wallet/ride/service credit (SENGA).
   * Duplicate COMPLETED → alreadyFinal, no second credit.
   */
  @Post('payments/reconcile-mobile-money')
  reconcileMobileMoney(@Body() dto: ReconcileMobileMoneyDto) {
    return this.payments.completeMobileMoneyFromWebhook(
      dto.providerRef,
      dto.outcome,
      dto.message,
      Array.isArray(dto.altRefs) ? dto.altRefs.filter((r) => typeof r === 'string') : [],
      dto.confirmedAmountCdf,
      // Replay of a USD service payment: the amount given is in dollars.
      dto.confirmedAmountCdf,
    );
  }

  @Post('wallets/:userId/reconcile-topup')
  reconcileTopUp(@Param('userId') userId: string, @Body() body: { providerRef?: string }) {
    return this.wallet.reconcileTopUpFromHub(userId, body.providerRef?.trim() ?? '');
  }

  @Post('wallets/:userId/hold')
  hold(
    @Param('userId') userId: string,
    @Body() body: { amountCdf: number; referenceType: string; referenceId: string; description?: string },
  ) {
    return this.wallet.holdFunds(userId, body.amountCdf, body.referenceType, body.referenceId, body.description);
  }

  @Post('test-void')
  testVoid(@Body() body: { items: { referenceType: string; referenceId: string; extraIds?: string[] }[]; apply?: boolean }) {
    const items = Array.isArray(body?.items) ? body.items.slice(0, 2000) : [];
    return body?.apply === true ? this.testVoidService.apply(items) : this.testVoidService.preview(items);
  }

  @Post('cancel-fees/collect')
  collectCancelFee(
    @Body() body: { passengerId: string; driverId?: string | null; amountCdf: number; rideId: string },
  ) {
    return this.wallet.collectCancelFee(body);
  }

  @Post('insurance/collect')
  collectInsurance(@Body() body: { passengerId: string; rideId: string; amountCdf: number; partnerName?: string }) {
    return this.wallet.collectInsurance(body);
  }

  @Post('wallets/:userId/debit')
  debit(
    @Param('userId') userId: string,
    @Body() body: { amountCdf: number; description: string; reference?: string },
  ) {
    return this.wallet.internalDebit(userId, body.amountCdf, body.description, body.reference);
  }

  @Post('wallets/holds/:referenceType/:referenceId/release')
  releaseHold(@Param('referenceType') referenceType: string, @Param('referenceId') referenceId: string) {
    return this.wallet.releaseHold(referenceType, referenceId);
  }

  @Post('wallets/holds/:referenceType/:referenceId/capture')
  captureHold(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body() body: { captureAmountCdf?: number },
  ) {
    return this.wallet.captureHold(referenceType, referenceId, body.captureAmountCdf);
  }

  @Post('driver-payouts/sync/:userId')
  syncDriverPayouts(@Param('userId') userId: string) {
    return this.driverPayouts.syncDriverPayouts(userId);
  }

  @Get('rides/:rideId/payment-status')
  getRidePaymentStatus(@Param('rideId') rideId: string) {
    return this.payments.getRidePaymentStatus(rideId);
  }

  @Get('rides/:rideId/payment-detail')
  getRidePaymentDetail(@Param('rideId') rideId: string) {
    return this.payments.getRidePaymentDetail(rideId);
  }

  @Get('services/:referenceType/:referenceId/payment-detail')
  getServicePaymentDetail(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.payments.getServicePaymentDetail(referenceType, referenceId);
  }

  @Post('rides/:rideId/auto-dispute-unpaid')
  autoDisputeUnpaidRide(@Param('rideId') rideId: string) {
    return this.payments.autoDisputeUnpaidRide(rideId);
  }

  @Post('rides/payment-status')
  getRidePaymentStatuses(@Body() body: { rideIds?: string[] }) {
    return this.payments.getRidePaymentStatuses(body.rideIds ?? []);
  }

  @Post('rides/:rideId/mark-paid')
  adminMarkRidePaid(
    @Param('rideId') rideId: string,
    @Body() body: { confirmedBy?: string },
  ) {
    return this.payments.adminMarkRidePaid(rideId, body?.confirmedBy);
  }

  @Post('services/:referenceType/:referenceId/mark-paid')
  adminMarkServicePaid(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body() body: { confirmedBy?: string },
  ) {
    return this.payments.adminMarkServicePaid(referenceType, referenceId, body?.confirmedBy);
  }

  @Post('services/:referenceType/:referenceId/refund-to-wallet')
  refundServiceToWallet(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body() body: { reason?: string },
  ) {
    return this.payments.refundServiceToWallet(referenceType, referenceId, body?.reason);
  }

    @Get('services/:referenceType/:referenceId/payment-status')
  getServicePaymentStatus(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.payments.getServicePaymentStatus(referenceType, referenceId);
  }

  @Post('services/payment-status')
  getServicePaymentStatuses(@Body() body: { referenceType?: string; referenceIds?: string[] }) {
    return this.payments.getServicePaymentStatuses(body.referenceType ?? 'DELIVERY', body.referenceIds ?? []);
  }

  @Post('services/RENTAL/:referenceId/cash/confirm-partner')
  confirmRentalCashByPartner(
    @Param('referenceId') referenceId: string,
    @Body() body: { ownerUserId: string },
  ) {
    return this.payments.confirmRentalCashByPartner(referenceId, body.ownerUserId);
  }

  @Get('corporate/accounts')
  corporateList() {
    return this.corporate.list();
  }

  @Post('corporate/accounts')
  corporateCreate(@Body() body: Record<string, unknown>) {
    return this.corporate.create(body as never);
  }

  @Patch('corporate/accounts/:id')
  corporateUpdate(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.corporate.update(id, body as never);
  }

  @Get('corporate/accounts/:id/members')
  corporateMembers(@Param('id') id: string) {
    return this.corporate.members(id);
  }

  @Post('corporate/accounts/:id/members')
  corporateAddMember(@Param('id') id: string, @Body() body: { userId?: string; label?: string }) {
    return this.corporate.addMember(id, String(body?.userId ?? ''), body?.label);
  }

  @Post('corporate/members/:memberId/remove')
  corporateRemoveMember(@Param('memberId') memberId: string) {
    return this.corporate.removeMember(memberId);
  }

  @Post('corporate/accounts/:id/settle')
  corporateSettle(@Param('id') id: string, @Body() body: { amountCdf?: number; note?: string }) {
    return this.corporate.settle(id, Number(body?.amountCdf ?? 0), body?.note);
  }

  @Get('corporate/accounts/:id/statement')
  corporateStatement(@Param('id') id: string) {
    return this.corporate.statement(id);
  }

  @Get('subscriptions/active/:userId')
  async activeSubscription(@Param('userId') userId: string, @Query('target') target?: string) {
    const t = target === 'DRIVER' || target === 'PASSENGER' ? (target as SubscriptionTarget) : undefined;
    const sub = await this.subscriptions.getActiveSubscription(userId, t);
    return {
      plan: sub
        ? {
            target: sub.plan.target,
            code: sub.plan.code,
            name: sub.plan.name,
            feeReductionPercent: sub.plan.feeReductionPercent,
            priorityMatching: sub.plan.priorityMatching,
          }
        : null,
    };
  }

  @Get('subscriptions/priority-drivers')
  async priorityDrivers() {
    return { userIds: await this.subscriptions.priorityDriverIds() };
  }

  @Get('subscription-plans')
  listPlans(@Query('activeOnly') activeOnly?: string) {
    return this.subscriptions.listPlans(activeOnly === 'true');
  }

  @Post('subscription-plans')
  createPlan(@Body() dto: CreatePlanDto) {
    return this.subscriptions.createPlan(dto);
  }

  @Patch('subscription-plans/:id')
  updatePlan(@Param('id') id: string, @Body() dto: UpdatePlanDto) {
    return this.subscriptions.updatePlan(id, dto);
  }

  @Get('subscriptions')
  listSubscribers(
    @Query('planId') planId?: string,
    @Query('status') status?: SubscriptionStatus,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    return this.subscriptions.listSubscribers({
      planId,
      status,
      skip: Number(skip ?? 0),
      take: Number(take ?? 50),
    });
  }

  @Get('drivers/:userId/cash-debts')
  getDriverCashDebts(@Param('userId') userId: string) {
    return this.debtLedger.getSummary(userId);
  }

  @Get('cash-debts')
  listCashDebts(@Query('driverUserId') driverUserId?: string) {
    return this.debtLedger.getAdminOverview(driverUserId);
  }

  @Post('cash-debts/:debtId/settle')
  settleCashDebt(@Param('debtId') debtId: string, @Body() body: { settlementRef?: string }) {
    return this.debtLedger.adminSettleDebt(debtId, body.settlementRef);
  }

  @Post('cash-debts/confirm-cash')
  confirmCashDebtByCode(@Body() body: { code: string; confirmedBy?: string }) {
    return this.debtLedger.confirmCashPaymentRequest(body.code, body.confirmedBy);
  }

  @Get('wallets/:userId/transactions')
  searchWalletTransactions(
    @Param('userId') userId: string,
    @Query('descriptionPrefix') descriptionPrefix?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    return this.wallet.searchPartnerTransactions(userId, {
      descriptionPrefix,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      q,
      skip: Number(skip ?? 0),
      take: Number(take ?? 50),
    });
  }

  @Get('debt-policy')
  getDebtPolicy() {
    return this.debtLedger.getPolicy();
  }

  @Patch('debt-policy')
  updateDebtPolicy(@Body() body: {
    maxOpenDebtCdf?: number;
    blockOffers?: boolean;
    isActive?: boolean;
    requirePositiveWalletBalance?: boolean;
  }) {
    return this.debtLedger.updatePolicy(body);
  }

  @Get('drivers/:userId/debt-status')
  getDriverDebtStatus(@Param('userId') userId: string) {
    return this.debtLedger.getDebtStatus(userId);
  }

  @Post('services/:referenceType/:referenceId/cash/cancel-pending')
  cancelPendingCash(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body() body: { reason?: string },
  ) {
    return this.payments.cancelPendingCashService(referenceType, referenceId, body?.reason);
  }

  @Post('rides/:rideId/cash/cancel-pending')
  cancelPendingCashRide(@Param('rideId') rideId: string, @Body() body: { reason?: string }) {
    return this.payments.cancelPendingCashRide(rideId, body?.reason);
  }

  @Post('services/:referenceType/:referenceId/escrow')
  settleEscrow(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body()
    body: {
      action: 'RELEASE' | 'REFUND' | 'PARTIAL' | 'FREEZE' | 'RECORD' | 'CREDIT_RESTAURANT';
      userId?: string;
      amountCdf?: number;
      method?: string;
      courierFeeCdf?: number;
      refundCdf?: number;
      reason?: string;
    },
  ) {
    return this.payments.settleEscrow(referenceType, referenceId, body);
  }
}
