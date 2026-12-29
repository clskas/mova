import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/theme/mova_theme.dart';
import 'package:mova/features/driver/widgets/pickup_code_card.dart';

void main() {
  Widget app(Widget child) => MaterialApp(
        theme: buildMovaTheme(),
        home: Scaffold(body: SingleChildScrollView(child: child)),
      );

  testWidgets('shows the code and lets the courier declare the pickup, without overflow', (tester) async {
    var declared = 0;
    for (final width in [320.0, 428.0]) {
      tester.view.physicalSize = Size(width, 900);
      tester.view.devicePixelRatio = 1.0;
      await tester.pumpWidget(app(PickupCodeCard(code: '4821', declared: false, onDeclare: () => declared++)));
      expect(find.text('4821'), findsOneWidget);
      await tester.tap(find.text('Le partenaire ne peut pas valider'));
      expect(tester.takeException(), isNull);
    }
    expect(declared, 2);
    addTearDown(tester.view.reset);
  });

  testWidgets('once declared, the code stays visible but not the button', (tester) async {
    await tester.pumpWidget(app(const PickupCodeCard(code: '4821', declared: true, onDeclare: null)));
    expect(find.text('4821'), findsOneWidget);
    expect(find.text('Le partenaire ne peut pas valider'), findsNothing);
  });
}
