import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/config/dual_currency.dart';

void main() {
  tearDown(() => DualCurrency.apply(null));

  test('off by default: FC only', () {
    DualCurrency.apply(null);
    expect(DualCurrency.enabled, isFalse);
    expect(DualCurrency.label(14000, priceUsd: 5), isNot(contains('\$')));
  });

  test('switch on without a rate stays off', () {
    DualCurrency.apply({'usdToCdfRate': 0, 'dualCurrency': {'senga': true}}, driver: false);
    expect(DualCurrency.enabled, isFalse);
  });

  test('on for the passenger app shows both currencies', () {
    DualCurrency.apply({'usdToCdfRate': 2800, 'dualCurrency': {'senga': true}}, driver: false);
    expect(DualCurrency.enabled, isTrue);
    expect(DualCurrency.label(14000, priceUsd: 5), startsWith('5 \$ ≈ '));
    expect(DualCurrency.label(14000), endsWith('≈ 5 \$'));
  });

  test('the driver app follows its own switch', () {
    DualCurrency.apply({'usdToCdfRate': 2800, 'dualCurrency': {'senga': true}}, driver: true);
    expect(DualCurrency.enabled, isFalse);
  });

  group('pay in dollars', () {
    test('off by default, and showing dollar prices does not open it', () {
      DualCurrency.apply({'usdToCdfRate': 2800, 'dualCurrency': {'senga': true}}, driver: false);
      expect(DualCurrency.canPayInUsd, isFalse);
      DualCurrency.apply({'usdToCdfRate': 0, 'payInUsd': {'senga': true}}, driver: false);
      expect(DualCurrency.canPayInUsd, isFalse);
    });

    test('one switch per app; prices keep their own switch', () {
      final raw = {'usdToCdfRate': 2800, 'payInUsd': {'senga': true}};
      DualCurrency.apply(raw, driver: true);
      expect(DualCurrency.canPayInUsd, isFalse);
      DualCurrency.apply(raw, driver: false);
      expect(DualCurrency.canPayInUsd, isTrue);
      expect(DualCurrency.enabled, isFalse);
    });

    test('same amounts as the server', () {
      DualCurrency.apply({'usdToCdfRate': 2800, 'payInUsd': {'senga': true}}, driver: false);
      expect(DualCurrency.usdCentsFor(14000), 500);
      expect(DualCurrency.usdCentsFor(8500), 304);
      expect(DualCurrency.walletCdfFor(500), 14000);
      expect(DualCurrency.canPayAmountInUsd(2800), isTrue);
      expect(DualCurrency.canPayAmountInUsd(2700), isFalse);
      DualCurrency.apply({'usdToCdfRate': 2850.5, 'payInUsd': {'senga': true}}, driver: false);
      expect(DualCurrency.walletCdfFor(101), 2879);
    });
  });

  test('formats cents', () {
    expect(DualCurrency.formatUsd(2.5), '2,50 \$');
  });
}
