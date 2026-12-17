import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/api/api_client.dart';
import 'package:mova/core/config/client_apps_config.dart';
import 'package:mova/core/theme/mova_theme.dart';
import 'package:mova/features/delivery/delivery_hub_screen.dart';
import 'package:mova/features/electricity/electricity_chat_screen.dart';
import 'package:mova/features/electricity/electricity_money.dart';
import 'package:mova/features/electricity/electricity_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

Widget _testApp(Widget home) {
  return ProviderScope(
    overrides: [apiClientProvider.overrideWith((ref) => ApiClient.mock())],
    child: MaterialApp(theme: buildMovaTheme(), home: home),
  );
}

void main() {
  setUp(() {
    TestWidgetsFlutterBinding.ensureInitialized();
    SharedPreferences.setMockInitialValues({});
  });

  test('amounts in dollars: typed amount, order lines and what the customer pays', () {
    expect(parseUsdInput('20'), 20);
    expect(parseUsdInput('7,5'), 7.5);
    expect(parseUsdInput('12.50'), 12.5);
    expect(parseUsdInput('1.234'), isNull);
    expect(parseUsdInput('abc'), isNull);
    expect(parseUsdInput('0'), isNull);
    // Saisie en FC : dollars entiers au taux Enka, arrondi au dollar inférieur.
    expect(usdFromCdfInput('20 000', 2850), 7);
    expect(usdFromCdfInput('28500', 2850), 10);
    expect(usdFromCdfInput('2000', 2850), isNull);
    expect(usdFromCdfInput('20000', 0), isNull);
    final usdOrder = {'amountUsd': 20, 'amountCdf': 57000, 'totalUsd': 20.5, 'totalCdf': 58425, 'payCurrency': 'USD'};
    expect(electricityAmount(usdOrder, 'amountUsd', 'amountCdf'), r'20 $');
    expect(electricityPaidAmount(usdOrder), r'20,50 $');
    expect(electricityPaidAmount({...usdOrder, 'payCurrency': 'CDF'}), contains('58'));
    // Ancienne commande, seulement en FC.
    expect(electricityAmount({'amountCdf': 20000}, 'amountUsd', 'amountCdf'), contains('20'));
  });

  test('the tile carries the name chosen by the owner', () {
    expect(kElectricityServiceName, 'Sombela nga Courant');
  });

  test('placement: inside Livraisons unless the admin chose the home screen', () {
    expect(electricityTileOnHome(null), isFalse);
    expect(electricityTileOnHome({}), isFalse);
    expect(electricityTileOnHome({'electricity': {'placement': 'DELIVERY'}}), isFalse);
    expect(electricityTileOnHome({'electricity': {'placement': 'HOME'}}), isTrue);
  });

  testWidgets('Livraisons shows the Sombela nga Courant tile and opens its screen', (tester) async {
    tester.view.physicalSize = const Size(400, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);

    await tester.pumpWidget(_testApp(const DeliveryHubScreen()));
    await tester.pump();
    final tile = find.text('Sombela nga Courant');
    expect(tile, findsOneWidget);

    await tester.ensureVisible(tile);
    await tester.tap(tile);
    await tester.pumpAndSettle(const Duration(milliseconds: 100), EnginePhase.sendSemanticsUpdate, const Duration(seconds: 5));
    expect(find.byType(ElectricityScreen), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('the chat with the SENGA agent opens without error', (tester) async {
    tester.view.physicalSize = const Size(400, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);

    await tester.pumpWidget(_testApp(const ElectricityChatScreen(orderId: 'o1')));
    await tester.pump(const Duration(milliseconds: 200));
    expect(find.text('Discuter avec l’agent'), findsOneWidget);
    expect(find.byIcon(Icons.send), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
  });
}
