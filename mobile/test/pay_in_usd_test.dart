import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/api/api_client.dart';
import 'package:mova/core/config/dual_currency.dart';
import 'package:mova/core/theme/mova_theme.dart';
import 'package:mova/features/booking/payment_screen.dart';
import 'package:mova/features/wallet/wallet_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

Widget _app(Widget home) => ProviderScope(
      overrides: [apiClientProvider.overrideWith((ref) => ApiClient.mock())],
      child: MaterialApp(theme: buildMovaTheme(), home: movaMediaQueryWrapper(child: home)),
    );

const _usdChip = Key('pay-currency-usd');
const _on = {
  'usdToCdfRate': 2800,
  'payInUsd': {'senga': true, 'senga_driver': true},
};

Future<void> _open(WidgetTester tester, Widget screen) async {
  tester.view.physicalSize = const Size(400, 2400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  await tester.pumpWidget(_app(screen));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  tearDown(() => DualCurrency.apply(null));

  const payment = PaymentScreen(serviceType: 'MOVING', serviceId: 'mov-1', amountCdf: 14000);

  testWidgets('payment: no currency choice while the switch is off', (tester) async {
    await _open(tester, payment);
    expect(find.byKey(_usdChip), findsNothing);
  });

  testWidgets('payment: dollars show the amount in \$ and only Mobile Money', (tester) async {
    DualCurrency.apply(_on);
    await _open(tester, payment);
    expect(find.text('Portefeuille SENGA'), findsOneWidget);
    await tester.tap(find.byKey(_usdChip));
    await tester.pump();
    expect(tester.takeException(), isNull);
    expect(find.textContaining('Payer '), findsWidgets);
    expect(find.textContaining('\$'), findsWidgets);
    expect(find.text('Portefeuille SENGA'), findsNothing);
    expect(find.text('Espèces'), findsNothing);
    expect(find.text('M-Pesa'), findsOneWidget);
    await tester.tap(find.byKey(const Key('pay-currency-cdf')));
    await tester.pump();
    expect(find.text('Portefeuille SENGA'), findsOneWidget);
  });

  testWidgets('wallet: no currency choice while the switch is off', (tester) async {
    await _open(tester, const WalletScreen());
    await tester.tap(find.text('M-Pesa (Vodacom)'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byKey(_usdChip), findsNothing);
    expect(find.text('Montant (FC)'), findsOneWidget);
  });

  testWidgets('wallet: a top-up in dollars shows the credit in FC', (tester) async {
    DualCurrency.apply(_on);
    await _open(tester, const WalletScreen());
    await tester.tap(find.text('M-Pesa (Vodacom)'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.tap(find.byKey(_usdChip));
    await tester.pump();
    expect(find.text('Montant (\$)'), findsOneWidget);
    await tester.enterText(find.byType(TextField).first, '10');
    await tester.pump();
    expect(find.textContaining(RegExp(r'recevra 28.000 FC')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
