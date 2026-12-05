import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';

/**
 * AfriSoft Pay dashboard accounts (management). Stored in the hub env, never in clear:
 * AFRISOFT_DASH_USERS = "email|saltHex|scryptHex,email2|…" (written by
 * deploy/afrisoft-pay/scripts/ajouter-utilisateur-tableau.sh, password typed by the person).
 */
export type DashUser = { email: string; salt: Buffer; hash: Buffer };

export function parseDashUsers(raw: string | undefined): DashUser[] {
  const out: DashUser[] = [];
  for (const part of (raw ?? '').split(',')) {
    const [email, salt, hash] = part.trim().split('|');
    if (!email || !/^[0-9a-f]{32}$/i.test(salt ?? '') || !/^[0-9a-f]{128}$/i.test(hash ?? '')) continue;
    out.push({ email: email.trim().toLowerCase(), salt: Buffer.from(salt, 'hex'), hash: Buffer.from(hash, 'hex') });
  }
  return out;
}

export function hashDashPassword(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 64);
}

/** The account when the password matches, else null (constant-time compare). */
export function checkDashLogin(users: DashUser[], email: string, password: string): DashUser | null {
  const e = String(email ?? '').trim().toLowerCase();
  const user = users.find((u) => u.email === e);
  // Hash anyway for an unknown e-mail, so timing does not reveal which accounts exist.
  const salt = user?.salt ?? Buffer.alloc(16);
  const got = hashDashPassword(String(password ?? ''), salt);
  if (!user) return null;
  return timingSafeEqual(got, user.hash) ? user : null;
}

const SESSION_HOURS = 12;

function sign(secret: string, body: string): string {
  return createHmac('sha256', `afrisoft-pay-dashboard:${secret}`).update(body).digest('base64url');
}

/** Session token: base64url(json).signature, valid SESSION_HOURS. `v` = account session version. */
export function makeDashSession(secret: string, email: string, now = Date.now(), version = 0): string {
  const body = Buffer.from(JSON.stringify({ e: email, v: version, x: now + SESSION_HOURS * 3600_000 })).toString('base64url');
  return `${body}.${sign(secret, body)}`;
}

/** E-mail and session version of a valid, unexpired token; null otherwise. */
export function parseDashSession(secret: string, token: string | undefined, now = Date.now()): { email: string; version: number } | null {
  if (!token || !secret) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = sign(secret, body);
  if (expected.length !== sig.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { e?: string; v?: number; x?: number };
    if (!data.e || !data.x || data.x < now) return null;
    return { email: data.e, version: Number.isInteger(data.v) ? Number(data.v) : 0 };
  } catch {
    return null;
  }
}

export function readDashSession(secret: string, token: string | undefined, users: DashUser[], now = Date.now()): string | null {
  const s = parseDashSession(secret, token, now);
  // A removed account loses access at once, even with a valid cookie.
  return s && users.some((u) => u.email === s.email) ? s.email : null;
}

/** Temporary password shown once to the admin: 12 unambiguous characters, e.g. "k7mp-x3rd-q9tz". */
export function temporaryDashPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i++) {
    if (i && i % 4 === 0) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/** French message when a new password is too weak, else null. */
export function weakDashPassword(password: string, email: string): string | null {
  const p = String(password ?? '');
  if (p.length < 10) return 'Le mot de passe doit contenir au moins 10 caractères.';
  if (p.length > 200) return 'Le mot de passe est trop long.';
  const local = String(email ?? '').split('@')[0].toLowerCase();
  if (local.length >= 4 && p.toLowerCase().includes(local)) {
    return 'Le mot de passe ne doit pas contenir votre adresse e-mail.';
  }
  return null;
}

export const DASH_COOKIE = 'afp_dash';

export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/** Login throttle: 5 failures per e-mail or IP in 15 min, then 15 min wait. */
export class DashLoginThrottle {
  private fails = new Map<string, number[]>();
  private readonly windowMs = 15 * 60_000;
  private readonly max = 5;

  blocked(keys: string[], now = Date.now()): boolean {
    return keys.some((k) => (this.fails.get(k) ?? []).filter((t) => now - t < this.windowMs).length >= this.max);
  }

  fail(keys: string[], now = Date.now()) {
    for (const k of keys) {
      const list = (this.fails.get(k) ?? []).filter((t) => now - t < this.windowMs);
      list.push(now);
      this.fails.set(k, list);
    }
  }

  clear(keys: string[]) {
    for (const k of keys) this.fails.delete(k);
  }
}
