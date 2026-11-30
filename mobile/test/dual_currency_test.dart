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

  test('formats cents', () {
    expect(DualCurrency.formatUsd(2.5), '2,50 \$');
  });
}
