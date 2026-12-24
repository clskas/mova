import { ConfigService } from '@nestjs/config';
import {
  WalletService,
  __resetWithdrawOtpMemoryForTests,
  __resetWithdrawSkipOtpLogForTests,
} from './wallet.service';
import { SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR, TEST_OTP_CODE } from '@mova/shared';

describe('WalletService', () => {
  const tx = {
    wallet: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
    },
    walletTransaction: {
      create: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    walletHold: {
      updateMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };

  const prisma = {
    wallet: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
    },
    walletTransaction: {
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
    },
    walletHold: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    $queryRaw: tx.$queryRaw,
  };

  const configGet = jest.fn((key: string): string | undefined => {
    if (key === 'MOCK_PAYMENTS') return 'true';
    if (key === 'NODE_ENV') return 'test';
    return undefined;
  });
  const config = { get: configGet } as unknown as ConfigService;

  const service = new WalletService(prisma as never, config);

  beforeEach(() => {
    jest.clearAllMocks();
    __resetWithdrawOtpMemoryForTests();
    __resetWithdrawSkipOtpLogForTests();
    configGet.mockImplementation((key: string) => {
      if (key === 'MOCK_PAYMENTS') return 'true';
      if (key === 'NODE_ENV') return 'test';
      return undefined;
    });
    prisma.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
    prisma.walletTransaction.findFirst.mockResolvedValue(null);
    tx.walletTransaction.findFirst.mockResolvedValue(null);
    tx.walletTransaction.create.mockResolvedValue({});
  });

  it('crédite le portefeuille via top-up mock hors production', async () => {
    prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 1000 });
    prisma.walletTransaction.findFirst.mockResolvedValue(null);
    tx.$queryRaw.mockResolvedValue([{ id: 'w1' }]);
    tx.wallet.update.mockResolvedValue({ id: 'w1', balanceCdf: 6000 });
    const result = await service.topUp('u1', 5000, 'MOCK');
    expect(result.success).toBe(true);
    expect(result.amountCdf).toBe(5000);
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { balanceCdf: { increment: 5000 } },
    });
  });

  it('refuse MOCK / crédit simulé en production', async () => {
    configGet.mockImplementation((key: string) => {
      if (key === 'MOCK_PAYMENTS') return 'true';
      if (key === 'NODE_ENV') return 'production';
      return undefined;
    });
    await expect(service.topUp('u1', 5000, 'MOCK')).rejects.toMatchObject({
      response: { message: expect.stringMatching(/interdit en production/i) },
    });
  });

  it('refuse un crédit négatif ou non entier', async () => {
    await expect(service.credit('u1', -500, 'fraude')).rejects.toMatchObject({
      response: { code: 'MOVA_VAL_001' },
    });
    await expect(service.credit('u1', 1.5, 'fraude')).rejects.toMatchObject({
      response: { code: 'MOVA_VAL_001' },
    });
  });

  it('refuse Orange Money sur un numéro Airtel (pas de USSD sur la SIM Orange)', async () => {
    prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
    await expect(service.topUp('u1', 2300, 'ORANGE_MONEY', '+243970000001')).rejects.toMatchObject({
      response: { message: expect.stringMatching(/Orange Money/i) },
    });
  });

  it('rejette un opérateur inconnu (pas de fallback Airtel/Orange)', async () => {
    prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
    prisma.walletTransaction.findFirst.mockResolvedValue(null);
    await expect(service.topUp('u1', 5000, 'UNKNOWN_TELCO', '+243970000001')).rejects.toMatchObject({
      response: { code: 'MOVA_PAY_003' },
    });
  });

  it('refuse Orange Money vers un préfixe Vodacom (pas de C2B sur la mauvaise SIM)', async () => {
    prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
    prisma.walletTransaction.findFirst.mockResolvedValue(null);
    await expect(service.topUp('u1', 5000, 'ORANGE_MONEY', '+243812345678')).rejects.toMatchObject({
      response: { message: expect.stringMatching(/Orange Money/i) },
    });
  });

  it('refuse une recharge Orange Money si le « numéro » est un e-mail', async () => {
    prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
    prisma.walletTransaction.findFirst.mockResolvedValue(null);
    await expect(service.topUp('u1', 5000, 'ORANGE_MONEY', 'marie@gmail.com')).rejects.toMatchObject({
      response: { message: expect.stringMatching(/invalide|e-mail/i) },
    });
  });

  it('ferme le débit public POST /wallet/pay', async () => {
    await expect(service.payFromWallet('u1', 3000, 'DELIVERY', 'del-1')).rejects.toMatchObject({
      response: { code: 'MOVA_AUTH_003' },
    });
  });

  it('crée le portefeuille au premier getWallet', async () => {
    prisma.wallet.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'w-new', userId: 'u-new', balanceCdf: 0, heldBalanceCdf: 0, transactions: [] });
    prisma.wallet.upsert.mockResolvedValue({ id: 'w-new', userId: 'u-new', balanceCdf: 0 });
    const result = await service.getWallet('u-new');
    expect(prisma.wallet.upsert).toHaveBeenCalledWith({
      where: { userId: 'u-new' },
      create: { userId: 'u-new', balanceCdf: 0 },
      update: {},
    });
    expect(result.balanceCdf).toBe(0);
    expect(result.formattedBalance).toContain('FC');
  });

  it('refuse une 2e recharge identique pendant le verrou Redis 60s', async () => {
    const redis = {
      client: {
        set: jest.fn().mockResolvedValue(null),
      },
    };
    const locked = new WalletService(prisma as never, config, redis as never);
    prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
    await expect(locked.topUp('u1', 5000, 'ORANGE_MONEY', '+243890000001')).rejects.toMatchObject({
      response: { message: expect.stringMatching(/déjà en cours/i) },
    });
  });

  it('refuse la recharge si Redis est down (fail-closed)', async () => {
    const redis = {
      client: {
        set: jest.fn().mockRejectedValue(new Error('redis down')),
      },
    };
    const locked = new WalletService(prisma as never, config, redis as never);
    await expect(locked.topUp('u1', 5000, 'ORANGE_MONEY', '+243890000001')).rejects.toMatchObject({
      response: { code: 'MOVA_INT_001' },
    });
  });

  it('refuse un débit si solde insuffisant (verrou FOR UPDATE)', async () => {
    tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 100, heldBalanceCdf: 0 }]);
    await expect(service.debit('u1', 500, 'test')).rejects.toMatchObject({
      response: { code: 'MOVA_PAY_002' },
    });
  });

  it('compare le montant hub avant de créditer une recharge PENDING', async () => {
    prisma.walletTransaction.findFirst.mockResolvedValue({
      id: 'tx-pending',
      walletId: 'w1',
      amountCdf: 5000,
      type: 'TOPUP_PENDING',
      description: 'Recharge OM en attente',
      reference: 'senga_topup_1',
      wallet: { balanceCdf: 0 },
    });
    prisma.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
    const result = await service.completePendingTopUp('senga_topup_1', 'COMPLETED', undefined, [], 100);
    expect(result.status).toBe('FAILED');
    expect(prisma.walletTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'TOPUP_FAILED' }),
      }),
    );
  });

  describe('recharge en dollars', () => {
    const backend = (role: string, payInUsd: Record<string, boolean>) => {
      global.fetch = jest.fn().mockImplementation(async (url: string) => ({
        ok: true,
        json: async () =>
          String(url).includes('client-apps-config')
            ? {
                currency: { usdToCdfRate: 2800, payInUsd },
                mobileMoney: { senga: { MPESA: true }, senga_driver: { MPESA: true } },
              }
            : { role },
      })) as jest.Mock;
    };
    const oldFetch = global.fetch;
    afterEach(() => {
      global.fetch = oldFetch;
    });
    beforeEach(() => {
      prisma.wallet.upsert.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
      prisma.wallet.findUnique.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 0 });
      prisma.walletTransaction.findMany.mockResolvedValue([]);
    });

    it.each([
      ['PASSENGER', { senga_driver: true }],
      ['DRIVER', { senga: true }],
      ['RESTAURANT', { senga: true, senga_driver: true }],
    ])('%s : chaque application a son interrupteur', async (role, flags) => {
      backend(role, flags);
      const allowed = role === 'RESTAURANT' ? /indisponible/ : /dollars indisponible/;
      await expect(
        service.topUp('u1', 14000, 'MPESA', '+243812345678', { currency: 'USD', amountUsd: 5 }),
      ).rejects.toMatchObject({ response: { message: expect.stringMatching(allowed) } });
      expect(prisma.walletTransaction.create).not.toHaveBeenCalled();
    });

    it('le crédit affiché ne correspond plus au taux : refusé', async () => {
      backend('PASSENGER', { senga: true });
      await expect(
        service.topUp('u1', 15000, 'MPESA', '+243812345678', { currency: 'USD', amountUsd: 5 }),
      ).rejects.toMatchObject({ response: { message: expect.stringMatching(/taux du dollar a changé.*14000 FC/) } });
    });

    it('envoie 5 $ au hub et garde montant, taux et crédit en FC', async () => {
      const env: Record<string, string> = {
        NODE_ENV: 'test',
        AFRISOFT_PAY_HUB_URL: 'https://hub.test',
        AFRISOFT_PAY_HUB_APP_ID: 'senga',
        AFRISOFT_PAY_HUB_API_KEY: 'k',
        AFRISOFT_PAY_HUB_SECRET: 's',
        AFRISOFT_PAY_HUB_WEBHOOK_SECRET: 's',
      };
      configGet.mockImplementation((key: string) => env[key]);
      backend('DRIVER', { senga_driver: true });
      const inner = global.fetch as jest.Mock;
      const sent: Array<Record<string, unknown>> = [];
      global.fetch = jest.fn().mockImplementation(async (url: string, init?: { body?: string }) => {
        if (!String(url).startsWith('https://hub.test')) return inner(url);
        sent.push(JSON.parse(init?.body ?? '{}'));
        const json = { payment_id: 'pay_usd1', status: 'PENDING' };
        return { ok: true, status: 200, json: async () => json, text: async () => JSON.stringify(json) };
      }) as jest.Mock;
      const res = await service.topUp('u1', 14000, 'MPESA', '+243812345678', { currency: 'USD', amountUsd: 5 });
      expect(sent[0]).toMatchObject({ currency: 'USD', amount_cdf: 5 });
      expect(res).toMatchObject({ pendingMobileMoney: true, amountCdf: 14000 });
      expect(prisma.walletTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'TOPUP_PENDING',
          amountCdf: 14000,
          currency: 'USD',
          amountUsdCents: 500,
          rateCdfPerUsd: 2800,
          description: 'Recharge MPESA 5 $ (1 $ = 2800 FC) en attente',
        }),
      });
    });

    const pendingUsd = {
      id: 'tx-usd', walletId: 'w1', amountCdf: 14000, currency: 'USD', amountUsdCents: 500, type: 'TOPUP_PENDING',
      description: 'Recharge MPESA 5 $ (1 $ = 2800 FC) en attente', reference: 'pay_usd1', wallet: { balanceCdf: 0 },
    };

    it('5 $ reçus : crédite 14 000 FC', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValue(pendingUsd);
      tx.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
      tx.wallet.update.mockResolvedValue({ id: 'w1', balanceCdf: 14000 });
      const res = await service.completePendingTopUp('pay_usd1', 'COMPLETED', undefined, [], 5000, 5);
      expect(res).toMatchObject({ status: 'COMPLETED', balanceCdf: 14000 });
      expect(tx.wallet.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { balanceCdf: { increment: 14000 } } });
    });

    it('moins de dollars que prévu : aucun crédit', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValue(pendingUsd);
      prisma.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
      const res = await service.completePendingTopUp('pay_usd1', 'COMPLETED', undefined, [], 1000, 1);
      expect(res.status).toBe('FAILED');
      expect(tx.wallet.update).not.toHaveBeenCalled();
    });
  });

  it('crédite le wallet sur webhook SUCCESS (montant intention)', async () => {
    prisma.walletTransaction.findFirst.mockResolvedValue({
      id: 'tx-pending',
      walletId: 'w1',
      amountCdf: 2300,
      type: 'TOPUP_PENDING',
      description: 'Recharge MPESA en attente',
      reference: 'pay_8137b15301ec2980b07a3388',
      wallet: { balanceCdf: 0 },
    });
    tx.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
    tx.wallet.update.mockResolvedValue({ id: 'w1', balanceCdf: 2300 });
    const result = await service.completePendingTopUp(
      'pay_8137b15301ec2980b07a3388',
      'COMPLETED',
      undefined,
      ['senga_topup_f9151069-8c12-433d-8c80-3fb02c7e7cb2'],
      2300,
    );
    expect(result).toMatchObject({ found: true, status: 'COMPLETED', balanceCdf: 2300 });
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { balanceCdf: { increment: 2300 } },
    });
  });

  it('ne double-crédite pas un webhook SUCCESS rejoué', async () => {
    prisma.walletTransaction.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'tx-done',
        type: 'TOPUP_COMPLETED',
        reference: 'pay_8137b15301ec2980b07a3388',
        wallet: { balanceCdf: 2300 },
      });
    const result = await service.completePendingTopUp('pay_8137b15301ec2980b07a3388', 'COMPLETED');
    expect(result).toMatchObject({ found: true, alreadyFinal: true, status: 'COMPLETED', balanceCdf: 2300 });
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('refuse un 2e retrait pendant le verrou Redis', async () => {
    const redis = {
      client: {
        set: jest.fn().mockResolvedValue(null),
        del: jest.fn().mockResolvedValue(1),
      },
    };
    const locked = new WalletService(prisma as never, config, redis as never);
    await expect(
      locked.withdrawToMobileMoney('u1', 5000, 'ORANGE_MONEY', '+243890000001', { skipOtp: true }),
    ).rejects.toMatchObject({
      response: { message: expect.stringMatching(/déjà en cours/i) },
    });
    expect(redis.client.del).not.toHaveBeenCalled();
  });

  describe('writeOffDeletedUser', () => {
    it('refuses a wallet that is not a deleted account', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValue(null);
      prisma.walletHold.findUnique.mockResolvedValue(null);
      await expect(service.writeOffDeletedUser('u1', 'test')).rejects.toMatchObject({
        response: { message: expect.stringMatching(/compte supprimé/i) },
      });
    });

    it('releases the freeze then debits the whole balance once', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValue(null);
      prisma.walletHold.findUnique.mockResolvedValue({ id: 'h1', walletId: 'w1', amountCdf: 409, status: 'ACTIVE' });
      const release = jest.spyOn(service, 'releaseHold').mockResolvedValue({ released: true, amountCdf: 409 });
      prisma.wallet.findUnique.mockResolvedValue({ userId: 'u1', balanceCdf: 409, heldBalanceCdf: 0 });
      const debit = jest.spyOn(service, 'debit').mockResolvedValue({ balanceCdf: 0 } as never);
      const res = await service.writeOffDeletedUser('u1', 'Compte de test');
      expect(release).toHaveBeenCalledWith('DELETED_USER', 'u1');
      expect(debit).toHaveBeenCalledWith('u1', 409, expect.stringContaining('Compte de test'), 'DELETED_USER_WRITEOFF:u1');
      expect(res.amountCdf).toBe(409);
      release.mockRestore();
      debit.mockRestore();
    });

    it('does nothing the second time', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValue({ id: 't1', type: 'DEBIT' });
      prisma.wallet.findUnique.mockResolvedValue({ userId: 'u1', balanceCdf: 0 });
      const debit = jest.spyOn(service, 'debit');
      const res = await service.writeOffDeletedUser('u1', 'x');
      expect(res.alreadyApplied).toBe(true);
      expect(debit).not.toHaveBeenCalled();
      debit.mockRestore();
    });
  });

  it('ne recapture pas un séquestre déjà pris (CAS status=ACTIVE)', async () => {
    prisma.walletHold.findUnique.mockResolvedValue({
      id: 'h1',
      walletId: 'w1',
      amountCdf: 12000,
      status: 'ACTIVE',
    });
    tx.walletHold.updateMany.mockResolvedValue({ count: 0 });
    const result = await service.captureHold('DELIVERY', 'del-1');
    expect(result).toEqual({ captured: false });
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('ne rembourse pas deux fois un retrait B2C échoué', async () => {
    prisma.walletTransaction.findFirst
      .mockResolvedValueOnce({
        id: 'd1',
        walletId: 'w1',
        amountCdf: -5000,
        reference: 'senga_withdraw_1',
        type: 'DEBIT',
        wallet: { userId: 'u1', balanceCdf: 0 },
      })
      .mockResolvedValueOnce({
        id: 'c1',
        reference: 'rollback_senga_withdraw_1',
        type: 'CREDIT',
      });
    const first = await service.refundFailedPayout(['senga_withdraw_1'], 'Merchant not allowed');
    expect(first).toEqual({ found: true, refunded: false });
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('traite P2002 crédit comme déjà crédité (pas de 500)', async () => {
    tx.$queryRaw.mockResolvedValue([{ id: 'w1' }]);
    tx.wallet.update.mockResolvedValue({ id: 'w1', balanceCdf: 2300 });
    tx.walletTransaction.create.mockRejectedValue({ code: 'P2002' });
    prisma.wallet.findUnique.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 2300 });
    const wallet = await service.credit('u1', 2300, 'Recharge', 'pay_dup');
    expect(wallet).toMatchObject({ balanceCdf: 2300 });
  });

  it('crédite 2300 FC si le hub confirme 2366 (frais opérateur)', async () => {
    prisma.walletTransaction.findFirst.mockResolvedValue({
      id: 'tx-pending',
      walletId: 'w1',
      amountCdf: 2300,
      type: 'TOPUP_PENDING',
      description: 'Recharge MPESA en attente',
      reference: 'sp_SD2609053C7J9',
      wallet: { balanceCdf: 0 },
    });
    tx.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
    tx.wallet.update.mockResolvedValue({ id: 'w1', balanceCdf: 2300 });
    const result = await service.completePendingTopUp('sp_SD2609053C7J9', 'COMPLETED', undefined, [], 2366);
    expect(result).toMatchObject({ found: true, status: 'COMPLETED', balanceCdf: 2300 });
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { balanceCdf: { increment: 2300 } },
    });
  });

  it('autorise le retrait simulé après OTP envoyé au numéro de versement', async () => {
    tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 5000, heldBalanceCdf: 0 }]);
    tx.wallet.update.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 2700 });
    const otp = await service.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', '+243890000001');
    expect(otp.phone).toBe('+243890000001');
    expect(otp.message).toMatch(/243890000001/);
    const result = await service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001', {
      otp: TEST_OTP_CODE,
    });
    expect(result.success).toBe(true);
    expect(result.simulated).toBe(true);
    expect(tx.wallet.update).toHaveBeenCalledTimes(1);
  });

  it('autorise un retrait partiel (pas seulement le solde entier)', async () => {
    tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 5000, heldBalanceCdf: 0 }]);
    tx.wallet.update.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 2700 });
    await service.requestWithdrawOtp('u1', 2300, 'MPESA', '+243810000002');
    const result = await service.withdrawToMobileMoney('u1', 2300, 'MPESA', '+243810000002', {
      otp: TEST_OTP_CODE,
    });
    expect(result.success).toBe(true);
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { balanceCdf: { decrement: 2300 } },
    });
  });

  it('refuse un retrait sous le plancher Mobile Money (900 de 1000)', async () => {
    await expect(
      service.withdrawToMobileMoney('u1', 900, 'MPESA', '+243810000002', { skipOtp: true }),
    ).rejects.toMatchObject({
      response: { message: expect.stringMatching(/1000|1[\s\u00A0\u202F]?000/) },
    });
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('refuse un retrait B2C sans OTP', async () => {
    await expect(
      service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001'),
    ).rejects.toMatchObject({
      response: {
        code: 'MOVA_AUTH_001',
        message: expect.stringMatching(/Code OTP requis/i),
      },
    });
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('WITHDRAW_SKIP_OTP=true autorise le retrait sans OTP ni SMS', async () => {
    configGet.mockImplementation((key: string) => {
      if (key === 'MOCK_PAYMENTS') return 'true';
      if (key === 'NODE_ENV') return 'test';
      if (key === 'WITHDRAW_SKIP_OTP') return 'true';
      return undefined;
    });
    tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 5000, heldBalanceCdf: 0 }]);
    tx.wallet.update.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 2700 });
    const otpRes = await service.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', '+243890000001', '+243890000001');
    expect(otpRes).toMatchObject({
      skipOtp: true,
      otpRequired: false,
      standingOtp: '000000',
    });
    expect(String(otpRes.message)).toMatch(/Tous les clients/i);
    const result = await service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001', {
      accountPhone: '0890000001',
    });
    expect(result.success).toBe(true);
    expect(tx.wallet.update).toHaveBeenCalledTimes(1);
    tx.wallet.update.mockClear();
    const withStanding = await service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001', {
      otp: '000000',
      accountPhone: '+243890000001',
    });
    expect(withStanding.success).toBe(true);
  });

  describe('WITHDRAW_SKIP_OTP=true : retrait vers un autre numéro (PIN du compte + plafond admin)', () => {
    const ACCOUNT = '+243890000001';
    const OTHER = '+243890000009';
    const GOOD_PIN = '135790';
    let prevFetch: typeof fetch;
    let dailyMax = 100_000;
    let store: Map<string, string>;
    let redis: { client: Record<string, jest.Mock>; publish: jest.Mock };
    let svc: WalletService;

    beforeEach(() => {
      configGet.mockImplementation((key: string) => {
        if (key === 'MOCK_PAYMENTS') return 'true';
        if (key === 'NODE_ENV') return 'test';
        if (key === 'WITHDRAW_SKIP_OTP') return 'true';
        return undefined;
      });
      dailyMax = 100_000;
      tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 50_000, heldBalanceCdf: 0 }]);
      tx.wallet.update.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 47_700 });
      store = new Map();
      const num = (k: string) => Number(store.get(k) ?? 0);
      redis = {
        client: {
          get: jest.fn(async (k: string) => store.get(k) ?? null),
          set: jest.fn(async (k: string, v: string) => {
            store.set(k, v);
            return 'OK';
          }),
          del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
          incr: jest.fn(async (k: string) => {
            store.set(k, String(num(k) + 1));
            return num(k);
          }),
          incrby: jest.fn(async (k: string, n: number) => {
            store.set(k, String(num(k) + n));
            return num(k);
          }),
          decrby: jest.fn(async (k: string, n: number) => {
            store.set(k, String(num(k) - n));
            return num(k);
          }),
          expire: jest.fn(async () => 1),
        },
        publish: jest.fn().mockResolvedValue(undefined),
      };
      svc = new WalletService(prisma as never, config, redis as never);
      prevFetch = global.fetch;
      const fetchMock = jest.fn(async (url: string | URL, init?: { body?: string }) => {
        const u = String(url);
        if (u.includes('/verify-login-pin')) {
          const pin = JSON.parse(init?.body ?? '{}').pin;
          return { ok: pin === GOOD_PIN, status: pin === GOOD_PIN ? 200 : 401, json: async () => ({}) };
        }
        if (u.includes('/internal/client-apps-config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              mobileMoney: { senga: { ORANGE_MONEY: { topup: true, withdraw: true } } },
              walletWithdraw: { otherNumberDailyMaxCdf: dailyMax },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ role: 'PASSENGER' }) };
      });
      (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
      (global as unknown as { fetch: typeof fetch }).fetch = prevFetch;
    });

    it('plafond 0 : seul le numéro du compte (jeton volé)', async () => {
      dailyMax = 0;
      await expect(svc.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', OTHER, ACCOUNT)).rejects.toMatchObject({ status: 403 });
      await expect(
        svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: GOOD_PIN, accountPhone: ACCOUNT }),
      ).rejects.toMatchObject({ status: 403 });
      // No account phone: never without the PIN.
      await expect(svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', ACCOUNT)).rejects.toMatchObject({ status: 401 });
      expect(tx.wallet.update).not.toHaveBeenCalled();
    });

    it('demande le PIN du compte (dans la case du code) au lieu du SMS', async () => {
      const res = await svc.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', OTHER, ACCOUNT);
      expect(res).toMatchObject({ pinRequired: true, otpRequired: true, skipOtp: false });
      expect(res.message).toMatch(/code PIN/);
    });

    it('le code de secours 000000 ne suffit jamais vers un autre numéro', async () => {
      await expect(
        svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: '000000', accountPhone: ACCOUNT }),
      ).rejects.toMatchObject({ status: 401 });
      expect(tx.wallet.update).not.toHaveBeenCalled();
    });

    it('bon PIN : retrait fait, compté dans le plafond, titulaire notifié', async () => {
      const result = await svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, {
        otp: GOOD_PIN,
        accountPhone: ACCOUNT,
      });
      expect(result.success).toBe(true);
      expect(tx.wallet.update).toHaveBeenCalledTimes(1);
      expect([...store.entries()].find(([k]) => k.startsWith('wallet:withdraw-other-number:u1:'))?.[1]).toBe('2300');
      expect(redis.publish).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ userId: 'u1', kind: 'WALLET_WITHDRAW_OTHER_NUMBER', sms: false }),
      );
    });

    it('au-delà du plafond du jour : refusé, rien n’est compté', async () => {
      dailyMax = 3000;
      await svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: GOOD_PIN, accountPhone: ACCOUNT });
      await expect(
        svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: GOOD_PIN, accountPhone: ACCOUNT }),
      ).rejects.toMatchObject({ status: 400, response: { message: expect.stringMatching(/Plafond journalier/) } });
      expect([...store.entries()].find(([k]) => k.startsWith('wallet:withdraw-other-number:u1:'))?.[1]).toBe('2300');
    });

    it('5 PIN faux : bloqué 30 minutes, même avec le bon PIN', async () => {
      for (let i = 0; i < 5; i += 1) {
        await expect(
          svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: '246813', accountPhone: ACCOUNT }),
        ).rejects.toMatchObject({ status: 401 });
      }
      await expect(
        svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: GOOD_PIN, accountPhone: ACCOUNT }),
      ).rejects.toMatchObject({ status: 429 });
      expect(tx.wallet.update).not.toHaveBeenCalled();
    });

    it('compte sans téléphone (inscrit par e-mail) : PIN + plafond, comme un autre numéro', async () => {
      const res = await svc.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', OTHER, null);
      expect(res).toMatchObject({ pinRequired: true, otpRequired: true });
      expect(res.message).toMatch(/pas de numéro de téléphone/);
      await expect(
        svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, { otp: '000000', accountPhone: null }),
      ).rejects.toMatchObject({ status: 401 });
      const ok = await svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', OTHER, {
        otp: GOOD_PIN,
        accountPhone: null,
        ownNumberWithoutOtp: true,
      });
      expect(ok.success).toBe(true);
      dailyMax = 0;
      await expect(svc.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', OTHER, null)).rejects.toMatchObject({ status: 403 });
    });

    it('son propre numéro : inchangé (sans PIN ni plafond)', async () => {
      dailyMax = 0;
      const result = await svc.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', ACCOUNT, { accountPhone: ACCOUNT });
      expect(result.success).toBe(true);
    });
  });

  it('refuse un retrait si l’OTP a été envoyé vers un autre numéro', async () => {
    await service.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', '+243890000001');
    await expect(
      service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243840000002', {
        otp: TEST_OTP_CODE,
      }),
    ).rejects.toMatchObject({
      response: { message: expect.stringMatching(/ne correspond pas à ce numéro/i) },
    });
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('ne double-débite pas si le B2C SerdiPay échoue (float marchand)', async () => {
    configGet.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'test';
      if (key === 'PAY_HUB_URL') return 'https://pay.test.local';
      if (key === 'AFRISOFT_HUB_APP_ID') return 'senga';
      if (key === 'AFRISOFT_HUB_API_KEY') return 'test-key';
      return undefined;
    });
    prisma.walletTransaction.findFirst.mockResolvedValue(null);
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: 'w1', balanceCdf: 5000, heldBalanceCdf: 0 }])
      .mockResolvedValueOnce([{ id: 'w1' }]);
    tx.wallet.update
      .mockResolvedValueOnce({ id: 'w1', userId: 'u1', balanceCdf: 2700 })
      .mockResolvedValueOnce({ id: 'w1', userId: 'u1', balanceCdf: 5000 });
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ message: 'Your Balance is low' }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    await expect(
      service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001', { skipOtp: true }),
    ).rejects.toMatchObject({
      response: { message: SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR },
    });
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { balanceCdf: { decrement: 2300 } },
    });
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { balanceCdf: { increment: 2300 } },
    });
    expect(tx.walletTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'CREDIT', amountCdf: 2300 }),
      }),
    );
  });

  it('maps hub English when withdraw OTP SMS cannot be sent', async () => {
    configGet.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'test';
      if (key === 'AFRISOFT_HUB_API_KEY') return 'test-key';
      if (key === 'AFRISOFT_HUB_APP_ID') return 'senga';
      return undefined;
    });
    const prevFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'OTP cooldown active' }),
      text: async () => 'OTP cooldown active',
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(
        service.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', '+243890000001', '+243890000001'),
      ).rejects.toMatchObject({
        response: { message: expect.stringMatching(/Trop de codes|une minute|e-mail/i) },
      });
    } finally {
      (global as unknown as { fetch: typeof fetch | undefined }).fetch = prevFetch;
    }
  });

  it('falls back to e-mail OTP when SMS hub rejects (crédits SerdiPay)', async () => {
    configGet.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'test';
      if (key === 'AFRISOFT_HUB_API_KEY') return 'test-key';
      if (key === 'AFRISOFT_HUB_APP_ID') return 'senga';
      if (key === 'AFRISOFT_SMS_HUB_URL') return 'https://sms.test.local';
      return undefined;
    });
    const prevFetch = global.fetch;
    const fetchMock = jest.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes('/v1/sms/send')) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ message: 'Crédit SMS SerdiPay insuffisant (403).' }),
          text: async () => 'Crédit SMS SerdiPay insuffisant (403).',
        };
      }
      if (href.includes('/internal/users/')) {
        return {
          ok: true,
          json: async () => ({ id: 'u1', email: 'fondateur@example.com' }),
        };
      }
      if (href.includes('/internal/email')) {
        return {
          ok: true,
          json: async () => ({ success: true, message: 'E-mail envoyé' }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    try {
      const otp = await service.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', '+243890000001', '+243890000001');
      expect(otp.channel).toBe('email');
      expect(otp.message).toMatch(/e-mail/i);
      expect(otp.deliveryHint).toMatch(/fo\*\*\*@example\.com|fondateur|example/i);
    } finally {
      (global as unknown as { fetch: typeof fetch | undefined }).fetch = prevFetch;
    }
  });

  it('reverseVirtualTreasuryFloat debits admin_adjust CREDITS only (idempotent)', async () => {
    const {
      MOVA_PLATFORM_USER_ID,
      REVERSE_VIRTUAL_TREASURY_FLOAT_REF,
      ADMIN_CLEAR_VIRTUAL_APPORT_3000_REF,
    } = await import('@mova/shared');
    // clearRefs loop: reverse_ref then admin_clear_3000
    prisma.walletTransaction.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    prisma.wallet.upsert.mockResolvedValue({
      id: 'pw1',
      userId: MOVA_PLATFORM_USER_ID,
      balanceCdf: 3000,
      heldBalanceCdf: 0,
    });
    prisma.wallet.findUnique.mockResolvedValue({
      id: 'pw1',
      userId: MOVA_PLATFORM_USER_ID,
      balanceCdf: 3000,
      heldBalanceCdf: 0,
    });
    // Promise.all: virtual credits, then prior clears
    prisma.walletTransaction.findMany
      .mockResolvedValueOnce([{ amountCdf: 3000 }])
      .mockResolvedValueOnce([]);
    tx.$queryRaw.mockResolvedValue([{ id: 'pw1', balanceCdf: 3000, heldBalanceCdf: 0 }]);
    tx.walletTransaction.findFirst.mockResolvedValue(null);
    tx.wallet.update.mockResolvedValue({
      id: 'pw1',
      userId: MOVA_PLATFORM_USER_ID,
      balanceCdf: 0,
      heldBalanceCdf: 0,
    });
    tx.walletTransaction.create.mockResolvedValue({});

    const first = await service.reverseVirtualTreasuryFloat();
    expect(first.amountCdf).toBe(3000);
    expect(first.alreadyApplied).toBe(false);
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { id: 'pw1' },
      data: { balanceCdf: { decrement: 3000 } },
    });
    expect(tx.walletTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'DEBIT',
          amountCdf: -3000,
          reference: REVERSE_VIRTUAL_TREASURY_FLOAT_REF,
        }),
      }),
    );

    jest.clearAllMocks();
    // Prod one-shot clear ref must short-circuit even if commissions already accrued
    prisma.walletTransaction.findFirst.mockResolvedValueOnce({
      id: 'done',
      reference: ADMIN_CLEAR_VIRTUAL_APPORT_3000_REF,
      type: 'DEBIT',
    });
    prisma.wallet.findUnique.mockResolvedValue({
      id: 'pw1',
      userId: MOVA_PLATFORM_USER_ID,
      balanceCdf: 12_000,
      heldBalanceCdf: 0,
    });
    const second = await service.reverseVirtualTreasuryFloat();
    expect(second.alreadyApplied).toBe(true);
    expect(second.amountCdf).toBe(0);
    expect(second.balanceCdf).toBe(12_000);
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });
  describe('payment holes (audit 2026-11)', () => {
    const hubEnv = (key: string) => {
      if (key === 'NODE_ENV') return 'test';
      if (key === 'AFRISOFT_HUB_API_KEY') return 'test-key';
      if (key === 'AFRISOFT_HUB_APP_ID') return 'senga';
      if (key === 'AFRISOFT_PAY_HUB_URL') return 'https://pay.test.local';
      if (key === 'AFRISOFT_SMS_HUB_URL') return 'https://sms.test.local';
      return undefined;
    };

    it('sends the withdrawal code to the account phone, not to the payout number', async () => {
      configGet.mockImplementation(hubEnv);
      const prevFetch = global.fetch;
      const fetchMock = jest.fn(async (_url: unknown, _init?: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true }) }));
      (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
      try {
        const otp = await service.requestWithdrawOtp('u1', 2300, 'ORANGE_MONEY', '+243890000009', '+243890000001');
        expect(otp.channel).toBe('sms');
        expect(otp.message).toMatch(/243890000001/);
        const smsCall = fetchMock.mock.calls.find((c: unknown[]) => String(c[0]).includes('/sms'));
        const body = JSON.parse(String((smsCall?.[1] as { body?: string })?.body ?? '{}'));
        expect(JSON.stringify(body)).toContain('890000001');
        expect(JSON.stringify(body.phone ?? body.to ?? '')).not.toContain('890000009');
      } finally {
        (global as unknown as { fetch: typeof fetch | undefined }).fetch = prevFetch;
      }
    });

    it('driver app: no code only towards the account own number', async () => {
      tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 5000, heldBalanceCdf: 0 }]);
      tx.wallet.update.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 2700 });
      const own = await service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001', {
        accountPhone: '+243890000001',
        ownNumberWithoutOtp: true,
      });
      expect(own.success).toBe(true);
      await expect(
        service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000009', {
          accountPhone: '+243890000001',
          ownNumberWithoutOtp: true,
        }),
      ).rejects.toMatchObject({ response: { message: expect.stringMatching(/Code OTP requis/i) } });
    });

    it('keeps the debit when the hub answer is lost (no double payout)', async () => {
      configGet.mockImplementation(hubEnv);
      tx.$queryRaw.mockResolvedValue([{ id: 'w1', balanceCdf: 5000, heldBalanceCdf: 0 }]);
      tx.wallet.update.mockResolvedValue({ id: 'w1', userId: 'u1', balanceCdf: 2700 });
      prisma.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
      const prevFetch = global.fetch;
      (global as unknown as { fetch: typeof fetch }).fetch = jest.fn(async () => {
        throw new Error('socket hang up');
      }) as unknown as typeof fetch;
      try {
        const result = await service.withdrawToMobileMoney('u1', 2300, 'ORANGE_MONEY', '+243890000001', {
          skipOtp: true,
        });
        expect(result).toMatchObject({ success: true, unconfirmed: true, pendingMobileMoney: true });
        // one debit, no rollback credit
        expect(tx.wallet.update).toHaveBeenCalledTimes(1);
        expect(tx.wallet.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: { balanceCdf: { decrement: 2300 } } }),
        );
        expect(prisma.walletTransaction.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: { description: expect.stringContaining('à vérifier auprès du hub') },
          }),
        );
      } finally {
        (global as unknown as { fetch: typeof fetch | undefined }).fetch = prevFetch;
      }
    });

    it('credits a top-up confirmed after the user tapped Annuler', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 'tx1',
        walletId: 'w1',
        amountCdf: 5000,
        type: 'TOPUP_FAILED',
        reference: 'pay_late',
        description: "Recharge ORANGE_MONEY en attente — annulée par l'utilisateur",
        wallet: { balanceCdf: 0 },
      });
      tx.walletTransaction.updateMany.mockResolvedValue({ count: 1 });
      tx.wallet.update.mockResolvedValue({ id: 'w1', balanceCdf: 5000 });
      const result = await service.completePendingTopUp('pay_late', 'COMPLETED', undefined, [], 5000);
      expect(result).toMatchObject({ found: true, status: 'COMPLETED', balanceCdf: 5000 });
      expect(tx.wallet.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { balanceCdf: { increment: 5000 } } });
    });

    it('does not credit a top-up the operator refused', async () => {
      prisma.walletTransaction.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 'tx2',
        walletId: 'w1',
        amountCdf: 5000,
        type: 'TOPUP_FAILED',
        reference: 'pay_refused',
        description: 'Solde insuffisant',
        wallet: { balanceCdf: 0 },
      });
      const result = await service.completePendingTopUp('pay_refused', 'COMPLETED', undefined, [], 5000);
      expect(result).toMatchObject({ alreadyFinal: true, status: 'FAILED' });
      expect(tx.wallet.update).not.toHaveBeenCalled();
    });
  });
});
