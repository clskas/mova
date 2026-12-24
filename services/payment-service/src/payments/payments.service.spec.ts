import { HttpStatus } from '@nestjs/common';
import { PaymentMethod } from '@prisma/client';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { PaymentsService } from './payments.service';
import { WalletService } from '../wallet/wallet.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '@mova/shared';
import {
  AirtelMoneyProvider,
  MockPaymentProvider,
  MpesaProvider,
  OrangeMoneyProvider,
} from './payment-providers';
import { __clearPendingCashLookupCache } from './pending-cash-lookup-cache';

describe('PaymentsService', () => {
  const prisma = {
    payment: {
      create: jest.fn().mockResolvedValue({ id: 'pay-new', rideId: 'ride-1', userId: 'user-1', amountCdf: 8500, method: 'CASH', status: 'PENDING' }),
      upsert: jest.fn().mockResolvedValue({ id: 'pay-1', rideId: 'ride-1', status: 'COMPLETED' }),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'pay-1', rideId: 'ride-1', status: 'COMPLETED' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    servicePayment: {
      upsert: jest.fn().mockResolvedValue({ id: 'spay-1', referenceType: 'DELIVERY', referenceId: 'del-1', status: 'COMPLETED' }),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'spay-1', status: 'COMPLETED' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const wallet = {
    debit: jest.fn().mockResolvedValue({ balanceCdf: 0 }),
    consumeHoldOrDebit: jest.fn().mockResolvedValue({ consumed: true, via: 'DEBIT' }),
    holdFunds: jest.fn().mockResolvedValue({ holdId: 'h1', amountCdf: 12000, status: 'ACTIVE' }),
    captureHold: jest.fn().mockResolvedValue({ captured: true, amountCdf: 12000 }),
    releaseHold: jest.fn().mockResolvedValue({ released: true, amountCdf: 12000 }),
    credit: jest.fn().mockResolvedValue({ balanceCdf: 12000 }),
    creditPlatformFee: jest.fn().mockResolvedValue(null),
    recordPlatformPromoCost: jest.fn().mockResolvedValue(null),
    completePendingTopUp: jest.fn().mockResolvedValue({ found: false }),
    refundFailedPayout: jest.fn().mockResolvedValue({ found: false }),
  };
  const driverPayouts = {
    fetchRidePayout: jest.fn().mockResolvedValue(null),
    creditRidePayoutFromPayment: jest.fn().mockResolvedValue({ credited: false }),
    creditPayout: jest.fn().mockResolvedValue({ credited: false }),
    creditCashPromoTopUp: jest.fn().mockResolvedValue({ credited: false }),
  };
  const foodPayouts = {
    creditFromServicePayment: jest.fn().mockResolvedValue({ credited: false }),
    creditRestaurantSharesOnly: jest.fn().mockResolvedValue({ handled: true, restaurants: [{ credited: true }] }),
    creditFoodDeliverySettlement: jest.fn().mockResolvedValue({ handled: true, driver: { credited: true } }),
  };
  const rentalPayouts = {
    creditRentalSettlement: jest.fn().mockResolvedValue({ handled: false }),
  };
  const debtLedger = {
    recordCashDebt: jest.fn().mockResolvedValue(undefined),
    recordDebt: jest.fn().mockResolvedValue({ recorded: true }),
    settleAvailableFromWallet: jest.fn().mockResolvedValue({ settled: false, amountCdf: 0 }),
  };
  const redis = {
    publish: jest.fn().mockResolvedValue(undefined),
    client: {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    },
  };
  const config = { get: jest.fn((key: string) => (key === 'MOCK_PAYMENTS' ? 'true' : undefined)) } as unknown as ConfigService;

  const service = new PaymentsService(
    prisma as unknown as PrismaService,
    config,
    wallet as unknown as WalletService,
    driverPayouts as never,
    foodPayouts as never,
    rentalPayouts as never,
    debtLedger as never,
    redis as unknown as RedisService,
    new MockPaymentProvider(config),
    new OrangeMoneyProvider(config),
    new MpesaProvider(config),
    new AirtelMoneyProvider(config),
  );

  beforeEach(() => {
    __clearPendingCashLookupCache();
    jest.clearAllMocks();
    prisma.servicePayment.findUnique.mockResolvedValue(null);
    prisma.payment.findUnique.mockResolvedValue(null);
    driverPayouts.fetchRidePayout.mockResolvedValue(null);
    driverPayouts.creditPayout.mockResolvedValue({ credited: false });
    redis.client.get.mockResolvedValue(null);
    redis.client.set.mockResolvedValue('OK');
    redis.client.del.mockResolvedValue(1);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        passengerId: 'user-1',
        status: 'COMPLETED',
        internalStatus: 'COMPLETED',
        finalFareCdf: 8500,
      }),
    }) as jest.Mock;
  });

  it('refuse un 2e paiement concurrent (verrou Redis)', async () => {
    redis.client.set.mockResolvedValue(null);
    await expect(service.payRide('ride-1', 'user-1', PaymentMethod.WALLET)).rejects.toMatchObject({
      response: { message: expect.stringMatching(/déjà en cours/i) },
    });
    expect(wallet.debit).not.toHaveBeenCalled();
  });

  it('accepte WALLET sans numéro de téléphone (contrat mobile)', async () => {
    const result = await service.payRide('ride-1', 'user-1', PaymentMethod.WALLET, undefined, 1);
    expect(result.success).toBe(true);
    expect(wallet.debit).toHaveBeenCalledWith('user-1', 8500, expect.any(String), 'RIDE:ride-1');
  });

  it('ignore le amountCdf client et utilise finalFareCdf de la course', async () => {
    const result = await service.payRide('ride-1', 'user-1', PaymentMethod.WALLET, undefined, 100);
    expect(result.success).toBe(true);
    expect(wallet.debit).toHaveBeenCalledWith('user-1', 8500, expect.any(String), 'RIDE:ride-1');
    expect(wallet.debit).not.toHaveBeenCalledWith('user-1', 100, expect.any(String), expect.any(String));
  });

  it('accepte CASH sans numéro de téléphone', async () => {
    const result = await service.payRide('ride-1', 'user-1', PaymentMethod.CASH, undefined, 8500);
    expect(result.success).toBe(true);
  });

  it('utilise internalStatus pour valider une course terminée', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        passengerId: 'user-1',
        status: 'COMPLETED',
        internalStatus: 'COMPLETED',
        estimatedFareCdf: 5000,
      }),
    });
    await expect(service.payRide('ride-1', 'user-1', PaymentMethod.CASH)).resolves.toMatchObject({ success: true });
  });

  it('rejette le paiement si la course n\'est pas terminée', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        passengerId: 'user-1',
        status: 'IN_PROGRESS',
        internalStatus: 'IN_PROGRESS',
        estimatedFareCdf: 5000,
      }),
    });
    await expect(service.payRide('ride-1', 'user-1', PaymentMethod.CASH)).rejects.toMatchObject({
      code: MovaErrorCode.RIDE_INVALID_STATUS,
    });
  });

  it('exige un numéro pour Mobile Money', async () => {
    await expect(service.payRide('ride-1', 'user-1', PaymentMethod.ORANGE_MONEY, undefined, 8500)).rejects.toBeInstanceOf(
      MovaHttpException,
    );
  });

  it('paie une livraison terminée via portefeuille', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        userId: 'user-1',
        amountCdf: 12000,
        paymentReady: true,
        referenceType: 'DELIVERY',
        referenceId: 'del-1',
      }),
    });
    const result = await service.payService('DELIVERY', 'del-1', 'user-1', PaymentMethod.WALLET, undefined, 1);
    expect(result.success).toBe(true);
    expect(wallet.consumeHoldOrDebit).toHaveBeenCalledWith(
      'user-1',
      12000,
      'DELIVERY',
      'del-1',
      expect.any(String),
    );
    expect(prisma.servicePayment.upsert).toHaveBeenCalled();
  });

  it('confirme le cash course sans PIN (Cash reçu chauffeur)', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        passengerId: 'user-1',
        driverId: 'driver-1',
        status: 'COMPLETED',
        internalStatus: 'COMPLETED',
        finalFareCdf: 8500,
      }),
    });
    prisma.payment.findUnique.mockResolvedValueOnce({
      id: 'pay-cash',
      rideId: 'ride-1',
      userId: 'user-1',
      amountCdf: 8500,
      method: PaymentMethod.CASH,
      status: 'PENDING',
    });
    prisma.payment.update.mockResolvedValueOnce({
      id: 'pay-cash',
      rideId: 'ride-1',
      status: 'COMPLETED',
      method: PaymentMethod.CASH,
    });

    const result = await service.confirmCashRide('ride-1', 'driver-1');
    expect(result.success).toBe(true);
    expect(prisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { rideId: 'ride-1' },
        data: expect.objectContaining({ status: 'COMPLETED' }),
      }),
    );
  });

  it('audit: « Cash reçu » works when the passenger never chose a payment', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ passengerId: 'user-1', driverId: 'driver-1', status: 'COMPLETED', internalStatus: 'COMPLETED', finalFareCdf: 8500 }),
    });
    prisma.payment.findUnique.mockResolvedValueOnce(null);
    prisma.payment.update.mockResolvedValueOnce({ id: 'pay-new', rideId: 'ride-1', status: 'COMPLETED', method: PaymentMethod.CASH });
    const result = await service.confirmCashRide('ride-1', 'driver-1');
    expect(result.success).toBe(true);
    expect(prisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ rideId: 'ride-1', method: 'CASH', amountCdf: 8500, userId: 'user-1' }) }),
    );
  });

  it('audit: a ride already paid by wallet is never turned into cash', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ passengerId: 'user-1', driverId: 'driver-1', status: 'COMPLETED', internalStatus: 'COMPLETED', finalFareCdf: 8500 }),
    });
    prisma.payment.findUnique.mockResolvedValueOnce({ id: 'p', rideId: 'ride-1', userId: 'user-1', amountCdf: 8500, method: 'WALLET', status: 'COMPLETED' });
    await expect(service.confirmCashRide('ride-1', 'driver-1')).rejects.toThrow('déjà payée');
  });

  it('Pool : confirmCashRide confirme le booking RIDE_SHARE (compat app)', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: 'pool-ride',
          isShared: true,
          driverId: 'driver-1',
          status: 'COMPLETED',
          passengers: [{ id: 'booking-1', status: 'DROPPED_OFF', fareCdf: 4000 }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          referenceType: 'RIDE_SHARE',
          referenceId: 'booking-1',
          userId: 'pass-1',
          amountCdf: 4000,
          paymentReady: true,
          status: 'DROPPED_OFF',
          driverId: 'driver-1',
          parentRideId: 'pool-ride',
        }),
      })
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ driverId: 'driver-1', driverNetCdf: 3200, grossCdf: 4000 }),
      });
    prisma.servicePayment.findUnique.mockResolvedValue({
      id: 'spay-pool',
      referenceType: 'RIDE_SHARE',
      referenceId: 'booking-1',
      userId: 'pass-1',
      amountCdf: 4000,
      method: PaymentMethod.CASH,
      status: 'PENDING',
    });
    prisma.servicePayment.update.mockResolvedValue({
      id: 'spay-pool',
      status: 'COMPLETED',
      method: PaymentMethod.CASH,
      amountCdf: 4000,
      userId: 'pass-1',
      referenceType: 'RIDE_SHARE',
      referenceId: 'booking-1',
    });

    const result = await service.confirmCashRide('pool-ride', 'driver-1');
    expect(result.success).toBe(true);
    expect(result).toMatchObject({ confirmedCount: 1 });
    expect(prisma.servicePayment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPLETED' }),
      }),
    );
    expect(redis.publish).toHaveBeenCalled();
  });

  it('cash + promo plateforme : dette commission = payé − net (SENGA absorbe)', async () => {
    // Passager paie 9000 (promo −1000) ; net chauffeur 8000 sur tarif plein 10000 → dette 1000 (pas 2000).
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        passengerId: 'user-1',
        driverId: 'driver-1',
        status: 'COMPLETED',
        internalStatus: 'COMPLETED',
        finalFareCdf: 9000,
      }),
    });
    prisma.payment.findUnique
      .mockResolvedValueOnce({
        id: 'pay-cash-promo',
        rideId: 'ride-promo',
        userId: 'user-1',
        amountCdf: 9000,
        method: PaymentMethod.CASH,
        status: 'PENDING',
      })
      .mockResolvedValueOnce({
        id: 'pay-cash-promo',
        rideId: 'ride-promo',
        userId: 'user-1',
        amountCdf: 9000,
        method: PaymentMethod.CASH,
        status: 'COMPLETED',
      });
    prisma.payment.update.mockResolvedValueOnce({
      id: 'pay-cash-promo',
      rideId: 'ride-promo',
      status: 'COMPLETED',
      method: PaymentMethod.CASH,
      amountCdf: 9000,
    });
    driverPayouts.fetchRidePayout.mockResolvedValueOnce({
      driverId: 'driver-1',
      driverNetCdf: 8000,
      grossCdf: 10000,
    });
    driverPayouts.creditPayout.mockResolvedValueOnce({ credited: true });

    const result = await service.confirmCashRide('ride-promo', 'driver-1');
    expect(result.success).toBe(true);
    expect(debtLedger.recordDebt).toHaveBeenCalledWith(
      expect.objectContaining({
        driverUserId: 'driver-1',
        referenceType: 'RIDE',
        referenceId: 'ride-promo',
        amountCdf: 1000,
      }),
    );
    expect(driverPayouts.creditPayout).not.toHaveBeenCalled();
    expect(driverPayouts.creditCashPromoTopUp).not.toHaveBeenCalled();
    expect(wallet.creditPlatformFee).not.toHaveBeenCalled();
  });

  it('cash + grosse promo : top-up wallet si net > cash reçu', async () => {
    // Payé 5000, net 8000 → pas de dette, crédit wallet 3000 (SENGA finance le manque).
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        passengerId: 'user-1',
        driverId: 'driver-1',
        status: 'COMPLETED',
        internalStatus: 'COMPLETED',
        finalFareCdf: 5000,
      }),
    });
    prisma.payment.findUnique
      .mockResolvedValueOnce({
        id: 'pay-cash-big',
        rideId: 'ride-big',
        userId: 'user-1',
        amountCdf: 5000,
        method: PaymentMethod.CASH,
        status: 'PENDING',
      })
      .mockResolvedValueOnce({
        id: 'pay-cash-big',
        rideId: 'ride-big',
        amountCdf: 5000,
        method: PaymentMethod.CASH,
        status: 'COMPLETED',
      });
    prisma.payment.update.mockResolvedValueOnce({
      id: 'pay-cash-big',
      status: 'COMPLETED',
      method: PaymentMethod.CASH,
    });
    driverPayouts.fetchRidePayout.mockResolvedValueOnce({
      driverId: 'driver-1',
      driverNetCdf: 8000,
      grossCdf: 10000,
    });
    driverPayouts.creditCashPromoTopUp.mockResolvedValueOnce({ credited: true, amountCdf: 3000 });

    await service.confirmCashRide('ride-big', 'driver-1');
    expect(debtLedger.recordDebt).not.toHaveBeenCalled();
    expect(driverPayouts.creditPayout).not.toHaveBeenCalled();
    expect(driverPayouts.creditCashPromoTopUp).toHaveBeenCalledWith(
      'driver-1',
      expect.objectContaining({ referenceType: 'RIDE', referenceId: 'ride-big', amountCdf: 3000 }),
    );
    expect(debtLedger.settleAvailableFromWallet).toHaveBeenCalledWith('driver-1');
    // the 3 000 paid by SENGA leaves its treasury
    expect(wallet.recordPlatformPromoCost).toHaveBeenCalledWith(
      3000,
      expect.any(String),
      'PROMO_COST:RIDE:ride-big',
    );
  });

  it('rejette le paiement service si non terminé', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        userId: 'user-1',
        amountCdf: 12000,
        paymentReady: false,
        referenceType: 'DELIVERY',
        referenceId: 'del-1',
      }),
    });
    await expect(service.payService('DELIVERY', 'del-1', 'user-1', PaymentMethod.CASH)).rejects.toMatchObject({
      code: MovaErrorCode.VALIDATION_ERROR,
    });
  });

  it('webhook course : refuse si montant SerdiPay ≠ tarif (sous-paiement)', async () => {
    prisma.payment.findFirst.mockResolvedValueOnce({
      id: 'pay-mm',
      rideId: 'ride-1',
      userId: 'user-1',
      amountCdf: 8500,
      method: PaymentMethod.ORANGE_MONEY,
      status: 'PENDING',
      providerRef: 'sp_ride1',
    });
    const result = await service.completeMobileMoneyFromWebhook('sp_ride1', 'COMPLETED', undefined, [], 5000);
    expect(result).toMatchObject({ success: true, kind: 'RIDE', status: 'FAILED', rideId: 'ride-1' });
    expect(prisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          failureReason: expect.stringContaining('insuffisant'),
        }),
      }),
    );
    expect(driverPayouts.creditRidePayoutFromPayment).not.toHaveBeenCalled();
  });

  it('webhook course : refuse si montant SerdiPay ≠ tarif (surpaiement, fail-closed)', async () => {
    prisma.payment.findFirst.mockResolvedValueOnce({
      id: 'pay-mm',
      rideId: 'ride-1',
      userId: 'user-1',
      amountCdf: 8500,
      method: PaymentMethod.MPESA,
      status: 'PENDING',
      providerRef: 'sp_ride2',
    });
    const result = await service.completeMobileMoneyFromWebhook('sp_ride2', 'COMPLETED', undefined, [], 9000);
    expect(result).toMatchObject({ success: true, kind: 'RIDE', status: 'FAILED' });
    expect(prisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          failureReason: expect.stringContaining('supérieur'),
        }),
      }),
    );
    expect(redis.publish).not.toHaveBeenCalled();
  });

  it('webhook SUCCESS : crédite une recharge PENDING', async () => {
    wallet.completePendingTopUp.mockResolvedValueOnce({
      found: true,
      status: 'COMPLETED',
      balanceCdf: 2300,
    });
    const result = await service.completeMobileMoneyFromWebhook(
      'pay_8137b15301ec2980b07a3388',
      'COMPLETED',
      undefined,
      ['senga_topup_f9151069-8c12-433d-8c80-3fb02c7e7cb2'],
      2300,
    );
    expect(result).toMatchObject({ success: true, kind: 'TOPUP', status: 'COMPLETED', balanceCdf: 2300 });
    expect(wallet.completePendingTopUp).toHaveBeenCalledWith(
      expect.any(String),
      'COMPLETED',
      undefined,
      expect.any(Array),
      2300,
      undefined,
    );
  });

  it('webhook SUCCESS rejoué : pas de second crédit', async () => {
    wallet.completePendingTopUp.mockResolvedValueOnce({
      found: true,
      alreadyFinal: true,
      status: 'COMPLETED',
      balanceCdf: 2300,
    });
    const result = await service.completeMobileMoneyFromWebhook('pay_8137b15301ec2980b07a3388', 'COMPLETED');
    expect(result).toMatchObject({ success: true, kind: 'TOPUP', alreadyFinal: true, status: 'COMPLETED' });
  });

  it('webhook course : valide si montant confirmé = tarif', async () => {
    prisma.payment.findFirst.mockResolvedValueOnce({
      id: 'pay-mm',
      rideId: 'ride-1',
      userId: 'user-1',
      amountCdf: 8500,
      method: PaymentMethod.AIRTEL_MONEY,
      status: 'PENDING',
      providerRef: 'sp_ride3',
    });
    const result = await service.completeMobileMoneyFromWebhook('sp_ride3', 'COMPLETED', undefined, [], 8500);
    expect(result).toMatchObject({ success: true, kind: 'RIDE', status: 'COMPLETED', rideId: 'ride-1' });
    expect(prisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPLETED', failureReason: null }),
      }),
    );
  });

  describe('succès Mobile Money tardif (annulé dans l’app, PIN saisi quand même)', () => {
    const failedRide = {
      id: 'pay-mm',
      rideId: 'ride-1',
      userId: 'user-1',
      amountCdf: 8500,
      method: PaymentMethod.MPESA,
      status: 'FAILED',
      providerRef: 'sp_late',
      failureReason: 'Paiement Mobile Money annulé par le passager (PIN refusé ou attente stoppée).',
    };
    const failedDelivery = {
      id: 'spay-mm',
      referenceType: 'DELIVERY',
      referenceId: 'del-1',
      userId: 'user-1',
      amountCdf: 6000,
      method: PaymentMethod.ORANGE_MONEY,
      status: 'FAILED',
      providerRef: 'sp_late_del',
      failureReason: 'Paiement Mobile Money annulé par le passager (PIN refusé ou attente stoppée).',
    };

    it('course : passe à payé et verse le chauffeur', async () => {
      prisma.payment.findFirst.mockResolvedValueOnce(failedRide);
      const result = await service.completeMobileMoneyFromWebhook('sp_late', 'COMPLETED', undefined, [], 8500);
      expect(result).toMatchObject({ success: true, kind: 'RIDE', status: 'COMPLETED', lateSuccess: true });
      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-mm', status: 'FAILED', providerRef: 'sp_late' },
        data: { status: 'COMPLETED', failureReason: null },
      });
      expect(redis.publish).toHaveBeenCalled();
      expect(driverPayouts.fetchRidePayout).toHaveBeenCalledWith('ride-1');
    });

    it('course : rien si une nouvelle tentative a déjà pris la main', async () => {
      prisma.payment.findFirst.mockResolvedValueOnce(failedRide);
      prisma.payment.updateMany.mockResolvedValueOnce({ count: 0 });
      const result = await service.completeMobileMoneyFromWebhook('sp_late', 'COMPLETED', undefined, [], 8500);
      expect(result).toMatchObject({ alreadyFinal: true, status: 'FAILED' });
      expect(redis.publish).not.toHaveBeenCalled();
      expect(driverPayouts.fetchRidePayout).not.toHaveBeenCalled();
    });

    it('course : montant faux → reste échoué', async () => {
      prisma.payment.findFirst.mockResolvedValueOnce(failedRide);
      const result = await service.completeMobileMoneyFromWebhook('sp_late', 'COMPLETED', undefined, [], 5000);
      expect(result).toMatchObject({ alreadyFinal: true, status: 'FAILED' });
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('course : refus pour montant faux jamais repêché', async () => {
      prisma.payment.findFirst.mockResolvedValueOnce({
        ...failedRide,
        failureReason: 'Montant Mobile Money insuffisant (5000 CDF) — tarif course 8500 CDF. Paiement non validé.',
      });
      const result = await service.completeMobileMoneyFromWebhook('sp_late', 'COMPLETED');
      expect(result).toMatchObject({ alreadyFinal: true, status: 'FAILED' });
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('course : un échec répété ne change rien', async () => {
      prisma.payment.findFirst.mockResolvedValueOnce(failedRide);
      const result = await service.completeMobileMoneyFromWebhook('sp_late', 'FAILED');
      expect(result).toMatchObject({ alreadyFinal: true, status: 'FAILED' });
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('livraison toujours active : passe à payé et verse le livreur', async () => {
      prisma.servicePayment.findFirst.mockResolvedValueOnce(failedDelivery);
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ userId: 'user-1', amountCdf: 6000, status: 'IN_TRANSIT', referenceType: 'DELIVERY', referenceId: 'del-1' }),
      });
      const result = await service.completeMobileMoneyFromWebhook('sp_late_del', 'COMPLETED', undefined, [], 6000);
      expect(result).toMatchObject({ success: true, kind: 'SERVICE', status: 'COMPLETED', lateSuccess: true });
      expect(prisma.servicePayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'spay-mm', status: 'FAILED', providerRef: 'sp_late_del' },
        data: { status: 'COMPLETED', failureReason: null },
      });
      expect(wallet.credit).not.toHaveBeenCalled();
    });

    it('livraison annulée : rembourse le client sur son portefeuille, pas le livreur', async () => {
      prisma.servicePayment.findFirst.mockResolvedValueOnce(failedDelivery);
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ userId: 'user-1', amountCdf: 6000, status: 'CANCELLED', referenceType: 'DELIVERY', referenceId: 'del-1' }),
      });
      const result = await service.completeMobileMoneyFromWebhook('sp_late_del', 'COMPLETED', undefined, [], 6000);
      expect(result).toMatchObject({ success: true, kind: 'SERVICE', status: 'REFUNDED', lateSuccess: true });
      expect(prisma.servicePayment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'REFUNDED' }) }),
      );
      expect(wallet.credit).toHaveBeenCalledWith(
        'user-1',
        6000,
        expect.any(String),
        'MM_LATE_REFUND:DELIVERY:del-1',
      );
      expect(redis.publish).not.toHaveBeenCalled();
      expect(driverPayouts.creditPayout).not.toHaveBeenCalled();
    });
  });

  it('séquestre wallet : débit immédiat sans verser le livreur', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        userId: 'user-1',
        amountCdf: 12000,
        paymentReady: true,
        escrowCollect: true,
        guaranteed: true,
        referenceType: 'DELIVERY',
        referenceId: 'del-1',
      }),
    });
    const result = await service.payService('DELIVERY', 'del-1', 'user-1', PaymentMethod.WALLET);
    expect(result.success).toBe(true);
    expect((result as { escrowHeld?: boolean }).escrowHeld).toBe(true);
    expect(wallet.consumeHoldOrDebit).toHaveBeenCalledWith(
      'user-1',
      12000,
      'DELIVERY',
      'del-1',
      expect.any(String),
    );
    expect(wallet.credit).not.toHaveBeenCalled();
  });

  it('refuse CASH si bascule hors séquestre impossible', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          userId: 'user-1',
          amountCdf: 12000,
          paymentReady: true,
          escrowCollect: true,
          guaranteed: true,
          referenceType: 'DELIVERY',
          referenceId: 'del-1',
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ message: 'déjà encaissé' }),
      });
    await expect(service.payService('DELIVERY', 'del-1', 'user-1', PaymentMethod.CASH)).rejects.toMatchObject({
      code: MovaErrorCode.PAYMENT_INVALID_METHOD,
    });
  });

  it('accepte CASH après bascule hors séquestre', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          userId: 'user-1',
          amountCdf: 12000,
          paymentReady: true,
          escrowCollect: true,
          guaranteed: true,
          referenceType: 'DELIVERY',
          referenceId: 'del-1',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, guaranteed: false }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          userId: 'user-1',
          amountCdf: 12000,
          paymentReady: true,
          escrowCollect: false,
          guaranteed: false,
          cashPin: '445566',
          referenceType: 'DELIVERY',
          referenceId: 'del-1',
        }),
      });
    const result = await service.payService('DELIVERY', 'del-1', 'user-1', PaymentMethod.CASH);
    expect(result).toMatchObject({ success: true, pendingCash: true });
  });

  it('CREDIT_RESTAURANT à l\'enlèvement : resto payé, livreur pas encore', async () => {
    prisma.servicePayment.findUnique.mockResolvedValueOnce({
      id: 'sp-1',
      status: 'COMPLETED',
      fundsFrozen: false,
      escrowHeld: true,
      payoutReleased: false,
    });
    const result = await service.settleEscrow('DELIVERY', 'del-1', { action: 'CREDIT_RESTAURANT' });
    expect(result).toMatchObject({ success: true, action: 'CREDIT_RESTAURANT' });
    expect(foodPayouts.creditRestaurantSharesOnly).toHaveBeenCalledWith('del-1');
    expect(foodPayouts.creditFoodDeliverySettlement).not.toHaveBeenCalled();
    expect(driverPayouts.creditRidePayoutFromPayment).not.toHaveBeenCalled();
  });

  it('cancelPendingCashService marks leftover CASH PENDING as FAILED', async () => {
    prisma.servicePayment.findUnique.mockResolvedValueOnce({
      id: 'sp-cash',
      method: PaymentMethod.CASH,
      status: 'PENDING',
      referenceType: 'DELIVERY',
      referenceId: 'del-cancel',
    });
    prisma.servicePayment.update.mockResolvedValueOnce({
      id: 'sp-cash',
      status: 'FAILED',
    });
    const result = await service.cancelPendingCashService(
      'DELIVERY',
      'del-cancel',
      'Retour expéditeur',
    );
    expect(result).toMatchObject({ success: true, cancelled: true });
    expect(prisma.servicePayment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED' }),
      }),
    );
  });

  it('cancelPendingCashRide marks leftover ride CASH PENDING as FAILED', async () => {
    prisma.payment.findUnique.mockResolvedValueOnce({
      id: 'pay-cash',
      method: PaymentMethod.CASH,
      status: 'PENDING',
      rideId: 'ride-cancel',
    });
    prisma.payment.update.mockResolvedValueOnce({
      id: 'pay-cash',
      status: 'FAILED',
    });
    const result = await service.cancelPendingCashRide('ride-cancel', 'Course annulée');
    expect(result).toMatchObject({ success: true, cancelled: true });
    expect(prisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED' }),
      }),
    );
  });

  it('findDriverPendingCashRide skips CANCELLED deliveries with leftover CASH PENDING', async () => {
    prisma.payment.findMany.mockResolvedValueOnce([]);
    prisma.servicePayment.findMany.mockResolvedValueOnce([
      {
        method: PaymentMethod.CASH,
        status: 'PENDING',
        referenceType: 'DELIVERY',
        referenceId: 'del-cancelled',
        amountCdf: 25400,
      },
    ]);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        driverId: 'driver-1',
        status: 'CANCELLED',
        paymentReady: false,
        title: 'Livraison annulée',
        referenceType: 'DELIVERY',
        referenceId: 'del-cancelled',
        amountCdf: 25400,
      }),
    });
    const result = await service.findDriverPendingCashRide('driver-1');
    expect(result).toMatchObject({ pendingCash: false });
  });

  describe('paiement en dollars choisi par le client', () => {
    const currencyOn = { usdToCdfRate: 2800, payInUsd: { senga: true } };
    const mockBackend = (currency: unknown = currencyOn, ride: Record<string, unknown> = {}) => {
      global.fetch = jest.fn().mockImplementation(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => {
          const u = String(url);
          if (u.includes('client-apps-config')) return { currency };
          if (u.includes('/payment-info'))
            return { userId: 'user-1', amountCdf: 14000, paymentReady: true, referenceType: 'MOVING', referenceId: 'mov-1' };
          return { passengerId: 'user-1', status: 'COMPLETED', internalStatus: 'COMPLETED', finalFareCdf: 8500, ...ride };
        },
      })) as jest.Mock;
    };
    const payRideUsd = (method: PaymentMethod, amountUsd?: number) =>
      service.payRide('ride-1', 'user-1', method, '0812345678', undefined, { currency: 'USD', amountUsd });

    it('course : montant en centimes et taux gardés, tarif FC inchangé', async () => {
      mockBackend();
      await payRideUsd(PaymentMethod.MPESA, 3.04);
      expect(prisma.payment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ amountCdf: 8500, currency: 'USD', amountUsdCents: 304, rateCdfPerUsd: 2800 }),
        }),
      );
    });

    it('interrupteur coupé, ou taux absent : refusé, rien n’est encaissé', async () => {
      for (const currency of [undefined, { usdToCdfRate: 2800, dualCurrency: { senga: true } }, { payInUsd: { senga: true } }]) {
        mockBackend(currency);
        if (currency === undefined) mockBackend({});
        await expect(payRideUsd(PaymentMethod.MPESA)).rejects.toMatchObject({
          response: { message: expect.stringMatching(/dollars indisponible/) },
        });
      }
      expect(prisma.payment.upsert).not.toHaveBeenCalled();
    });

    it('wallet et espèces refusés en dollars', async () => {
      mockBackend();
      for (const m of [PaymentMethod.WALLET, PaymentMethod.CASH]) {
        await expect(payRideUsd(m)).rejects.toMatchObject({ response: { message: expect.stringMatching(/francs/) } });
      }
      expect(wallet.debit).not.toHaveBeenCalled();
    });

    it('le montant affiché ne correspond plus au taux : refusé avec le nouveau montant', async () => {
      mockBackend();
      await expect(payRideUsd(PaymentMethod.MPESA, 1)).rejects.toMatchObject({
        response: { message: expect.stringMatching(/taux du dollar a changé.*3,04 \$/) },
      });
      expect(prisma.payment.upsert).not.toHaveBeenCalled();
    });

    it('moins de 1 $ : refusé', async () => {
      mockBackend(currencyOn, { finalFareCdf: 1500 });
      await expect(payRideUsd(PaymentMethod.MPESA)).rejects.toMatchObject({
        response: { message: expect.stringMatching(/minimum en dollars/) },
      });
    });

    it('sans choix : payé en francs comme avant', async () => {
      mockBackend();
      await service.payRide('ride-1', 'user-1', PaymentMethod.MPESA, '0812345678');
      expect(prisma.payment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ currency: 'CDF', amountUsdCents: null }) }),
      );
    });

    it('service (déménagement) : même choix', async () => {
      mockBackend();
      await service.payService('MOVING', 'mov-1', 'user-1', PaymentMethod.AIRTEL_MONEY, '0972345678', undefined, {
        currency: 'USD',
        amountUsd: 5,
      });
      expect(prisma.servicePayment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ amountCdf: 14000, currency: 'USD', amountUsdCents: 500, rateCdfPerUsd: 2800 }),
        }),
      );
    });

    describe('confirmation d’une course payée en dollars', () => {
      const row = {
        id: 'pay-usd', rideId: 'ride-1', userId: 'user-1', amountCdf: 8500, currency: 'USD', amountUsdCents: 304,
        method: PaymentMethod.MPESA, status: 'PENDING', providerRef: 'hub_r1', failureReason: null,
      };
      it.each([
        [3.04, 'PENDING', 'COMPLETED'],
        [3.04, 'FAILED', 'COMPLETED'],
        ['1.00', 'PENDING', 'FAILED'],
      ])('reçu %s $ (était %s) → %s', async (paid, was, expected) => {
        mockBackend();
        prisma.payment.findFirst.mockResolvedValueOnce({ ...row, status: was });
        prisma.payment.updateMany.mockResolvedValue({ count: 1 });
        // Le parseur FC lirait 3.04 comme 3 040 FC : seul le montant brut compte.
        await service.completeMobileMoneyFromWebhook('hub_r1', 'COMPLETED', undefined, [], 3040, paid);
        expect(prisma.payment.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: expected }) }),
        );
      });
    });
  });

  describe('courant prépayé (ELECTRICITY)', () => {
    const paymentInfo = (overrides: Record<string, unknown> = {}) => ({
      ok: true,
      status: 200,
      json: async () => ({
        userId: 'user-1',
        amountCdf: 21000,
        paymentReady: true,
        status: 'AWAITING_PAYMENT',
        referenceType: 'ELECTRICITY',
        referenceId: 'elec-1',
        cashAllowed: false,
        driverId: null,
        ...overrides,
      }),
    });

    it('refuse les espèces', async () => {
      global.fetch = jest.fn().mockResolvedValue(paymentInfo()) as jest.Mock;
      await expect(
        service.payService('ELECTRICITY', 'elec-1', 'user-1', PaymentMethod.CASH),
      ).rejects.toMatchObject({ response: { message: expect.stringMatching(/prépayé/i) } });
      expect(prisma.servicePayment.upsert).not.toHaveBeenCalled();
    });

    it('wallet : débit immédiat du total, aucun versement chauffeur', async () => {
      global.fetch = jest.fn().mockImplementation(async (url: string) =>
        String(url).includes('/payout')
          ? { ok: true, status: 200, json: async () => ({ driverId: null, driverNetCdf: 0 }) }
          : paymentInfo(),
      ) as jest.Mock;
      const res = await service.payService('ELECTRICITY', 'elec-1', 'user-1', PaymentMethod.WALLET);
      expect(res.success).toBe(true);
      expect(wallet.consumeHoldOrDebit).toHaveBeenCalledWith('user-1', 21000, 'ELECTRICITY', 'elec-1', expect.any(String));
      expect(redis.publish).toHaveBeenCalled();
      expect(driverPayouts.creditPayout).not.toHaveBeenCalled();
    });

    it('impossible : rembourse le total sur le portefeuille (référence idempotente)', async () => {
      prisma.servicePayment.findUnique.mockResolvedValue({
        id: 'sp-e1',
        referenceType: 'ELECTRICITY',
        referenceId: 'elec-1',
        userId: 'user-1',
        amountCdf: 21000,
        method: PaymentMethod.AIRTEL_MONEY,
        status: 'COMPLETED',
      });
      const res = await service.refundServiceToWallet('ELECTRICITY', 'elec-1', 'Compteur inconnu');
      expect(res).toMatchObject({ success: true, refunded: true, amountCdf: 21000 });
      expect(wallet.credit).toHaveBeenCalledWith('user-1', 21000, 'Compteur inconnu', 'SERVICE_REFUND:ELECTRICITY:elec-1');
      expect(prisma.servicePayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'sp-e1', status: 'COMPLETED' },
        data: { status: 'REFUNDED', failureReason: 'Compteur inconnu' },
      });
    });

    it('déjà remboursé : aucun second crédit', async () => {
      prisma.servicePayment.findUnique.mockResolvedValue({
        id: 'sp-e1', userId: 'user-1', amountCdf: 21000, method: PaymentMethod.WALLET, status: 'REFUNDED',
      });
      const res = await service.refundServiceToWallet('ELECTRICITY', 'elec-1', 'x');
      expect(res).toMatchObject({ already: true });
      expect(wallet.credit).not.toHaveBeenCalled();
    });

    it('paiement Mobile Money non confirmé : rien à rembourser', async () => {
      prisma.servicePayment.findUnique.mockResolvedValue({
        id: 'sp-e1', userId: 'user-1', amountCdf: 21000, method: PaymentMethod.MPESA, status: 'PENDING',
      });
      await expect(service.refundServiceToWallet('ELECTRICITY', 'elec-1', 'x')).rejects.toBeInstanceOf(MovaHttpException);
      expect(wallet.credit).not.toHaveBeenCalled();
    });

    it('payé en dollars : Mobile Money USD, montant FC gardé pour le remboursement', async () => {
      global.fetch = jest.fn().mockImplementation(async (url: string) =>
        String(url).includes('/payout')
          ? { ok: true, status: 200, json: async () => ({ driverId: null, driverNetCdf: 0 }) }
          : paymentInfo({ currency: 'USD', amountUsd: 10.5 }),
      ) as jest.Mock;
      const res = await service.payService('ELECTRICITY', 'elec-1', 'user-1', PaymentMethod.MPESA, '0812345678');
      expect(res.success).toBe(true);
      expect(prisma.servicePayment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ amountCdf: 21000, currency: 'USD', amountUsdCents: 1050 }),
        }),
      );
      expect(wallet.consumeHoldOrDebit).not.toHaveBeenCalled();
    });

    it('payé en dollars : le portefeuille (en FC) est refusé', async () => {
      global.fetch = jest.fn().mockResolvedValue(paymentInfo({ currency: 'USD', amountUsd: 10.5 })) as jest.Mock;
      await expect(
        service.payService('ELECTRICITY', 'elec-1', 'user-1', PaymentMethod.WALLET),
      ).rejects.toMatchObject({ response: { message: expect.stringMatching(/dollars/i) } });
      expect(wallet.consumeHoldOrDebit).not.toHaveBeenCalled();
    });

    it('aperçu du paiement : indique la monnaie et le montant en dollars', async () => {
      global.fetch = jest.fn().mockResolvedValue(paymentInfo({ currency: 'USD', amountUsd: 10.5 })) as jest.Mock;
      expect(await service.getServicePaymentPreview('ELECTRICITY', 'elec-1', 'user-1')).toMatchObject({
        amountCdf: 21000,
        currency: 'USD',
        amountUsd: 10.5,
      });
    });

    describe('confirmation Mobile Money en dollars', () => {
      const pendingUsd = {
        id: 'sp-usd',
        referenceType: 'ELECTRICITY',
        referenceId: 'elec-1',
        userId: 'user-1',
        amountCdf: 21000,
        currency: 'USD',
        amountUsdCents: 1050,
        method: PaymentMethod.MPESA,
        status: 'PENDING',
        providerRef: 'hub_usd_1',
        failureReason: null,
      };

      it('montant payé en $ conforme : paiement validé', async () => {
        prisma.servicePayment.findFirst.mockResolvedValueOnce(pendingUsd);
        prisma.servicePayment.updateMany.mockResolvedValue({ count: 1 });
        // 10.5 lu par le parseur FC deviendrait 10 500 : le contrôle USD lit le montant brut.
        await service.completeMobileMoneyFromWebhook('hub_usd_1', 'COMPLETED', undefined, [], 10500, 10.5);
        expect(prisma.servicePayment.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) }),
        );
      });

      it('moins de dollars que prévu : paiement refusé', async () => {
        prisma.servicePayment.findFirst.mockResolvedValueOnce(pendingUsd);
        prisma.servicePayment.updateMany.mockResolvedValue({ count: 1 });
        await service.completeMobileMoneyFromWebhook('hub_usd_1', 'COMPLETED', undefined, [], 5000, '5.00');
        expect(prisma.servicePayment.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: 'FAILED', failureReason: expect.stringMatching(/insuffisant.*5\.00 USD.*10\.50 USD/) }),
          }),
        );
      });
    });

    it('refuse le remboursement wallet pour un autre type de service', async () => {
      await expect(service.refundServiceToWallet('DELIVERY', 'del-1', 'x')).rejects.toBeInstanceOf(MovaHttpException);
      expect(wallet.credit).not.toHaveBeenCalled();
    });
  });
});
