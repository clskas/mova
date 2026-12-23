import { HealthController } from './health.controller';

describe('GET /health/ip', () => {
  const call = (headers: Record<string, string>) => new HealthController().ip({ headers, ip: '10.0.0.1' } as never);

  it('gives the address used by the per-IP limits', () => {
    expect(call({ 'cf-connecting-ip': '41.243.0.1', 'x-forwarded-for': '41.243.0.1, 172.70.0.1' })).toEqual({
      ip: '41.243.0.1',
      cfConnectingIp: '41.243.0.1',
      trueClientIp: null,
      forwardedFor: '41.243.0.1, 172.70.0.1',
    });
    expect(call({}).ip).toBe('10.0.0.1');
  });
});
