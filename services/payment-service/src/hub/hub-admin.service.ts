import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { hubAmount } from './hub-amount';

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
        amount: hubAmount(r._sum.amountCdf),
      })),
      byTelecom: byTelecom.map((r) => ({
        telecom: r.telecom,
        currency: r.currency,
        kind: r.kind,
        count: r._count._all,
        amount: hubAmount(r._sum.amountCdf),
      })),
    };
  }

  /**
   * Estimated merchant balance per operator and currency, since the first hub payment:
   * completed collections minus completed payouts, every app together (one merchant account).
   * Ignores the dashboard filters on purpose. SerdiPay's payout commission is estimated with
   * HUB_PAYOUT_FEE_PCT (default 1.75 %: B2C rate of the AfriMoMo contract of 2026-07-03, close to the
   * 2026-12-11 measure — Airtel 298 FC on 17 300 FC paid out, M-Pesa 97 FC on 6 225 FC). The 2.75 % C2B
   * fee is paid by the customer on top of the price, not taken from the merchant balance.
   * Operations made outside the hub are not known here.
   */
  payoutFeePct(): number {
    const env = this.config.get<string>('HUB_PAYOUT_FEE_PCT')?.trim();
    const raw = env ? Number(env.replace(',', '.')) : NaN;
    return Number.isFinite(raw) && raw >= 0 && raw <= 20 ? raw : 1.75;
  }

  async balance() {
    const feePct = this.payoutFeePct();
    const rows = await this.prisma.hubPayment.groupBy({
      by: ['telecom', 'currency', 'kind'],
      where: { status: 'COMPLETED' },
      _sum: { amountCdf: true },
      _max: { completedAt: true },
    });
    const map = new Map<string, { telecom: string; currency: string; collected: number; paidOut: number; lastAt: Date | null }>();
    for (const r of rows) {
      const key = `${r.telecom}|${r.currency}`;
      const b = map.get(key) ?? { telecom: r.telecom, currency: r.currency, collected: 0, paidOut: 0, lastAt: null };
      const amount = hubAmount(r._sum.amountCdf);
      if (r.kind === 'PAYOUT') b.paidOut += amount;
      else b.collected += amount;
      const last = r._max.completedAt ?? null;
      if (last && (!b.lastAt || last > b.lastAt)) b.lastAt = last;
      map.set(key, b);
    }
    const items = [...map.values()]
      .map((b) => ({
        telecom: b.telecom,
        currency: b.currency,
        collected: b.collected,
        paidOut: b.paidOut,
        fees: this.payoutFee(b.paidOut, b.currency, feePct),
        balance: hubAmount(b.collected - b.paidOut - this.payoutFee(b.paidOut, b.currency, feePct)),
        lastAt: b.lastAt?.toISOString() ?? null,
      }))
      .sort((a, b) => a.currency.localeCompare(b.currency) || a.telecom.localeCompare(b.telecom));
    const totals: Record<string, number> = {};
    for (const i of items) totals[i.currency] = hubAmount((totals[i.currency] ?? 0) + i.balance);
    return { items, totals, payoutFeePct: feePct };
  }

  /** Estimated commission on payouts: whole francs (CDF), cents (USD). */
  private payoutFee(paidOut: number, currency: string, pct: number): number {
    const fee = (paidOut * pct) / 100;
    return currency === 'USD' ? hubAmount(fee) : Math.round(fee);
  }

  /** Completed money per Kinshasa day, app, currency and kind (for the dashboard chart). */
  async daily(q: HubAdminQuery) {
    const to = parseDay(q.to, true) ?? new Date();
    const from = parseDay(q.from, false) ?? new Date(to.getTime() - 29 * 86_400_000);
    const app = q.app ? q.app.trim().toLowerCase() : null;
    const rows = await this.prisma.$queryRaw<
      Array<{ day: string; app: string; currency: string; kind: string; count: bigint; amount: unknown }>
    >`
      SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Kinshasa', 'YYYY-MM-DD') AS day,
             "appId" AS app, currency, kind, COUNT(*) AS count, SUM("amountCdf") AS amount
      FROM hub_payments
      WHERE status = 'COMPLETED' AND "createdAt" >= ${from} AND "createdAt" <= ${to}
        AND (${app}::text IS NULL OR "appId" = ${app})
      GROUP BY 1, 2, 3, 4
      ORDER BY 1`;
    return rows.map((r) => ({
      day: r.day,
      app: r.app,
      currency: r.currency,
      kind: r.kind,
      count: Number(r.count),
      amount: hubAmount(r.amount),
    }));
  }

  /** CSV for Excel (semicolons, UTF-8 BOM), at most 10 000 rows. */
  async exportCsv(q: HubAdminQuery): Promise<string> {
    const rows = await this.prisma.hubPayment.findMany({ where: this.where(q), orderBy: { createdAt: 'desc' }, take: 10_000 });
    const esc = (v: unknown) => {
      const s = v == null ? '' : String(v);
      return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const head = ['Date', 'Application', 'Type', 'Montant', 'Devise', 'Opérateur', 'Numéro', 'Statut', 'Motif', 'Référence'];
    const lines = rows.map((r) =>
      [
        r.createdAt.toISOString(),
        r.appId,
        r.kind === 'PAYOUT' ? 'Retrait' : 'Encaissement',
        hubAmount(r.amountCdf).toLocaleString('fr-FR', { maximumFractionDigits: 2 }),
        r.currency,
        r.telecom,
        maskPhone(r.phone),
        r.status,
        r.failureReason ?? '',
        r.reference,
      ]
        .map(esc)
        .join(';'),
    );
    return '﻿' + [head.join(';'), ...lines].join('\r\n') + '\r\n';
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
        amount: hubAmount(r.amountCdf),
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
