import {
  ELECTRICITY_DEFAULTS,
  electricityAgentShareCdf,
  electricityAmountError,
  electricityFeeCdf,
  electricityHoursLabel,
  isElectricityCounterOpen,
  isValidMeterNumber,
  isValidRechargeCode,
  mergeElectricity,
  normalizeMeterNumber,
  validateElectricity,
} from './electricity-settings';

const base = () => mergeElectricity(ELECTRICITY_DEFAULTS);

describe('electricity-settings', () => {
  it('frais : fixe, pourcentage ou gratuit', () => {
    expect(electricityFeeCdf(base(), 20000)).toBe(1000);
    expect(electricityFeeCdf(mergeElectricity(base(), { feeMode: 'PERCENT', feePercent: 5 }), 20001)).toBe(1001);
    expect(electricityFeeCdf(mergeElectricity(base(), { feeMode: 'FREE' }), 20000)).toBe(0);
  });

  it('part agent : 0 en salaire, % des frais sinon', () => {
    expect(electricityAgentShareCdf(base(), 1000)).toBe(0);
    const share = mergeElectricity(base(), { agentPayMode: 'FEE_SHARE', agentSharePercent: 40 });
    expect(electricityAgentShareCdf(share, 1000)).toBe(400);
    expect(electricityAgentShareCdf(share, 0)).toBe(0);
  });

  it('montant min / max', () => {
    expect(electricityAmountError(base(), 4999)).toMatch(/minimum/);
    expect(electricityAmountError(base(), 500_001)).toMatch(/maximum/);
    expect(electricityAmountError(base(), 5000)).toBeNull();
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
    expect(() => validateElectricity(mergeElectricity(base(), { maxAmountCdf: 1000 }))).toThrow(/maximum/);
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
