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

  it('keeps hidden screens hidden even when a style sets display (seen 2026-12-05)', () => {
    expect(DASHBOARD_HTML).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important/);
  });

  it('asks for confirmation in the page, not with the browser confirm() box', () => {
    expect(DASHBOARD_HTML).not.toMatch(/\bconfirm\(/);
  });

  it('loads no external script', () => {
    expect(DASHBOARD_HTML).not.toMatch(/<script[^>]+src=/i);
  });
});
