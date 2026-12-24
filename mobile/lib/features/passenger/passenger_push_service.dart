import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';

import '../../core/api/api_client.dart';
import '../../core/error/result.dart';
import '../../core/i18n/i18n.dart';
import '../chat/call_ring_service.dart';
import '../sos/notification_tap_router.dart';
import 'passenger_alert_service.dart';

@pragma('vm:entry-point')
Future<void> passengerMessagingBackgroundHandler(RemoteMessage message) async {
  // Appel vocal : la sonnerie est gérée par le téléphone (CallRing.kt / CallRingIOS).
  if (message.data['type']?.toString().startsWith('CALL') ?? false) return;
  // Avec un bloc « notification », le téléphone l'a déjà affichée.
  if (message.notification != null) return;
  final body = message.data['body']?.toString() ?? '';
  if (body.isEmpty) return;
  await PassengerAlertService.notify(
    title: message.data['title']?.toString() ?? 'SENGA',
    body: body,
  );
}

/// Inscrit l'app SENGA (client) aux notifications push : appels et messages du chauffeur
/// arrivent même quand l'app n'est pas à l'écran.
class PassengerPushService {
  PassengerPushService._();

  static bool _listening = false;

  /// À appeler avant `runApp` (exigence Firebase).
  static Future<void> registerBackgroundHandlerEarly() async {
    try {
      await Firebase.initializeApp();
      FirebaseMessaging.onBackgroundMessage(passengerMessagingBackgroundHandler);
    } catch (e) {
      if (kDebugMode) debugPrint('FCM passager indisponible : $e');
    }
  }

  /// À chaque ouverture de l'accueil : rattache ce téléphone au compte connecté.
  static Future<void> init(ApiClient api) async {
    if (api.isMockMode) return;
    try {
      await Firebase.initializeApp();
      final messaging = FirebaseMessaging.instance;
      await messaging.requestPermission(alert: true, badge: true, sound: true);
      // App ouverte : SENGA affiche et sonne elle-même.
      await messaging.setForegroundNotificationPresentationOptions(alert: false, badge: true, sound: false);
      if (!_listening) {
        _listening = true;
        // App ouverte : messages et SOS passent déjà par ChatPollService.
        FirebaseMessaging.onMessage.listen((m) => CallRingService.handlePushData(m.data));
        FirebaseMessaging.onMessageOpenedApp.listen(_open);
        messaging.onTokenRefresh.listen((token) => _register(api, token));
        appLanguageChangedHooks.add((_) => _registerCurrent(api));
        final initial = await messaging.getInitialMessage();
        if (initial != null) _open(initial);
      }
      await _registerCurrent(api);
    } catch (e) {
      if (kDebugMode) debugPrint('FCM passager indisponible : $e');
    }
  }

  /// Déconnexion : ce téléphone ne doit plus sonner pour l'ancien compte.
  static Future<void> onLogout() async {
    if (!_listening) return;
    try {
      await FirebaseMessaging.instance.deleteToken().timeout(const Duration(seconds: 3));
    } catch (_) {
      /* hors ligne : le prochain compte connecté reprendra ce téléphone */
    }
  }

  static void _open(RemoteMessage message) {
    NotificationTapRouter.openFromFcmData(
      Map<String, dynamic>.from(message.data),
      title: message.notification?.title,
      body: message.notification?.body,
    );
  }

  static Future<void> _registerCurrent(ApiClient api) async {
    try {
      final token = await FirebaseMessaging.instance.getToken();
      if (token != null && token.isNotEmpty) await _register(api, token);
    } catch (_) {
      /* push indisponible sur ce téléphone */
    }
  }

  static Future<void> _register(ApiClient api, String token) async {
    final session = await api.authToken();
    if (session == null || session.isEmpty) return;
    final result = await api.post('/notifications/push-tokens', {
      'token': token,
      'platform': defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
      'appFlavor': 'passenger',
      'language': appLanguage.value,
      'callRing': true,
    });
    if (result case Failure(:final error)) {
      if (kDebugMode) debugPrint('Enregistrement token push échoué : ${error.message}');
    }
  }
}
