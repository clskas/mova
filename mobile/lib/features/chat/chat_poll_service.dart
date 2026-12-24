import 'dart:async';

import 'package:flutter/foundation.dart';

import '../../core/api/api_client.dart';
import '../../core/config/app_version.dart';
import '../../core/error/result.dart';
import '../driver/driver_job_alert_service.dart';
import '../passenger/passenger_alert_service.dart';
import '../sos/notification_tap_router.dart';
import 'call_ring_service.dart';
import 'chat_alert_service.dart';
import '../../core/i18n/i18n.dart';

/// Poll léger des notifications serveur pour afficher une bannière chat / SOS
/// même hors écran dédié, sans dépendre de FCM (fonctionne tant que l'app tourne).
///
/// Le premier passage mémorise les notifications existantes sans alerter (évite
/// un flot au démarrage) ; ensuite les nouvelles `CHAT_MESSAGE` / `INCIDENT_CREATED`
/// (SOS) non lues déclenchent une bannière locale.
class ChatPollService {
  ChatPollService(this._api);

  final ApiClient _api;
  Timer? _timer;
  bool _primed = false;
  bool _inFlight = false;
  final Set<String> _seenNotificationIds = <String>{};

  static const _interval = Duration(seconds: 8);

  void start() {
    if (_timer != null) return;
    unawaited(_poll());
    _timer = Timer.periodic(_interval, (_) => unawaited(_poll()));
  }

  /// Poll immédiat (ex. reprise de l'app) sans attendre le prochain tick.
  void poke() => unawaited(_poll());

  void stop() {
    _timer?.cancel();
    _timer = null;
  }

  static bool _isCallEnd(String body) =>
      body.contains('Appel vocal SENGA terminé') ||
      body.contains('Appel SENGA terminé') ||
      body.contains('Appel vocal SENGA refusé');

  Future<void> _poll() async {
    if (_inFlight) return;
    _inFlight = true;
    try {
      if (_api.isMockMode) return;
      final token = await _api.authToken();
      if (token == null || token.isEmpty) return;

      final result = await _api.getNotifications();
      if (result is! Success<List<Map<String, dynamic>>>) return;
      final items = result.data;

      // Fil → heure du dernier « terminé / refusé » : au retour dans l'app, un appel déjà
      // fini ne doit pas se remettre à sonner.
      final endedAt = <String, DateTime>{};
      for (final n in items) {
        final data = n['data'];
        final at = DateTime.tryParse(n['createdAt']?.toString() ?? '');
        if (data is! Map || at == null || !_isCallEnd(n['body']?.toString() ?? '')) continue;
        final threadId = data['threadId']?.toString() ?? '';
        final known = endedAt[threadId];
        if (known == null || at.isAfter(known)) endedAt[threadId] = at;
      }

      for (final n in items) {
        final id = n['id']?.toString();
        if (id == null) continue;
        final isChat = n['type']?.toString() == 'CHAT_MESSAGE';

        // Amorçage : mémoriser l'existant sans alerter.
        if (!_primed) {
          _seenNotificationIds.add(id);
          continue;
        }
        if (_seenNotificationIds.contains(id)) continue;
        _seenNotificationIds.add(id);
        if (n['read'] == true) continue;

        final type = n['type']?.toString() ?? '';
        if (type == 'INCIDENT_CREATED') {
          final title = n['title']?.toString() ?? tr('Alerte SOS');
          final body = n['body']?.toString() ?? tr('Urgence signalée sur SENGA');
          final data = (n['data'] is Map) ? Map<String, dynamic>.from(n['data'] as Map) : const <String, dynamic>{};
          final lat = data['lat'] is num ? (data['lat'] as num).toDouble() : double.tryParse('${data['lat'] ?? ''}');
          final lng = data['lng'] is num ? (data['lng'] as num).toDouble() : double.tryParse('${data['lng'] ?? ''}');
          final payload = NotificationTapRouter.encodeSosPayload(
            incidentId: data['incidentId']?.toString(),
            title: title,
            body: body,
            lat: lat,
            lng: lng,
            rideId: data['rideId']?.toString(),
            referenceType: data['referenceType']?.toString(),
            referenceId: data['referenceId']?.toString(),
            forOps: data['forOps'] == true,
          );
          if (AppFlavor.isDriver) {
            await DriverJobAlertService.notify(title: title, body: body, payload: payload);
          } else {
            await PassengerAlertService.notify(title: title, body: body, payload: payload);
          }
          continue;
        }

        if (!isChat) continue;

        final data = (n['data'] is Map) ? n['data'] as Map : const {};
        final kind = data['kind']?.toString() ?? 'ride';
        final threadId = data['threadId']?.toString() ?? '';
        final messageId = data['messageId']?.toString();

        final body = n['body']?.toString() ?? '';
        if (threadId.isNotEmpty && _isCallEnd(body)) {
          // Ignore un « terminé » périmé du 1er appel si plus rien ne sonne
          // (évite de couper un 2ᵉ appel sur le même fil dans le même batch).
          final activeId = CallRingService.incoming.value?.deliveryId;
          final inCall = CallRingService.inCallDeliveryId == threadId;
          final ringingThis = CallRingService.isRinging && activeId == threadId;
          if (ringingThis || inCall || activeId == threadId) {
            CallRingService.notifyPeerEnded(
              threadId,
              reason: body.contains('refusé') ? 'declined' : 'hangup',
            );
            await CallRingService.forceStop();
          }
          continue;
        }
        final startedAt = DateTime.tryParse(n['createdAt']?.toString() ?? '');
        final ended = endedAt[threadId];
        final callOver = startedAt != null && ended != null && !ended.isBefore(startedAt);
        if (body.contains('Appel vocal SENGA') && threadId.isNotEmpty && !callOver) {
          final myId = await _api.currentUserId();
          final starterId = data['senderId']?.toString() ??
              data['starterId']?.toString() ??
              '';
          // `kind` vient du CHAT_MESSAGE (ride|delivery|…). Sans ça, Décrocher
          // appelle /deliveries/:id → « Livraison introuvable » sur une course.
          final callKind = kind == 'ride' ? 'ride' : 'delivery';
          final peerFromTitle = n['title']?.toString().trim();
          final peerLabel = (peerFromTitle != null &&
                  peerFromTitle.isNotEmpty &&
                  peerFromTitle.toLowerCase() != 'message senga')
              ? peerFromTitle
              : (callKind == 'ride' ? tr('Course') : tr('Livraison'));
          // fromRealtime:true — un NOUVEAU message chat (id non vu) = nouvel appel.
          // La suppression ne doit bloquer que les relances du même message après refus.
          CallRingService.allowNewIncoming(threadId);
          await CallRingService.startIncoming(
            deliveryId: threadId,
            starterId: starterId,
            myUserId: myId,
            peerLabel: peerLabel,
            kind: callKind,
            fromRealtime: true,
          );
        }

        await ChatAlertService.notifyFromServer(
          kind: kind,
          threadId: threadId,
          messageId: messageId,
          title: n['title']?.toString() ?? tr('Message SENGA'),
          body: body,
        );
      }
      _primed = true;

      // Borne mémoire : conserver les ids récents.
      if (_seenNotificationIds.length > 500) {
        _seenNotificationIds.clear();
        _primed = false;
      }
    } catch (e) {
      if (kDebugMode) debugPrint('ChatPollService: $e');
    } finally {
      _inFlight = false;
    }
  }
}
