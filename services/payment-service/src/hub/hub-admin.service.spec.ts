import { HubAdminService, hubAdminAppIds, maskPhone } from './hub-admin.service';

describe('HubAdminService', () => {
  const prisma = {
    hubPayment: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
  };
  const make = (admins?: string) => new HubAdminService(prisma as never, { get: () => admins } as never);

  beforeEach(() => jest.clearAllMocks());

  it('only lets the back-office apps in (default senga)', () => {
    expect(() => make().assertAdmin('senga')).not.toThrow();
    expect(() => make().assertAdmin('yabisovip')).toThrow();
    expect(() => make().assertAdmin(undefined)).toThrow();
    expect(() => make('senga,afrisoftshop').assertAdmin('afrisoftshop')).not.toThrow();
    expect([...hubAdminAppIds(' ')]).toEqual(['senga']);
  });

  it('masks phone numbers in the list', async () => {
    expect(maskPhone('+243812345678')).toBe('+243812…78');
    prisma.hubPayment.findMany.mockResolvedValueOnce([
      {
        id: 'p1', appId: 'yabisovip', kind: 'COLLECT', reference: 'r1', purpose: 'pay', amountCdf: 2300, currency: 'CDF',
        telecom: 'MP', phone: '+243812345678', status: 'COMPLETED', failureReason: null,
        createdAt: new Date('2026-12-01T10:00:00Z'), completedAt: null,
      },
    ]);
    prisma.hubPayment.count.mockResolvedValueOnce(1);
    const out = await make().list({ app: 'YabisoVip', status: 'completed', take: '500' });
    expect(out.items[0].phone).toBe('+243812…78');
    expect(out.take).toBe(200);
    expect(prisma.hubPayment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ appId: 'yabisovip', status: 'COMPLETED' }) }),
    );
  });

  it('sums completed money per operator separately', async () => {
    await make().summary({ from: '2026-12-01', to: '2026-12-31' });
    const telecomCall = prisma.hubPayment.groupBy.mock.calls.find((c) => c[0].by.includes('telecom'));
    expect(telecomCall[0].where.status).toBe('COMPLETED');
    expect(telecomCall[0].where.createdAt.gte).toBeInstanceOf(Date);
  });
});
