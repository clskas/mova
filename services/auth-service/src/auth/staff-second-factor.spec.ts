import { MovaErrorCode, UserRole, UserStatus } from '@mova/shared';
import { AuthService } from './auth.service';
import { resetStaffSecondFactorSwitch } from './staff-second-factor.service';
import { isSmsPurposeAllowed } from './sms.providers';
import { hashLocalPin } from './local-pin.util';
import { assertStaffFreshLogin } from './staff-fresh-login.guard';

/** Small in-memory Redis: only what the second factor uses. */
function fakeRedis() {
  const data = new Map<string, string>();
  const client = {
    get: async (k: string) => data.get(k) ?? null,
    set: async (k: string, v: string) => (data.set(k, v), 'OK'),
    del: async (k: string) => (data.delete(k) ? 1 : 0),
    multi: () => {
      const results: [null, number][] = [];
      const chain = {
        incrby: (k: string, by: number) => {
          const n = Number(data.get(k) ?? 0) + by;
          data.set(k, String(n));
          results.push([null, n]);
          return chain;
        },
        expire: () => (results.push([null, 1]), chain),
        exec: async () => results,
      };
      return chain;
    },
  };
  return { data, client, publish: jest.fn() };
}

/** Position of the super admin's switch, as ride-service answers it. */
const setSwitch = (body: unknown, ok = true) => {
  resetStaffSecondFactorSwitch();
  global.fetch = jest.fn().mockResolvedValue({ ok, json: async () => body }) as never;
};

const PIN = '739154';
const owner = {
  id: 'admin-1',
  phone: '+243811111111',
  email: 'admin@example.com',
  role: UserRole.SUPER_ADMIN,
  status: UserStatus.ACTIVE,
  localPinHash: hashLocalPin(PIN),
  googleId: 'gid',
  appleId: null as string | null,
  firstName: 'Test',
  lastName: 'Admin',
};

describe('second code for staff', () => {
  let user: typeof owner & { localPinHash: string | null; phone: string | null; email: string | null };
  let redis: ReturnType<typeof fakeRedis>;
  let sms: { sendOtp: jest.Mock; sendSms: jest.Mock };
  let mailer: { sendOtp: jest.Mock; sendNotice: jest.Mock };
  let jwt: { sign: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    delete process.env.ADMIN_SECOND_FACTOR;
    setSwitch({ adminSecurity: { secondFactor: true } });
    user = { ...owner };
    redis = fakeRedis();
    sms = {
      sendOtp: jest.fn().mockResolvedValue({ success: true }),
      sendSms: jest.fn().mockResolvedValue({ success: true }),
    };
    mailer = {
      sendOtp: jest.fn().mockResolvedValue({ success: true }),
      sendNotice: jest.fn().mockResolvedValue({ success: true }),
    };
    jwt = { sign: jest.fn().mockReturnValue('jwt') };
    const prisma = {
      user: {
        findUnique: jest.fn(async () => user),
        findFirst: jest.fn(async () => user),
        findMany: jest.fn(async () => [user]),
        update: jest.fn(async () => user),
      },
      otpCode: {
        findFirst: jest.fn(async () => ({ id: 'otp' })),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const google = {
      verify: jest.fn().mockResolvedValue({ googleId: 'gid', email: 'admin@example.com', emailVerified: true }),
    };
    service = new AuthService(
      prisma as never, jwt as never, { get: jest.fn() } as never, redis as never, sms as never,
      google as never, {} as never, mailer as never,
    );
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 }) as jest.Mock;
  });

  const claims = () => jwt.sign.mock.calls[jwt.sign.mock.calls.length - 1][0];
  const smsCode = () => sms.sendOtp.mock.calls[sms.sendOtp.mock.calls.length - 1][1] as string;
  const actionCode = () => (sms.sendSms.mock.calls[sms.sendSms.mock.calls.length - 1][1] as string).match(/\d{6}/)![0];
  const wrong = (code: string) => (code === '111111' ? '222222' : '111111');
  const pinLogin = async () =>
    (await service.loginWithPin('+243811111111', PIN, UserRole.ADMIN as never)) as { challengeId: string; accessToken?: string; otpChannel: string };

  it('a PIN alone never opens the admin: a code goes by SMS, then the session is marked', async () => {
    const first = await pinLogin();
    expect(first.accessToken).toBeUndefined();
    expect(jwt.sign).not.toHaveBeenCalled();
    expect(first.otpChannel).toBe('sms');
    const done = await service.verifyStaffLogin(first.challengeId, smsCode());
    expect(done.accessToken).toBe('jwt');
    expect(claims().mfa).toBe(true);
    await expect(service.verifyStaffLogin(first.challengeId, smsCode())).rejects.toMatchObject({
      code: MovaErrorCode.AUTH_EXPIRED_OTP,
    });
  });

  it('the code itself is never stored in clear', async () => {
    await pinLogin();
    expect([...redis.data.values()].join()).not.toContain(smsCode());
  });

  it('passenger app: same account signs in without the admin mark', async () => {
    const res = await service.loginWithPin('+243811111111', PIN, UserRole.PASSENGER as never);
    expect(res).toHaveProperty('accessToken');
    expect(claims().mfa).toBeUndefined();
  });

  it('no role given: no admin mark either', async () => {
    await service.loginWithPin('+243811111111', PIN);
    expect(claims().mfa).toBeUndefined();
  });

  it('SMS first asks for an e-mail code, not another SMS', async () => {
    const res = (await service.verifyOtp('+243811111111', '847291', UserRole.ADMIN as never)) as { otpChannel: string };
    expect(res.otpChannel).toBe('email');
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('SMS first without e-mail asks for the PIN, with the usual PIN lock', async () => {
    user.email = null;
    const res = (await service.verifyOtp('+243811111111', '847291', UserRole.ADMIN as never)) as {
      otpChannel: string;
      challengeId: string;
    };
    expect(res.otpChannel).toBe('pin');
    for (let i = 0; i < 5; i++) {
      await expect(service.verifyStaffLogin(res.challengeId, '000001')).rejects.toMatchObject({ code: MovaErrorCode.AUTH_INVALID_PIN });
    }
    await expect(service.verifyStaffLogin(res.challengeId, PIN)).rejects.toMatchObject({ code: MovaErrorCode.AUTH_PIN_LOCKED });
    // A new SMS must not give new PIN tries.
    const again = (await service.verifyOtp('+243811111111', '847291', UserRole.ADMIN as never)) as { challengeId: string };
    await expect(service.verifyStaffLogin(again.challengeId, PIN)).rejects.toMatchObject({ code: MovaErrorCode.AUTH_PIN_LOCKED });
  });

  it('Google first asks for an SMS code and never offers the same mailbox', async () => {
    const res = (await service.loginWithGoogle('t', UserRole.ADMIN as never)) as { otpChannel: string; canEmail: boolean; challengeId: string };
    expect(res).toMatchObject({ otpChannel: 'sms', canEmail: false });
    await expect(service.resendStaffLogin(res.challengeId)).rejects.toBeDefined();
  });

  it('new account with one single way in may enter to create its PIN', async () => {
    user.email = null;
    user.localPinHash = null as never;
    const res = await service.verifyOtp('+243811111111', '847291', UserRole.ADMIN as never);
    expect(res).toHaveProperty('accessToken');
  });

  it('SMS out of order: falls back to e-mail; both out: refused', async () => {
    sms.sendOtp.mockResolvedValue({ success: false, message: 'x' });
    expect((await pinLogin()).otpChannel).toBe('email');
    mailer.sendOtp.mockResolvedValue({ success: false, message: 'x' });
    await expect(pinLogin()).rejects.toMatchObject({ status: 503 });
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('« pas de SMS » : the e-mail code replaces the SMS one', async () => {
    const first = await pinLogin();
    const old = smsCode();
    await service.resendStaffLogin(first.challengeId);
    const mailed = mailer.sendOtp.mock.calls[0][1] as string;
    if (mailed !== old) await expect(service.verifyStaffLogin(first.challengeId, old)).rejects.toBeDefined();
    await expect(service.verifyStaffLogin(first.challengeId, mailed)).resolves.toHaveProperty('accessToken');
  });

  it('locks after 6 wrong codes, even with a new challenge', async () => {
    const first = await pinLogin();
    const good = smsCode();
    for (let i = 0; i < 6; i++) await expect(service.verifyStaffLogin(first.challengeId, wrong(good))).rejects.toBeDefined();
    await expect(service.verifyStaffLogin(first.challengeId, good)).rejects.toMatchObject({ code: MovaErrorCode.AUTH_PIN_LOCKED });
    await expect(pinLogin()).rejects.toMatchObject({ code: MovaErrorCode.AUTH_PIN_LOCKED });
  });

  it('Redis down: refused, never let in', async () => {
    redis.client.multi = () => {
      throw new Error('down');
    };
    await expect(pinLogin()).rejects.toMatchObject({ status: 503 });
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('emergency switch opens the console without a code', async () => {
    process.env.ADMIN_SECOND_FACTOR = 'off';
    expect(await pinLogin()).toHaveProperty('accessToken');
    expect(claims().mfa).toBe(true);
  });

  it('switched off by the super admin: no code to sign in nor for a money move, ceilings stay', async () => {
    setSwitch({ adminSecurity: { secondFactor: false } });
    expect(await pinLogin()).toHaveProperty('accessToken');
    const move = { userId: 'admin-1', binding: 'b', label: 'retrait', currency: 'CDF' as const };
    expect(await service.confirmStaffAction({ ...move, amount: 50_000 })).toEqual({ ok: true });
    await expect(service.confirmStaffAction({ ...move, amount: 6_000_000 })).rejects.toMatchObject({ status: 403 });
    expect(sms.sendSms).not.toHaveBeenCalled();
  });

  it('moving the switch takes a code even while it is off', async () => {
    setSwitch({ adminSecurity: { secondFactor: false } });
    expect(await service.confirmStaffAction({ userId: 'admin-1', binding: 'b', label: 'activer', force: true })).toMatchObject({ ok: false });
    expect(sms.sendSms).toHaveBeenCalled();
  });

  it('switch unreadable and never read: the code is asked', async () => {
    setSwitch({}, false);
    expect(await pinLogin()).not.toHaveProperty('accessToken');
    setSwitch({});
    expect(await pinLogin()).not.toHaveProperty('accessToken');
  });

  it('never returns the PIN of a staff account to a KYC file', async () => {
    await expect(service.issueLoginPin('admin-1')).rejects.toMatchObject({ status: 403 });
  });

  describe('sensitive actions', () => {
    const act = { userId: 'admin-1', binding: 'b1', label: 'retrait 50000 FC vers 243990000000', amount: 50_000, currency: 'CDF' as const };
    const start = async (over: Partial<typeof act> = {}) => {
      const r = await service.confirmStaffAction({ ...act, ...over });
      if (!("challenge" in r)) throw new Error('should ask for a code');
      return r.challenge.challengeId;
    };

    it('asks, shows the amount in the SMS, goes through once, and warns the super admins', async () => {
      const id = await start();
      expect(sms.sendSms.mock.calls[0][1]).toContain('retrait 50000 FC');
      // Other purposes are dropped in production (SMS are kept for access codes).
      expect(isSmsPurposeAllowed(sms.sendSms.mock.calls[0][2], {})).toBe(true);
      const confirm = { id, code: actionCode() };
      expect(await service.confirmStaffAction({ ...act, confirm })).toEqual({ ok: true });
      await expect(service.confirmStaffAction({ ...act, confirm })).rejects.toBeDefined();
      await new Promise((r) => setTimeout(r, 20));
      expect(mailer.sendNotice).toHaveBeenCalledTimes(1);
    });

    it('a code for one operation does not confirm another', async () => {
      const id = await start();
      await expect(
        service.confirmStaffAction({ ...act, binding: 'b2', confirm: { id, code: actionCode() } }),
      ).rejects.toMatchObject({ status: 403 });
    });

    it('a sign-in code does not confirm an operation', async () => {
      const { challengeId } = await pinLogin();
      await expect(service.confirmStaffAction({ ...act, confirm: { id: challengeId, code: smsCode() } })).rejects.toBeDefined();
    });

    it('two simultaneous confirmations: only one goes through', async () => {
      const confirm = { id: await start(), code: actionCode() };
      const all = await Promise.allSettled([1, 2, 3].map(() => service.confirmStaffAction({ ...act, confirm })));
      expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    });

    it('typing mistake: the same code can still be entered', async () => {
      const id = await start();
      const good = actionCode();
      expect(await service.confirmStaffAction({ ...act, confirm: { id, code: wrong(good) } })).toMatchObject({ ok: false, error: expect.any(String) });
      expect(await service.confirmStaffAction({ ...act, confirm: { id, code: good } })).toEqual({ ok: true });
    });

    it('refuses above the ceiling per operation, before any code', async () => {
      await expect(service.confirmStaffAction({ ...act, amount: 5_000_001 })).rejects.toMatchObject({ status: 403 });
      expect(sms.sendSms).not.toHaveBeenCalled();
    });

    it('refuses above the ceiling per day, and a refused amount is not counted', async () => {
      const go = async (amount: number) => {
        const id = await start({ amount });
        return service.confirmStaffAction({ ...act, amount, confirm: { id, code: actionCode() } });
      };
      await go(5_000_000);
      await go(4_000_000);
      await expect(go(1_000_001)).rejects.toMatchObject({ status: 403 });
      expect(await go(1_000_000)).toEqual({ ok: true });
    });
  });

  describe('changing the login means of a staff account', () => {
    const now = Date.now();
    const fresh = Math.floor(now / 1000) - 60;
    it.each([
      ['no admin mark', { role: UserRole.SUPER_ADMIN, authAt: fresh, hasPin: true }],
      ['old session', { role: UserRole.SUPER_ADMIN, mfa: true, authAt: fresh - 3600, hasPin: true }],
    ])('refused: %s', (_n, u) => expect(() => assertStaffFreshLogin(u, now)).toThrow());
    it('allowed just after a full sign-in, and for customers', () => {
      expect(() => assertStaffFreshLogin({ role: UserRole.SUPER_ADMIN, mfa: true, authAt: fresh, hasPin: true }, now)).not.toThrow();
      expect(() => assertStaffFreshLogin({ role: UserRole.PASSENGER }, now)).not.toThrow();
    });
  });
});
