import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mova/core/api/api_client.dart';
import 'package:mova/core/auth/compte_afrisoft.dart';
import 'package:mova/core/config/app_version.dart';
import 'package:mova/core/error/result.dart';
import 'package:mova/features/auth/phone_login_panel.dart';
import 'package:mova/features/auth/widgets/pin_digit_pad.dart';
import 'package:shared_preferences/shared_preferences.dart';

const settings = {
  'enabled': true,
  'authorizeUrl': 'https://compte.test/oidc/auth',
  'clientId': 'senga',
  'redirectUri': 'https://api.test/api/auth/afrisoft/retour/client',
  'scope': 'openid phone',
  'methods': ['phone', 'google', 'apple'],
};
Map<String, dynamic> session(String token, {bool pin = false}) => {
      'accessToken': token,
      'isNew': false,
      'pinConfigured': pin,
      // Demo number: no PIN creation screen in the way.
      'user': {'phone': pin ? '+243811234567' : '+243900000023', 'email': ''},
    };

void main() {
  late Map<String, dynamic> config;
  late Map<String, (int, Map<String, dynamic>)> answers;
  late List<(String, Map<String, dynamic>)> sent;
  late List<(String?, String?)> opened;
  late Result<AfrisoftCode?> page;
  late List<Map<String, dynamic>> signedIn;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    config = settings;
    answers = {'/auth/afrisoft': (200, session('commun'))};
    sent = [];
    opened = [];
    signedIn = [];
    page = const Success((code: 'c', verifier: 'v'));
    CompteAfrisoft.authorize = (c, {method, phone}) async {
      opened.add((method, phone));
      return page;
    };
  });
  tearDown(() {
    CompteAfrisoft.authorize = CompteAfrisoft.inBrowser;
    AppFlavor.current = MovaAppFlavor.passenger;
  });

  Future<void> openPanel(WidgetTester tester, {bool accept = true}) async {
    tester.view.physicalSize = const Size(1200, 3000);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel('senga/install_referrer'), (_) async => null);
    final client = MockClient((r) async {
      final path = r.url.path.replaceFirst('/api', '');
      final json = {'content-type': 'application/json; charset=utf-8'};
      if (path.startsWith('/auth/afrisoft/config/')) {
        sent.add((path, {}));
        return http.Response(jsonEncode(config), 200, headers: json);
      }
      if (r.method == 'POST') sent.add((path, jsonDecode(r.body) as Map<String, dynamic>));
      final (status, body) = answers[path] ?? (200, <String, dynamic>{});
      return http.Response(jsonEncode(body), status, headers: json);
    });
    await tester.pumpWidget(ProviderScope(
      overrides: [apiClientProvider.overrideWithValue(ApiClient(client: client))],
      child: MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: PhoneLoginPanel(appRole: 'PASSENGER', onAuthenticated: (d) async => signedIn.add(d)),
          ),
        ),
      ),
    ));
    await tester.pumpAndSettle();
    if (accept) {
      await tester.tap(find.byType(Checkbox));
      await tester.pumpAndSettle();
    }
  }

  Iterable<String> posts() => sent.map((s) => s.$1).where((p) => p.startsWith('/auth/') && !p.contains('config'));
  Future<String?> savedToken() async => (await SharedPreferences.getInstance()).getString('auth_token');

  /// The waiting circle turns behind the question: pumpAndSettle would never end.
  Future<void> tapAndWait(WidgetTester tester, String label) async {
    await tester.tap(find.text(label));
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 200));
    }
  }

  test('address: straight to the chosen method, the secret never shown', () {
    final c = AfrisoftConfig.parse(settings)!;
    final q = CompteAfrisoft.signInUri(c, verifier: 'secret', state: 's', method: 'google', phone: '+243811234567').queryParameters;
    expect(q['direct_sign_in'], 'social:google');
    expect(q['login_hint'], '243811234567');
    expect(q.values.where((v) => v.contains('secret')), isEmpty);
  });

  test('return link: only the answer to our own request', () {
    const link = 'cd.senga.passenger://afrisoft';
    expect((CompteAfrisoft.readReturn('$link?code=c&state=s', 's') as Success).data, 'c');
    expect((CompteAfrisoft.readReturn('$link?error=access_denied&state=s', 's') as Success).data, isNull);
    expect(CompteAfrisoft.readReturn('$link?code=c&state=autre', 's'), isA<Failure>());
    expect(CompteAfrisoft.readReturn('$link?error=x&state=s', 's'), isA<Failure>());
  });

  testWidgets('on: the three buttons lead to the Compte AfriSoft; cancelling changes nothing', (tester) async {
    page = const Success(null);
    await openPanel(tester);
    await tester.enterText(find.byType(TextField).first, '0811234567');
    for (final label in ['Continuer', 'Continuer avec Google', 'Continuer avec Apple']) {
      await tester.tap(find.text(label));
      await tester.pumpAndSettle();
    }
    expect(opened, [(null, '+243811234567'), ('google', null), ('apple', null)]);
    expect(posts(), isEmpty);
    expect(find.textContaining('le même Compte AfriSoft'), findsOneWidget);
  });

  testWidgets('off: the usual screen and the usual sign-in', (tester) async {
    config = {'enabled': false};
    answers['/auth/login/options'] = (200, {'pinEnabled': true});
    await openPanel(tester);
    expect(find.textContaining('Compte AfriSoft'), findsNothing);
    expect(find.text('Continuer avec Apple'), findsNothing);
    await tester.enterText(find.byType(TextField).first, '0811234567');
    await tapAndWait(tester, 'Continuer');
    expect(opened, isEmpty);
    expect(posts(), ['/auth/login/options']);
    expect(find.byType(PinDigitPad), findsOneWidget);
  });

  testWidgets('driver app: its own name for the server', (tester) async {
    AppFlavor.current = MovaAppFlavor.driver;
    await openPanel(tester);
    await tapAndWait(tester, 'Continuer avec Google');
    expect(sent.first.$1, '/auth/afrisoft/config/pro');
    expect(sent.firstWhere((s) => s.$1 == '/auth/afrisoft').$2, {'code': 'c', 'codeVerifier': 'v', 'app': 'pro'});
    expect(signedIn, hasLength(1));
    expect(await savedToken(), 'commun');
  });

  testWidgets('server refusal: message shown, the usual sign-in is back', (tester) async {
    answers['/auth/afrisoft'] = (503, {'success': false, 'error': {'code': 'MOVA_VAL_001', 'message': 'Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS.'}});
    await openPanel(tester);
    await tapAndWait(tester, 'Continuer avec Google');
    expect(posts(), ['/auth/afrisoft']); // the code works once: sent once
    expect(find.text('Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS.'), findsOneWidget);
    expect(find.textContaining('le même Compte AfriSoft'), findsNothing);
  });

  testWidgets('account with a PIN: the PIN is still asked, the common session is kept', (tester) async {
    answers['/auth/afrisoft'] = (200, session('commun', pin: true));
    answers['/auth/pin/login'] = (200, session('pin', pin: true));
    await openPanel(tester);
    await tapAndWait(tester, 'Continuer avec Google');
    expect(find.byType(PinDigitPad), findsOneWidget);
    expect(await savedToken(), isNull);
    tester.widget<PinDigitPad>(find.byType(PinDigitPad)).onChanged('482913');
    await tester.pumpAndSettle();
    expect(posts(), ['/auth/afrisoft', '/auth/pin/login']);
    expect(await savedToken(), 'commun');
    expect(signedIn, hasLength(1));
  });

  group('existing account', () {
    setUp(() {
      answers['/auth/afrisoft'] = (200, {'success': true, 'linkRequired': true, 'needsProof': false, 'ticket': 'billet'});
      answers['/auth/afrisoft/lier'] = (200, session('relie'));
    });

    testWidgets('refused: nothing is linked', (tester) async {
      await openPanel(tester);
      await tapAndWait(tester, 'Continuer avec Google');
      expect(find.textContaining('votre portefeuille restent'), findsOneWidget);
      await tapAndWait(tester, 'Annuler');
      expect(posts(), ['/auth/afrisoft']);
      expect(signedIn, isEmpty);
      expect(find.textContaining('le même Compte AfriSoft'), findsNothing); // usual sign-in back
    });

    testWidgets('accepted: linked with the ticket', (tester) async {
      await openPanel(tester);
      await tapAndWait(tester, 'Continuer avec Google');
      await tapAndWait(tester, 'Relier');
      expect(sent.last.$2, {'ticket': 'billet', 'consent': true});
      expect(await savedToken(), 'relie');
      expect(signedIn, hasLength(1));
    });

    testWidgets('unused for long: usual sign-in first, linked after', (tester) async {
      answers['/auth/afrisoft'] = (200, {'success': true, 'linkRequired': true, 'needsProof': true, 'ticket': 'billet'});
      answers['/auth/login/options'] = (200, {'pinEnabled': true});
      answers['/auth/pin/login'] = (200, session('pin', pin: true));
      await openPanel(tester);
      await tapAndWait(tester, 'Continuer avec Google');
      await tapAndWait(tester, 'D’accord');
      expect(find.textContaining('le même Compte AfriSoft'), findsNothing);
      await tester.enterText(find.byType(TextField).first, '0811234567');
      await tapAndWait(tester, 'Continuer');
      tester.widget<PinDigitPad>(find.byType(PinDigitPad)).onChanged('482913');
      await tester.pumpAndSettle();
      expect(opened, hasLength(1));
      expect(posts(), ['/auth/afrisoft', '/auth/login/options', '/auth/pin/login', '/auth/afrisoft/lier']);
      expect(await savedToken(), 'relie');
    });
  });
}
