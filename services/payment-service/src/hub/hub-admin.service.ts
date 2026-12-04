import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

/** Apps allowed to read every app's hub payments (AfriSoft's own back office). */
export function hubAdminAppIds(raw: string | undefined): Set<string> {
  const list = (raw ?? 'senga')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set(list.length ? list : ['senga']);
}

function parseDay(raw: string | undefined, endOfDay: boolean): Date | undefined {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const d = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+01:00`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** +243 81 234 5678 → +2438123…78 (enough to recognise a payment, not to call the person). */
export function maskPhone(phone: string): string {
  const p = String(phone ?? '');
  return p.length <= 8 ? p : `${p.slice(0, 7)}…${p.slice(-2)}`;
}

export type HubAdminQuery = {
  app?: string;
  status?: string;
  kind?: string;
  currency?: string;
  from?: string;
  to?: string;
  skip?: string;
  take?: string;
};

/**
 * Read-only back office of the payment hub: payments of every connected app (SENGA,
 * YABISO VIP, AFRISOFT SHOP…), grouped or listed. Only callers in AFRISOFT_HUB_ADMIN_APPS
 * (default `senga`), already authenticated by the hub HMAC guard.
 */
@Injectable()
export class HubAdminService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  assertAdmin(callerAppId: string | undefined) {
    const allowed = hubAdminAppIds(this.config.get<string>('AFRISOFT_HUB_ADMIN_APPS'));
    if (!callerAppId || !allowed.has(callerAppId.toLowerCase())) {
      throw new HttpException({ message: 'Accès administrateur du hub refusé.', code: 'HUB_ADMIN_FORBIDDEN' }, HttpStatus.FORBIDDEN);
    }
  }

  private where(q: HubAdminQuery) {
    const from = parseDay(q.from, false);
    const to = parseDay(q.to, true);
    const up = (v?: string) => (v ? v.trim().toUpperCase() : undefined);
    return {
      ...(q.app ? { appId: q.app.trim().toLowerCase() } : {}),
      ...(up(q.status) ? { status: up(q.status) } : {}),
      ...(up(q.kind) ? { kind: up(q.kind) } : {}),
      ...(up(q.currency) ? { currency: up(q.currency) } : {}),
      ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    };
  }

  async summary(q: HubAdminQuery) {
    const where = this.where(q);
    const [byApp, byTelecom, apps] = await Promise.all([
      this.prisma.hubPayment.groupBy({
        by: ['appId', 'currency', 'kind', 'status'],
        where,
        _count: { _all: true },
        _sum: { amountCdf: true },
      }),
      // Money that really moved, per operator: completed collections and payouts.
      this.prisma.hubPayment.groupBy({
        by: ['telecom', 'currency', 'kind'],
        where: { ...where, status: 'COMPLETED' },
        _count: { _all: true },
        _sum: { amountCdf: true },
      }),
      this.prisma.hubPayment.findMany({ distinct: ['appId'], select: { appId: true }, orderBy: { appId: 'asc' } }),
    ]);
    return {
      apps: apps.map((a) => a.appId),
      byApp: byApp.map((r) => ({
        app: r.appId,
        currency: r.currency,
        kind: r.kind,
        status: r.status,
        count: r._count._all,
        amount: r._sum.amountCdf ?? 0,
      })),
      byTelecom: byTelecom.map((r) => ({
        telecom: r.telecom,
        currency: r.currency,
        kind: r.kind,
        count: r._count._all,
        amount: r._sum.amountCdf ?? 0,
      })),
    };
  }

  async list(q: HubAdminQuery) {
    const where = this.where(q);
    const skip = Math.max(0, Math.min(100_000, Number(q.skip) || 0));
    const take = Math.max(1, Math.min(200, Number(q.take) || 50));
    const [total, rows] = await Promise.all([
      this.prisma.hubPayment.count({ where }),
      this.prisma.hubPayment.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
    ]);
    return {
      total,
      skip,
      take,
      items: rows.map((r) => ({
        id: r.id,
        app: r.appId,
        kind: r.kind,
        reference: r.reference,
        purpose: r.purpose,
        amount: r.amountCdf,
        currency: r.currency,
        telecom: r.telecom,
        phone: maskPhone(r.phone),
        status: r.status,
        failureReason: r.failureReason,
        createdAt: r.createdAt.toISOString(),
        completedAt: r.completedAt?.toISOString() ?? null,
      })),
    };
  }
}
