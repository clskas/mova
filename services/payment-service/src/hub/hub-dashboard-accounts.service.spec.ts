import { HttpException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { HubDashboardAccountsService, type DashAccount } from './hub-dashboard-accounts.service';
import { hashDashPassword, makeDashSession, parseDashSession, temporaryDashPassword, weakDashPassword } from './hub-dashboard.auth';

type Row = {
  email: string;
  salt: string;
  hash: string;
  role: string;
  mustChangePassword: boolean;
  sessionVersion: number;
  createdBy: string;
  lastLoginAt: Date | null;
  createdAt: Date;
};

/** In-memory stand-in for prisma.hubDashboardUser. */
function fakePrisma() {
  const rows = new Map<string, Row>();
  const apply = (row: Row, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in (v as object)) {
        (row as Record<string, unknown>)[k] = Number((row as Record<string, unknown>)[k]) + Number((v as { increment: number }).increment);
      } else {
        (row as Record<string, unknown>)[k] = v;
      }
    }
    return { ...row };
  };
  return {
    rows,
    hubDashboardUser: {
      findUnique: async ({ where }: { where: { email: string } }) => (rows.has(where.email) ? { ...rows.get(where.email)! } : null),
      findMany: async () => [...rows.values()].map((r) => ({ ...r })),
      create: async ({ data }: { data: Partial<Row> & { email: string } }) => {
        const row: Row = { sessionVersion: 0, lastLoginAt: null, createdAt: new Date(), role: 'LECTEUR', mustChangePassword: true, ...data } as Row;
        rows.set(row.email, row);
        return { ...row };
      },
      update: async ({ where, data }: { where: { email: string }; data: Record<string, unknown> }) => apply(rows.get(where.email)!, data),
      delete: async ({ where }: { where: { email: string } }) => {
        const r = rows.get(where.email);
        rows.delete(where.email);
        return r;
      },
    },
  };
}

function ownerEntry(email: string, password: string) {
  const salt = randomBytes(16);
  return `${email}|${salt.toString('hex')}|${hashDashPassword(password, salt).toString('hex')}`;
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    return e instanceof HttpException ? e.getStatus() : 500;
  }
}

describe('AfriSoft Pay dashboard accounts', () => {
  const OWNER_PW = 'proprietaire-123';
  let prisma: ReturnType<typeof fakePrisma>;
  let svc: HubDashboardAccountsService;
  let owner: DashAccount;

  beforeEach(async () => {
    prisma = fakePrisma();
    const env = { AFRISOFT_DASH_USERS: ownerEntry('dg@afri-soft.com', OWNER_PW) };
    svc = new HubDashboardAccountsService(prisma as never, { get: (k: string) => env[k as keyof typeof env] } as never);
    owner = (await svc.login('DG@afri-soft.com ', OWNER_PW))!;
  });

  it('owner logs in from the env and can manage', async () => {
    expect(owner).toEqual({ email: 'dg@afri-soft.com', role: 'OWNER', mustChangePassword: false, sessionVersion: 0 });
    expect(await svc.login('dg@afri-soft.com', 'faux')).toBeNull();
    expect(await svc.login('inconnu@afri-soft.com', 'x')).toBeNull();
  });

  it('creates an account with a one-time temporary password that must be changed', async () => {
    const { temporaryPassword } = await svc.create(owner, ' Daf@Afri-Soft.com ', 'LECTEUR');
    expect(temporaryPassword).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    const row = prisma.rows.get('daf@afri-soft.com')!;
    expect(row.hash).not.toContain(temporaryPassword);
    expect(row.createdBy).toBe('dg@afri-soft.com');

    const daf = (await svc.login('daf@afri-soft.com', temporaryPassword))!;
    expect(daf.mustChangePassword).toBe(true);
    expect(await status(svc.changeOwnPassword(daf, 'mauvais', 'nouveau-mot-de-passe'))).toBe(403);
    expect(await status(svc.changeOwnPassword(daf, temporaryPassword, 'court'))).toBe(400);
    await svc.changeOwnPassword(daf, temporaryPassword, 'nouveau-mot-de-passe');
    expect((await svc.find('daf@afri-soft.com'))?.sessionVersion).toBe(1);
    expect(await svc.login('daf@afri-soft.com', temporaryPassword)).toBeNull();
    expect((await svc.login('daf@afri-soft.com', 'nouveau-mot-de-passe'))?.mustChangePassword).toBe(false);
  });

  it('refuses duplicates, bad e-mails and unknown roles', async () => {
    await svc.create(owner, 'daf@afri-soft.com', 'ADMIN');
    expect(await status(svc.create(owner, 'daf@afri-soft.com', 'ADMIN'))).toBe(409);
    expect(await status(svc.create(owner, 'dg@afri-soft.com', 'ADMIN'))).toBe(409);
    expect(await status(svc.create(owner, 'pas-un-email', 'ADMIN'))).toBe(400);
    expect(await status(svc.create(owner, 'a@b.cd', 'SUPER'))).toBe(400);
    expect(await status(svc.create(owner, `a@${'!.'.repeat(5000)}`, 'LECTEUR'))).toBe(400);
    expect(await status(svc.create(owner, 'a@b..cd', 'LECTEUR'))).toBe(400);
  });

  it('readers cannot manage; admins cannot touch owners or themselves', async () => {
    const r = await svc.create(owner, 'lecteur@afri-soft.com', 'LECTEUR');
    const a = await svc.create(owner, 'admin@afri-soft.com', 'ADMIN');
    const reader = (await svc.login('lecteur@afri-soft.com', r.temporaryPassword))!;
    const admin = (await svc.login('admin@afri-soft.com', a.temporaryPassword))!;
    expect(await status(svc.list(reader))).toBe(403);
    expect(await status(svc.create(reader, 'x@afri-soft.com', 'LECTEUR'))).toBe(403);
    expect(await status(svc.remove(admin, 'dg@afri-soft.com'))).toBe(403);
    expect(await status(svc.resetPassword(admin, 'dg@afri-soft.com'))).toBe(403);
    expect(await status(svc.remove(admin, 'admin@afri-soft.com'))).toBe(400);
    expect(await status(svc.setRole(admin, 'admin@afri-soft.com', 'LECTEUR'))).toBe(400);
    expect(await status(svc.changeOwnPassword(owner, OWNER_PW, 'autre-mot-de-passe'))).toBe(400);

    const list = await svc.list(admin);
    expect(list.items.map((i) => [i.email, i.role])).toEqual([
      ['dg@afri-soft.com', 'OWNER'],
      ['lecteur@afri-soft.com', 'LECTEUR'],
      ['admin@afri-soft.com', 'ADMIN'],
    ]);
    expect(JSON.stringify(list)).not.toMatch(/salt|hash/);
  });

  it('reset ends old sessions; remove ends access', async () => {
    const r = await svc.create(owner, 'lecteur@afri-soft.com', 'LECTEUR');
    const before = (await svc.login('lecteur@afri-soft.com', r.temporaryPassword))!;
    const token = makeDashSession('s', before.email, Date.now(), before.sessionVersion);
    const reset = await svc.resetPassword(owner, 'lecteur@afri-soft.com');
    expect(reset.temporaryPassword).not.toBe(r.temporaryPassword);
    const after = (await svc.find('lecteur@afri-soft.com'))!;
    expect(parseDashSession('s', token)!.version).not.toBe(after.sessionVersion);

    await svc.setRole(owner, 'lecteur@afri-soft.com', 'ADMIN');
    expect((await svc.find('lecteur@afri-soft.com'))!.role).toBe('ADMIN');
    await svc.remove(owner, 'lecteur@afri-soft.com');
    expect(await svc.find('lecteur@afri-soft.com')).toBeNull();
    expect(await status(svc.remove(owner, 'lecteur@afri-soft.com'))).toBe(404);
  });

  it('password helpers', () => {
    const seen = new Set(Array.from({ length: 50 }, () => temporaryDashPassword()));
    expect(seen.size).toBe(50);
    expect(weakDashPassword('court', 'a@b.cd')).toMatch(/10 caractères/);
    expect(weakDashPassword('celestin-2026', 'celestin@afri-soft.com')).toMatch(/e-mail/);
    expect(weakDashPassword('dg-tres-long-mdp', 'dg@afri-soft.com')).toBeNull();
    const old = Buffer.from(JSON.stringify({ e: 'x@y.z', x: Date.now() + 1000 })).toString('base64url');
    expect(parseDashSession('s', `${old}.bad`)).toBeNull();
  });
});
