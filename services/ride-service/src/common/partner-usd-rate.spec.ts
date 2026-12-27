import { effectiveUsdRate, parsePartnerUsdRate, partnerUsdRate } from './partner-usd-rate';

describe('partner dollar rate', () => {
  it('uses the partner rate, else the SENGA one', () => {
    expect(effectiveUsdRate(2500, 2300)).toBe(2500);
    expect(effectiveUsdRate(null, 2300)).toBe(2300);
    expect(effectiveUsdRate(undefined, 2300)).toBe(2300);
    expect(effectiveUsdRate(0, 2300)).toBe(2300);
    expect(partnerUsdRate(null, 2300, true)).toEqual({ own: null, senga: 2300, effective: 2300, enabled: true });
  });

  it('accepts a plausible rate or null, refuses the rest', () => {
    expect(parsePartnerUsdRate(null)).toBeNull();
    expect(parsePartnerUsdRate(2350.456)).toBe(2350.46);
    for (const bad of [undefined, 0, -5, 230, 23_000, NaN, Infinity, '2300']) {
      expect(() => parsePartnerUsdRate(bad)).toThrow(/500 et 20 000/);
    }
  });
});
