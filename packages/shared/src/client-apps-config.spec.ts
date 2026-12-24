import {
  ClientAppsConfig,
  DEFAULT_CLIENT_APPS_CONFIG,
  enabledMmOperators,
  isDualCurrencyEnabled,
  isMmOperatorEnabled,
  mergeClientAppsConfig,
  usdToCdf,
  cdfToUsdCents,
  formatUsdCentsFr,
  isUsdPaymentEnabled,
  usdCentsToWalletCdf,
} from './client-apps-config';

describe('client-apps-config merge', () => {
  it('hides Orange Money by default', () => {
    const cfg = mergeClientAppsConfig(undefined);
    expect(cfg.mobileMoney.senga.ORANGE_MONEY).toEqual({ topup: false, withdraw: false });
    expect(cfg.mobileMoney.senga.MPESA).toEqual({ topup: true, withdraw: true });
    expect(cfg.mobileMoney.resto.AIRTEL_MONEY.topup).toBe(true);
    expect(cfg.maintenance.apps.senga).toBe(false);
    expect(cfg.passengerServices.taxi).toBe(true);
  });

  it('merges legacy boolean MM flags into topup+withdraw', () => {
    const cfg = mergeClientAppsConfig({
      mobileMoney: {
        senga: { ORANGE_MONEY: true, MPESA: false },
      },
    } as unknown as Partial<ClientAppsConfig>);
    expect(cfg.mobileMoney.senga.ORANGE_MONEY).toEqual({ topup: true, withdraw: true });
    expect(cfg.mobileMoney.senga.MPESA).toEqual({ topup: false, withdraw: false });
  });

  it('merges partial maintenance flags', () => {
    const cfg = mergeClientAppsConfig({
      maintenance: {
        messageFr: 'Test maintenance SENGA',
        apps: { senga: true },
      },
    } as Partial<ClientAppsConfig>);
    expect(cfg.maintenance.messageFr).toBe('Test maintenance SENGA');
    expect(cfg.maintenance.apps.senga).toBe(true);
    expect(cfg.maintenance.apps.resto).toBe(false);
    expect(cfg.mobileMoney.senga_driver.ORANGE_MONEY).toEqual(
      DEFAULT_CLIENT_APPS_CONFIG.mobileMoney.senga_driver.ORANGE_MONEY,
    );
  });

  it('filters operators by channel', () => {
    const cfg = mergeClientAppsConfig({
      mobileMoney: {
        senga: {
          MPESA: { topup: true, withdraw: false },
          AIRTEL_MONEY: { topup: false, withdraw: true },
        },
      },
    } as unknown as Partial<ClientAppsConfig>);
    expect(enabledMmOperators(cfg, 'senga', 'topup')).toEqual(['MPESA']);
    expect(enabledMmOperators(cfg, 'senga', 'withdraw')).toEqual(['AIRTEL_MONEY']);
    expect(isMmOperatorEnabled(cfg, 'senga', 'MPESA', 'withdraw')).toBe(false);
  });

  it('merges sosAlertAudiences', () => {
    const cfg = mergeClientAppsConfig({
      sosAlertAudiences: ['PASSENGER', 'partner', 'NOPE', 'DRIVER'],
    } as unknown as Partial<ClientAppsConfig>);
    expect(cfg.sosAlertAudiences).toEqual(['PASSENGER', 'PARTNER', 'DRIVER']);
  });

  it('defaults sosEmergencyContacts to 112', () => {
    const cfg = mergeClientAppsConfig(undefined);
    expect(cfg.sosEmergencyContacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phone: '112', enabled: true }),
      ]),
    );
  });

  it('merges sosEmergencyContacts and drops invalid rows', () => {
    const cfg = mergeClientAppsConfig({
      sosEmergencyContacts: [
        { id: 'p1', label: 'Police', phone: '+243 81 000 0000', sortOrder: 2, enabled: true },
        { id: 'bad', label: '', phone: '999', enabled: true },
        { label: 'Pompiers', phone: '118', sortOrder: 1, enabled: false },
      ],
    } as unknown as Partial<ClientAppsConfig>);
    expect(cfg.sosEmergencyContacts).toHaveLength(2);
    expect(cfg.sosEmergencyContacts[0].label).toBe('Pompiers');
    expect(cfg.sosEmergencyContacts[0].enabled).toBe(false);
    expect(cfg.sosEmergencyContacts[1].phone).toMatch(/^\+243/);
  });
});

describe('SOS SMS switches', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { mergeClientAppsConfig, normalizeSosSmsConfig, DEFAULT_SOS_SMS_CONFIG } = require('./client-apps-config');

  it('defaults keep SOS SMS on and non-urgent incident SMS off', () => {
    expect(mergeClientAppsConfig({}).sosSms).toEqual(DEFAULT_SOS_SMS_CONFIG);
    expect(DEFAULT_SOS_SMS_CONFIG.toStaffForSos).toBe(true);
    expect(DEFAULT_SOS_SMS_CONFIG.toStaffForIncidents).toBe(false);
  });

  it('keeps known switches and cleans the SMS number', () => {
    const out = normalizeSosSmsConfig({ toStaffForSos: false, escalationSms: 'yes', sosSmsNumber: '+243 81 234-5678', extra: 1 });
    expect(out).toEqual({ ...DEFAULT_SOS_SMS_CONFIG, toStaffForSos: false, sosSmsNumber: '+243812345678' });
  });
});

describe('dual currency (FC + USD)', () => {
  it('is off everywhere by default, with no rate', () => {
    const cfg = mergeClientAppsConfig(undefined);
    expect(cfg.currency.usdToCdfRate).toBe(0);
    expect(Object.values(cfg.currency.dualCurrency).every((v) => v === false)).toBe(true);
    expect(isDualCurrencyEnabled(cfg, 'senga')).toBe(false);
  });

  it('needs both the app switch and a rate', () => {
    const noRate = mergeClientAppsConfig({ currency: { dualCurrency: { senga: true } } });
    expect(isDualCurrencyEnabled(noRate, 'senga')).toBe(false);
    const on = mergeClientAppsConfig({ currency: { usdToCdfRate: 2800, dualCurrency: { senga: true, bad: true } } });
    expect(isDualCurrencyEnabled(on, 'senga')).toBe(true);
    expect(isDualCurrencyEnabled(on, 'resto')).toBe(false);
    expect(on.currency.dualCurrency).not.toHaveProperty('bad');
  });

  it('ignores an invalid rate', () => {
    const cfg = mergeClientAppsConfig({ currency: { usdToCdfRate: -5 } });
    expect(cfg.currency.usdToCdfRate).toBe(0);
  });

  it('paying in dollars is a separate switch, off by default', () => {
    expect(isUsdPaymentEnabled(mergeClientAppsConfig(undefined), 'senga')).toBe(false);
    // Showing dollar prices never opens dollar payments (configs saved before the switch).
    const shown = mergeClientAppsConfig({ currency: { usdToCdfRate: 2800, dualCurrency: { senga: true } } });
    expect(isUsdPaymentEnabled(shown, 'senga')).toBe(false);
    const on = mergeClientAppsConfig({ currency: { usdToCdfRate: 2800, payInUsd: { senga: true, resto: true } } });
    expect(isUsdPaymentEnabled(on, 'senga')).toBe(true);
    expect(isUsdPaymentEnabled(on, 'senga_driver')).toBe(false);
    expect(isUsdPaymentEnabled(on, 'resto')).toBe(false);
    expect(isUsdPaymentEnabled(mergeClientAppsConfig({ currency: { payInUsd: { senga: true } } }), 'senga')).toBe(false);
  });

  it('price in dollars rounded up to the cent, wallet credit rounded down to the franc', () => {
    expect(cdfToUsdCents(14000, 2800)).toBe(500);
    expect(cdfToUsdCents(8500, 2800)).toBe(304);
    expect(usdCentsToWalletCdf(500, 2800)).toBe(14000);
    expect(usdCentsToWalletCdf(101, 2850.5)).toBe(2879);
    expect(cdfToUsdCents(8500, 0)).toBe(0);
    // Never a cent more because of binary rounding on exact amounts.
    for (let cents = 100; cents <= 5000; cents++) expect(cdfToUsdCents(cents * 28, 2800)).toBe(cents);
  });

  it('formats dollars', () => {
    expect(formatUsdCentsFr(500)).toBe('5 $');
    expect(formatUsdCentsFr(250)).toBe('2,50 $');
  });

  it('converts dollars to francs, rounded up', () => {
    expect(usdToCdf(5, 2800)).toBe(14000);
    expect(usdToCdf(2.5, 2843.5)).toBe(7109);
    expect(usdToCdf(5, 0)).toBe(0);
  });
});

describe('ordre des tuiles de l’accueil SENGA', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mergeClientAppsConfig, normalizeHomeTileOrder, HOME_TILE_IDS } = require('./client-apps-config');

  it('ordre par défaut quand rien n’est réglé', () => {
    expect(mergeClientAppsConfig(undefined).homeTileOrder).toEqual([...HOME_TILE_IDS]);
  });

  it('garde l’ordre choisi, ignore les inconnus et les doublons, ajoute les oubliés à la fin', () => {
    const order = normalizeHomeTileOrder(['wallet', 'taxi', 'inconnu', 'wallet', 'electricity']);
    expect(order.slice(0, 3)).toEqual(['wallet', 'taxi', 'electricity']);
    expect(order).toHaveLength(HOME_TILE_IDS.length);
    expect(order.slice(3)).toEqual(HOME_TILE_IDS.filter((id: string) => !['wallet', 'taxi', 'electricity'].includes(id)));
  });

  it('relit l’ordre enregistré', () => {
    const cfg = mergeClientAppsConfig({ homeTileOrder: ['moving', 'taxi'] });
    expect(cfg.homeTileOrder[0]).toBe('moving');
    expect(cfg.homeTileOrder[1]).toBe('taxi');
  });
});

describe('adminSecurity (double vérification de l’admin)', () => {
  it('coupée par défaut, ne change que sur un vrai booléen', () => {
    expect(mergeClientAppsConfig({}).adminSecurity).toEqual({ secondFactor: false });
    expect(mergeClientAppsConfig({ adminSecurity: { secondFactor: true } }).adminSecurity.secondFactor).toBe(true);
    expect(mergeClientAppsConfig({ adminSecurity: { secondFactor: 'true' } } as never).adminSecurity.secondFactor).toBe(false);
  });
});
