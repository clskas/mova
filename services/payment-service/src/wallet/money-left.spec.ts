import { WalletService } from './wallet.service';

describe('WalletService.moneyLeft', () => {
  const read = (wallet: object | null, debt: number | null, counts: number[] = []) => {
    const count = jest.fn(async () => counts.shift() ?? 0);
    const prisma = {
      wallet: { findUnique: async () => wallet },
      driverCashDebt: { aggregate: async () => ({ _sum: { amountCdf: debt } }) },
      walletTransaction: { count },
      payment: { count },
      servicePayment: { count },
    };
    return WalletService.prototype.moneyLeft.call({ prisma }, 'u1');
  };

  it('nothing left, even without a wallet', async () => {
    expect(await read(null, null)).toEqual({ balanceCdf: 0, debtCdf: 0, inProgress: 0, disputes: 0 });
  });

  it('a negative balance is a debt, on top of the open ones', async () => {
    expect(await read({ balanceCdf: -500, heldBalanceCdf: 0 }, 4000)).toMatchObject({ balanceCdf: 0, debtCdf: 4500 });
  });

  it('top-up, withdrawal, payments, held money and disputes are counted', async () => {
    expect(await read({ balanceCdf: 100, heldBalanceCdf: 50 }, 0, [1, 1, 1, 1, 1, 1])).toEqual({
      balanceCdf: 100,
      debtCdf: 0,
      inProgress: 5,
      disputes: 2,
    });
  });
});
