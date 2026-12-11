import {
  formatHubAmount,
  hubAmount,
  hubAmountDecision,
  hubAmountMismatchMessage,
  parseHubConfirmedAmount,
} from './hub-amount';

describe('hub amounts (CDF whole francs, USD with cents)', () => {
  it('hubAmount turns Prisma decimals / strings into numbers rounded to the cent', () => {
    expect(hubAmount('12.50')).toBe(12.5);
    expect(hubAmount({ toString: () => '7.1' })).toBe(7.1);
    expect(hubAmount(2300)).toBe(2300);
    expect(hubAmount(null)).toBe(0);
    expect(hubAmount(0.1 + 0.2)).toBe(0.3);
  });

  it('reads USD paid amounts as dollars, not thousands of francs', () => {
    expect(parseHubConfirmedAmount(25, 'USD')).toBe(25);
    expect(parseHubConfirmedAmount(1.5, 'USD')).toBe(1.5);
    expect(parseHubConfirmedAmount('1.50', 'USD')).toBe(1.5);
    expect(parseHubConfirmedAmount('1,50', 'USD')).toBe(1.5);
    expect(parseHubConfirmedAmount('12.50 USD', 'USD')).toBe(12.5);
    expect(parseHubConfirmedAmount('1.234', 'USD')).toBeUndefined();
    expect(parseHubConfirmedAmount('abc', 'USD')).toBeUndefined();
    expect(parseHubConfirmedAmount(0, 'USD')).toBeUndefined();
    expect(parseHubConfirmedAmount(undefined, 'USD')).toBeUndefined();
  });

  it('keeps the historical CDF parser ("2.3" = 2 300 FC)', () => {
    expect(parseHubConfirmedAmount(2.3, 'CDF')).toBe(2300);
    expect(parseHubConfirmedAmount(8500, 'CDF')).toBe(8500);
  });

  it('USD decision compares cents, with a 0,10 $ / 5 % fee allowance', () => {
    expect(hubAmountDecision(12.5, 12.5, 'USD')).toBe('ok');
    expect(hubAmountDecision(12.5, 12.49, 'USD')).toBe('under');
    expect(hubAmountDecision(12.5, 12.6, 'USD')).toBe('ok');
    expect(hubAmountDecision(1.5, 1.61, 'USD')).toBe('over');
    expect(hubAmountDecision(100, 105, 'USD')).toBe('ok');
    expect(hubAmountDecision(100, 105.01, 'USD')).toBe('over');
    expect(hubAmountDecision(25, 210, 'USD')).toBe('over');
    expect(hubAmountDecision(12.5, undefined, 'USD')).toBe('unknown');
  });

  it('CDF decision is unchanged (200 FC / 5 % allowance)', () => {
    expect(hubAmountDecision(2300, 2366, 'CDF')).toBe('ok');
    expect(hubAmountDecision(8500, 5000, 'CDF')).toBe('under');
    expect(hubAmountDecision(8500, 9000, 'CDF')).toBe('over');
  });

  it('formats messages in the payment currency', () => {
    expect(formatHubAmount(12.5, 'USD')).toBe('12.50 USD');
    expect(formatHubAmount(2300, 'CDF')).toBe('2300 CDF');
    expect(hubAmountMismatchMessage(12.5, 12.4, 'under', 'USD')).toBe(
      'Montant Mobile Money insuffisant (12.40 USD) — attendu 12.50 USD. Paiement non validé.',
    );
  });
});
