import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma, UserRole, UserStatus } from '@prisma/client';
import { denyJwtUser, isJwtDenied, RedisService } from '@mova/shared';
import { createHmac } from 'crypto';
import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo } from 'net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { UsersService } from '../users/users.service';
import { AfrisoftAccountController } from './afrisoft-account.controller';
import { AfrisoftAccountService } from './afrisoft-account.service';
import { AuthService } from './auth.service';

type Row = Record<string, any>;
const SUB = 'central-1';
const PHONE = '+243811234567';
const DAY = 864e5;

/** Just enough of Prisma, in memory, for these two tables. */
function fakePrisma() {
  const users: Row[] = [];
  const accounts: Row[] = [];
  const op = (value: unknown, want: any): boolean => {
    if (want === null || typeof want !== 'object' || want instanceof Date) return +(value as Date) === +want || value === want;
    if ('lt' in want) return value != null && (value as Date) < want.lt;
    throw new Error(`filter ${JSON.stringify(want)}`);
  };
  const match = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return v.some((w: Row) => match(row, w));
      if (k === 'sub_app') return match(row, v);
      if (k === 'afrisoftAccounts') return accounts.some((a) => a.userId === row.id && match(a, v.some));
      return op(row[k] ?? null, v);
    });
  const unique = (data: Row, self?: Row) => {
    for (const f of ['phone', 'googleId', 'appleId']) {
      if (data[f] && users.some((u) => u !== self && u[f] === data[f])) {
        throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' });
      }
    }
  };
  const withLinks = (u: Row | undefined) => (u ? { ...u, afrisoftAccounts: accounts.filter((a) => a.userId === u.id) } : null);
  const table = {
    user: {
      findFirst: async ({ where }: Row) => withLinks(users.find((u) => match(u, where))),
      findUnique: async ({ where }: Row) => withLinks(users.find((u) => match(u, where))),
      findMany: async ({ where }: Row) => users.filter((u) => match(u, where)).map((u) => withLinks(u)),
      create: async ({ data: { afrisoftAccounts, ...data } }: Row) => {
        unique(data);
        const user = { id: `u${users.length + 1}`, updatedAt: new Date(), ...data };
        users.push(user);
        if (afrisoftAccounts) accounts.find((a) => match(a, afrisoftAccounts.connect.sub_app))!.userId = user.id;
        return user;
      },
      update: async ({ where, data: { afrisoftAccounts, ...data } }: Row) => {
        const user = users.find((u) => match(u, where))!;
        unique(data, user);
        if (afrisoftAccounts?.deleteMany) for (const a of accounts.filter((x) => x.userId === user.id)) accounts.splice(accounts.indexOf(a), 1);
        return Object.assign(user, data);
      },
    },
    afrisoftAccount: {
      findUnique: async ({ where }: Row) => ({ ...accounts.find((a) => match(a, where)) }.sub ? { ...accounts.find((a) => match(a, where)) } : null),
      findMany: async ({ where }: Row) => accounts.filter((a) => match(a, where)).map((a) => ({ ...a, user: users.find((u) => u.id === a.userId) ?? null })),
      upsert: async ({ where, create, update }: Row) => {
        const row = accounts.find((a) => match(a, where));
        if (row) return Object.assign(row, update);
        accounts.push({ userId: null, ...create });
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = accounts.filter((a) => match(a, where));
        rows.forEach((a) => Object.assign(a, data));
        return { count: rows.length };
      },
      deleteMany: async ({ where }: Row) => {
        for (const a of accounts.filter((x) => match(x, where))) accounts.splice(accounts.indexOf(a), 1);
      },
    },
    otpCode: { deleteMany: jest.fn() },
  };
  return { users, accounts, ...table };
}

describe('Compte AfriSoft', () => {
  let central: Server;
  let url: string;
  /** What the fake central service answers. */
  let world: { phone: string | null; google?: string; apple?: string; withdrawn: boolean; down: boolean; meDown: boolean; audience: string };
  let refreshes: number;
  let prisma: ReturnType<typeof fakePrisma>;
  let service: AfrisoftAccountService;
  let controller: AfrisoftAccountController;
  let redis: RedisService;
  let services: Record<string, any>;
  const jwt = new JwtService({ secret: 'test-secret-test-secret-test-secret', signOptions: { expiresIn: '7d' } });
  const env: Row = { COMPTE_AFRISOFT_SUPPRESSION_CLE: 'cle' };
  const realFetch = global.fetch;

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-secret-test-secret-test-secret';
    env.JWT_SECRET = process.env.JWT_SECRET;
    const { publicKey, privateKey } = await generateKeyPair('ES384');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'ES384' };
    const read = async (req: IncomingMessage) => {
      let b = '';
      for await (const d of req) b += d;
      return new URLSearchParams(b);
    };
    central = createServer(async (req, res) => {
      const send = (code: number, body: object) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (world.down) return send(502, {});
      if (req.url === '/api/.well-known/sign-in-exp') return send(200, { socialConnectors: [{ target: 'google' }] });
      if (req.url === '/oidc/jwks') return send(200, { keys: [jwk] });
      if (req.url === '/oidc/me') {
        if (world.meDown) return send(500, {});
        const id = (v?: string) => (v ? { userId: v } : undefined);
        return send(200, { sub: SUB, identities: { google: id(world.google), apple: id(world.apple) } });
      }
      const body = await read(req);
      if (body.get('grant_type') === 'refresh_token') {
        refreshes += 1;
        return world.withdrawn ? send(400, { error: 'invalid_grant' }) : send(200, { refresh_token: `r${refreshes}` });
      }
      if (body.get('code') !== 'good') return send(400, { error: 'invalid_grant' });
      const id_token = await new SignJWT({ phone_number: world.phone?.slice(1), phone_number_verified: Boolean(world.phone), name: 'Awa Mbuyi Kanda' })
        .setProtectedHeader({ alg: 'ES384', kid: 'k' })
        .setSubject(SUB)
        .setIssuer(`${url}/oidc`)
        .setAudience(world.audience)
        .setExpirationTime('5m')
        .sign(privateKey);
      send(200, { id_token, access_token: 'a', refresh_token: 'r0' });
    });
    await new Promise<void>((r) => central.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(central.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => central.close(r)));

  beforeEach(() => {
    Object.assign(env, { COMPTE_AFRISOFT_URL: url, COMPTE_AFRISOFT_CLIENT_ID: 'senga', COMPTE_AFRISOFT_CLIENT_SECRET: 's', COMPTE_AFRISOFT_RETOUR_URL: 'https://api.test/api/auth/afrisoft/retour' });
    world = { phone: PHONE, withdrawn: false, down: false, meDown: false, audience: 'senga' };
    refreshes = 0;
    services = { active: false, pending: 0, balanceCdf: 0, debtCdf: 0, inProgress: 0, disputes: 0, eraseOk: true };
    // The other SENGA services.
    global.fetch = jest.fn(async (input: any, init?: any) => {
      if (String(input).startsWith(url)) return realFetch(input, init);
      const ok = init?.method === 'DELETE' ? services.eraseOk : true;
      return { ok, status: ok ? 200 : 500, json: async () => services } as any;
    }) as never;
    prisma = fakePrisma();
    const store = new Map<string, string>();
    redis = {
      client: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: string) => void store.set(k, v) },
      publish: jest.fn(),
    } as unknown as RedisService;
    const config = { get: (k: string) => env[k] } as ConfigService;
    const moderation = { isBlocked: async ({ phone }: Row) => ({ blocked: phone === '+243819999999', reason: 'fraude' }) };
    const auth = new AuthService(prisma as never, jwt, config, redis, {} as never, {} as never, {} as never, {} as never, undefined, moderation as never);
    const users = new UsersService(prisma as never, redis);
    service = new AfrisoftAccountService(prisma as never, config, redis, jwt, auth);
    controller = new AfrisoftAccountController(service, users, config);
  });
  afterEach(() => void (global.fetch = realFetch));

  const add = (data: Row) => prisma.user.create({ data: { role: UserRole.PASSENGER, status: UserStatus.ACTIVE, ...data } });
  const login = (app: 'client' | 'pro' = 'client') => service.login({ code: 'good', codeVerifier: 'v'.repeat(43), app }) as Promise<any>;
  const allowed = async (token: string) => {
    const payload = jwt.verify<any>(token);
    return !(await isJwtDenied(redis, payload)) && service.sessionAllowed(payload.afs);
  };
  /** Makes the last central check old enough for a new one. */
  const later = () => prisma.accounts.forEach((a) => Object.assign(a, { checkedAt: new Date(Date.now() - 16 * 60_000), checkStartedAt: null }));

  it('off without settings or when the central service is down', async () => {
    expect(await service.appConfig('client')).toMatchObject({ enabled: true, methods: ['phone', 'google'], redirectUri: 'https://api.test/api/auth/afrisoft/retour/client' });
    expect(await service.appConfig('restaurant')).toEqual({ enabled: false });
    env.COMPTE_AFRISOFT_CLIENT_SECRET = '';
    expect(await service.appConfig('client')).toEqual({ enabled: false });
    await expect(login()).rejects.toMatchObject({ status: 404 });
  });

  it('the return link only reopens the app, with the code', () => {
    expect(service.appLink('pro', { code: 'c', state: 's', autre: 'x' })).toBe('cd.senga.driver://afrisoft?code=c&state=s');
  });

  it('new person: one account per app role, found again next time', async () => {
    world.google = 'g1';
    const first = await login();
    expect(first).toMatchObject({ isNew: true, user: { phone: PHONE, role: 'PASSENGER', firstName: 'Awa', googleLinked: true } });
    expect(await login()).toMatchObject({ isNew: false, user: { id: first.user.id } });
    expect(prisma.users).toHaveLength(1);
  });

  it('a new driver waits for the document check', async () => {
    expect(await login('pro')).toMatchObject({ isNew: true, user: { role: 'DRIVER', status: 'PENDING_KYC' } });
  });

  it('existing account: linked only with consent, and only once asked', async () => {
    const user = await add({ phone: PHONE });
    const asked = await login();
    expect(asked).toMatchObject({ linkRequired: true, needsProof: false });
    expect(asked.accessToken).toBeUndefined();
    expect(await service.link({ ticket: asked.ticket, consent: false })).toMatchObject({ linkRequired: true });
    expect(await service.link({ ticket: asked.ticket, consent: true })).toMatchObject({ isNew: false, user: { id: user.id } });
    expect(await login()).toMatchObject({ user: { id: user.id } });
  });

  it('older Google account without a number: found, and the number is added', async () => {
    const user = await add({ googleId: 'g1', phone: null, updatedAt: new Date(Date.now() - 400 * DAY) });
    world.google = 'g1';
    const asked = await login();
    expect(asked).toMatchObject({ needsProof: false });
    expect(await service.link({ ticket: asked.ticket, consent: true })).toMatchObject({ user: { id: user.id, phone: PHONE } });
  });

  it('number unused for 180 days: a session of the old account is needed', async () => {
    const user = await add({ phone: PHONE, updatedAt: new Date(Date.now() - 200 * DAY) });
    const other = await add({ phone: '+243820000001' });
    const asked = await login();
    expect(asked).toMatchObject({ needsProof: true });
    const link = (id: string) => service.link({ ticket: asked.ticket, consent: true, accessToken: jwt.sign({ sub: id }) });
    expect(await link(other.id)).toMatchObject({ needsProof: true });
    await denyJwtUser(redis, user.id);
    expect(await link(user.id)).toMatchObject({ needsProof: true });
    (redis.client as any).get = async () => null;
    expect(await link(user.id)).toMatchObject({ user: { id: user.id } });
  });

  it('driver number in the passenger app: told which app to use, nothing created', async () => {
    await add({ phone: PHONE, role: UserRole.DRIVER });
    await expect(login()).rejects.toMatchObject({ status: 403, message: expect.stringContaining('SENGA Driver') });
    expect(prisma.users).toHaveLength(1);
  });

  it('one person with a driver account and a passenger account: each app opens its own', async () => {
    const driver = await add({ phone: PHONE, role: UserRole.DRIVER });
    const passenger = await add({ googleId: 'g1', phone: null });
    world.google = 'g1';
    for (const [app, id] of [['client', passenger.id], ['pro', driver.id]] as const) {
      const asked = await login(app);
      expect(await service.link({ ticket: asked.ticket, consent: true })).toMatchObject({ user: { id } });
    }
    expect(prisma.users.find((u) => u.id === passenger.id)!.phone).toBeNull();
  });

  it.each([
    ['staff', { role: UserRole.SUPER_ADMIN }, 403],
    ['shop', { role: UserRole.RESTAURANT }, 403],
    ['suspended', { status: UserStatus.SUSPENDED }, 403],
  ])('%s account refused', async (_name, data, status) => {
    await add({ phone: PHONE, ...data });
    await expect(login()).rejects.toMatchObject({ status });
  });

  it('blacklisted number, unverified number, wrong code or wrong token refused (never 401)', async () => {
    world.phone = '+243819999999';
    await expect(login()).rejects.toMatchObject({ status: 403 });
    world.phone = null;
    await expect(login()).rejects.toMatchObject({ status: 403 });
    await expect(service.login({ code: 'old', codeVerifier: 'v', app: 'client' })).rejects.toMatchObject({ status: 400 });
    await expect(service.link({ ticket: jwt.sign({ sub: SUB }), consent: true })).rejects.toMatchObject({ status: 400 });
    world.audience = 'another-app';
    await expect(login()).rejects.toMatchObject({ status: 503 });
    expect(prisma.users).toHaveLength(0);
  });

  it('identities unknown: no second account', async () => {
    world.meDown = true;
    await expect(login()).rejects.toMatchObject({ status: 503 });
    expect(prisma.users).toHaveLength(0);
  });

  it('account already linked to another Compte AfriSoft, or two accounts of the same role', async () => {
    const user = await add({ phone: PHONE });
    prisma.accounts.push({ sub: 'someone-else', app: 'client', userId: user.id, refreshToken: 'x' });
    await expect(login()).rejects.toMatchObject({ status: 409 });
    await add({ googleId: 'g1' });
    world.google = 'g1';
    await expect(login()).rejects.toMatchObject({ status: 409, message: expect.stringContaining('plusieurs') });
  });

  it('access withdrawn: sessions close everywhere, a new sign-in works', async () => {
    const { accessToken } = await login();
    const pinSession = jwt.sign({ sub: 'u1' });
    expect(await allowed(accessToken)).toBe(true);
    expect(refreshes).toBe(0); // at most one check every 15 minutes
    later();
    world.down = true;
    expect(await allowed(accessToken)).toBe(true); // outage: nobody is cut
    later();
    world.down = false;
    const both = await Promise.all([allowed(accessToken), allowed(accessToken)]);
    expect(both).toEqual([true, true]);
    expect(refreshes).toBe(1);
    later();
    world.withdrawn = true;
    expect(await allowed(accessToken)).toBe(false);
    const old = { ...jwt.verify<any>(accessToken), iat: Math.floor(Date.now() / 1000) - 5 };
    expect(await isJwtDenied(redis, old)).toBe(true); // the other services refuse it too
    expect(await isJwtDenied(redis, jwt.verify<any>(pinSession))).toBe(false);
    expect(await allowed((await login()).accessToken)).toBe(true);
  });

  describe('deletion asked by « Mon compte »', () => {
    const ask = async (action: string, opts: { key?: string; at?: number } = {}) => {
      const rawBody = Buffer.from(JSON.stringify({ action, sub: SUB }));
      const ts = String(opts.at ?? Math.floor(Date.now() / 1000));
      const originalUrl = '/api/auth/afrisoft/suppression';
      const signature = createHmac('sha256', opts.key ?? 'cle').update(`${ts}.POST.${originalUrl}.${rawBody}`).digest('hex');
      let status = 200;
      const req = { rawBody, originalUrl, body: JSON.parse(String(rawBody)) };
      const body: any = await controller.deletion(req as never, { status: (s: number) => void (status = s) } as never, ts, signature);
      return { status, ...body };
    };

    it('bad signature or old request refused', async () => {
      expect(await ask('supprimer', { key: 'autre' })).toMatchObject({ status: 401 });
      expect(await ask('supprimer', { at: 1_700_000_000 })).toMatchObject({ status: 401 });
      expect(await ask('autre')).toMatchObject({ status: 400 });
      expect(await ask('verifier')).toMatchObject({ status: 200, resultat: 'ok' }); // unknown person: nothing to keep
    });

    it.each([
      [{ active: true }, 'en cours'],
      [{ pending: 1 }, 'en cours'],
      [{ disputes: 1 }, 'litige'],
      [{ inProgress: 1 }, 'retrait'],
      [{ debtCdf: 4000 }, '4000 FC'],
      [{ balanceCdf: 1500 }, '1500 FC'],
    ])('refused while %j', async (left, reason) => {
      await login();
      Object.assign(services, left);
      const r = await ask('supprimer');
      expect(r).toMatchObject({ status: 409, resultat: 'refus', raison: expect.stringContaining(reason) });
      expect(r.raison.length).toBeLessThanOrEqual(200);
      expect(prisma.users[0].status).toBe('ACTIVE');
    });

    it('a suspended account goes through support', async () => {
      await login();
      prisma.users[0].status = 'SUSPENDED';
      expect(await ask('supprimer')).toMatchObject({ status: 409, raison: expect.stringContaining('suspendu') });
      expect(prisma.users[0].phone).toBe(PHONE);
    });

    it('checks without erasing, then erases; repeated without effect; the session closes', async () => {
      const { accessToken } = await login();
      expect(await ask('verifier')).toMatchObject({ resultat: 'ok' });
      expect(prisma.users[0].phone).toBe(PHONE);
      services.eraseOk = false;
      expect(await ask('supprimer')).toMatchObject({ status: 503 }); // documents not erased: asked again later
      expect(prisma.users[0].phone).toBe(PHONE);
      services.eraseOk = true;
      expect(await ask('supprimer')).toMatchObject({ resultat: 'ok' });
      expect(prisma.users[0]).toMatchObject({ phone: null, googleId: null, firstName: 'Compte', status: 'SUSPENDED' });
      expect(prisma.accounts).toHaveLength(0);
      expect(await allowed(accessToken)).toBe(false);
      expect(await ask('supprimer')).toMatchObject({ resultat: 'ok' });
    });
  });
});
