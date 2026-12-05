import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { checkDashLogin, hashDashPassword, parseDashUsers, temporaryDashPassword, weakDashPassword } from './hub-dashboard.auth';

/** OWNER = account in AFRISOFT_DASH_USERS (server script); ADMIN / LECTEUR = managed on the page. */
export type DashRole = 'OWNER' | 'ADMIN' | 'LECTEUR';

export type DashAccount = {
  email: string;
  role: DashRole;
  mustChangePassword: boolean;
  sessionVersion: number;
};

export const DASH_MANAGED_ROLES = ['ADMIN', 'LECTEUR'] as const;

/** Plain e-mail shape check, linear time (no backtracking regex on user input). */
export function validDashEmail(email: string): boolean {
  if (email.length > 200 || /[\s,|]/.test(email)) return false;
  const parts = email.split('@');
  if (parts.length !== 2 || !parts[0]) return false;
  const labels = parts[1].split('.');
  return labels.length >= 2 && labels.every((l) => l.length > 0);
}

function bad(message: string, status = HttpStatus.BAD_REQUEST): never {
  throw new HttpException({ message }, status);
}

export function normalizeDashEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase();
}

/**
 * Accounts of the AfriSoft Pay management dashboard. Owner accounts stay in the hub env
 * (created with the server script, recovery path if every online admin is lost); the
 * others live in hub_dashboard_users and are managed on the « Gestion des comptes » page.
 * Passwords are never stored nor shown except the one-time temporary password.
 */
@Injectable()
export class HubDashboardAccountsService {
  private readonly logger = new Logger(HubDashboardAccountsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private owners() {
    return parseDashUsers(this.config.get<string>('AFRISOFT_DASH_USERS'));
  }

  isOwner(email: string) {
    return this.owners().some((u) => u.email === email);
  }

  /** The account behind a session, or null when removed. */
  async find(email: string): Promise<DashAccount | null> {
    if (this.isOwner(email)) return { email, role: 'OWNER', mustChangePassword: false, sessionVersion: 0 };
    const row = await this.prisma.hubDashboardUser.findUnique({ where: { email } });
    if (!row) return null;
    return {
      email: row.email,
      role: row.role === 'ADMIN' ? 'ADMIN' : 'LECTEUR',
      mustChangePassword: row.mustChangePassword,
      sessionVersion: row.sessionVersion,
    };
  }

  /** The account when the password matches, else null. Constant time for unknown e-mails. */
  async login(rawEmail: string, password: string): Promise<DashAccount | null> {
    const email = normalizeDashEmail(rawEmail);
    const owners = this.owners();
    if (owners.some((u) => u.email === email)) {
      return checkDashLogin(owners, email, password) ? { email, role: 'OWNER', mustChangePassword: false, sessionVersion: 0 } : null;
    }
    const row = email ? await this.prisma.hubDashboardUser.findUnique({ where: { email } }) : null;
    const salt = row ? Buffer.from(row.salt, 'hex') : Buffer.alloc(16);
    const got = hashDashPassword(String(password ?? ''), salt);
    if (!row) return null;
    const want = Buffer.from(row.hash, 'hex');
    if (want.length !== got.length || !timingSafeEqual(got, want)) return null;
    await this.prisma.hubDashboardUser.update({ where: { email }, data: { lastLoginAt: new Date() } });
    return {
      email,
      role: row.role === 'ADMIN' ? 'ADMIN' : 'LECTEUR',
      mustChangePassword: row.mustChangePassword,
      sessionVersion: row.sessionVersion,
    };
  }

  private secret(password: string) {
    const salt = randomBytes(16);
    return { salt: salt.toString('hex'), hash: hashDashPassword(password, salt).toString('hex') };
  }

  /** Own password change (online accounts). Open sessions end; the caller re-reads the account. */
  async changeOwnPassword(me: DashAccount, current: string, next: string): Promise<void> {
    if (me.role === 'OWNER') {
      bad('Compte propriétaire : son mot de passe se change sur le serveur, avec le script ajouter-utilisateur-tableau.sh.');
    }
    const ok = await this.login(me.email, current);
    if (!ok) bad('Mot de passe actuel incorrect.', HttpStatus.FORBIDDEN);
    const weak = weakDashPassword(next, me.email);
    if (weak) bad(weak);
    if (next === current) bad('Choisissez un mot de passe différent de l’actuel.');
    await this.prisma.hubDashboardUser.update({
      where: { email: me.email },
      data: { ...this.secret(next), mustChangePassword: false, sessionVersion: { increment: 1 } },
    });
    this.logger.log(`dashboard: ${me.email} changed own password`);
  }

  assertCanManage(me: DashAccount) {
    if (me.role !== 'OWNER' && me.role !== 'ADMIN') bad('Réservé aux administrateurs du tableau de bord.', HttpStatus.FORBIDDEN);
  }

  async list(me: DashAccount) {
    this.assertCanManage(me);
    const rows = await this.prisma.hubDashboardUser.findMany({ orderBy: { createdAt: 'asc' } });
    return {
      items: [
        ...this.owners().map((u) => ({ email: u.email, role: 'OWNER' as DashRole, mustChangePassword: false, createdBy: null, createdAt: null, lastLoginAt: null })),
        ...rows.map((r) => ({
          email: r.email,
          role: (r.role === 'ADMIN' ? 'ADMIN' : 'LECTEUR') as DashRole,
          mustChangePassword: r.mustChangePassword,
          createdBy: r.createdBy,
          createdAt: r.createdAt,
          lastLoginAt: r.lastLoginAt,
        })),
      ],
    };
  }

  private role(raw: unknown): 'ADMIN' | 'LECTEUR' {
    const r = String(raw ?? '').toUpperCase();
    if (r !== 'ADMIN' && r !== 'LECTEUR') bad('Rôle inconnu : choisissez Administrateur ou Lecteur.');
    return r;
  }

  private async managed(email: string) {
    if (this.isOwner(email)) bad('Compte propriétaire : il se gère uniquement sur le serveur.', HttpStatus.FORBIDDEN);
    const row = await this.prisma.hubDashboardUser.findUnique({ where: { email } });
    if (!row) bad('Compte introuvable.', HttpStatus.NOT_FOUND);
    return row;
  }

  /** New account with a temporary password, shown once to the admin. */
  async create(me: DashAccount, rawEmail: unknown, rawRole: unknown) {
    this.assertCanManage(me);
    const email = normalizeDashEmail(rawEmail);
    if (!validDashEmail(email)) bad('Adresse e-mail invalide.');
    const role = this.role(rawRole);
    if (this.isOwner(email) || (await this.prisma.hubDashboardUser.findUnique({ where: { email } }))) {
      bad('Ce compte existe déjà.', HttpStatus.CONFLICT);
    }
    const temporaryPassword = temporaryDashPassword();
    await this.prisma.hubDashboardUser.create({
      data: { email, role, ...this.secret(temporaryPassword), mustChangePassword: true, createdBy: me.email },
    });
    this.logger.log(`dashboard: ${me.email} created ${email} (${role})`);
    return { email, role, temporaryPassword };
  }

  /** Forgotten password: new temporary password, every open session of that account ends. */
  async resetPassword(me: DashAccount, rawEmail: unknown) {
    this.assertCanManage(me);
    const email = normalizeDashEmail(rawEmail);
    if (email === me.email) bad('Pour votre propre compte, utilisez « Changer mon mot de passe ».');
    await this.managed(email);
    const temporaryPassword = temporaryDashPassword();
    await this.prisma.hubDashboardUser.update({
      where: { email },
      data: { ...this.secret(temporaryPassword), mustChangePassword: true, sessionVersion: { increment: 1 } },
    });
    this.logger.log(`dashboard: ${me.email} reset the password of ${email}`);
    return { email, temporaryPassword };
  }

  async setRole(me: DashAccount, rawEmail: unknown, rawRole: unknown) {
    this.assertCanManage(me);
    const email = normalizeDashEmail(rawEmail);
    if (email === me.email) bad('Vous ne pouvez pas changer votre propre rôle.');
    const role = this.role(rawRole);
    await this.managed(email);
    await this.prisma.hubDashboardUser.update({ where: { email }, data: { role } });
    this.logger.log(`dashboard: ${me.email} set ${email} to ${role}`);
    return { email, role };
  }

  async remove(me: DashAccount, rawEmail: unknown) {
    this.assertCanManage(me);
    const email = normalizeDashEmail(rawEmail);
    if (email === me.email) bad('Vous ne pouvez pas supprimer votre propre compte.');
    await this.managed(email);
    await this.prisma.hubDashboardUser.delete({ where: { email } });
    this.logger.log(`dashboard: ${me.email} removed ${email}`);
    return { email, removed: true };
  }
}
