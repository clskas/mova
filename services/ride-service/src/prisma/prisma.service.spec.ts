import { Prisma } from '@prisma/client';
import { isTransientDbError, retryTransientReads, withPoolSettings } from './prisma.service';

describe('isTransientDbError', () => {
  it('detects P1017 / P1001 / P1002', () => {
    expect(
      isTransientDbError(
        new Prisma.PrismaClientKnownRequestError('closed', {
          code: 'P1017',
          clientVersion: '5.22.0',
        }),
      ),
    ).toBe(true);
    expect(
      isTransientDbError(
        new Prisma.PrismaClientKnownRequestError('unreachable', {
          code: 'P1001',
          clientVersion: '5.22.0',
        }),
      ),
    ).toBe(true);
  });

  it('detects Render FATAL message', () => {
    expect(
      isTransientDbError(new Error('Error querying the database: FATAL: service temporarily unavailable')),
    ).toBe(true);
  });

  it('ignores business errors', () => {
    expect(
      isTransientDbError(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: '5.22.0',
        }),
      ),
    ).toBe(false);
    expect(isTransientDbError(new Error('Record to update not found'))).toBe(false);
  });
});

describe('withPoolSettings', () => {
  it('adds the pool size and wait to a plain URL', () => {
    expect(withPoolSettings('postgresql://u:p@h:5432/db', 20, 20)).toBe('postgresql://u:p@h:5432/db?connection_limit=20&pool_timeout=20');
  });
  it('keeps existing parameters and values already set', () => {
    expect(withPoolSettings('postgresql://u:p@h/db?sslmode=require', 20, 20)).toBe(
      'postgresql://u:p@h/db?sslmode=require&connection_limit=20&pool_timeout=20',
    );
    expect(withPoolSettings('postgresql://h/db?connection_limit=5&pool_timeout=30', 20, 20)).toBe('postgresql://h/db?connection_limit=5&pool_timeout=30');
  });
  it('leaves a missing URL alone', () => {
    expect(withPoolSettings(undefined, 20, 20)).toBeUndefined();
    expect(withPoolSettings('', 20, 20)).toBe('');
  });
});

describe('retryTransientReads', () => {
  const unreachable = () =>
    new Prisma.PrismaClientKnownRequestError("Can't reach database server", { code: 'P1001', clientVersion: '5.22.0' });
  const noSleep = async () => undefined;

  it('tries a read again after a short outage', async () => {
    const next = jest.fn().mockRejectedValueOnce(unreachable()).mockResolvedValueOnce(['ok']);
    await expect(retryTransientReads({ action: 'findMany', model: 'ScheduledRide' }, next, noSleep)).resolves.toEqual(['ok']);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('gives up after 4 tries', async () => {
    const next = jest.fn().mockRejectedValue(unreachable());
    await expect(retryTransientReads({ action: 'count' }, next, noSleep)).rejects.toThrow("Can't reach");
    expect(next).toHaveBeenCalledTimes(4);
  });

  it('never retries writes, transactions or business errors', async () => {
    const write = jest.fn().mockRejectedValue(unreachable());
    await expect(retryTransientReads({ action: 'update' }, write, noSleep)).rejects.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    const tx = jest.fn().mockRejectedValue(unreachable());
    await expect(retryTransientReads({ action: 'findMany', runInTransaction: true }, tx, noSleep)).rejects.toThrow();
    expect(tx).toHaveBeenCalledTimes(1);
    const dup = jest.fn().mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: '5.22.0' }),
    );
    await expect(retryTransientReads({ action: 'findFirst' }, dup, noSleep)).rejects.toThrow();
    expect(dup).toHaveBeenCalledTimes(1);
  });
});
