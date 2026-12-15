import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/api/api_client.dart';
import 'package:mova/core/theme/mova_theme.dart';
import 'package:mova/features/delivery/delivery_hub_screen.dart';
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

  test('the tile carries the name chosen by the owner', () {
    expect(kElectricityServiceName, 'Sombela nga Courant');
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
}
