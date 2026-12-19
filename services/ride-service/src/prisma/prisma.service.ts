import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { DB_POOL_DEFAULTS, prismaPoolOptions, withPoolSettings } from '@mova/shared';

/** Exported for unit tests — Render cold-start / connection flap. */
export function isTransientDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // P1017 server closed connection; P1001 can't reach; P1002 timed out
    if (err.code === 'P1017' || err.code === 'P1001' || err.code === 'P1002') return true;
  }
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    if (lower.includes('service temporarily unavailable')) return true;
    if (lower.includes('database system is starting up')) return true;
  }
  return (
    lower.includes('service temporarily unavailable') ||
    lower.includes('database system is starting up') ||
    lower.includes('server has closed the connection') ||
    lower.includes("can't reach database") ||
    lower.includes('connection reset') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('too many connections')
  );
}

/** Reads are safe to run again: nothing is written. */
const READ_ACTIONS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

/** Waits before the 2nd, 3rd and 4th try of a read hit by a short database outage. */
export const READ_RETRY_DELAYS_MS = [1000, 2000, 4000];

type ReadParams = { action: string; model?: string; runInTransaction?: boolean };

/**
 * Prisma middleware: a read that fails because the database is briefly unreachable
 * (Render restart or failover, a few seconds) is tried again instead of failing the request.
 * Writes and transactions are never retried here.
 */
export async function retryTransientReads<T>(
  params: ReadParams,
  next: (p: ReadParams) => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  onRetry?: (attempt: number, err: unknown) => void,
): Promise<T> {
  if (!READ_ACTIONS.has(params.action) || params.runInTransaction) return next(params);
  for (let attempt = 0; ; attempt++) {
    try {
      return await next(params);
    } catch (err) {
      if (attempt >= READ_RETRY_DELAYS_MS.length || !isTransientDbError(err)) throw err;
      onRetry?.(attempt + 1, err);
      await sleep(READ_RETRY_DELAYS_MS[attempt]);
    }
  }
}

// Pool size: see DB_POOL_DEFAULTS in @mova/shared (one database shared by five services).
export { withPoolSettings };

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private connectPromise: Promise<void> | null = null;

  constructor() {
    super(prismaPoolOptions(DB_POOL_DEFAULTS.ride));
    this.$use((params, next) =>
      retryTransientReads(params, next, undefined, (attempt) =>
        this.logger.warn(`Database unreachable on ${params.model ?? ''}.${params.action} — retry ${attempt}`),
      ),
    );
  }

  /**
   * Connect in background with retries. Never leave an unhandled rejection —
   * that was crashing the Render process (exit 1) during Postgres wake.
   */
  async onModuleInit() {
    void this.ensureConnected().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Background Prisma connect still failing (app stays up): ${msg.slice(0, 240)}`,
      );
    });
  }

  async ensureConnected(): Promise<void> {
    if (!this.connectPromise) {
      this.connectPromise = this.connectWithRetry().catch((err) => {
        this.connectPromise = null;
        throw err;
      });
    }
    return this.connectPromise;
  }

  private async connectWithRetry(): Promise<void> {
    const maxAttempts = 16;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.$connect();
        if (attempt > 1) this.logger.log(`Prisma connected after ${attempt} attempt(s)`);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt === maxAttempts) {
          this.logger.error(
            `Prisma connect failed after ${maxAttempts} attempts: ${msg.slice(0, 240)}`,
          );
          throw err;
        }
        const waitMs = Math.min(attempt * 1500, 10000);
        this.logger.warn(`Prisma connect attempt ${attempt}/${maxAttempts} failed — retry in ${waitMs}ms`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  /**
   * Run a DB operation with retries on Render cold-start / connection flap.
   */
  async withRetry<T>(fn: () => Promise<T>, label = 'query'): Promise<T> {
    const maxAttempts = 5;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.ensureConnected();
        return await fn();
      } catch (err) {
        lastErr = err;
        if (!isTransientDbError(err) || attempt === maxAttempts) throw err;
        this.connectPromise = null;
        try {
          await this.$disconnect().catch(() => undefined);
        } catch {
          /* ignore */
        }
        const waitMs = Math.min(attempt * 1000, 5000);
        this.logger.warn(
          `Transient DB error on ${label} (attempt ${attempt}/${maxAttempts}) — retry in ${waitMs}ms`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    throw lastErr;
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
