jest.mock('@mova/shared', () => {
  const actual = jest.requireActual('@mova/shared');
  return {
    ...actual,
    isAfrisoftPayHubClientConfigured: jest.fn(() => true),
    afrisoftPayHubInitiate: jest.fn(async () => ({ success: true, status: 'PENDING', message: 'ok' })),
    afrisoftPayHubGetStatus: jest.fn(async () => ({ success: true, status: 'COMPLETED' })),
  };
});

import { afrisoftPayHubInitiate } from '@mova/shared';
import { SerdiPayUsdTestService } from './serdipay-usd-test.service';

describe('SerdiPayUsdTestService', () => {
  const service = new SerdiPayUsdTestService({ get: () => undefined } as never);
  const initiate = afrisoftPayHubInitiate as jest.Mock;

  beforeEach(() => initiate.mockClear());

  it('collects USD by default (C2B, senga_usdtest_)', async () => {
    const out = await service.start({ phone: '+243810000001', provider: 'MPESA', amountUsd: 1 });
    expect(initiate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'C2B', currency: 'USD', amountCdf: 1 }));
    expect(out.reference).toMatch(/^senga_usdtest_/);
    expect(out.direction).toBe('COLLECT');
  });

  it('pays out USD from the merchant balance (B2C, senga_usdtestout_)', async () => {
    const out = await service.start({ phone: '+243810000001', provider: 'MPESA', amountUsd: 1, direction: 'PAYOUT' });
    expect(initiate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'B2C', currency: 'USD' }));
    expect(out.reference).toMatch(/^senga_usdtestout_/);
    await expect(service.status(out.reference)).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('refuses more than 5 $ and other references', async () => {
    await expect(service.start({ phone: '+243810000001', provider: 'MPESA', amountUsd: 6 })).rejects.toBeDefined();
    await expect(service.status('senga_topup_abc')).rejects.toBeDefined();
  });
});
