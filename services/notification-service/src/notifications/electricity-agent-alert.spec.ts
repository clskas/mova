import { AdminPermission, type ElectricityAgentAlertPayload } from '@mova/shared';
import { PushInternalController } from '../push/push-internal.controller';
import { PushTokensService } from '../push/push-tokens.service';
import { WebPushService } from '../push/web-push.service';
import { NotificationsService } from './notifications.service';

const accounts: Record<string, { status: string; effectivePermissions: string[] }> = {
  beni: { status: 'ACTIVE', effectivePermissions: [AdminPermission.ELECTRICITY_WRITE] },
  butembo: { status: 'ACTIVE', effectivePermissions: [AdminPermission.ELECTRICITY_WRITE] },
  removed: { status: 'ACTIVE', effectivePermissions: [] },
  suspended: { status: 'SUSPENDED', effectivePermissions: [AdminPermission.ELECTRICITY_WRITE] },
};
const base: ElectricityAgentAlertPayload = { kind: 'PAID', orderId: 'o1', amountLabel: '10 $', cityName: 'Beni' };

function setup(configured = true) {
  const webPush = { isConfigured: () => configured, sendToUsers: jest.fn().mockResolvedValue(1) };
  const tokens = { userIdsOfFlavor: jest.fn().mockResolvedValue(Object.keys(accounts)) };
  const svc = new NotificationsService({} as never, {} as never, {} as never, {} as never, webPush as never, tokens as never);
  return { svc, webPush, tokens };
}

describe('Enka agent alerts', () => {
  beforeEach(() => {
    global.fetch = jest.fn(async (url: unknown) => {
      const id = String(url).split('/').pop() ?? '';
      return { ok: Boolean(accounts[id]), json: async () => accounts[id] };
    }) as never;
  });

  it('tells the agents of the city who still have the right', async () => {
    const { svc, webPush } = setup();
    await svc.onElectricityAgentAlert({ ...base, excludeUserIds: ['butembo'] });
    expect(webPush.sendToUsers).toHaveBeenCalledTimes(1);
    expect(webPush.sendToUsers).toHaveBeenCalledWith(
      ['beni'],
      'enka_agent',
      expect.objectContaining({ title: 'Nouvelle commande de courant', body: '10 $ (Beni) : à traiter.', url: '/courant-enka' }),
    );
  });

  it('tells only the chosen agent of a transfer, any city', async () => {
    const { svc, webPush } = setup();
    await svc.onElectricityAgentAlert({ ...base, kind: 'TRANSFER', agentUserId: 'butembo', excludeUserIds: ['butembo'] });
    expect(webPush.sendToUsers.mock.calls[0][0]).toEqual(['butembo']);
  });

  it('sends nothing to a removed agent, nor without the server keys', async () => {
    const a = setup();
    await a.svc.onElectricityAgentAlert({ ...base, kind: 'CHAT', agentUserId: 'removed' });
    expect(a.webPush.sendToUsers).not.toHaveBeenCalled();
    const b = setup(false);
    await b.svc.onElectricityAgentAlert(base);
    expect(b.tokens.userIdsOfFlavor).not.toHaveBeenCalled();
  });
});

describe('device registration', () => {
  const sub = JSON.stringify({ endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } });

  it('keeps only real browser subscriptions', async () => {
    const tokens = { register: jest.fn() };
    const ctrl = new PushInternalController(tokens as never, { isConfigured: () => true } as never);
    expect(await ctrl.register({ userId: 'beni', token: 'abc' })).toEqual({ registered: false });
    expect(await ctrl.register({ userId: 'beni', token: sub.replace('https', 'http') })).toEqual({ registered: false });
    expect(tokens.register).not.toHaveBeenCalled();
    expect(await ctrl.register({ userId: 'beni', token: sub })).toEqual({ registered: true });
    expect(tokens.register).toHaveBeenCalledWith('beni', sub, 'web', 'enka_agent');
    expect(WebPushService.isSubscription('')).toBe(false);
  });

  it('never gives browser subscriptions to FCM', async () => {
    const prisma = { pushDevice: { findMany: jest.fn().mockResolvedValue([{ token: sub }, { token: 'fcm-1' }]) } };
    const tokens = new PushTokensService(prisma as never);
    expect(await tokens.tokensForUsersAnyFlavor(['u'])).toEqual(['fcm-1']);
    expect(await tokens.tokensWithoutCallRing(['u'])).toEqual(['fcm-1']);
  });
});
