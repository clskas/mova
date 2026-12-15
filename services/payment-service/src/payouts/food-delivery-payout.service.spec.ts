import { CashDebtCategory, PaymentMethod } from '@prisma/client';
import { FoodDeliveryPayoutService } from './food-delivery-payout.service';

describe('FoodDeliveryPayoutService cash', () => {
  const prisma = {
    walletTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
    servicePayment: { findUnique: jest.fn() },
  };
  const wallet = {
    credit: jest.fn().mockResolvedValue({ balanceCdf: 1000 }),
    creditPlatformFee: jest.fn(),
    recordPlatformPromoCost: jest.fn(),
  };
  const driverPayouts = {
    creditPayout: jest.fn().mockResolvedValue({ credited: true }),
    creditCashPromoTopUp: jest.fn().mockResolvedValue({ credited: true }),
  };
  const debtLedger = {
    recordDebt: jest.fn().mockResolvedValue({ recorded: true }),
  };
  const advances = {
    tryConsume: jest.fn().mockResolvedValue({ used: false, reason: 'no_advance' }),
  };

  let service: FoodDeliveryPayoutService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new FoodDeliveryPayoutService(
      prisma as never,
      wallet as never,
      driverPayouts as never,
      debtLedger as never,
      advances as never,
    );
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        referenceType: 'DELIVERY',
        referenceId: 'del-1',
        deliveryType: 'FOOD',
        totalPaidCdf: 15000,
        platformFeeCdf: 1500,
        driver: { userId: 'drv-1', grossCdf: 3000, netCdf: 2700, platformFeeCdf: 300 },
        restaurants: [
          {
            restaurantId: 'resto-1',
            ownerUserId: 'owner-1',
            grossCdf: 12000,
            netCdf: 10500,
            platformFeeCdf: 1500,
          },
        ],
      }),
    } as Response);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not credit restaurant or driver wallets on CASH — records debts only', async () => {
    const result = await service.creditFoodDeliverySettlement('del-1', PaymentMethod.CASH);
    expect(result.handled).toBe(true);
    expect(driverPayouts.creditPayout).not.toHaveBeenCalled();
    expect(wallet.credit).not.toHaveBeenCalled();
    expect(wallet.creditPlatformFee).not.toHaveBeenCalled();
    expect(debtLedger.recordDebt).toHaveBeenCalledWith(
      expect.objectContaining({
        category: CashDebtCategory.RESTAURANT_SHARE,
        amountCdf: 10500,
        beneficiaryUserId: 'owner-1',
      }),
    );
    expect(debtLedger.recordDebt).toHaveBeenCalledWith(
      expect.objectContaining({
        category: CashDebtCategory.PLATFORM_FEE,
        amountCdf: 1500,
      }),
    );
    expect(result.restaurants).toEqual([
      expect.objectContaining({ credited: false, reason: 'cash_in_hand', amountCdf: 10500 }),
    ]);
  });

  it('credits restaurant and driver wallets on WALLET', async () => {
    await service.creditFoodDeliverySettlement('del-1', PaymentMethod.WALLET);
    expect(driverPayouts.creditPayout).toHaveBeenCalled();
    expect(wallet.credit).toHaveBeenCalled();
    expect(debtLedger.recordDebt).not.toHaveBeenCalled();
  });

  it('cash + SENGA promo larger than the margin: the courier gets the gap, SENGA records the cost', async () => {
    (global.fetch as unknown as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        referenceType: 'DELIVERY',
        referenceId: 'del-2',
        deliveryType: 'FOOD',
        totalPaidCdf: 11000,
        platformFeeCdf: 0,
        driver: { userId: 'drv-1', grossCdf: 3000, netCdf: 2400, platformFeeCdf: 600 },
        restaurants: [{ restaurantId: 'resto-1', ownerUserId: 'owner-1', grossCdf: 10000, netCdf: 10000, platformFeeCdf: 0 }],
      }),
    });
    await service.creditFoodDeliverySettlement('del-2', PaymentMethod.CASH);
    // 10 000 + 2 400 due, 11 000 paid → 1 400 short
    expect(driverPayouts.creditCashPromoTopUp).toHaveBeenCalledWith(
      'drv-1',
      expect.objectContaining({ referenceType: 'DELIVERY', referenceId: 'del-2', amountCdf: 1400 }),
    );
    expect(wallet.recordPlatformPromoCost).toHaveBeenCalledWith(1400, expect.any(String), 'PROMO_COST:DELIVERY:del-2');
  });

  it('avance SENGA chez le partenaire (wallet) : rien n’est versé au partenaire', async () => {
    advances.tryConsume.mockResolvedValueOnce({ used: true, amountCdf: 10500, balanceCdf: 39500 });
    const result = await service.creditFoodDeliverySettlement('del-1', PaymentMethod.WALLET);
    expect(advances.tryConsume).toHaveBeenCalledWith('resto-1', 'del-1', 10500);
    expect(wallet.credit).not.toHaveBeenCalledWith('owner-1', expect.anything(), expect.anything(), expect.anything());
    expect((result as { restaurants: unknown[] }).restaurants[0]).toMatchObject({ reason: 'paid_from_advance' });
  });

  it('avance SENGA (espèces) : le livreur reverse la part à SENGA, pas au partenaire', async () => {
    advances.tryConsume.mockResolvedValueOnce({ used: true, amountCdf: 10500, balanceCdf: 39500 });
    await service.creditFoodDeliverySettlement('del-1', PaymentMethod.CASH);
    const shareDebt = debtLedger.recordDebt.mock.calls
      .map((c) => c[0])
      .find((d) => d.category === CashDebtCategory.RESTAURANT_SHARE);
    expect(shareDebt).toMatchObject({ amountCdf: 10500, referenceSuffix: 'ADVANCE:resto-1' });
    expect(shareDebt.beneficiaryUserId).toBeUndefined();
  });

  it('part déjà versée sur le wallet : l’avance n’est pas touchée', async () => {
    prisma.walletTransaction.findFirst.mockResolvedValueOnce({ id: 'tx' });
    await service.creditFoodDeliverySettlement('del-1', PaymentMethod.WALLET);
    expect(advances.tryConsume).not.toHaveBeenCalled();
  });
});
