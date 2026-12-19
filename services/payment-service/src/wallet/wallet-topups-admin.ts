import type { Prisma } from '@prisma/client';

/** Marque d'une recharge annulée par l'utilisateur (voir WalletService). */
const USER_CANCEL_MARK = "— annulée par l'utilisateur";

export type TopUpStatus = 'COMPLETED' | 'PENDING' | 'FAILED' | 'CANCELLED';
export type TopUpOperator = 'MPESA' | 'AIRTEL' | 'ORANGE' | 'AFRIMONEY' | 'OTHER';

export type TopUpAdminQuery = {
  from?: string;
  to?: string;
  status?: string;
  operator?: string;
  userIds?: string[];
  minCdf?: number;
  maxCdf?: number;
  skip?: number;
  take?: number;
};

/** Toutes les recharges du portefeuille : Mobile Money (en attente, réussies, échouées) et anciennes recharges directes. */
const TOPUP_WHERE: Prisma.WalletTransactionWhereInput = {
  OR: [
    { type: { in: ['TOPUP_PENDING', 'TOPUP_COMPLETED', 'TOPUP_FAILED'] } },
    { type: 'CREDIT', description: { startsWith: 'Recharge' } },
  ],
};

const OPERATOR_WORDS: Record<Exclude<TopUpOperator, 'OTHER'>, string[]> = {
  MPESA: ['M-Pesa', 'MPESA', 'Mpesa'],
  AIRTEL: ['Airtel', 'AIRTEL'],
  ORANGE: ['Orange', 'ORANGE'],
  AFRIMONEY: ['AfriMoney', 'AFRIMONEY', 'Afrimoney'],
};

export function topUpStatus(type: string, description?: string | null): TopUpStatus {
  if (type === 'TOPUP_PENDING') return 'PENDING';
  if (type === 'TOPUP_FAILED') return description?.includes(USER_CANCEL_MARK) ? 'CANCELLED' : 'FAILED';
  return 'COMPLETED';
}

export function topUpOperator(description?: string | null): TopUpOperator {
  const d = description ?? '';
  for (const [op, words] of Object.entries(OPERATOR_WORDS)) {
    if (words.some((w) => d.includes(w))) return op as TopUpOperator;
  }
  return 'OTHER';
}

/** AAAA-MM-JJ, heure de Kinshasa (UTC+1). */
export function kinshasaDay(raw: string | undefined, endOfDay: boolean): Date | undefined {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const d = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+01:00`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function statusWhere(status?: string): Prisma.WalletTransactionWhereInput | null {
  switch ((status ?? '').toUpperCase()) {
    case 'COMPLETED':
      return { type: { in: ['TOPUP_COMPLETED', 'CREDIT'] } };
    case 'PENDING':
      return { type: 'TOPUP_PENDING' };
    case 'FAILED':
      return { type: 'TOPUP_FAILED', NOT: { description: { contains: USER_CANCEL_MARK } } };
    case 'CANCELLED':
      return { type: 'TOPUP_FAILED', description: { contains: USER_CANCEL_MARK } };
    default:
      return null;
  }
}

function operatorWhere(operator?: string): Prisma.WalletTransactionWhereInput | null {
  const op = (operator ?? '').toUpperCase() as TopUpOperator;
  if (op === 'OTHER') {
    return { NOT: { OR: Object.values(OPERATOR_WORDS).flat().map((w) => ({ description: { contains: w } })) } };
  }
  const words = OPERATOR_WORDS[op as Exclude<TopUpOperator, 'OTHER'>];
  return words ? { OR: words.map((w) => ({ description: { contains: w } })) } : null;
}

/** Filtres sans le statut (les totaux par statut les reprennent). */
export function topUpBaseWhere(q: TopUpAdminQuery): Prisma.WalletTransactionWhereInput {
  const from = kinshasaDay(q.from, false);
  const to = kinshasaDay(q.to, true);
  const and: Prisma.WalletTransactionWhereInput[] = [TOPUP_WHERE];
  const op = operatorWhere(q.operator);
  if (op) and.push(op);
  if (from || to) and.push({ createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
  if (q.userIds) and.push({ wallet: { userId: { in: q.userIds } } });
  if (q.minCdf != null || q.maxCdf != null) {
    and.push({
      amountCdf: { ...(q.minCdf != null ? { gte: q.minCdf } : {}), ...(q.maxCdf != null ? { lte: q.maxCdf } : {}) },
    });
  }
  return { AND: and };
}

export function topUpWhere(q: TopUpAdminQuery): Prisma.WalletTransactionWhereInput {
  const base = topUpBaseWhere(q);
  const st = statusWhere(q.status);
  return st ? { AND: [base, st] } : base;
}

type Db = {
  walletTransaction: {
    findMany: (args: Prisma.WalletTransactionFindManyArgs) => Promise<unknown[]>;
    count: (args: { where: Prisma.WalletTransactionWhereInput }) => Promise<number>;
    aggregate: (args: {
      where: Prisma.WalletTransactionWhereInput;
      _sum: { amountCdf: true };
      _count: { _all: true };
    }) => Promise<{ _sum: { amountCdf: number | null }; _count: { _all: number } }>;
  };
};

/** Super admin : liste des recharges du portefeuille de tous les utilisateurs, avec totaux par statut. */
export async function listWalletTopUps(db: Db, q: TopUpAdminQuery) {
  const skip = Math.max(0, Math.floor(Number(q.skip ?? 0)) || 0);
  const take = Math.min(200, Math.max(1, Math.floor(Number(q.take ?? 50)) || 50));
  const where = topUpWhere(q);
  const base = topUpBaseWhere(q);
  const statuses: TopUpStatus[] = ['COMPLETED', 'PENDING', 'FAILED', 'CANCELLED'];
  const [rows, total, ...sums] = await Promise.all([
    db.walletTransaction.findMany({
      where,
      skip,
      take,
      orderBy: { createdAt: 'desc' },
      include: { wallet: { select: { userId: true, balanceCdf: true } } },
    }),
    db.walletTransaction.count({ where }),
    ...statuses.map((s) =>
      db.walletTransaction.aggregate({
        where: { AND: [base, statusWhere(s)!] },
        _sum: { amountCdf: true },
        _count: { _all: true },
      }),
    ),
  ]);
  const totals = Object.fromEntries(
    statuses.map((s, i) => [s, { count: sums[i]._count._all, amountCdf: sums[i]._sum.amountCdf ?? 0 }]),
  ) as Record<TopUpStatus, { count: number; amountCdf: number }>;
  const data = (
    rows as Array<{
      id: string;
      amountCdf: number;
      type: string;
      description: string | null;
      reference: string | null;
      createdAt: Date;
      wallet: { userId: string; balanceCdf: number };
    }>
  ).map((r) => ({
    id: r.id,
    userId: r.wallet.userId,
    walletBalanceCdf: r.wallet.balanceCdf,
    amountCdf: r.amountCdf,
    status: topUpStatus(r.type, r.description),
    operator: topUpOperator(r.description),
    description: r.description,
    reference: r.reference,
    createdAt: r.createdAt,
  }));
  return { data, total, skip, take, totals };
}
