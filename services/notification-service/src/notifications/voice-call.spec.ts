import { VOICE_CALL_CHAT_ENDED, VOICE_CALL_CHAT_START, type VoiceCallPayload } from '@mova/shared';
import { buildCallMessage, CALL_PUSH_TTL_SECONDS } from '../push/fcm-push.service';
import { NotificationsService } from './notifications.service';

function setup() {
  const fcm = { isConfigured: () => true, sendToTokens: jest.fn().mockResolvedValue(undefined) };
  const tokens = {
    callRingTokens: jest.fn(async (_userId: string, flavor: string) =>
      flavor === 'passenger'
        ? [
            { token: 'pax-android', platform: 'android' },
            { token: 'pax-ios', platform: 'ios' },
          ]
        : [{ token: 'drv-android', platform: 'android' }],
    ),
    tokensWithoutCallRing: jest.fn().mockResolvedValue(['old-driver']),
    tokensForUsersAnyFlavor: jest.fn().mockResolvedValue(['any']),
  };
  const prisma = { notification: { create: jest.fn().mockResolvedValue({}) } };
  const svc = new NotificationsService(prisma as never, {} as never, {} as never, fcm as never, {} as never, tokens as never);
  return { svc, fcm, tokens };
}

const call: VoiceCallPayload = {
  action: 'start',
  scope: 'ride',
  threadId: 'ride-1',
  senderId: 'driver-1',
  senderRole: 'driver',
  passengerId: 'pax-1',
  driverId: 'driver-1',
  ts: 1000,
};

describe('voice call push', () => {
  it('rings the passenger only, never the caller', async () => {
    const { svc, fcm, tokens } = setup();
    await svc.onVoiceCall(call);
    expect(tokens.callRingTokens).toHaveBeenCalledTimes(1);
    expect(tokens.callRingTokens).toHaveBeenCalledWith('pax-1', 'passenger');
    expect(fcm.sendToTokens).toHaveBeenCalledWith(
      ['pax-android'],
      expect.objectContaining({
        body: 'Votre chauffeur vous appelle — touchez pour répondre.',
        data: expect.objectContaining({ type: 'CALL', kind: 'ride', threadId: 'ride-1', callTs: '1000' }),
      }),
      { profile: 'call', platform: 'android' },
    );
  });

  it('stops the ringing when the caller hangs up', async () => {
    const { svc, fcm } = setup();
    await svc.onVoiceCall({ ...call, action: 'stop' });
    expect(fcm.sendToTokens).toHaveBeenCalledWith(
      ['pax-android'],
      expect.objectContaining({ body: 'Appel manqué.', data: expect.objectContaining({ type: 'CALL_STOP' }) }),
      { profile: 'callStop', platform: 'android' },
    );
    expect(fcm.sendToTokens).toHaveBeenCalledWith(
      ['pax-ios'],
      expect.objectContaining({ body: VOICE_CALL_CHAT_ENDED }),
      { profile: 'callStop', platform: 'ios' },
    );
  });

  it('a restaurant call rings both the courier and the customer', async () => {
    const { svc, tokens } = setup();
    await svc.onVoiceCall({ ...call, scope: 'delivery', senderId: 'resto-1', senderRole: 'partner' });
    expect(tokens.callRingTokens.mock.calls).toEqual([
      ['driver-1', 'driver'],
      ['pax-1', 'passenger'],
    ]);
  });

  it('older apps get one alert with the ringtone, and no second push goes to the new ones', async () => {
    const { svc, fcm, tokens } = setup();
    await svc.onChatMessage({
      kind: 'ride', threadId: 'ride-1', messageId: 'm', senderId: 'pax-1', senderRole: 'passenger',
      recipientIds: ['driver-1'], text: VOICE_CALL_CHAT_START,
    });
    expect(fcm.sendToTokens).toHaveBeenCalledTimes(1);
    expect(fcm.sendToTokens).toHaveBeenCalledWith(['old-driver'], expect.anything(), { profile: 'callAlert' });
    expect(tokens.tokensForUsersAnyFlavor).not.toHaveBeenCalled();
  });

  it('a normal chat message still goes to every device', async () => {
    const { svc, fcm } = setup();
    await svc.onChatMessage({
      kind: 'ride', threadId: 'ride-1', messageId: 'm', senderId: 'pax-1', senderRole: 'passenger',
      recipientIds: ['driver-1'], text: 'Bonjour',
    });
    expect(fcm.sendToTokens).toHaveBeenCalledWith(['any'], expect.anything(), { profile: 'chat' });
  });

  it('Android gets data only with a short life; iOS a visible alert that expires', () => {
    const msg = { title: 'T', body: 'B' };
    const android = buildCallMessage('t', msg, { threadId: 'x' }, 'start', 'android') as Record<string, any>;
    expect(android.notification).toBeUndefined();
    expect(android.android).toEqual({ priority: 'high', ttl: `${CALL_PUSH_TTL_SECONDS}s` });
    const ios = buildCallMessage('t', msg, { threadId: 'x' }, 'start', 'ios', 10_000) as Record<string, any>;
    expect(ios.apns.headers).toMatchObject({ 'apns-collapse-id': 'call-x', 'apns-expiration': '50' });
    expect(ios.apns.payload.aps.sound).toBe('senga_job.caf');
    const stop = buildCallMessage('t', msg, { threadId: 'x' }, 'stop', 'ios') as Record<string, any>;
    expect(stop.apns.headers['apns-collapse-id']).toBe('call-x');
    expect(stop.apns.payload.aps.sound).toBeUndefined();
  });
});
