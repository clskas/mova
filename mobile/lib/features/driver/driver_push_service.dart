import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';

import '../../core/api/api_client.dart';
import '../../core/error/result.dart';
import '../chat/call_ring_service.dart';
import '../sos/notification_tap_router.dart';
import 'driver_job_alert_service.dart';
import 'native_job_wake.dart';
import '../../core/i18n/i18n.dart';

String? _sosPayloadFromFcm(Map<String, dynamic> data, {String? title, String? body}) {
  final type = data['type']?.toString() ?? '';
  if (type != 'INCIDENT_CREATED' && type != 'SOS') return null;
  return NotificationTapRouter.encodeSosPayload(
    incidentId: data['incidentId']?.toString(),
    title: title ?? data['title']?.toString() ?? tr('Alerte SOS'),
    body: body ?? data['body']?.toString(),
    lat: double.tryParse(data['lat']?.toString() ?? ''),
    lng: double.tryParse(data['lng']?.toString() ?? ''),
    rideId: data['rideId']?.toString(),
    referenceType: data['referenceType']?.toString(),
    referenceId: data['referenceId']?.toString(),
    forOps: data['forOps']?.toString() == '1' || data['forOps'] == true,
  );
}

bool _isJobStopData(Map<String, dynamic> data) {
  if (data['stopRing']?.toString() == '1' || data['stopRing']?.toString() == 'true') {
    return true;
  }
  final kind = (data['jobKind'] ?? data['type'] ?? '').toString().toUpperCase();
  return kind == 'JOB_STOP' || kind.contains('TAKEN') || kind.contains('CANCEL');
}

String? _offerKeyFromStop(Map<String, dynamic> data) {
  final refId = data['referenceId']?.toString() ??
      data['rideId']?.toString() ??
      data['deliveryId']?.toString();
  if (refId == null || refId.isEmpty) return null;
  final offerKind = (data['offerJobKind'] ?? data['jobKind'] ?? data['type'] ?? '')
      .toString()
      .toUpperCase();
  final kind = offerKind.contains('DELIVERY') ? 'delivery' : 'ride';
  return DriverJobAlertService.offerKey(kind, refId);
}

@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  await Firebase.initializeApp();
  // Appel vocal : la sonnerie est gérée par le téléphone (CallRing.kt / CallRingIOS).
  if (message.data['type']?.toString().startsWith('CALL') ?? false) return;
  if (_isJobStopData(message.data)) {
    await DriverJobAlertService.init();
    final data = message.data;
    final refId = data['referenceId']?.toString() ??
        data['rideId']?.toString() ??
        data['deliveryId']?.toString();
    final offerKind = (data['offerJobKind'] ?? data['jobKind'] ?? data['type'] ?? '')
        .toString()
        .toUpperCase();
    final kind = offerKind.contains('DELIVERY') ? 'delivery' : 'ride';
    final reason = (data['reason']?.toString() ?? '').toLowerCase().contains('taken')
        ? 'taken'
        : 'cancelled';
    await DriverJobAlertService.handleJobStop(
      offerKey: _offerKeyFromStop(data),
      referenceId: refId,
      kind: kind,
      reason: reason,
    );
    return;
  }
  final title = message.notification?.title ??
      message.data['title']?.toString() ??
      'SENGA Driver';
  final body = message.notification?.body ??
      message.data['body']?.toString() ??
      tr('Nouvelle alerte');
  final jobKind = message.data['jobKind']?.toString() ?? message.data['type']?.toString() ?? '';
  final sosPayload = _sosPayloadFromFcm(message.data, title: title, body: body);
  final refId = message.data['referenceId']?.toString() ??
      message.data['rideId']?.toString() ??
      message.data['deliveryId']?.toString();
  // CALL = appel LiveKit (CallRingService) — ne pas démarrer la sonnerie « offre ».
  final isOffer = sosPayload == null &&
      !jobKind.toUpperCase().contains('CALL') &&
      (jobKind.contains('RIDE') ||
          jobKind.contains('DELIVERY') ||
          jobKind.contains('OFFER') ||
          (jobKind.contains('JOB') && !jobKind.contains('STOP')));
  // Chat/SOS : tray FCM déjà affiché → pas de 2ᵉ bip.
  if (message.notification != null && !isOffer && sosPayload == null) return;

  await DriverJobAlertService.init();
  String? offerKey;
  if (isOffer && refId != null && refId.isNotEmpty) {
    final kind = jobKind.contains('DELIVERY') ? 'delivery' : 'ride';
    offerKey = DriverJobAlertService.offerKey(kind, refId);
  }
  final jobPayload = (isOffer && refId != null && refId.isNotEmpty)
      ? NotificationTapRouter.encodeJobPayload(
          kind: jobKind.contains('DELIVERY') ? 'delivery' : 'ride',
          id: refId,
        )
      : null;
  // Jobs avec payload notification FCM : le système a déjà sonné — locale
  // silencieuse pour fullScreenIntent + boucle AudioPlayer si l’isolate vit.
  final fcmAlreadyRang = message.notification != null;
  await DriverJobAlertService.notify(
    title: title,
    body: body,
    payload: sosPayload ??
        jobPayload ??
        (jobKind.isNotEmpty ? jobKind : message.data['type']?.toString()),
    ringUntilStopped: isOffer,
    offerKey: offerKey,
    suppressTraySound: fcmAlreadyRang && isOffer,
  );
}

/// Enregistre le token FCM (si Firebase configuré) pour les push même app fermée.
/// Copiez `android/app/google-services.json.example` vers `google-services.json`
/// après création du projet Firebase (package `cd.mova.mova.driver`).
class DriverPushService {
  DriverPushService._();

  static bool _initialized = false;
  static bool _backgroundHandlerRegistered = false;

  /// À appeler avant `runApp` (exigence Firebase) pour les jobs app fermée.
  static Future<void> registerBackgroundHandlerEarly() async {
    if (_backgroundHandlerRegistered) return;
    try {
      await Firebase.initializeApp();
      FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);
      _backgroundHandlerRegistered = true;
    } catch (e) {
      if (kDebugMode) {
        debugPrint('FCM background handler early register: $e');
      }
    }
  }

  static Future<void> init(ApiClient api) async {
    if (_initialized) return;
    try {
      await Firebase.initializeApp();
      if (!_backgroundHandlerRegistered) {
        FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);
        _backgroundHandlerRegistered = true;
      }
      await DriverJobAlertService.init();
      await NativeJobWake.ensureAlerts();

      final messaging = FirebaseMessaging.instance;
      await messaging.requestPermission(alert: true, badge: true, sound: true);
      // App ouverte : SENGA affiche et sonne elle-même (notif locale / boucle).
      // Sinon iOS joue le son APNs + la boucle = sonnerie doublée.
      await messaging.setForegroundNotificationPresentationOptions(alert: false, badge: true, sound: false);

      FirebaseMessaging.onMessage.listen((message) async {
        if (CallRingService.handlePushData(message.data)) return;
        if (_isJobStopData(message.data)) {
          final data = message.data;
          final refId = data['referenceId']?.toString() ??
              data['rideId']?.toString() ??
              data['deliveryId']?.toString();
          final offerKind = (data['offerJobKind'] ?? data['jobKind'] ?? data['type'] ?? '')
              .toString()
              .toUpperCase();
          final kind = offerKind.contains('DELIVERY') ? 'delivery' : 'ride';
          final reason = (data['reason']?.toString() ?? '').toLowerCase().contains('taken')
              ? 'taken'
              : 'cancelled';
          await DriverJobAlertService.handleJobStop(
            offerKey: _offerKeyFromStop(data),
            referenceId: refId,
            kind: kind,
            reason: reason,
          );
          return;
        }
        final title = message.notification?.title ?? message.data['title']?.toString() ?? 'SENGA Driver';
        final body = message.notification?.body ?? message.data['body']?.toString() ?? tr('Nouvelle alerte');
        final jobKind = message.data['jobKind']?.toString() ?? message.data['type']?.toString() ?? '';
        final sosPayload = _sosPayloadFromFcm(message.data, title: title, body: body);
        final refId = message.data['referenceId']?.toString() ??
            message.data['rideId']?.toString() ??
            message.data['deliveryId']?.toString();
        final isOffer = sosPayload == null &&
            !jobKind.toUpperCase().contains('CALL') &&
            (jobKind.contains('RIDE') ||
                jobKind.contains('DELIVERY') ||
                jobKind.contains('OFFER') ||
                (jobKind.contains('JOB') && !jobKind.contains('STOP')));
        // Évite un 2ᵉ bip « système » pendant que la sonnerie SENGA tourne déjà via le poll.
        if (isOffer && DriverJobAlertService.isRinging) return;
        String? offerKey;
        if (isOffer && refId != null && refId.isNotEmpty) {
          final kind = jobKind.contains('DELIVERY') ? 'delivery' : 'ride';
          offerKey = DriverJobAlertService.offerKey(kind, refId);
        }
        final jobPayload = (isOffer && refId != null && refId.isNotEmpty)
            ? NotificationTapRouter.encodeJobPayload(
                kind: jobKind.contains('DELIVERY') ? 'delivery' : 'ride',
                id: refId,
              )
            : null;
        final fcmAlreadyRang = message.notification != null;
        await DriverJobAlertService.notify(
          title: title,
          body: body,
          payload: sosPayload ?? jobPayload ?? jobKind,
          ringUntilStopped: isOffer,
          offerKey: offerKey,
          suppressTraySound: fcmAlreadyRang && isOffer,
        );
      });

      FirebaseMessaging.onMessageOpenedApp.listen((message) {
        NotificationTapRouter.openFromFcmData(
          Map<String, dynamic>.from(message.data),
          title: message.notification?.title,
          body: message.notification?.body,
        );
      });
      final initial = await messaging.getInitialMessage();
      if (initial != null) {
        NotificationTapRouter.openFromFcmData(
          Map<String, dynamic>.from(initial.data),
          title: initial.notification?.title,
          body: initial.notification?.body,
        );
      }

      final token = await messaging.getToken();
      if (token != null) {
        await _registerToken(api, token);
      }
      messaging.onTokenRefresh.listen((token) => _registerToken(api, token));
      _initialized = true;
      // Push texts follow the app language: re-register the token when it changes.
      appLanguageChangedHooks.add((_) => refreshLanguage(api));
    } catch (e) {
      if (kDebugMode) {
        debugPrint('FCM non disponible (ajoutez google-services.json) : $e');
      }
    }
  }

  /// Re-sends the current token after a language change, so push texts follow it.
  static Future<void> refreshLanguage(ApiClient api) async {
    if (!_initialized) return;
    try {
      final token = await FirebaseMessaging.instance.getToken();
      if (token != null && token.isNotEmpty) await _registerToken(api, token);
    } catch (_) {
      /* push not available on this device */
    }
  }

  static Future<void> _registerToken(ApiClient api, String token) async {
    final platform = defaultTargetPlatform == TargetPlatform.iOS
        ? 'ios'
        : (defaultTargetPlatform == TargetPlatform.android ? 'android' : defaultTargetPlatform.name);
    final result = await api.post('/notifications/push-tokens', {
      'token': token,
      'platform': platform,
      'appFlavor': 'driver',
      'callRing': true,
      'language': appLanguage.value,
    });
    if (result case Failure(:final error)) {
      if (kDebugMode) debugPrint('Enregistrement token push échoué : ${error.message}');
    }
  }
}
