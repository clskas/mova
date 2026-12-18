import { MARKET_RDC, isSeedDemoPhone } from '@mova/shared';

/**
 * SMS code delivery monitoring.
 *
 * SerdiPay only says "accepted", never "delivered", so delivery is measured from
 * our side: a person who asked for a code and typed one back received it.
 *
 * - request  = one "send me a code" (rows created in the same second for the same
 *              number belong to one request: several codes can be issued at once);
 * - attempt  = requests for the same number less than 15 minutes apart (asking
 *              again because the SMS is late is part of the same attempt);
 * - received = an attempt where a code was typed back;
 * - lost     = an attempt where no code was ever typed back (SMS lost or very
 *              late, or the person gave up).
 */
export type OtpRow = { phone: string; createdAt: Date; verifiedAt: Date | null };

export type OtpOperator = 'VODACOM' | 'AIRTEL' | 'ORANGE' | 'AFRICELL' | 'AUTRE';

export type OtpDeliveryBucket = {
  attempts: number;
  received: number;
  lost: number;
  /** Extra "send me a code" pressed inside an attempt. */
  resends: number;
  /** Median minutes between the first request of an attempt and the code typed back. */
  medianMinutesToUse: number | null;
  /** received / attempts, in %, null when no attempt. */
  successPct: number | null;
};

export type OtpDeliveryStats = {
  from: string;
  to: string;
  /** First moment codes were tracked: attempts before it are not counted. */
  trackingSince: string | null;
  byOperator: Record<OtpOperator, OtpDeliveryBucket>;
  byDay: { day: string; byOperator: Record<OtpOperator, OtpDeliveryBucket> }[];
  total: OtpDeliveryBucket;
};

const ATTEMPT_GAP_MS = 15 * 60 * 1000;
/** A code is valid 10 minutes: attempts younger than that are still open, not lost. */
const OPEN_ATTEMPT_MS = 10 * 60 * 1000;
const OPERATORS: OtpOperator[] = ['VODACOM', 'AIRTEL', 'ORANGE', 'AFRICELL', 'AUTRE'];

export function otpOperatorForPhone(phone: string): OtpOperator {
  const digits = String(phone ?? '').replace(/\D/g, '');
  const local = digits.startsWith('243') ? digits.slice(3) : digits.replace(/^0/, '');
  const prefix = local.slice(0, 2);
  const p = MARKET_RDC.mmPrefixes;
  if ((p.MPESA as readonly string[]).includes(prefix)) return 'VODACOM';
  if ((p.AIRTEL_MONEY as readonly string[]).includes(prefix)) return 'AIRTEL';
  if ((p.ORANGE_MONEY as readonly string[]).includes(prefix)) return 'ORANGE';
  if ((p.AFRIMONEY as readonly string[]).includes(prefix)) return 'AFRICELL';
  return 'AUTRE';
}

/** Day in the Lubumbashi time zone (UTC+2, no daylight saving), YYYY-MM-DD. */
export function lubumbashiDay(d: Date): string {
  return new Date(d.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10);
}

type Attempt = { phone: string; start: Date; last: Date; requests: number; verifiedAt: Date | null };

function emptyBucket(): OtpDeliveryBucket {
  return { attempts: 0, received: 0, lost: 0, resends: 0, medianMinutesToUse: null, successPct: null };
}

function emptyByOperator(): Record<OtpOperator, OtpDeliveryBucket> {
  return Object.fromEntries(OPERATORS.map((o) => [o, emptyBucket()])) as Record<OtpOperator, OtpDeliveryBucket>;
}

function finish(bucket: OtpDeliveryBucket, minutes: number[]) {
  bucket.successPct = bucket.attempts ? Math.round((bucket.received / bucket.attempts) * 1000) / 10 : null;
  if (minutes.length) {
    const s = [...minutes].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    const med = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    bucket.medianMinutesToUse = Math.round(med * 10) / 10;
  }
}

export function isSmsOtpRow(phone: string): boolean {
  return !!phone && !phone.includes('@') && !isSeedDemoPhone(phone);
}

/**
 * @param rows   phone code rows (any order), created in [from, to]
 * @param trackingSince  createdAt of the first row ever typed back after the
 *        `verifiedAt` column existed; rows before it have no delivery information.
 */
export function computeOtpDeliveryStats(
  rows: OtpRow[],
  from: Date,
  to: Date,
  trackingSince: Date | null,
  now: Date = new Date(),
): OtpDeliveryStats {
  const start = trackingSince && trackingSince > from ? trackingSince : from;
  const usable = trackingSince
    ? rows.filter((r) => isSmsOtpRow(r.phone) && r.createdAt >= start && r.createdAt <= to)
    : [];

  const byPhone = new Map<string, OtpRow[]>();
  for (const r of usable) {
    const list = byPhone.get(r.phone) ?? [];
    list.push(r);
    byPhone.set(r.phone, list);
  }

  const attempts: Attempt[] = [];
  for (const [phone, list] of byPhone) {
    list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    let cur: Attempt | null = null;
    let lastSecond = -1;
    for (const r of list) {
      const t = r.createdAt.getTime();
      const second = Math.floor(t / 1000);
      if (!cur || t - cur.last.getTime() > ATTEMPT_GAP_MS) {
        cur = { phone, start: r.createdAt, last: r.createdAt, requests: 0, verifiedAt: null };
        attempts.push(cur);
        lastSecond = -1;
      }
      if (second !== lastSecond) cur.requests += 1;
      lastSecond = second;
      cur.last = r.createdAt;
      if (r.verifiedAt && (!cur.verifiedAt || r.verifiedAt < cur.verifiedAt)) cur.verifiedAt = r.verifiedAt;
    }
  }

  const total = emptyBucket();
  const totalMinutes: number[] = [];
  const byOperator = emptyByOperator();
  const opMinutes = new Map<OtpOperator, number[]>();
  const days = new Map<string, { byOperator: Record<OtpOperator, OtpDeliveryBucket>; minutes: Map<OtpOperator, number[]> }>();

  for (const a of attempts) {
    // Still within the code's validity: neither received nor lost yet.
    if (!a.verifiedAt && now.getTime() - a.last.getTime() < OPEN_ATTEMPT_MS) continue;
    const op = otpOperatorForPhone(a.phone);
    const dayKey = lubumbashiDay(a.start);
    if (!days.has(dayKey)) days.set(dayKey, { byOperator: emptyByOperator(), minutes: new Map() });
    const day = days.get(dayKey)!;
    const minutes = a.verifiedAt ? (a.verifiedAt.getTime() - a.start.getTime()) / 60000 : null;
    for (const [bucket, list] of [
      [total, totalMinutes],
      [byOperator[op], opMinutes.get(op) ?? opMinutes.set(op, []).get(op)!],
      [day.byOperator[op], day.minutes.get(op) ?? day.minutes.set(op, []).get(op)!],
    ] as [OtpDeliveryBucket, number[]][]) {
      bucket.attempts += 1;
      bucket.resends += a.requests - 1;
      if (minutes != null) {
        bucket.received += 1;
        list.push(minutes);
      } else {
        bucket.lost += 1;
      }
    }
  }

  finish(total, totalMinutes);
  for (const op of OPERATORS) finish(byOperator[op], opMinutes.get(op) ?? []);
  const byDay = [...days.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([day, d]) => {
      for (const op of OPERATORS) finish(d.byOperator[op], d.minutes.get(op) ?? []);
      return { day, byOperator: d.byOperator };
    });

  return {
    from: start.toISOString(),
    to: to.toISOString(),
    trackingSince: trackingSince?.toISOString() ?? null,
    byOperator,
    byDay,
    total,
  };
}
