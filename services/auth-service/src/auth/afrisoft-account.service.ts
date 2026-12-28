/**
 * Compte AfriSoft: one sign-in for every AfriSoft app (OpenID Connect).
 * Off until COMPTE_AFRISOFT_URL, _CLIENT_ID, _CLIENT_SECRET and _RETOUR_URL are all set.
 * See docs/COMPTE_AFRISOFT.md
 */
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AfrisoftAccount, Prisma, User, UserRole } from '@prisma/client';
import {
  MovaErrorCode,
  MovaHttpException,
  MovaJwtPayload,
  RedisService,
  denyJwtAfrisoft,
  isJwtDenied,
  normalizePhoneRdc,
  resolveJwtSecret,
  validatePhoneRdc,
} from '@mova/shared';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { JWTPayload, SignJWT, createRemoteJWKSet, errors as joseErrors, jwtVerify } from 'jose';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

const CHECK_EVERY_MS = 15 * 60_000;
const RETRY_AFTER_MS = 60_000;
const STALE_ACCOUNT_DAYS = 180;
const HTTP_TIMEOUT_MS = 6000;
const STATUS_TIMEOUT_MS = 3000;
const STATUS_TTL_MS = 30_000;

/** Links that reopen each app (see mobile/android/app/build.gradle.kts), and the accounts each one serves. */
const APPS = {
  client: { link: 'cd.senga.passenger://afrisoft', role: UserRole.PASSENGER },
  pro: { link: 'cd.senga.driver://afrisoft', role: UserRole.DRIVER },
} as const;
export type AfrisoftApp = keyof typeof APPS;
export const isAfrisoftApp = (v: unknown): v is AfrisoftApp => v === 'client' || v === 'pro';

const ERRORS = {
  disabled: [404, "Le Compte AfriSoft n'est pas disponible."],
  // Never 401: the app would believe its own session has expired.
  invalid_code: [400, 'Connexion expirée. Recommencez.'],
  phone_not_verified: [403, "Votre numéro n'est pas vérifié sur le Compte AfriSoft."],
  support: [409, "Ce compte SENGA est déjà lié à un autre Compte AfriSoft. Contactez l'assistance."],
  several_accounts: [409, "Vous avez plusieurs comptes SENGA. Contactez l'assistance pour les réunir."],
  unavailable: [503, 'Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS.'],
} as const;

export class AfrisoftError extends MovaHttpException {
  constructor(readonly reason: keyof typeof ERRORS) {
    const [status, message] = ERRORS[reason];
    super(status === 403 ? MovaErrorCode.AUTH_FORBIDDEN : MovaErrorCode.VALIDATION_ERROR, status as HttpStatus, message);
  }
}

type Settings = { url: string; issuer: string; clientId: string; clientSecret: string; redirectBase: string };
/** Google and Apple ids attached to the Compte AfriSoft: they find older SENGA accounts. */
type ExternalIds = { googleId: string | null; appleId: string | null };
/** external null: the central service did not answer, so an older account may exist without us knowing. */
type Identity = { sub: string; app: AfrisoftApp; phone: string | null; name: string | null; external: ExternalIds | null };
type TokenBody = { access_token?: string; id_token?: string; refresh_token?: string; error?: string };
type Resolved = { user: User; isNew: boolean } | { ask: 'consent' | 'proof' };

@Injectable()
export class AfrisoftAccountService {
  private readonly logger = new Logger('CompteAfriSoft');
  private keys: { url: string; get: ReturnType<typeof createRemoteJWKSet> } | null = null;
  private status: { url: string; at: number; methods: Promise<string[] | null> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly jwt: JwtService,
    private readonly auth: AuthService,
  ) {}

  /** What the app needs to open the sign-in page. Central service down: off, the usual sign-in comes back. */
  async appConfig(app: string) {
    const s = this.settings();
    const methods = s && isAfrisoftApp(app) ? await this.openMethods(s) : null;
    if (!s || !methods) return { enabled: false };
    return {
      enabled: true,
      methods,
      authorizeUrl: `${s.issuer}/auth`,
      clientId: s.clientId,
      redirectUri: `${s.redirectBase}/${app}`,
      scope: 'openid profile phone identities offline_access',
    };
  }

  /** The sign-in page comes back here; the browser then reopens the app. */
  appLink(app: AfrisoftApp, query: Record<string, unknown>): string {
    const out = new URLSearchParams();
    for (const k of ['code', 'state', 'error']) {
      const v = query[k];
      if (typeof v === 'string') out.set(k, v.slice(0, 512));
    }
    return `${APPS[app].link}?${out}`;
  }

  async login(input: { code: string; codeVerifier: string; app: AfrisoftApp }) {
    return this.open(await this.exchangeCode(this.requireSettings(), input), {});
  }

  /** Links an existing account once the person agrees. A session of that account counts as proof. */
  async link(input: { ticket: string; consent: boolean; accessToken?: string }) {
    this.requireSettings();
    const identity = await this.readTicket(input.ticket);
    return this.open(identity, { consent: input.consent, proofUserId: await this.sessionUser(input.accessToken) });
  }

  /**
   * False when this session was opened by a Compte AfriSoft whose access was withdrawn.
   * Called on requests to this service (the app reads /users/me each time it opens).
   */
  async sessionAllowed(session: string): Promise<boolean> {
    const at = session.indexOf(':');
    const where = { app: session.slice(0, at), sub: session.slice(at + 1) };
    const row = await this.prisma.afrisoftAccount.findUnique({ where: { sub_app: where } });
    if (!row?.refreshToken) return false;
    const s = this.settings();
    if (!s || Date.now() - row.checkedAt.getTime() < CHECK_EVERY_MS) return true;
    // One check at a time across all requests: the central token works only once.
    const { count } = await this.prisma.afrisoftAccount.updateMany({
      where: {
        ...where,
        refreshToken: row.refreshToken,
        checkedAt: row.checkedAt,
        OR: [{ checkStartedAt: null }, { checkStartedAt: { lt: new Date(Date.now() - RETRY_AFTER_MS) } }],
      },
      data: { checkStartedAt: new Date() },
    });
    return count === 1 ? this.checkAccess(s, row, row.refreshToken) : true;
  }

  // ---------------- SENGA account ----------------

  private async open(identity: Identity, input: { consent?: boolean; proofUserId?: string | null }) {
    const found = await this.resolveUser(identity, input);
    if ('ask' in found) {
      return {
        success: true,
        linkRequired: true,
        needsProof: found.ask === 'proof',
        ticket: await this.signTicket(identity),
      };
    }
    return this.auth.openAfrisoftSession(found.user, found.isNew, `${identity.app}:${identity.sub}`);
  }

  private async resolveUser(identity: Identity, input: { consent?: boolean; proofUserId?: string | null }): Promise<Resolved> {
    const { sub, app, external } = identity;
    const { role } = APPS[app];
    const phone = this.rdcPhone(identity.phone);
    const linked = await this.prisma.user.findFirst({ where: { afrisoftAccounts: { some: { sub, app } } } });
    if (linked) {
      await this.auth.assertAfrisoftAccess(linked, role);
      return { user: await this.complete(linked, phone, external), isNew: false };
    }
    if (!phone) throw new AfrisoftError('phone_not_verified');
    // Without this answer we could open a second account for the same person.
    if (!external) throw new AfrisoftError('unavailable');

    const found = await this.prisma.user.findMany({
      where: {
        OR: [
          { phone },
          ...(external.googleId ? [{ googleId: external.googleId }] : []),
          ...(external.appleId ? [{ appleId: external.appleId }] : []),
        ],
      },
      include: { afrisoftAccounts: true },
    });
    // One person may have a passenger account and a driver account: each app opens its own.
    const mine = found.filter((u) => u.role === role);
    if (mine.length > 1) throw new AfrisoftError('several_accounts');
    const [match] = mine;
    if (!match) {
      const owner = found.find((u) => u.phone === phone);
      if (owner) {
        await this.auth.assertAfrisoftAccess(owner, role); // says which app to use
        throw new AfrisoftError('support');
      }
      return { user: await this.create(identity, phone, external, found), isNew: true };
    }

    await this.auth.assertAfrisoftAccess(match, role);
    if (match.afrisoftAccounts.some((a) => a.sub !== sub)) throw new AfrisoftError('support');
    // Same person, already linked while the account had another role.
    if (match.afrisoftAccounts.length === 0) {
      // The same Google or Apple, or a session of this account, proves it is theirs.
      // The number alone does not: operators give old numbers to new people.
      const proven =
        input.proofUserId === match.id ||
        Boolean(external.googleId && external.googleId === match.googleId) ||
        Boolean(external.appleId && external.appleId === match.appleId);
      if (!proven && Date.now() - match.updatedAt.getTime() > STALE_ACCOUNT_DAYS * 864e5) return { ask: 'proof' };
      if (input.consent !== true) return { ask: 'consent' };
    }
    const { count } = await this.prisma.afrisoftAccount.updateMany({
      where: { sub, app, userId: null },
      data: { userId: match.id },
    });
    if (count === 0) throw new AfrisoftError('support');
    return { user: await this.complete(match, phone, external), isNew: false };
  }

  private async create(identity: Identity, phone: string, external: ExternalIds, others: User[]): Promise<User> {
    const [firstName, ...rest] = (identity.name ?? '').trim().slice(0, 100).split(/\s+/).filter(Boolean);
    const free = (field: keyof ExternalIds) =>
      others.some((u) => u[field] === external[field]) ? null : external[field];
    try {
      return await this.auth.registerFromAfrisoft({
        phone,
        googleId: free('googleId'),
        appleId: free('appleId'),
        firstName: firstName ?? null,
        lastName: rest.join(' ') || null,
        role: APPS[identity.app].role,
        afrisoftAccounts: { connect: { sub_app: { sub: identity.sub, app: identity.app } } },
      });
    } catch (err) {
      // Two sign-ins at the same moment: the second attempt will find the account.
      if (isUniqueError(err)) throw new AfrisoftError('invalid_code');
      throw err;
    }
  }

  /**
   * Writes on the SENGA account what the Compte AfriSoft has proved, so the usual sign-in (fallback,
   * older versions) finds the same account. A value already used by another account is left alone.
   */
  private async complete(user: User, phone: string | null, external: ExternalIds | null): Promise<User> {
    let result = user;
    for (const [field, value] of Object.entries({ phone, ...external })) {
      if (!value || user[field as 'phone' | keyof ExternalIds]) continue;
      try {
        result = await this.prisma.user.update({ where: { id: user.id }, data: { [field]: value } });
      } catch (err) {
        if (!isUniqueError(err)) throw err;
      }
    }
    return result;
  }

  private rdcPhone(raw: string | null): string | null {
    const phone = raw ? normalizePhoneRdc(raw) : '';
    return phone && validatePhoneRdc(phone) ? phone : null;
  }

  // ---------------- Central service ----------------

  private settings(): Settings | null {
    const read = (name: string) => (this.config.get<string>(`COMPTE_AFRISOFT_${name}`) ?? '').trim();
    const url = read('URL').replace(/\/+$/, '');
    const redirectBase = read('RETOUR_URL').replace(/\/+$/, '');
    const clientId = read('CLIENT_ID');
    const clientSecret = read('CLIENT_SECRET');
    if (!url || !redirectBase || !clientId || !clientSecret) return null;
    return { url, issuer: `${url}/oidc`, clientId, clientSecret, redirectBase };
  }

  private requireSettings(): Settings {
    const s = this.settings();
    if (!s) throw new AfrisoftError('disabled');
    return s;
  }

  /** Sign-in methods open on the Compte AfriSoft, or null when it is down. Kept 30 seconds. */
  private openMethods(s: Settings): Promise<string[] | null> {
    if (!this.status || this.status.url !== s.url || Date.now() - this.status.at > STATUS_TTL_MS) {
      const read = async () => {
        const r = await fetch(`${s.url}/api/.well-known/sign-in-exp`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
        if (!r.ok) return null;
        const { socialConnectors = [] } = (await r.json()) as { socialConnectors?: { target?: string }[] };
        return ['phone', ...['google', 'apple'].filter((m) => socialConnectors.some((c) => c.target === m))];
      };
      this.status = { url: s.url, at: Date.now(), methods: read().catch(() => null) };
    }
    return this.status.methods;
  }

  private async exchangeCode(s: Settings, input: { code: string; codeVerifier: string; app: AfrisoftApp }): Promise<Identity> {
    const { app } = input;
    try {
      const r = await this.requestTokens(s, {
        grant_type: 'authorization_code',
        code: input.code,
        code_verifier: input.codeVerifier,
        redirect_uri: `${s.redirectBase}/${app}`,
      });
      if (!r.ok && r.body.error === 'invalid_grant') throw new AfrisoftError('invalid_code');
      if (!r.ok || !r.body.id_token || !r.body.refresh_token) {
        this.logger.error(`code exchange refused: ${r.status} ${r.body.error ?? ''}`);
        throw new AfrisoftError('unavailable');
      }
      const claims = await this.verifyIdToken(s, r.body.id_token);
      const sub = String(claims.sub);
      // Access withdrawn since the last check? Deal with it before replacing the old token,
      // otherwise the sessions of a thief would stay open.
      const id = { sub_app: { sub, app } };
      const previous = await this.prisma.afrisoftAccount.findUnique({ where: id });
      if (previous?.refreshToken) await this.checkAccess(s, previous, previous.refreshToken);
      const token = { refreshToken: this.encrypt(r.body.refresh_token), checkedAt: new Date(), checkStartedAt: null };
      await this.prisma.afrisoftAccount.upsert({ where: id, create: { sub, app, ...token }, update: token });
      return {
        sub,
        app,
        phone: claims.phone_number_verified === true ? String(claims.phone_number) : null,
        name: typeof claims.name === 'string' ? claims.name : null,
        external: await this.readExternalIds(s, r.body.access_token, sub),
      };
    } catch (err) {
      if (err instanceof AfrisoftError) throw err;
      this.logger.error(err instanceof Error ? err.message : String(err));
      throw new AfrisoftError('unavailable');
    }
  }

  /** Asks the central service whether access is still granted. Withdrawn: closes every session it opened. */
  private async checkAccess(s: Settings, { sub, app }: AfrisoftAccount, stored: string): Promise<boolean> {
    let r: Awaited<ReturnType<typeof this.requestTokens>>;
    try {
      r = await this.requestTokens(s, { grant_type: 'refresh_token', refresh_token: this.decrypt(stored) });
    } catch {
      return true; // Down: a ride under way must not be cut.
    }
    // Only if a newer sign-in has not replaced the token meanwhile.
    const where = { sub, app, refreshToken: stored };
    if (r.ok) {
      const refreshToken = r.body.refresh_token ? this.encrypt(r.body.refresh_token) : stored;
      await this.prisma.afrisoftAccount.updateMany({ where, data: { checkedAt: new Date(), checkStartedAt: null, refreshToken } });
      return true;
    }
    if (r.body.error !== 'invalid_grant') {
      this.logger.error(`access check: ${r.status} ${r.body.error ?? ''}`);
      return true;
    }
    const { count } = await this.prisma.afrisoftAccount.updateMany({ where, data: { refreshToken: null, checkStartedAt: null } });
    if (count === 0) return true;
    try {
      await denyJwtAfrisoft(this.redis, `${app}:${sub}`);
    } catch (err) {
      // The other services do not know yet: put the token back so that the next check tries again.
      this.logger.error(`sessions not closed: ${(err as Error).message}`);
      await this.prisma.afrisoftAccount.updateMany({ where: { sub, app, refreshToken: null }, data: { refreshToken: stored } });
    }
    return false;
  }

  private async requestTokens(s: Settings, body: Record<string, string>) {
    const r = await fetch(`${s.issuer}/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${s.clientId}:${s.clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    return { status: r.status, ok: r.ok, body: (await r.json().catch(() => ({}))) as TokenBody };
  }

  private async verifyIdToken(s: Settings, idToken: string): Promise<JWTPayload> {
    if (this.keys?.url !== s.url) {
      this.keys = { url: s.url, get: createRemoteJWKSet(new URL(`${s.issuer}/jwks`), { timeoutDuration: HTTP_TIMEOUT_MS }) };
    }
    const { payload } = await jwtVerify(idToken, this.keys.get, {
      algorithms: ['ES384', 'RS256'],
      issuer: s.issuer,
      audience: s.clientId,
      clockTolerance: 60,
      requiredClaims: ['sub', 'exp'],
    });
    return payload;
  }

  private async readExternalIds(s: Settings, accessToken: string | undefined, sub: string): Promise<ExternalIds | null> {
    try {
      const r = await fetch(`${s.issuer}/me`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const me = r.ok
        ? ((await r.json()) as { sub?: string; identities?: Record<string, { userId?: unknown } | undefined> })
        : null;
      if (me?.sub !== sub) return null;
      const id = (target: string) => {
        const v = me.identities?.[target]?.userId;
        return typeof v === 'string' && v ? v : null;
      };
      return { googleId: id('google'), appleId: id('apple') };
    } catch {
      return null;
    }
  }

  // ---------------- Secrets ----------------

  /** Separate keys: a ticket must never pass for a session. */
  private key(use: 'ticket' | 'refresh') {
    return createHmac('sha256', resolveJwtSecret(this.config.get('JWT_SECRET'))).update(`compte-afrisoft:${use}`).digest();
  }

  private encrypt(text: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key('refresh'), iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }

  private decrypt(stored: string): string {
    const raw = Buffer.from(stored, 'base64');
    const d = createDecipheriv('aes-256-gcm', this.key('refresh'), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }

  private signTicket({ sub, ...rest }: Identity): Promise<string> {
    return new SignJWT(rest).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setExpirationTime('10m').sign(this.key('ticket'));
  }

  private async readTicket(ticket: string): Promise<Identity> {
    try {
      const { payload } = await jwtVerify(ticket, this.key('ticket'), { algorithms: ['HS256'] });
      return payload as unknown as Identity;
    } catch (err) {
      if (err instanceof joseErrors.JOSEError) throw new AfrisoftError('invalid_code');
      throw err;
    }
  }

  private async sessionUser(accessToken?: string): Promise<string | null> {
    if (!accessToken) return null;
    try {
      const payload = this.jwt.verify<MovaJwtPayload>(accessToken);
      return (await isJwtDenied(this.redis, payload)) ? null : payload.sub;
    } catch {
      return null;
    }
  }
}

function isUniqueError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
