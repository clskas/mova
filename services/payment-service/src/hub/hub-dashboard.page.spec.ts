import { DASHBOARD_HTML } from './hub-dashboard.page';

describe('AfriSoft Pay dashboard page', () => {
  it('has no duplicated element id (a duplicate wiped the page on 2026-12-04)', () => {
    const ids = [...DASHBOARD_HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    const dups = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dups).toEqual([]);
  });

  it('every element the script reads exists in the page', () => {
    const ids = new Set([...DASHBOARD_HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const used = [...DASHBOARD_HTML.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
    expect(used.filter((id) => !ids.has(id))).toEqual([]);
  });

  it('loads no external script', () => {
    expect(DASHBOARD_HTML).not.toMatch(/<script[^>]+src=/i);
  });
});
