import { HubPaymentsService } from './hub-payments.service';

describe('HubPaymentsService.finalizeFromAggregator amount check', () => {
  const apps = { get: () => null };
  const config = { get: () => undefined };
  const prisma = {
    hubPayment: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };

  const service = new HubPaymentsService(
    prisma as never,
    config as never,
    apps as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(service, 'notifyApp').mockResolvedValue(false);
  });

  it('unsigned callbacks match only the aggregator ref, never hub id / reference', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue(null);

    const result = await service.finalizeFromAggregator('hub-forged', 'COMPLETED', undefined, undefined, {
      aggregatorRefOnly: true,
    });

    expect(result).toEqual({ found: false });
    expect(prisma.hubPayment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { providerRef: { in: expect.arrayContaining(['hub-forged']) } } }),
    );
    expect(prisma.hubPayment.updateMany).not.toHaveBeenCalled();
  });

  it('unsigned callbacks ignore rows whose providerRef fell back to the hub id', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue({
      id: 'hub-9',
      reference: 'senga_topup_x',
      amountCdf: 5000,
      purpose: 'topup',
      status: 'PENDING',
      completedAt: null,
      notifiedAt: null,
      providerRef: 'hub-9',
    });

    const result = await service.finalizeFromAggregator('hub-9', 'COMPLETED', undefined, undefined, {
      aggregatorRefOnly: true,
    });

    expect(result).toEqual({ found: false });
    expect(prisma.hubPayment.updateMany).not.toHaveBeenCalled();
  });

  it('marks FAILED when paid amount ≠ expected (underpay)', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue({
      id: 'hub-1',
      reference: 'senga_pay_ride1',
      amountCdf: 8500,
      purpose: 'pay',
      status: 'PENDING',
      completedAt: null,
      notifiedAt: null,
      providerRef: 'SD1',
    });
    prisma.hubPayment.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.finalizeFromAggregator('SD1', 'COMPLETED', undefined, 5000);

    expect(result).toMatchObject({ found: true, status: 'FAILED' });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          failureReason: expect.stringContaining('insuffisant'),
        }),
      }),
    );
  });

  it('marks FAILED when paid amount ≠ expected (overpay, fail-closed)', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue({
      id: 'hub-2',
      reference: 'senga_pay_ride2',
      amountCdf: 8500,
      purpose: 'pay',
      status: 'PENDING',
      completedAt: null,
      notifiedAt: null,
      providerRef: 'SD2',
    });
    prisma.hubPayment.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.finalizeFromAggregator('SD2', 'COMPLETED', undefined, 9000);

    expect(result).toMatchObject({ found: true, status: 'FAILED' });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          failureReason: expect.stringContaining('supérieur'),
        }),
      }),
    );
  });

  it('completes C2B when paid is intended + small operator fee (2366 vs 2300)', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue({
      id: 'hub-fee',
      reference: 'senga_topup_1',
      amountCdf: 2300,
      purpose: 'topup',
      status: 'PENDING',
      completedAt: null,
      notifiedAt: null,
      providerRef: 'sp_SD2609053C7J9',
    });
    prisma.hubPayment.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.finalizeFromAggregator('SD2609053C7J9', 'COMPLETED', undefined, 2366);

    expect(result).toMatchObject({ found: true, status: 'COMPLETED' });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPLETED', failureReason: null }),
      }),
    );
  });

  it('completes when confirmed amount matches', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue({
      id: 'hub-3',
      reference: 'senga_pay_ride3',
      amountCdf: 8500,
      purpose: 'pay',
      status: 'PENDING',
      completedAt: null,
      notifiedAt: null,
      providerRef: 'SD3',
    });
    prisma.hubPayment.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.finalizeFromAggregator('SD3', 'COMPLETED', undefined, 8500);

    expect(result).toMatchObject({ found: true, status: 'COMPLETED' });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPLETED', failureReason: null }),
      }),
    );
  });
});

describe('HubPaymentsService.create — réserve avant agrégateur', () => {
  const apps = { get: () => null, isEnabled: () => true };
  const config = { get: jest.fn(() => undefined) };
  const prisma = {
    hubPayment: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const service = new HubPaymentsService(prisma as never, config as never, apps as never);

  const dto = {
    app_id: 'senga',
    amount_cdf: 2300,
    currency: 'CDF',
    phone: '+243812345678',
    telecom: 'MP',
    reference: 'senga_topup_unique_1',
    purpose: 'topup',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.hubPayment.findFirst.mockResolvedValue(null);
    prisma.hubPayment.findUnique.mockResolvedValue(null);
  });

  it('réserve la ligne hub avant l’appel agrégateur (échec config → FAILED, pas de 2e C2B)', async () => {
    prisma.hubPayment.create.mockResolvedValue({
      id: 'pay_reserved',
      appId: 'senga',
      reference: dto.reference,
      status: 'PENDING',
      providerRef: 'pay_reserved',
      amountCdf: 2300,
      telecom: 'MP',
      completedAt: null,
      failureReason: null,
    });
    prisma.hubPayment.update.mockResolvedValue({});

    await expect(service.createCollect('senga', dto)).rejects.toMatchObject({
      response: { code: 'HUB_GATEWAY' },
    });
    expect(prisma.hubPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reference: dto.reference,
          status: 'PENDING',
          amountCdf: 2300,
        }),
      }),
    );
    expect(prisma.hubPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay_reserved' },
        data: expect.objectContaining({ status: 'FAILED' }),
      }),
    );
  });

  it('accepte une collecte en USD et garde la devise sur la ligne hub', async () => {
    prisma.hubPayment.create.mockResolvedValue({
      id: 'pay_usd', appId: 'senga', reference: 'senga_usdtest_abc12345', status: 'PENDING',
      providerRef: 'pay_usd', amountCdf: 1, currency: 'USD', telecom: 'MP', completedAt: null, failureReason: null,
    });
    prisma.hubPayment.update.mockResolvedValue({});
    await expect(
      service.createCollect('senga', { ...dto, amount_cdf: 1, currency: 'USD', reference: 'senga_usdtest_abc12345' }),
    ).rejects.toMatchObject({ response: { code: 'HUB_GATEWAY' } });
    expect(prisma.hubPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amountCdf: 1, currency: 'USD' }) }),
    );
  });

  it('refuse moins de 500 FC en CDF', async () => {
    await expect(service.createCollect('senga', { ...dto, amount_cdf: 100 })).rejects.toMatchObject({
      response: { code: 'HUB_AMOUNT' },
    });
    expect(prisma.hubPayment.create).not.toHaveBeenCalled();
  });

  it('conflit unique (retry concurrent) : renvoie l’existant sans 2e C2B', async () => {
    prisma.hubPayment.create.mockRejectedValue({ code: 'P2002' });
    prisma.hubPayment.findUnique.mockResolvedValue({
      id: 'pay_existing',
      appId: 'senga',
      reference: dto.reference,
      status: 'PENDING',
      providerRef: 'pay_existing',
      amountCdf: 2300,
      telecom: 'MP',
      completedAt: null,
      failureReason: null,
    });

    const result = await service.createCollect('senga', dto);
    expect(result.statusCode).toBe(200);
    expect(result.body.payment_id).toBe('pay_existing');
    expect(prisma.hubPayment.update).not.toHaveBeenCalled();
  });
});

describe('HubPaymentsService USD with cents', () => {
  const apps = { get: () => null };
  const config = { get: () => undefined };
  const prisma = {
    hubPayment: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const service = new HubPaymentsService(prisma as never, config as never, apps as never);
  const usdRow = (amountCdf: unknown) => ({
    id: 'hub-usd',
    reference: 'afrisoft-shop_order_1',
    amountCdf,
    currency: 'USD',
    purpose: 'order',
    status: 'PENDING',
    completedAt: null,
    notifiedAt: null,
    providerRef: 'SDUSD',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(service, 'notifyApp').mockResolvedValue(false);
    prisma.hubPayment.updateMany.mockResolvedValue({ count: 1 });
  });

  it('completes 12,50 $ when SerdiPay confirms 12.5 (raw amount, stored as a decimal)', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue(usdRow('12.50'));
    // The shared CDF parser would have read 12.5 as 12 500: the raw value is what counts.
    await service.finalizeFromAggregator('SDUSD', 'COMPLETED', undefined, 12500, { confirmedAmountRaw: 12.5 });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED', failureReason: null }) }),
    );
  });

  it('completes a whole-dollar payment (25 $ is not 25 000)', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue(usdRow('25.00'));
    await service.finalizeFromAggregator('SDUSD', 'COMPLETED', undefined, 25000, { confirmedAmountRaw: 25 });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) }),
    );
  });

  it('fails a USD underpay by a few cents, message in dollars', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue(usdRow('12.50'));
    await service.finalizeFromAggregator('SDUSD', 'COMPLETED', undefined, undefined, { confirmedAmountRaw: '12.40' });
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          failureReason: 'Montant Mobile Money insuffisant (12.40 USD) — attendu 12.50 USD. Paiement non validé.',
        }),
      }),
    );
  });

  it('without the raw amount, a USD row does not trust the CDF-parsed value', async () => {
    prisma.hubPayment.findFirst.mockResolvedValue(usdRow('25.00'));
    await service.finalizeFromAggregator('SDUSD', 'COMPLETED', undefined, 25000);
    expect(prisma.hubPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) }),
    );
  });

  it('returns amounts as numbers with the currency', async () => {
    prisma.hubPayment.findUnique.mockResolvedValue({ ...usdRow('12.50'), appId: 'afrisoft-shop', telecom: 'OM', failureReason: null });
    const view = await service.getById('afrisoft-shop', 'hub-usd');
    expect(view).toMatchObject({ amount_cdf: 12.5, currency: 'USD' });
  });

  it('refuses francs with decimals before calling any aggregator', async () => {
    prisma.hubPayment.findUnique.mockResolvedValue(null);
    await expect(
      service.createCollect('afrisoft-shop', {
        app_id: 'afrisoft-shop',
        amount_cdf: 1500.5,
        currency: 'CDF',
        phone: '243890000001',
        telecom: 'OM',
        reference: 'afrisoft-shop_order_2',
      } as never),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'HUB_AMOUNT' }) });
    expect(prisma.hubPayment.create).not.toHaveBeenCalled();
  });
});
