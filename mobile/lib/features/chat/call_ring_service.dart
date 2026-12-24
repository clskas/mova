import 'dart:async';

import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart' show AppLifecycleState, WidgetsBinding;
import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import '../../core/config/app_version.dart';
import '../sos/notification_tap_router.dart';
import '../../core/i18n/i18n.dart';
import 'native_call_ring.dart';

class IncomingCallInfo {
  const IncomingCallInfo({
    required this.deliveryId,
    required this.peerLabel,
    this.starterId = '',
    this.kind = 'delivery',
    this.callId,
  });

  /// Identifiant course ou livraison (clé de salle LiveKit).
  final String deliveryId;
  final String peerLabel;
  final String starterId;
  /// `ride` | `delivery`
  final String kind;
  /// Même valeur dans le socket et le push : un appel ne sonne qu'une fois.
  final String? callId;
}

/// Sonnerie + état UI pour appel vocal LiveKit (livraison).
/// [incoming] pilote l'overlay Décrocher / Refuser.
class CallRingService {
  CallRingService._();

  static final FlutterLocalNotificationsPlugin _plugin = FlutterLocalNotificationsPlugin();
  static final AudioPlayer _player = AudioPlayer();
  static bool _initialized = false;
  static bool _ringing = false;
  static Timer? _safetyTimer;
  static const _maxRing = Duration(seconds: 60);
  static const _assetSound = 'sounds/senga_job.wav';
  /// v3 : canal muet, la boucle AudioPlayer est le seul son (v2 = son système + boucle).
  static const _channelId = 'mova_voice_call_v3';
  static const _channelName = 'Appels vocaux SENGA';

  /// Après raccroché / refus : ignore les relances chat tant qu’un nouvel
  /// événement socket `action: start` n’a pas clear la suppression.
  static final Set<String> _suppressChatRestart = <String>{};

  /// Livraison actuellement en appel connecté (pas seulement sonnerie).
  static String? _inCallDeliveryId;

  /// Appels déjà pris, refusés ou terminés sur ce téléphone.
  static final Set<String> _doneCallIds = <String>{};
  /// Fil → moment où son dernier appel a été pris / refusé / terminé ici.
  static final Map<String, DateTime> _closedAt = <String, DateTime>{};
  static const _callWindow = Duration(seconds: 40);

  /// Posés par l'overlay global : répondre / refuser depuis la notification.
  static void Function(IncomingCallInfo info)? onAnswerRequested;
  static void Function(IncomingCallInfo info)? onDeclineRequested;

  /// Compte connecté : le serveur diffuse aussi l'appel à celui qui l'a lancé.
  static Future<String?> Function()? currentUserId;

  static void _markClosed(String threadId) {
    if (threadId.isEmpty) return;
    _closedAt[threadId] = DateTime.now();
    final info = incoming.value;
    if (info?.deliveryId == threadId && info?.callId != null) _doneCallIds.add(info!.callId!);
  }

  /// Faux quand le téléphone est verrouillé ou qu'une autre app est à l'écran.
  static bool get _onScreen {
    final state = WidgetsBinding.instance.lifecycleState;
    return state == null || state == AppLifecycleState.resumed || state == AppLifecycleState.inactive;
  }

  static String _peerLabel(String role, bool isRide) => role == 'driver' || role == 'courier'
      ? (isRide ? tr('Chauffeur') : tr('Livreur'))
      : (isRide ? tr('Passager') : tr('Contact'));

  /// Push d'appel reçu ou touché (`type` CALL / CALL_STOP). Vrai si c'en était un.
  static bool handlePushData(Map<String, dynamic> data) {
    final type = data['type']?.toString();
    if (type != 'CALL' && type != 'CALL_STOP') return false;
    final threadId = data['threadId']?.toString() ?? '';
    if (threadId.isEmpty) return true;
    if (type == 'CALL_STOP') {
      if (incoming.value?.deliveryId == threadId) unawaited(stop(deliveryId: threadId));
      return true;
    }
    final isRide = data['kind']?.toString() != 'delivery';
    unawaited(startIncoming(
      deliveryId: threadId,
      starterId: data['senderId']?.toString() ?? '',
      peerLabel: _peerLabel(data['senderRole']?.toString() ?? '', isRide),
      kind: isRide ? 'ride' : 'delivery',
      fromRealtime: true,
      callId: data['callTs']?.toString(),
    ));
    return true;
  }

  /// L'app vient de s'afficher : reprend l'appel qui sonnait dans la notification.
  static Future<void> onAppResumed() async {
    final pending = await NativeCallRing.consumePending();
    final shown = incoming.value;
    if (pending != null) {
      final info = IncomingCallInfo(
        deliveryId: pending.threadId,
        peerLabel: shown?.deliveryId == pending.threadId
            ? shown!.peerLabel
            : _peerLabel(AppFlavor.isDriver ? 'passenger' : 'driver', pending.kind == 'ride'),
        kind: pending.kind,
        callId: pending.callId,
      );
      if (pending.answer && onAnswerRequested != null) {
        incoming.value = info;
        onAnswerRequested!(info);
        return;
      }
      await startIncoming(
        deliveryId: info.deliveryId,
        starterId: '',
        peerLabel: info.peerLabel,
        kind: info.kind,
        fromRealtime: true,
        callId: info.callId,
      );
      return;
    }
    // La notification a disparu (refus, raccroché, 40 s) : pas d'écran d'appel fantôme.
    if (shown != null && !_ringing) await stop(deliveryId: shown.deliveryId);
  }

  /// Non-null ⇒ afficher l'écran d'appel entrant (Décrocher / Refuser).
  static final ValueNotifier<IncomingCallInfo?> incoming = ValueNotifier<IncomingCallInfo?>(null);

  /// Thread (ride/delivery id) dont l'autre partie a refusé / raccroché via socket.
  /// L'écran d'appel sortant écoute ça pour passer en « Appel terminé ».
  static final ValueNotifier<String?> peerEndedThreadId = ValueNotifier<String?>(null);
  /// `declined` | `hangup` — dernier motif reçu (socket).
  static String? lastEndReason;

  static void notifyPeerEnded(String threadId, {String? reason}) {
    if (reason != null) lastEndReason = reason;
    if (threadId.isEmpty) return;
    // Toujours notifier (ValueNotifier ignore si la valeur est identique).
    if (peerEndedThreadId.value == threadId) {
      peerEndedThreadId.value = null;
    }
    peerEndedThreadId.value = threadId;
  }

  /// Hook global socket `ride:call` / `delivery:call` — ouvre l’overlay sur `start`
  /// (même après un refus / raccroché) et coupe la sonnerie dès `end`.
  static void handleRealtimeCallEvent(Map<String, dynamic> payload) {
    final action = payload['action']?.toString() ?? 'start';
    final id = payload['rideId']?.toString() ??
        payload['deliveryId']?.toString() ??
        '';
    if (id.isEmpty) return;
    if (action == 'start') {
      allowNewIncoming(id);
      final starterId = payload['starterId']?.toString() ?? '';
      final isRide = payload['rideId'] != null && payload['rideId'].toString().isNotEmpty;
      final starterRole = payload['starterRole']?.toString() ?? '';
      final peerLabel = _peerLabel(starterRole, isRide);
      unawaited(startIncoming(
        deliveryId: id,
        starterId: starterId,
        peerLabel: peerLabel,
        kind: isRide ? 'ride' : 'delivery',
        fromRealtime: true,
        callId: payload['ts']?.toString(),
      ));
      return;
    }
    notifyPeerEnded(id);
    unawaited(forceStop());
  }

  static bool get isRinging => _ringing;
  static String? get activeDeliveryId => incoming.value?.deliveryId;
  static String? get inCallDeliveryId => _inCallDeliveryId;

  static void markInCall(String deliveryId) {
    if (deliveryId.isEmpty) return;
    _inCallDeliveryId = deliveryId;
    _markClosed(deliveryId);
    unawaited(NativeCallRing.setInCall(true));
    _suppressChatRestart.add(deliveryId);
  }

  static void clearInCall(String? deliveryId) {
    if (deliveryId == null || deliveryId.isEmpty || _inCallDeliveryId == deliveryId) {
      _inCallDeliveryId = null;
      unawaited(NativeCallRing.setInCall(false));
    }
  }

  /// Autorise une nouvelle sonnerie (événement LiveKit socket `start`).
  static void allowNewIncoming(String deliveryId) {
    if (deliveryId.isEmpty) return;
    _suppressChatRestart.remove(deliveryId);
  }

  static Future<void> init() async {
    if (_initialized) return;
    const androidInit = AndroidInitializationSettings('@mipmap/ic_launcher');
    const darwinInit = DarwinInitializationSettings();
    await _plugin.initialize(
      settings: const InitializationSettings(android: androidInit, iOS: darwinInit),
      onDidReceiveNotificationResponse: NotificationTapRouter.onLocalNotificationResponse,
      onDidReceiveBackgroundNotificationResponse:
          NotificationTapRouter.onBackgroundNotificationResponse,
    );
    final android =
        _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
    await android?.createNotificationChannel(
      AndroidNotificationChannel(
        _channelId,
        tr(_channelName),
        description: tr('Appels vocaux livraison SENGA'),
        importance: Importance.max,
        playSound: false,
        enableVibration: true,
      ),
    );
    await android?.requestNotificationsPermission();
    _initialized = true;
  }

  /// Contexte audio « sonnerie ». Réappliqué à chaque appel : après un raccroché il est
  /// passé en « ambient » (iOS : muet avec le bouton silence) pour libérer le micro.
  static Future<void> _applyRingContext() async {
    try {
      // Focus transitoire : LiveKit doit pouvoir reprendre le micro après stop.
      await _player.setAudioContext(
        AudioContext(
          android: const AudioContextAndroid(
            isSpeakerphoneOn: true,
            stayAwake: false,
            contentType: AndroidContentType.sonification,
            usageType: AndroidUsageType.notificationRingtone,
            audioFocus: AndroidAudioFocus.gainTransientMayDuck,
          ),
          iOS: AudioContextIOS(
            category: AVAudioSessionCategory.playback,
            options: const {
              AVAudioSessionOptions.duckOthers,
              AVAudioSessionOptions.mixWithOthers,
            },
          ),
        ),
      );
    } catch (_) {
      /* ignore */
    }
  }

  /// Démarre sonnerie + overlay (ignore si on est l'appelant).
  /// [fromRealtime] true = événement socket `delivery:call` (peut relancer après raccroché).
  static Future<void> startIncoming({
    required String deliveryId,
    required String starterId,
    String? myUserId,
    String peerLabel = 'Contact',
    String kind = 'delivery',
    bool fromRealtime = false,
    String? callId,
  }) async {
    if (starterId.isNotEmpty) {
      final me = myUserId ?? await currentUserId?.call();
      if (me != null && me.isNotEmpty && starterId == me) return;
    }
    if (deliveryId.isEmpty) return;

    if (callId != null && callId.isNotEmpty) {
      if (_doneCallIds.contains(callId)) return;
      // Socket + push du même appel : déjà en train de sonner.
      if (_ringing && incoming.value?.callId == callId) return;
      _closedAt.remove(deliveryId);
    } else {
      // Sans numéro d'appel (message chat, poll) : c'est l'écho d'un appel déjà traité ici.
      final closed = _closedAt[deliveryId];
      if (closed != null && DateTime.now().difference(closed) < _callWindow) return;
      callId = incoming.value?.deliveryId == deliveryId ? incoming.value?.callId : null;
    }

    if (!fromRealtime && _suppressChatRestart.contains(deliveryId)) {
      return;
    }
    if (fromRealtime) {
      allowNewIncoming(deliveryId);
      // Nouvel `action: start` = l'appel précédent est terminé (évite blocage
      // si clearInCall n'a pas tourné après un échec « livraison introuvable »).
      if (_inCallDeliveryId == deliveryId) {
        _inCallDeliveryId = null;
      }
    }

    // Déjà en communication connectée sur ce fil : ne pas re-sonner.
    if (_inCallDeliveryId == deliveryId) return;

    try {
      await init();
    } catch (_) {
      /* notifications indisponibles : l'écran d'appel et la sonnerie restent utiles */
    }

    // Forcer une notification ValueNotifier même si un overlay fantôme restait.
    if (incoming.value?.deliveryId == deliveryId) {
      incoming.value = null;
    }
    incoming.value = IncomingCallInfo(
      deliveryId: deliveryId,
      peerLabel: peerLabel,
      starterId: starterId,
      kind: kind,
      callId: callId,
    );

    if (!_onScreen) {
      // Hors écran, la sonnerie appartient au téléphone : Android la répète dans la
      // notification, iOS la reçoit par push. [onAppResumed] reprend à l'ouverture.
      final handled = await NativeCallRing.start(
        threadId: deliveryId,
        kind: kind,
        callId: callId ?? '',
        title: tr('Appel vocal SENGA'),
        body: trf('{peerLabel} vous appelle — touchez Décrocher.', {'peerLabel': peerLabel}),
      );
      if (handled) {
        _armSafety();
        return;
      }
    } else {
      await NativeCallRing.stop();
    }
    await HapticFeedback.heavyImpact();

    try {
      await _plugin.show(
        id: 77001,
        title: tr('Appel vocal SENGA'),
        body: trf('{peerLabel} vous appelle — touchez Décrocher.', {'peerLabel': peerLabel}),
        notificationDetails: NotificationDetails(
          android: AndroidNotificationDetails(
            _channelId,
            tr(_channelName),
            importance: Importance.max,
            priority: Priority.max,
            category: AndroidNotificationCategory.call,
            fullScreenIntent: true,
            playSound: false,
            enableVibration: true,
            ongoing: true,
          ),
          iOS: DarwinNotificationDetails(
            presentAlert: true,
            presentBadge: false,
            // Son géré uniquement par AudioPlayer (boucle) — évite mélange APNs + asset.
            presentSound: false,
            interruptionLevel: InterruptionLevel.timeSensitive,
          ),
        ),
        payload: 'call:$deliveryId',
      );
    } catch (e) {
      if (kDebugMode) debugPrint('CallRing notif: $e');
    }

    if (_ringing) {
      _armSafety();
      return;
    }
    _ringing = true;
    _armSafety();
    await _applyRingContext();
    try {
      await _player.stop();
      await _player.setReleaseMode(ReleaseMode.loop);
      await _player.setVolume(1.0);
      await _player.play(AssetSource(_assetSound), volume: 1.0);
    } catch (e) {
      _ringing = false;
      if (kDebugMode) debugPrint('CallRing audio: $e');
    }
  }

  static Future<void> stop({String? deliveryId}) async {
    final active = incoming.value?.deliveryId;
    if (deliveryId != null && active != null && deliveryId != active) {
      // Même si l’overlay a déjà été fermé, couper l’audio si on est encore
      // en sonnerie « fantôme » pour cette livraison.
      if (_ringing && _suppressChatRestart.contains(deliveryId)) {
        await _haltAudioAndNotif();
      }
      if (deliveryId.isNotEmpty) _suppressChatRestart.add(deliveryId);
      _markClosed(deliveryId);
      clearInCall(deliveryId);
      return;
    }
    final endedId = deliveryId ?? active;
    if (endedId != null && endedId.isNotEmpty) {
      _markClosed(endedId);
      _suppressChatRestart.add(endedId);
    }
    clearInCall(endedId);
    _safetyTimer?.cancel();
    _safetyTimer = null;
    _ringing = false;
    incoming.value = null;
    await _haltAudioAndNotif();
  }

  /// Force l’arrêt audio (raccroché) même sans match d’overlay.
  static Future<void> forceStop() async {
    final endedId = incoming.value?.deliveryId ?? _inCallDeliveryId;
    if (endedId != null && endedId.isNotEmpty) {
      _markClosed(endedId);
      _suppressChatRestart.add(endedId);
    }
    if (_inCallDeliveryId != null) unawaited(NativeCallRing.setInCall(false));
    _inCallDeliveryId = null;
    _safetyTimer?.cancel();
    _safetyTimer = null;
    _ringing = false;
    incoming.value = null;
    await _haltAudioAndNotif();
  }

  static Future<void> _haltAudioAndNotif() async {
    unawaited(NativeCallRing.stop());
    try {
      await _player.stop();
      await _player.setReleaseMode(ReleaseMode.stop);
      // Abandonner le focus audio pour que WebRTC / LiveKit prenne le micro.
      try {
        await _player.setAudioContext(
          AudioContext(
            android: const AudioContextAndroid(
              audioFocus: AndroidAudioFocus.none,
            ),
            iOS: AudioContextIOS(
              category: AVAudioSessionCategory.ambient,
              options: const {AVAudioSessionOptions.mixWithOthers},
            ),
          ),
        );
      } catch (_) {
        /* ignore */
      }
      // Ne pas `release()` : ça casse souvent le son chat (autre AudioPlayer)
      // juste après un appel / une sonnerie.
    } catch (_) {
      /* ignore */
    }
    try {
      await _plugin.cancel(id: 77001);
    } catch (_) {
      /* ignore */
    }
  }

  static void _armSafety() {
    _safetyTimer?.cancel();
    _safetyTimer = Timer(_maxRing, () => unawaited(stop()));
  }
}
