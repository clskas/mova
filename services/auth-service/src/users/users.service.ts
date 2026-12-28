import { SEED_DEMO_PHONE_RE } from '@mova/shared';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { User, UserRole, UserStatus } from '@prisma/client';
import {
  INTERNAL_API_KEY,
  serviceUrl,
  MovaErrorCode,
  MovaHttpException,
  OWNER_SUPER_ADMIN_PHONE,
  userNeedsPinSetup,
  RedisService,
  denyJwtUser,
  formatMovaPublicId,
  maskEmail,
  maskPhoneRdc,
  normalizePhoneRdc,
  validatePhoneRdc,
  isDemoUserInsertForbidden,
  isAdminHiddenPlayAccount,
  isPlayPrelaunchAccount,
  isSeedDemoPhone,
  sanitizeAdminPermissions,
  resolveAdminPermissions,
  isAdminPanelRole,
  accessLevelIdsFromPermissions,
  permissionsFromAccessLevelIds,
  permissionsMatchRoleDefaults,
} from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private enrichUser(user: {
    id: string;
    phone: string | null;
    googleId?: string | null;
    appleId?: string | null;
    localPinHash?: string | null;
    role: UserRole;
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
    status: UserStatus;
    avatarUrl?: string | null;
    managedCity?: string | null;
    homeCity?: string | null;
    language?: string | null;
    adminPermissions?: string[] | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    const { googleId, appleId, localPinHash: _pin, adminPermissions: rawPerms, ...safe } = user;
    const stored = sanitizeAdminPermissions(rawPerms);
    const effectivePermissions = isAdminPanelRole(user.role)
      ? resolveAdminPermissions(user.role, stored)
      : [];
    const hasSocial = Boolean(googleId || appleId);
    return {
      ...safe,
      adminPermissions: stored,
      effectivePermissions,
      // Cases UI : permissions stockées (pas l’élargissement legacy), sinon défauts du rôle.
      accessLevelIds:
        stored.length > 0
          ? accessLevelIdsFromPermissions(stored)
          : isAdminPanelRole(user.role)
            ? accessLevelIdsFromPermissions(effectivePermissions)
            : [],
      permissionsCustomized: stored.length > 0,
      publicId: formatMovaPublicId(user.id, user.role),
      phoneMasked: maskPhoneRdc(user.phone),
      emailMasked: maskEmail(user.email),
      googleLinked: Boolean(googleId),
      appleLinked: Boolean(appleId),
      hasPhone: Boolean(user.phone),
      canUnlinkGoogle: Boolean(googleId && (user.phone || appleId)),
      canUnlinkApple: Boolean(appleId && (user.phone || googleId)),
      canUnlinkPhone: Boolean(
        user.phone && hasSocial && user.phone !== OWNER_SUPER_ADMIN_PHONE,
      ),
      pinConfigured: Boolean(_pin),
      needsPinSetup: userNeedsPinSetup(user.phone, _pin),
      playPrelaunch: isPlayPrelaunchAccount(user),
    };
  }

  async findById(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (user.googleId && !String(user.email ?? '').trim()) {
      await this.ensureContactEmail(id);
      const refreshed = await this.prisma.user.findUnique({ where: { id } });
      if (refreshed) return this.enrichUser(refreshed);
    }
    return this.enrichUser(user);
  }

  /**
   * Auth User.email is the source of truth for PIN / KYC mail (not driver-service).
   * Google drivers sometimes had email wiped by onboarding PATCH — recover from OTP row.
   */
  async ensureContactEmail(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) return null;
    const existing = user.email?.trim();
    if (existing) return existing.toLowerCase();
    if (!user.googleId) return null;
    const recovered = await this.inferGoogleEmailFromOtp(user.createdAt);
    if (!recovered) return null;
    try {
      await this.prisma.user.update({ where: { id: userId }, data: { email: recovered } });
    } catch {
      /* unique collision — still use recovered address for this send */
    }
    return recovered;
  }

  /**
   * USSD / WhatsApp booking: the account of this phone, created as a passenger when it does
   * not exist yet (a feature phone can book without the app).
   */
  async ensurePassengerByPhone(rawPhone: string) {
    const phone = normalizePhoneRdc(String(rawPhone ?? '').trim());
    if (!validatePhoneRdc(phone)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Numéro invalide.');
    }
    const found = await this.prisma.user.findUnique({ where: { phone } });
    if (found) return { id: found.id, created: false, active: found.status === UserStatus.ACTIVE, language: found.language };
    const user = await this.prisma.user.create({ data: { phone, role: UserRole.PASSENGER, status: UserStatus.ACTIVE } });
    return { id: user.id, created: true, active: true, language: user.language };
  }

  /** Self-declared gender of several users (woman-driver preference). */
  async gendersOf(ids: string[]): Promise<Record<string, string | null>> {
    const list = [...new Set(ids.filter(Boolean))].slice(0, 500);
    if (!list.length) return {};
    const rows = await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, gender: true } });
    return Object.fromEntries(rows.map((r) => [r.id, r.gender ?? null]));
  }

  async updateProfile(
    id: string,
    data: { firstName?: string | null; lastName?: string | null; email?: string | null; language?: string | null; gender?: string | null },
  ) {
    const normalize = (value?: string | null) => (value == null ? null : value.trim() || null);
    const current = await this.prisma.user.findUnique({ where: { id } });
    if (!current) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    const patch: { firstName?: string | null; lastName?: string | null; email?: string | null; language?: string; gender?: string | null } = {};
    // Drivers: gender is checked by the team on the ID (woman-driver option = passenger safety).
    if (data.gender !== undefined && current.role !== UserRole.DRIVER) {
      patch.gender = data.gender === 'F' || data.gender === 'M' ? data.gender : null;
    }
    if (['fr', 'en', 'sw', 'ln'].includes(data.language ?? '')) patch.language = data.language as string;
    if (data.firstName !== undefined) patch.firstName = normalize(data.firstName);
    if (data.lastName !== undefined) patch.lastName = normalize(data.lastName);
    if (data.email !== undefined) {
      const next = normalize(data.email);
      if (next) patch.email = next.toLowerCase();
      else if (!current.googleId) patch.email = null;
    }
    const user = await this.prisma.user.update({ where: { id }, data: patch });
    return this.enrichUser(user);
  }

  private async playPrelaunchUserIds(): Promise<string[]> {
    try {
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM users
        WHERE phone IS NULL
          AND email IS NOT NULL
          AND (
            LOWER(email) LIKE '%@cloudtestlabaccounts.com'
            OR (
              role NOT IN ('RESTAURANT', 'RENTAL_PARTNER', 'DRIVER')
              AND LOWER(email) ~ '^[a-z0-9]+([._][a-z0-9]+)*\\.[0-9]{5}@gmail\\.com$'
            )
          )
      `;
      return rows.map((r) => r.id);
    } catch {
      const candidates = await this.prisma.user.findMany({
        where: { phone: null, NOT: { email: null } },
        select: { id: true, email: true, phone: true, firstName: true, lastName: true, role: true },
      });
      return candidates.filter(isAdminHiddenPlayAccount).map((u) => u.id);
    }
  }

  private async hiddenAdminUserIds(includePlayPrelaunch: boolean): Promise<string[]> {
    const [playIds, demoRows] = await Promise.all([
      includePlayPrelaunch ? Promise.resolve([] as string[]) : this.playPrelaunchUserIds(),
      this.prisma.user.findMany({
        where: { phone: { startsWith: '+2439000000' } },
        select: { id: true, phone: true, role: true },
      }),
    ]);
    const demoIds = demoRows
      .filter((u) => u.phone && isSeedDemoPhone(u.phone))
      .filter((u) => u.role !== UserRole.RESTAURANT && u.role !== UserRole.RENTAL_PARTNER)
      .map((u) => u.id);
    return [...new Set([...playIds, ...demoIds])];
  }

  /** Kinshasa calendar day → Date bounds (WAT / UTC+1). */
  private parseDayBound(ymd?: string, endOfDay = false): Date | undefined {
    const s = ymd?.trim();
    if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
    const d = new Date(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00'}+01:00`);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }

  private parseRoleFilter(role?: string): UserRole | undefined {
    const raw = role?.trim();
    if (!raw) return undefined;
    const upper = raw.toUpperCase();
    return (Object.values(UserRole) as string[]).includes(upper) ? (upper as UserRole) : undefined;
  }

  async countUsers(opts?: {
    includePlayPrelaunch?: boolean;
    role?: string;
    from?: string;
    to?: string;
    ids?: string[];
  }) {
    const roleFilter = this.parseRoleFilter(opts?.role);
    const fromAt = this.parseDayBound(opts?.from, false);
    const toAt = this.parseDayBound(opts?.to, true);
    const idList = (opts?.ids ?? []).map((id) => id.trim()).filter(Boolean);
    if (idList.length === 0 && opts?.ids) {
      return 0;
    }
    const hiddenIds = await this.hiddenAdminUserIds(opts?.includePlayPrelaunch === true);
    const clauses: Record<string, unknown>[] = [];
    if (roleFilter) clauses.push({ role: roleFilter });
    if (fromAt || toAt) {
      clauses.push({
        createdAt: {
          ...(fromAt ? { gte: fromAt } : {}),
          ...(toAt ? { lte: toAt } : {}),
        },
      });
    }
    if (idList.length > 0) {
      // Prisma IN lists stay reasonable when chunked by the caller; still accept up to a few k.
      clauses.push({ id: { in: idList } });
    }
    if (hiddenIds.length > 0) clauses.push({ id: { notIn: hiddenIds } });
    const where = clauses.length === 0 ? undefined : clauses.length === 1 ? clauses[0] : { AND: clauses };
    return this.prisma.user.count({ where });
  }

  async listUsers(
    skip = 0,
    take = 50,
    search?: string,
    includePlayPrelaunch = false,
    opts?: { role?: string; from?: string; to?: string },
  ) {
    const q = search?.trim();
    const roleFromSearch = this.roleFromSearch(q);
    const roleFilter = this.parseRoleFilter(opts?.role) ?? undefined;
    // A person lookup (name, phone, e-mail) ignores the period. A role word ("chauffeur") keeps it.
    const personLookup = Boolean(q) && !roleFromSearch;
    const fromAt = personLookup ? undefined : this.parseDayBound(opts?.from, false);
    const toAt = personLookup ? undefined : this.parseDayBound(opts?.to, true);
    const searchWhere = q
      ? this.userSearchWhere(q, roleFromSearch && !roleFilter ? roleFromSearch : undefined)
      : undefined;
    const hiddenIds = await this.hiddenAdminUserIds(includePlayPrelaunch);
    const clauses: Record<string, unknown>[] = [];
    if (searchWhere) clauses.push(searchWhere);
    if (roleFilter) clauses.push({ role: roleFilter });
    if (fromAt || toAt) {
      clauses.push({
        createdAt: {
          ...(fromAt ? { gte: fromAt } : {}),
          ...(toAt ? { lte: toAt } : {}),
        },
      });
    }
    if (hiddenIds.length > 0) clauses.push({ id: { notIn: hiddenIds } });
    const where = clauses.length === 0 ? undefined : clauses.length === 1 ? clauses[0] : { AND: clauses };
    const [data, total] = await Promise.all([
      this.prisma.user.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
      this.prisma.user.count({ where }),
    ]);
    const repaired = await Promise.all(
      data.map(async (u) => {
        let row = u;
        if (u.googleId && !String(u.email ?? '').trim()) {
          const recovered = await this.inferGoogleEmailFromOtp(u.createdAt);
          if (recovered) {
            try {
              row = await this.prisma.user.update({ where: { id: u.id }, data: { email: recovered } });
            } catch {
              /* unique collision — next Google login still fills it */
            }
          }
        }
        return this.enrichUser(row);
      }),
    );
    return {
      data: repaired,
      total,
      skip,
      take,
    };
  }

  /** Passengers (or any role) whose homeCity matches one of the given cities. */
  async listUsersByHomeCities(cities: string[], role: UserRole = UserRole.PASSENGER) {
    const keys = [...new Set(cities.map((c) => c.trim()).filter(Boolean))];
    if (keys.length === 0) return [];
    const users = await this.prisma.user.findMany({
      where: {
        role,
        OR: keys.map((c) => ({ homeCity: { equals: c, mode: 'insensitive' as const } })),
      },
      select: { id: true, homeCity: true, role: true },
      take: 3000,
      orderBy: { updatedAt: 'desc' },
    });
    return users;
  }

  /** Best-effort: stamp last activity city on a passenger (ride / delivery pickup). */
  async touchHomeCity(userId: string, city: string) {
    const trimmed = city?.trim();
    if (!userId || !trimmed) return { ok: false as const, reason: 'invalid' };
    const result = await this.prisma.user.updateMany({
      where: { id: userId, role: UserRole.PASSENGER },
      data: { homeCity: trimmed },
    });
    return { ok: true as const, updated: result.count };
  }

  /** Staff ops alertés en cas de SOS (SUPER_ADMIN, ADMIN, SUPPORT + CITY_ADMIN). */
  async listOpsStaffForAlerts() {
    const roles: UserRole[] = [
      UserRole.SUPER_ADMIN,
      UserRole.ADMIN,
      UserRole.SUPPORT,
      UserRole.CITY_ADMIN,
    ];
    const users = await this.prisma.user.findMany({
      where: { role: { in: roles }, status: UserStatus.ACTIVE },
      select: {
        id: true,
        phone: true,
        role: true,
        managedCity: true,
        firstName: true,
        lastName: true,
      },
      take: 200,
    });
    return users.map((u) => ({
      id: u.id,
      phone: u.phone,
      role: u.role,
      managedCity: u.managedCity,
      name: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || undefined,
    }));
  }

  /** Active users for SOS audience roles (passengers / drivers / partners). Cap avoids mass spam. */
  async listUsersByRolesForAlerts(roles: UserRole[], take = 500) {
    if (roles.length === 0) return [];
    const users = await this.prisma.user.findMany({
      where: { role: { in: roles }, status: UserStatus.ACTIVE },
      select: {
        id: true,
        phone: true,
        role: true,
        managedCity: true,
        firstName: true,
        lastName: true,
      },
      take: Math.min(Math.max(take, 1), 1000),
      orderBy: { createdAt: 'desc' },
    });
    return users.map((u) => ({
      id: u.id,
      phone: u.phone,
      role: u.role,
      managedCity: u.managedCity,
      name: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || undefined,
    }));
  }

  /**
   * Google Driver / partner whose e-mail was wiped (onboarding PATCH null).
   * Recovers the address from the Google OTP row (`otp_codes.phone` = e-mail).
   */
  async backfillMissingGoogleEmails() {
    const missing = await this.prisma.user.findMany({
      where: {
        googleId: { not: null },
        OR: [{ email: null }, { email: '' }],
      },
      select: { id: true, createdAt: true, firstName: true, lastName: true },
    });
    if (!missing.length) return { updated: 0 };
    let updated = 0;
    for (const user of missing) {
      const email = await this.inferGoogleEmailFromOtp(user.createdAt);
      if (!email) continue;
      try {
        await this.prisma.user.update({ where: { id: user.id }, data: { email } });
        updated += 1;
      } catch {
        /* unique email collision — leave for next login */
      }
    }
    return { updated };
  }

  private async inferGoogleEmailFromOtp(createdAt?: Date | null): Promise<string | null> {
    if (!createdAt || Number.isNaN(createdAt.getTime())) return null;
    const start = new Date(createdAt.getTime() - 30 * 60 * 1000);
    const end = new Date(createdAt.getTime() + 30 * 60 * 1000);
    const otps = await this.prisma.otpCode.findMany({
      where: {
        phone: { contains: '@' },
        createdAt: { gte: start, lte: end },
      },
      select: { phone: true },
    });
    const emails = [
      ...new Set(
        otps
          .map((row) => String(row.phone ?? '').trim().toLowerCase())
          .filter((value) => value.includes('@')),
      ),
    ];
    return emails.length === 1 ? emails[0] : null;
  }

  /**
   * One word matches any identity field. Several words (e.g. "Georges Katahindwa")
   * must each match somewhere — a full name is stored in firstName + lastName, never
   * in a single column.
   */
  private userSearchWhere(q: string, role?: UserRole) {
    // An account id (links from Litiges / Fraude « Fiche ↗ ») finds that exact account.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q.trim())) {
      return { id: q.trim() };
    }
    const fieldOr = (token: string) => ({
      OR: [
        { phone: { contains: token, mode: 'insensitive' as const } },
        { firstName: { contains: token, mode: 'insensitive' as const } },
        { lastName: { contains: token, mode: 'insensitive' as const } },
        { email: { contains: token, mode: 'insensitive' as const } },
        { homeCity: { contains: token, mode: 'insensitive' as const } },
        { managedCity: { contains: token, mode: 'insensitive' as const } },
      ],
    });
    const tokens = q.split(/\s+/).filter(Boolean);
    if (tokens.length > 1) {
      return { AND: tokens.map((token) => fieldOr(token)) };
    }
    return {
      OR: [...fieldOr(q).OR, ...(role ? [{ role }] : [])],
    };
  }

  private roleFromSearch(q?: string): UserRole | undefined {
    if (!q) return undefined;
    const key = q.trim().toLowerCase();
    const aliases: Record<string, UserRole> = {
      chauffeur: UserRole.DRIVER,
      chauffeurs: UserRole.DRIVER,
      driver: UserRole.DRIVER,
      passager: UserRole.PASSENGER,
      passenger: UserRole.PASSENGER,
      restaurant: UserRole.RESTAURANT,
      resto: UserRole.RESTAURANT,
      location: UserRole.RENTAL_PARTNER,
      loueur: UserRole.RENTAL_PARTNER,
      partenaire: UserRole.RESTAURANT,
      'partenaire location': UserRole.RENTAL_PARTNER,
      rental: UserRole.RENTAL_PARTNER,
      admin: UserRole.ADMIN,
    };
    if (aliases[key]) return aliases[key];
    const upper = q.trim().toUpperCase();
    return (Object.values(UserRole) as string[]).includes(upper) ? (upper as UserRole) : undefined;
  }

  /**
   * Accounts whose activity is not real customer activity, left out of the reports:
   * store-review demo phones (+2439000000xx), Google Play test robots, and staff accounts.
   */
  /** Store-review demo accounts only (not staff, who test with real drivers). */
  async storeReviewDemoIds() {
    const demo = await this.prisma.user.findMany({ where: { phone: { startsWith: '+2439000000' } }, select: { id: true, phone: true } });
    return { ids: demo.filter((u) => u.phone && SEED_DEMO_PHONE_RE.test(u.phone)).map((u) => u.id) };
  }

  async reportTestAccountIds() {
    const staffRoles = [
      UserRole.SUPER_ADMIN,
      UserRole.ADMIN,
      UserRole.SUPPORT,
      UserRole.FINANCE,
      UserRole.CONTENT,
      UserRole.CITY_ADMIN,
    ];
    const [staff, demo, play] = await Promise.all([
      this.prisma.user.findMany({ where: { role: { in: staffRoles } }, select: { id: true } }),
      this.prisma.user.findMany({ where: { phone: { startsWith: '+2439000000' } }, select: { id: true, phone: true } }),
      this.playPrelaunchUserIds(),
    ]);
    const ids = new Set<string>();
    for (const u of staff) ids.add(u.id);
    for (const u of demo) if (u.phone && SEED_DEMO_PHONE_RE.test(u.phone)) ids.add(u.id);
    for (const id of play) ids.add(id);
    return {
      ids: [...ids],
      counts: { staff: staff.length, storeReviewDemo: demo.length, playTestLab: play.length },
    };
  }

  async listPlayPrelaunchUsers() {
    const hiddenIds = await this.playPrelaunchUserIds();
    if (hiddenIds.length === 0) return { data: [], total: 0 };
    const data = await this.prisma.user.findMany({
      where: { id: { in: hiddenIds } },
      orderBy: { createdAt: 'desc' },
    });
    return {
      data: data.filter(isPlayPrelaunchAccount).map((u) => {
        const { googleId: _g, localPinHash, ...safe } = u;
        return { ...safe, playPrelaunch: true, pinConfigured: Boolean(localPinHash) };
      }),
      total: data.filter(isPlayPrelaunchAccount).length,
    };
  }

  async purgePlayPrelaunchUsers(actorId?: string) {
    const { data } = await this.listPlayPrelaunchUsers();
    const deleted: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const user of data) {
      if (user.role === UserRole.RESTAURANT || user.role === UserRole.RENTAL_PARTNER) {
        skipped.push({ id: user.id, reason: 'partenaire restaurant / location' });
        continue;
      }
      if (!isPlayPrelaunchAccount(user)) {
        skipped.push({ id: user.id, reason: 'hors motif Test Lab' });
        continue;
      }
      try {
        await this.purgeUser(user.id, actorId);
        deleted.push(user.id);
      } catch (e) {
        const body = e instanceof MovaHttpException ? e.getResponse() : null;
        const reason =
          body && typeof body === 'object' && 'message' in body
            ? String((body as { message?: string }).message)
            : 'refus de suppression';
        skipped.push({ id: user.id, reason });
      }
    }
    return { deleted: deleted.length, ids: deleted, skipped };
  }

  private assertAssignableRole(role?: UserRole) {
    const allowed: UserRole[] = [
      UserRole.PASSENGER,
      UserRole.DRIVER,
      UserRole.RESTAURANT,
      UserRole.RENTAL_PARTNER,
      UserRole.SUPER_ADMIN,
      UserRole.ADMIN,
      UserRole.SUPPORT,
      UserRole.FINANCE,
      UserRole.CONTENT,
      UserRole.CITY_ADMIN,
    ];
    if (role && !allowed.includes(role)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Rôle utilisateur invalide.');
    }
  }

  /** CITY_ADMIN must have a managedCity; other roles clear it. */
  private resolveManagedCityForRole(
    role: UserRole,
    managedCity: string | null | undefined,
    existingCity?: string | null,
  ): string | null {
    if (role !== UserRole.CITY_ADMIN) return null;
    const city = (managedCity !== undefined ? managedCity : existingCity)?.trim() || null;
    if (!city) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'CITY_ADMIN exige une ville gérée (managedCity), ex. Kinshasa ou Beni.',
      );
    }
    return city;
  }

  async createAdmin(data: {
    phone?: string;
    email?: string;
    role: UserRole;
    firstName?: string;
    lastName?: string;
    status?: UserStatus;
    managedCity?: string;
  }) {
    const rawPhone = data.phone?.trim() ?? '';
    const rawEmail = data.email?.trim().toLowerCase() ?? '';
    const hasPhone = rawPhone.length > 0;
    const hasEmail = rawEmail.length > 0;

    if (!hasPhone && !hasEmail) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Indiquez un téléphone ou un e-mail Google.',
      );
    }

    let phone: string | null = null;
    if (hasPhone) {
      phone = normalizePhoneRdc(rawPhone);
      if (!validatePhoneRdc(phone)) {
        throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
      }
      if (isDemoUserInsertForbidden(phone)) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Les comptes démo (+2439000000xx) ne peuvent pas être créés en production.',
        );
      }
    }

    let email: string | null = null;
    if (hasEmail) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.BAD_REQUEST,
          'E-mail Google invalide.',
        );
      }
      email = rawEmail;
    }

    // Compte Google-only (sans téléphone) : réservé aux rôles staff / admin ville.
    if (!phone && email) {
      const staffOnly = new Set<UserRole>([
        UserRole.SUPER_ADMIN,
        UserRole.ADMIN,
        UserRole.SUPPORT,
        UserRole.FINANCE,
        UserRole.CONTENT,
        UserRole.CITY_ADMIN,
      ]);
      if (!staffOnly.has(data.role)) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.BAD_REQUEST,
          'La création par e-mail Google sans téléphone est réservée aux comptes staff (ex. Admin ville).',
        );
      }
    }

    this.assertAssignableRole(data.role);
    const managedCity = this.resolveManagedCityForRole(data.role, data.managedCity);

    if (phone) {
      const existing = await this.prisma.user.findUnique({ where: { phone } });
      if (existing) {
        const promotePassengerToPartner =
          existing.role === UserRole.PASSENGER &&
          (data.role === UserRole.RESTAURANT || data.role === UserRole.RENTAL_PARTNER);
        if (existing.role === data.role) {
          return this.enrichUser(
            await this.prisma.user.update({
              where: { id: existing.id },
              data: {
                status: data.status ?? existing.status,
                managedCity,
                ...(email && !existing.email ? { email } : {}),
                ...(data.firstName !== undefined ? { firstName: data.firstName } : {}),
                ...(data.lastName !== undefined ? { lastName: data.lastName } : {}),
              },
            }),
          );
        }
        if (promotePassengerToPartner) {
          return this.enrichUser(
            await this.prisma.user.update({
              where: { id: existing.id },
              data: {
                role: data.role,
                status: data.status ?? UserStatus.ACTIVE,
                managedCity: null,
                ...(data.firstName !== undefined ? { firstName: data.firstName } : {}),
                ...(data.lastName !== undefined ? { lastName: data.lastName } : {}),
              },
            }),
          );
        }
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.CONFLICT,
          `Ce numéro existe déjà (rôle: ${existing.role}). Modifiez le rôle depuis la fiche utilisateur.`,
        );
      }
    }

    if (email) {
      const existingByEmail = await this.prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
      });
      if (existingByEmail) {
        if (existingByEmail.role === data.role && !phone) {
          return this.enrichUser(
            await this.prisma.user.update({
              where: { id: existingByEmail.id },
              data: {
                status: data.status ?? existingByEmail.status,
                managedCity,
                email,
                ...(data.firstName !== undefined ? { firstName: data.firstName } : {}),
                ...(data.lastName !== undefined ? { lastName: data.lastName } : {}),
              },
            }),
          );
        }
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.CONFLICT,
          `Cet e-mail existe déjà (rôle: ${existingByEmail.role}). Modifiez le rôle depuis la fiche utilisateur.`,
        );
      }
    }

    const user = await this.prisma.user.create({
      data: {
        phone,
        email,
        role: data.role,
        status: data.status ?? (data.role === UserRole.DRIVER ? UserStatus.PENDING_KYC : UserStatus.ACTIVE),
        firstName: data.firstName,
        lastName: data.lastName,
        managedCity,
      },
    });
    return this.enrichUser(user);
  }

  async updateAdmin(
    id: string,
    data: {
      role?: UserRole;
      phone?: string | null;
      status?: UserStatus;
      firstName?: string;
      lastName?: string;
      managedCity?: string | null;
      homeCity?: string | null;
      avatarUrl?: string | null;
      gender?: string | null;
      adminPermissions?: string[];
      accessLevelIds?: string[];
    },
  ) {
    const existing = await this.findById(id);
    this.assertAssignableRole(data.role);
    if (data.status === UserStatus.SUSPENDED) {
      this.assertNotOwnerSuspend(existing.phone);
    }
    const nextRole = data.role ?? existing.role;
    const managedCity = this.resolveManagedCityForRole(
      nextRole,
      data.managedCity,
      existing.managedCity,
    );
    const homeCity =
      data.homeCity !== undefined
        ? typeof data.homeCity === 'string' && data.homeCity.trim()
          ? data.homeCity.trim()
          : null
        : undefined;
    const {
      managedCity: _mc,
      homeCity: _hc,
      adminPermissions: rawPerms,
      accessLevelIds,
      phone: rawPhone,
      avatarUrl: rawAvatar,
      gender: rawGender,
      ...rest
    } = data;
    const gender = rawGender === undefined ? undefined : rawGender === 'F' || rawGender === 'M' ? rawGender : null;
    // Empty string "" is not a valid unique phone (Google-only accounts) — coerce to null / omit.
    let phone: string | null | undefined = undefined;
    if (rawPhone !== undefined) {
      const trimmed = typeof rawPhone === 'string' ? rawPhone.trim() : '';
      phone = trimmed.length > 0 ? trimmed : null;
    }
    const avatarUrl =
      rawAvatar === undefined
        ? undefined
        : typeof rawAvatar === 'string' && rawAvatar.trim()
          ? rawAvatar.trim()
          : null;
    let adminPermissions: string[] | undefined;
    if (accessLevelIds !== undefined || rawPerms !== undefined) {
      if (!isAdminPanelRole(nextRole)) {
        adminPermissions = [];
      } else if (accessLevelIds !== undefined) {
        const fromLevels = permissionsFromAccessLevelIds(accessLevelIds);
        adminPermissions = permissionsMatchRoleDefaults(nextRole, fromLevels) ? [] : fromLevels;
      } else {
        adminPermissions = sanitizeAdminPermissions(rawPerms);
        if (permissionsMatchRoleDefaults(nextRole, adminPermissions)) {
          adminPermissions = [];
        }
      }
    }
    try {
      const updated = await this.prisma.user.update({
        where: { id },
        data: {
          ...(gender !== undefined ? { gender } : {}),
          ...rest,
          managedCity,
          ...(homeCity !== undefined ? { homeCity } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(avatarUrl !== undefined ? { avatarUrl } : {}),
          ...(adminPermissions !== undefined ? { adminPermissions } : {}),
        },
      });
      if (data.status === UserStatus.SUSPENDED) {
        await this.denySuspendedUser(updated.id);
      }
      return this.enrichUser(updated);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'P2002') {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.CONFLICT,
          'Ce numéro de téléphone est déjà utilisé par un autre compte.',
        );
      }
      throw err;
    }
  }

  /**
   * « Supprimer mon compte » from the apps (App Store 5.1.1(v)).
   * Personal data is erased and the account closed for good: name, phone, e-mail, Google /
   * Apple links, photo and PIN are removed, the driver file and KYC documents are deleted.
   * Trip and payment records stay, anonymous, for the accounting the law requires. Refused
   * while a ride or delivery is under way. The same phone can sign up again as a new account.
   */
  async deleteOwnAccount(userId: string, opts: { allOrNothing?: boolean } = {}) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    this.assertNotOwnerDelete(user.phone);
    if (isAdminPanelRole(user.role)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Un compte d’administration ne peut pas être supprimé depuis l’application. Contactez le support.',
      );
    }
    const jobs = await this.fetchActiveJobs(userId);
    if (jobs.active) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.CONFLICT,
        'Une course ou une livraison est en cours. Terminez-la ou annulez-la, puis supprimez votre compte.',
      );
    }
    const erased = await Promise.allSettled(
      ['driver', 'notification'].map((svc) =>
        fetch(serviceUrl(svc as 'driver' | 'notification', `/internal/users/${userId}/data`), {
          method: 'DELETE',
          headers: { 'x-internal-api-key': INTERNAL_API_KEY },
          signal: AbortSignal.timeout(8000),
        }),
      ),
    );
    if (opts.allOrNothing && erased.some((r) => r.status === 'rejected' || !r.value.ok)) throw this.tryLater();
    if (user.phone) await this.prisma.otpCode.deleteMany({ where: { phone: user.phone } });
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        phone: null,
        googleId: null,
        appleId: null,
        email: null,
        firstName: 'Compte',
        lastName: 'supprimé',
        avatarUrl: null,
        localPinHash: null,
        localPinSetAt: null,
        gender: null,
        referralCode: null,
        status: UserStatus.SUSPENDED,
        afrisoftAccounts: { deleteMany: {} },
      },
    });
    await this.denySuspendedUser(userId);
    return { deleted: true };
  }

  /**
   * « Mon compte » (Compte AfriSoft) asks whether this person may leave, then erases.
   * Stricter than the app, which warns that a wallet balance is lost: nobody confirms here.
   * Refusal: 409 with the reason shown to the person (200 characters at most).
   */
  async leaveAfrisoft(sub: string, erase: boolean) {
    const accounts = await this.prisma.afrisoftAccount.findMany({ where: { sub }, include: { user: true } });
    const users = accounts.flatMap(({ user }) => (user ? [user] : []));
    for (const user of users) await this.assertMayLeave(user);
    if (!erase) return;
    for (const user of users) await this.deleteOwnAccount(user.id, { allOrNothing: true });
    await this.prisma.afrisoftAccount.deleteMany({ where: { sub, userId: null } });
  }

  private async assertMayLeave(user: User) {
    const refuse = (reason: string) => new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.CONFLICT, reason);
    if (user.role !== UserRole.PASSENGER && user.role !== UserRole.DRIVER) {
      throw refuse("Ce compte gère SENGA ou un commerce. Contactez l'assistance.");
    }
    if (user.status === UserStatus.SUSPENDED) throw refuse("Ce compte est suspendu. Contactez l'assistance.");
    const [jobs, money] = await Promise.all([this.fetchActiveJobs(user.id), this.fetchMoneyLeft(user.id)]);
    if (jobs.active || jobs.pending > 0) {
      throw refuse('Vous avez une course, une commande ou une réservation en cours. Terminez-la ou annulez-la.');
    }
    if (money.disputes > 0) throw refuse('Un litige de paiement est ouvert. Attendez la décision.');
    if (money.inProgress > 0) throw refuse('Un paiement ou un retrait est en cours. Réessayez demain.');
    if (money.debtCdf > 0) throw refuse(`Vous devez encore ${money.debtCdf} FC à SENGA. Réglez cette somme d'abord.`);
    if (money.balanceCdf > 0) {
      throw refuse(
        `Il vous reste ${money.balanceCdf} FC. Dépensez-les ou retirez-les, ou supprimez votre compte dans l'application SENGA pour y renoncer.`,
      );
    }
  }

  private fetchActiveJobs(userId: string) {
    return this.askService<{ active: boolean; pending: number }>('ride', `/internal/users/${userId}/active-jobs`);
  }

  private fetchMoneyLeft(userId: string) {
    return this.askService<{ balanceCdf: number; debtCdf: number; inProgress: number; disputes: number }>(
      'payment',
      `/internal/users/${userId}/money-left`,
    );
  }

  private async askService<T>(service: 'ride' | 'payment', path: string): Promise<T> {
    const res = await fetch(serviceUrl(service, path), {
      headers: { 'x-internal-api-key': INTERNAL_API_KEY },
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!res?.ok) throw this.tryLater();
    return (await res.json()) as T;
  }

  private tryLater() {
    return new MovaHttpException(
      MovaErrorCode.INTERNAL_ERROR,
      HttpStatus.SERVICE_UNAVAILABLE,
      'Suppression momentanément impossible. Réessayez dans quelques minutes.',
    );
  }

  async deactivateUser(id: string) {
    const existing = await this.findById(id);
    this.assertNotOwnerSuspend(existing.phone);
    const updated = await this.prisma.user.update({ where: { id }, data: { status: UserStatus.SUSPENDED } });
    await this.denySuspendedUser(updated.id);
    return updated;
  }

  async purgeUser(id: string, actorId?: string) {
    const existing = await this.prisma.user.findUnique({ where: { id } });
    if (!existing) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (actorId && existing.id === actorId) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Vous ne pouvez pas supprimer votre propre compte.',
      );
    }
    this.assertNotOwnerDelete(existing.phone);
    if (existing.role === UserRole.SUPER_ADMIN) {
      const superAdmins = await this.prisma.user.count({ where: { role: UserRole.SUPER_ADMIN } });
      if (superAdmins <= 1) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Impossible de supprimer le dernier compte SUPER_ADMIN.',
        );
      }
    }
    if (existing.phone) {
      await this.prisma.otpCode.deleteMany({ where: { phone: existing.phone } });
    }
    await this.denySuspendedUser(existing.id);
    await this.prisma.user.delete({ where: { id } });
    return { deleted: true, id };
  }

  private assertNotOwnerSuspend(phone?: string | null) {
    if (phone && normalizePhoneRdc(phone) === OWNER_SUPER_ADMIN_PHONE) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Impossible de suspendre le compte propriétaire SUPER_ADMIN.',
      );
    }
  }

  private assertNotOwnerDelete(phone?: string | null) {
    if (phone && normalizePhoneRdc(phone) === OWNER_SUPER_ADMIN_PHONE) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Impossible de supprimer le compte propriétaire SUPER_ADMIN.',
      );
    }
  }

  private async denySuspendedUser(userId: string) {
    if (!this.redis) return;
    try {
      await denyJwtUser(this.redis, userId);
    } catch {
      /* DB status already SUSPENDED; denylist is extra */
    }
  }
}
