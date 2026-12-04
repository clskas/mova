import { randomBytes } from 'crypto';
import {
  DashLoginThrottle,
  checkDashLogin,
  cookieValue,
  hashDashPassword,
  makeDashSession,
  parseDashUsers,
  readDashSession,
} from './hub-dashboard.auth';
import { clientIp } from './hub-dashboard.controller';

function entry(email: string, password: string) {
  const salt = randomBytes(16);
  return `${email}|${salt.toString('hex')}|${hashDashPassword(password, salt).toString('hex')}`;
}

describe('AfriSoft Pay dashboard auth', () => {
  const raw = [entry('dg@afri-soft.com', 'motdepasse-long-1'), entry('daf@afri-soft.com', 'autre-mot-de-passe')].join(',');
  const users = parseDashUsers(`${raw},garbage,bad|zz|yy`);

  it('reads only well-formed accounts', () => {
    expect(users.map((u) => u.email)).toEqual(['dg@afri-soft.com', 'daf@afri-soft.com']);
    expect(parseDashUsers(undefined)).toEqual([]);
  });

  it('accepts the right password only', () => {
    expect(checkDashLogin(users, ' DG@afri-soft.com ', 'motdepasse-long-1')?.email).toBe('dg@afri-soft.com');
    expect(checkDashLogin(users, 'dg@afri-soft.com', 'faux')).toBeNull();
    expect(checkDashLogin(users, 'inconnu@afri-soft.com', 'motdepasse-long-1')).toBeNull();
  });

  it('signs sessions, expires them and drops removed accounts', () => {
    const t = makeDashSession('secret', 'dg@afri-soft.com', 1_000);
    expect(readDashSession('secret', t, users, 2_000)).toBe('dg@afri-soft.com');
    expect(readDashSession('other', t, users, 2_000)).toBeNull();
    expect(readDashSession('secret', t, users, 1_000 + 13 * 3600_000)).toBeNull();
    expect(readDashSession('secret', `${t}x`, users, 2_000)).toBeNull();
    const removed = parseDashUsers(entry('daf@afri-soft.com', 'x'.repeat(12)));
    expect(readDashSession('secret', t, removed, 2_000)).toBeNull();
  });

  it('throttles after 5 failures', () => {
    const th = new DashLoginThrottle();
    for (let i = 0; i < 5; i++) th.fail(['e:a'], 1_000);
    expect(th.blocked(['e:a'], 2_000)).toBe(true);
    expect(th.blocked(['e:a'], 1_000 + 16 * 60_000)).toBe(false);
    th.clear(['e:a']);
    expect(th.blocked(['e:a'], 2_000)).toBe(false);
  });

  it('reads cookies and the client IP behind the local proxy', () => {
    expect(cookieValue('a=1; afp_dash=abc.def; b=2', 'afp_dash')).toBe('abc.def');
    expect(clientIp({ ip: '127.0.0.1', headers: { 'x-forwarded-for': '41.243.1.2, 10.0.0.1' } } as never)).toBe('41.243.1.2');
    expect(clientIp({ ip: '41.243.9.9', headers: { 'x-forwarded-for': '1.2.3.4' } } as never)).toBe('41.243.9.9');
  });
});
