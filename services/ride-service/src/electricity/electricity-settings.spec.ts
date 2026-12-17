import {
  ELECTRICITY_DEFAULTS,
  electricityAgentShareCdf,
  electricityAmountError,
  electricityFeeUsdCents,
  electricityHoursLabel,
  electricityQuote,
  enkaRateStale,
  formatUsdCents,
  isElectricityCounterOpen,
  isValidMeterNumber,
  isValidRechargeCode,
  mergeElectricity,
  normalizeMeterNumber,
  validateElectricity,
} from './electricity-settings';

const base = () => mergeElectricity(ELECTRICITY_DEFAULTS);

describe('electricity-settings', () => {
  it('frais en $ (centimes) : fixe, pourcentage ou gratuit', () => {
    expect(electricityFeeUsdCents(base(), 2000)).toBe(50);
    expect(electricityFeeUsdCents(mergeElectricity(base(), { feeMode: 'PERCENT', feePercent: 5 }), 2001)).toBe(101);
    expect(electricityFeeUsdCents(mergeElectricity(base(), { feeMode: 'FREE' }), 2000)).toBe(0);
  });

  it('prix : tout en $, converti en FC au taux Enka', () => {
    const c = mergeElectricity(base(), { enkaRateCdfPerUsd: 2850 });
    expect(electricityQuote(c, 2000)).toEqual({
      amountUsdCents: 2000,
      feeUsdCents: 50,
      totalUsdCents: 2050,
      rateCdfPerUsd: 2850,
      amountCdf: 57000,
      feeCdf: 1425,
      totalCdf: 58425,
    });
    expect(formatUsdCents(2050)).toBe('20,50 $');
    expect(formatUsdCents(2000)).toBe('20 $');
  });

  it('taux Enka : ancien de plus de 7 jours ou jamais réglé', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    expect(enkaRateStale(base(), now)).toBe(true);
    const fresh = mergeElectricity(base(), { enkaRateCdfPerUsd: 2850, enkaRateUpdatedAt: '2026-12-15T10:00:00Z' });
    expect(enkaRateStale(fresh, now)).toBe(false);
    expect(enkaRateStale({ ...fresh, enkaRateUpdatedAt: '2026-12-01T10:00:00Z' }, now)).toBe(true);
  });

  it('part agent : 0 en salaire, % des frais sinon', () => {
    expect(electricityAgentShareCdf(base(), 1000)).toBe(0);
    const share = mergeElectricity(base(), { agentPayMode: 'FEE_SHARE', agentSharePercent: 40 });
    expect(electricityAgentShareCdf(share, 1000)).toBe(400);
    expect(electricityAgentShareCdf(share, 0)).toBe(0);
  });

  it('montant min / max en $ (centimes)', () => {
    expect(electricityAmountError(base(), 499)).toMatch(/minimum : 5 \$/);
    expect(electricityAmountError(base(), 50_001)).toMatch(/maximum : 500 \$/);
    expect(electricityAmountError(base(), 500)).toBeNull();
    expect(electricityAmountError(base(), 12.5)).toMatch(/montant/i);
  });

  it('horaires du guichet (heure de Kinshasa = UTC+1)', () => {
    const c = base(); // lundi–samedi, 8 h – 17 h
    expect(isElectricityCounterOpen(c, new Date('2026-12-14T08:30:00Z'))).toBe(true); // lundi 9 h 30
    expect(isElectricityCounterOpen(c, new Date('2026-12-14T06:30:00Z'))).toBe(false); // lundi 7 h 30
    expect(isElectricityCounterOpen(c, new Date('2026-12-14T16:00:00Z'))).toBe(false); // lundi 17 h
    expect(isElectricityCounterOpen(c, new Date('2026-12-13T10:00:00Z'))).toBe(false); // dimanche
    expect(electricityHoursLabel(c)).toBe('du lundi au samedi, 8 h – 17 h');
  });

  it('fusion : ignore les valeurs inconnues, garde le reste', () => {
    const c = mergeElectricity(base(), { feeMode: 'BIDON' as never, openDays: [7, 1, 1, 9], minAmountCdf: '2000' as never });
    expect(c.feeMode).toBe('FIXED');
    expect(c.openDays).toEqual([1, 7]);
    expect(c.minAmountCdf).toBe(2000);
  });

  it('validation : refuse les réglages incohérents', () => {
    expect(() => validateElectricity(base())).not.toThrow();
    expect(() => validateElectricity(mergeElectricity(base(), { maxAmountUsd: 2 }))).toThrow(/maximum/);
    expect(() => validateElectricity(mergeElectricity(base(), { enkaRateCdfPerUsd: 12 }))).toThrow(/taux/);
    expect(() => validateElectricity(mergeElectricity(base(), { enkaRateCdfPerUsd: 2850 }))).not.toThrow();
    expect(() => validateElectricity(mergeElectricity(base(), { openHour: 18, closeHour: 8 }))).toThrow(/fermeture/);
    expect(() => validateElectricity(mergeElectricity(base(), { feePercent: 80 }))).toThrow(/pourcentage/);
    expect(() => validateElectricity({ ...base(), openDays: [] })).toThrow(/jour/);
  });

  it('emplacement de la tuile : Livraisons par défaut, accueil sur demande', () => {
    expect(base().tilePlacement).toBe('DELIVERY');
    expect(mergeElectricity(base(), { tilePlacement: 'HOME' }).tilePlacement).toBe('HOME');
    expect(mergeElectricity(base(), { tilePlacement: 'AILLEURS' as never }).tilePlacement).toBe('DELIVERY');
  });

  it('compteur et code de recharge', () => {
    expect(normalizeMeterNumber(' 0123 4567-890 ')).toBe('01234567890');
    expect(isValidMeterNumber('01234567890')).toBe(true);
    expect(isValidMeterNumber('12AB')).toBe(false);
    expect(isValidRechargeCode('1234 5678 9012 3456 7890')).toBe(true);
    expect(isValidRechargeCode('<script>')).toBe(false);
  });
});
