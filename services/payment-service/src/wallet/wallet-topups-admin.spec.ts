import { kinshasaDay, listWalletTopUps, topUpOperator, topUpStatus, topUpWhere } from './wallet-topups-admin';

describe('recharges portefeuille (super admin)', () => {
  it('lit le statut et l’opérateur', () => {
    expect(topUpStatus('TOPUP_PENDING', 'Recharge M-Pesa en attente')).toBe('PENDING');
    expect(topUpStatus('TOPUP_COMPLETED', 'Recharge Airtel')).toBe('COMPLETED');
    expect(topUpStatus('CREDIT', 'Recharge Orange (simulation)')).toBe('COMPLETED');
    expect(topUpStatus('TOPUP_FAILED', 'Recharge M-Pesa en attente')).toBe('FAILED');
    expect(topUpStatus('TOPUP_FAILED', "Recharge M-Pesa en attente — annulée par l'utilisateur")).toBe('CANCELLED');
    expect(topUpOperator('Recharge M-Pesa')).toBe('MPESA');
    expect(topUpOperator('Recharge trésorerie Airtel Money')).toBe('AIRTEL');
    expect(topUpOperator('Recharge Orange Money en attente')).toBe('ORANGE');
    expect(topUpOperator('Recharge')).toBe('OTHER');
  });

  it('les dates sont des jours de Kinshasa (UTC+1)', () => {
    expect(kinshasaDay('2026-12-18', false)?.toISOString()).toBe('2026-12-17T23:00:00.000Z');
    expect(kinshasaDay('2026-12-18', true)?.toISOString()).toBe('2026-12-18T22:59:59.999Z');
    expect(kinshasaDay('18/12/2026', false)).toBeUndefined();
  });

  it('applique période, utilisateurs, montants et statut', () => {
    const w = JSON.stringify(
      topUpWhere({ from: '2026-12-01', to: '2026-12-18', userIds: ['u1'], minCdf: 1000, maxCdf: 50000, status: 'completed' }),
    );
    expect(w).toContain('"gte":"2026-11-30T23:00:00.000Z"');
    expect(w).toContain('"lte":"2026-12-18T22:59:59.999Z"');
    expect(w).toContain('"in":["u1"]');
    expect(w).toContain('"amountCdf":{"gte":1000,"lte":50000}');
    expect(w).toContain('TOPUP_COMPLETED');
  });

  it('renvoie la page et les totaux par statut', async () => {
    const db = {
      walletTransaction: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 't1',
            amountCdf: 10000,
            type: 'TOPUP_COMPLETED',
            description: 'Recharge M-Pesa',
            reference: 'senga_topup_1',
            createdAt: new Date('2026-12-18T10:00:00Z'),
            wallet: { userId: 'u1', balanceCdf: 12000 },
          },
        ]),
        count: jest.fn().mockResolvedValue(1),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amountCdf: 10000 }, _count: { _all: 1 } }),
      },
    };
    const res = await listWalletTopUps(db, { take: 500 });
    expect(res.take).toBe(200);
    expect(res.data[0]).toMatchObject({ userId: 'u1', status: 'COMPLETED', operator: 'MPESA', walletBalanceCdf: 12000 });
    expect(res.totals.COMPLETED).toEqual({ count: 1, amountCdf: 10000 });
    expect(db.walletTransaction.aggregate).toHaveBeenCalledTimes(4);
  });
});
