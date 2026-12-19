import { AUDIT_CATEGORY_WORDS } from './moderation.service';

describe('catégories du journal d’audit', () => {
  const match = (cat: string, action: string) =>
    AUDIT_CATEGORY_WORDS[cat].some((w) => action.toLowerCase().includes(w.toLowerCase()));

  it('retraits : portefeuille, dollars, avances partenaires', () => {
    expect(match('withdraw', 'POST wallet/:userId/withdraw')).toBe(true);
    expect(match('withdraw', 'POST serdipay/usd-withdraw')).toBe(true);
    expect(match('withdraw', 'POST :restaurantId/withdraw')).toBe(true);
    expect(match('withdraw', 'PATCH users/:id')).toBe(false);
  });

  it('mouvements d’argent : retraits, ajustements, recharges, trésorerie', () => {
    expect(match('money', 'POST wallet/:userId/adjust')).toBe(true);
    expect(match('money', 'POST wallet/:userId/top-up')).toBe(true);
    expect(match('money', 'POST rides/:id/mark-paid')).toBe(true);
    expect(match('money', 'POST wallet/treasury/reverse-virtual-float')).toBe(true);
    expect(match('money', 'POST blacklist')).toBe(false);
  });
});
