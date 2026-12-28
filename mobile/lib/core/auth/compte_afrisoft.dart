import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../config/app_version.dart';
import '../error/result.dart';

/// Settings given by the server, which alone turns the Compte AfriSoft on or off.
class AfrisoftConfig {
  const AfrisoftConfig({
    required this.authorizeUrl,
    required this.clientId,
    required this.redirectUri,
    required this.scope,
    required this.methods,
  });

  final Uri authorizeUrl;
  final String clientId;
  final String redirectUri;
  final String scope;

  /// Open methods: phone, google, apple.
  final List<String> methods;

  static AfrisoftConfig? parse(Map<String, dynamic> d) {
    if (d['enabled'] != true) return null;
    final url = Uri.tryParse('${d['authorizeUrl']}');
    if (url == null || !url.hasAuthority) return null;
    return AfrisoftConfig(
      authorizeUrl: url,
      clientId: '${d['clientId']}',
      redirectUri: '${d['redirectUri']}',
      scope: '${d['scope']}',
      methods: [for (final m in d['methods'] as List? ?? const []) '$m'],
    );
  }
}

/// One-time code given back by the sign-in page, with the secret that goes with it.
typedef AfrisoftCode = ({String code, String verifier});

const _unavailable = ServerFailure('Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS.');

/// Sign-in with the Compte AfriSoft (OpenID Connect, code + PKCE) in the phone's browser:
/// one account for every AfriSoft app.
class CompteAfrisoft {
  CompteAfrisoft._();

  static const _askAgainKey = 'afrisoft_ask_again';

  /// Name of this app for the server.
  static String get _app => AppFlavor.isDriver ? 'pro' : 'client';

  /// Same value as `afrisoftScheme` in android/app/build.gradle.kts and APPS on the server.
  static String get _scheme => AppFlavor.isDriver ? 'cd.senga.driver' : 'cd.senga.passenger';

  /// Opens the sign-in page; null when the person cancelled. Replaced in tests.
  static Future<Result<AfrisoftCode?>> Function(AfrisoftConfig c, {String? method, String? phone}) authorize = inBrowser;

  /// Null: off or down, the screen keeps the usual sign-in.
  static Future<AfrisoftConfig?> loadConfig(ApiClient api) async {
    final result = await api
        .get('/auth/afrisoft/config/$_app')
        .timeout(const Duration(seconds: 6), onTimeout: () => const Failure(NetworkFailure()));
    return switch (result) {
      Success(data: final Map<String, dynamic> d) => AfrisoftConfig.parse(d),
      _ => null,
    };
  }

  /// The code works once: never sent twice.
  static Future<Result<Map<String, dynamic>>> signIn(ApiClient api, AfrisoftCode c) => api.post(
        '/auth/afrisoft',
        {'code': c.code, 'codeVerifier': c.verifier, 'app': _app},
        retries: 1,
        skipOffline: true,
      );

  static Future<Result<Map<String, dynamic>>> link(ApiClient api, String ticket) =>
      api.post('/auth/afrisoft/lier', {'ticket': ticket, 'consent': true}, retries: 1, skipOffline: true);

  /// After a sign-out the page asks again who is there: the phone may be shared.
  static Future<void> noteSignOut() async => (await SharedPreferences.getInstance()).setBool(_askAgainKey, true);

  static Future<void> noteSignIn() async => (await SharedPreferences.getInstance()).remove(_askAgainKey);

  static String _random([int bytes = 32]) {
    final r = Random.secure();
    return base64UrlEncode(List<int>.generate(bytes, (_) => r.nextInt(256))).replaceAll('=', '');
  }

  @visibleForTesting
  static Uri signInUri(
    AfrisoftConfig c, {
    required String verifier,
    required String state,
    bool askAgain = false,
    String? method,
    String? phone,
  }) =>
      c.authorizeUrl.replace(queryParameters: {
        'client_id': c.clientId,
        'redirect_uri': c.redirectUri,
        'response_type': 'code',
        'scope': c.scope,
        'state': state,
        'code_challenge_method': 'S256',
        'code_challenge': base64UrlEncode(sha256.convert(ascii.encode(verifier)).bytes).replaceAll('=', ''),
        if (askAgain) 'prompt': 'login',
        // Straight to Google or Apple, without the page that asks which one.
        if (method != null) 'direct_sign_in': 'social:$method',
        // Number already typed in the app.
        if (phone != null) 'login_hint': phone.replaceAll('+', ''),
      });

  /// Code of the return link; null when the person cancelled.
  @visibleForTesting
  static Result<String?> readReturn(String link, String state) {
    final q = Uri.parse(link).queryParameters;
    // An answer that does not come from this request is refused.
    if (q['state'] != state) return const Failure(AuthFailure('Connexion refusée. Recommencez.'));
    if (q['error'] == 'access_denied') return const Success(null);
    final code = q['code'];
    return code == null || code.isEmpty ? const Failure(_unavailable) : Success(code);
  }

  static Future<Result<AfrisoftCode?>> inBrowser(AfrisoftConfig c, {String? method, String? phone}) async {
    final verifier = _random();
    final state = _random(16);
    final prefs = await SharedPreferences.getInstance();
    final String link;
    try {
      link = await FlutterWebAuth2.authenticate(
        url: signInUri(
          c,
          verifier: verifier,
          state: state,
          askAgain: prefs.getBool(_askAgainKey) ?? false,
          method: method,
          phone: phone,
        ).toString(),
        callbackUrlScheme: _scheme,
      );
    } on PlatformException catch (e) {
      return e.code == 'CANCELED' ? const Success(null) : const Failure(_unavailable);
    }
    return switch (readReturn(link, state)) {
      Success(data: final code) => Success(code == null ? null : (code: code, verifier: verifier)),
      Failure(:final error) => Failure(error),
    };
  }
}
