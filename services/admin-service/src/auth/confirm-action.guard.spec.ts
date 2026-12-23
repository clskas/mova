import { Reflector } from '@nestjs/core';
import { AdminController } from '../admin/admin.controller';
import { ElectricityAdminController } from '../admin/electricity-admin.controller';
import { PartnerAdvanceAdminController } from '../admin/partner-advance-admin.controller';
import { JwtStrategy } from './jwt.strategy';
import {
  CONFIRM_ACTION_KEY,
  ConfirmActionGuard,
  ConfirmActionOptions,
  ConfirmationRequiredException,
  readAmount,
  requestFingerprint,
} from './confirm-action.guard';

function run(opts: ConfirmActionOptions, req: Record<string, unknown>, replies: { status?: number; body: unknown }[]) {
  const guard = new ConfirmActionGuard({ get: () => opts } as unknown as Reflector);
  const fetchMock = jest.fn();
  for (const r of replies) {
    const status = r.status ?? 200;
    fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => r.body });
  }
  global.fetch = fetchMock as never;
  const request = { method: 'POST', originalUrl: '/api/admin/x', headers: {}, params: {}, user: { id: 'a1' }, ...req };
  const ctx = { getHandler: () => null, switchToHttp: () => ({ getRequest: () => request }) };
  return { result: guard.canActivate(ctx as never), fetchMock };
}
const sent = (f: jest.Mock, i = 0) => JSON.parse(f.mock.calls[i][1].body);

describe('ConfirmActionGuard', () => {
  const withdraw: ConfirmActionOptions = { label: 'retrait', amount: 'amountCdf' };

  it('stops with 428 until the code is given', async () => {
    const { result, fetchMock } = run(withdraw, { body: { amountCdf: 5000, phone: '+243 990-000 000' } }, [
      { body: { ok: false, challenge: { challengeId: 'c' } } },
    ]);
    await expect(result).rejects.toBeInstanceOf(ConfirmationRequiredException);
    expect(sent(fetchMock)).toMatchObject({ userId: 'a1', amount: 5000, currency: 'CDF', label: 'retrait 5000 FC vers 243990000000' });
  });

  it('passes with the code', async () => {
    const { result, fetchMock } = run(withdraw, { body: { amountCdf: 5000 }, headers: { 'x-senga-confirm': 'id.123456' } }, [
      { body: { ok: true } },
    ]);
    await expect(result).resolves.toBe(true);
    expect(sent(fetchMock).confirm).toEqual({ id: 'id', code: '123456' });
  });

  it('auth-service unreachable or in error: refused', async () => {
    const guard = run(withdraw, { body: { amountCdf: 1 } }, []);
    await expect(guard.result).rejects.toMatchObject({ status: 503 });
    await expect(run(withdraw, { body: { amountCdf: 1 } }, [{ status: 401, body: {} }]).result).rejects.toMatchObject({ status: 403 });
    await expect(run(withdraw, { body: { amountCdf: 1 } }, [{ body: { ok: 'true' } }]).result).rejects.toBeDefined();
  });

  it('staff accounts only: a customer passes, an administrator or a promotion does not', async () => {
    const opts: ConfirmActionOptions = { label: 'compte', staffAccountOnly: true };
    await expect(run(opts, { params: { id: 'u' }, body: {} }, [{ body: { role: 'PASSENGER' } }]).result).resolves.toBe(true);
    await expect(
      run(opts, { params: { id: 'u' }, body: {} }, [{ body: { role: 'FINANCE' } }, { body: { ok: false } }]).result,
    ).rejects.toBeInstanceOf(ConfirmationRequiredException);
    await expect(run(opts, { body: { role: 'ADMIN' } }, [{ body: { ok: false } }]).result).rejects.toBeInstanceOf(
      ConfirmationRequiredException,
    );
  });

  it('unclear amounts are refused', () => {
    for (const bad of [undefined, null, '', 'abc', NaN, Infinity, 0, [5], {}, '1e9', '0x10']) expect(() => readAmount(bad)).toThrow();
    expect(readAmount(-5)).toBe(5);
    expect(readAmount('12.5')).toBe(12.5);
  });

  it('fingerprint changes with person, target, amount and number', () => {
    const f = (u: string, url: string, b: unknown) => requestFingerprint(u, 'POST', url, b);
    const base = f('a', '/w/1', { amountCdf: 1, phone: 'x' });
    expect(f('a', '/w/1?z=1', { amountCdf: 1, phone: 'x' })).toBe(base);
    for (const other of [f('b', '/w/1', { amountCdf: 1, phone: 'x' }), f('a', '/w/2', { amountCdf: 1, phone: 'x' }), f('a', '/w/1', { amountCdf: 2, phone: 'x' }), f('a', '/w/1', { amountCdf: 1, phone: 'y' })]) {
      expect(other).not.toBe(base);
    }
  });

  it.each([
    [AdminController, ['adjustWallet', 'withdrawWallet', 'serdiPayUsdWithdraw', 'startSerdiPayUsdTest', 'writeOffDeletedWallet', 'createUser', 'updateUser']],
    [ElectricityAdminController, ['vendorTopup', 'vendorAdjust']],
    [PartnerAdvanceAdminController, ['deposit', 'withdraw', 'adjust']],
  ])('%p: every sensitive route is protected', (ctrl, methods) => {
    for (const m of methods) {
      const handler = (ctrl.prototype as unknown as Record<string, object>)[m];
      expect(Reflect.getMetadata(CONFIRM_ACTION_KEY, handler)).toBeDefined();
      expect(Reflect.getMetadata('__guards__', handler)).toContain(ConfirmActionGuard);
    }
  });
});

describe('admin session', () => {
  const strategy = new JwtStrategy({ get: () => 'x'.repeat(40) } as never);
  it('refuses a staff token without the second code', async () => {
    await expect(strategy.validate({ sub: 'a', role: 'SUPER_ADMIN' })).rejects.toThrow('double vérification');
    await expect(strategy.validate({ sub: 'a', role: 'SUPER_ADMIN', mfa: true })).resolves.toMatchObject({ id: 'a' });
  });
});
