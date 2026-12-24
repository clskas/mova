import 'dart:io';

import 'package:flutter/services.dart';

/// Appel qui sonne dans la notification du téléphone (app hors écran ou fermée).
class PendingNativeCall {
  const PendingNativeCall({
    required this.threadId,
    required this.kind,
    this.callId,
    this.answer = false,
  });

  final String threadId;
  final String kind;
  final String? callId;

  /// L'utilisateur a touché « Décrocher » dans la notification.
  final bool answer;
}

/// Pont vers `CallRing.kt` / `CallRingIOS`.
class NativeCallRing {
  NativeCallRing._();

  static const channel = MethodChannel('senga/call_ring');

  /// « Refuser » touché dans la notification Android.
  static void onDeclined(void Function(String threadId, String kind) handler) {
    channel.setMethodCallHandler((call) async {
      final args = call.arguments;
      if (call.method != 'declined' || args is! Map) return;
      handler(args['threadId']?.toString() ?? '', args['kind']?.toString() ?? 'ride');
    });
  }

  static Future<PendingNativeCall?> consumePending() async {
    try {
      final raw = await channel.invokeMethod<dynamic>('consumePending');
      if (raw is! Map) return null;
      final threadId = raw['threadId']?.toString() ?? '';
      if (threadId.isEmpty) return null;
      final callId = raw['callId']?.toString() ?? '';
      return PendingNativeCall(
        threadId: threadId,
        kind: raw['kind']?.toString() ?? 'ride',
        callId: callId.isEmpty ? null : callId,
        answer: raw['answer'] == true,
      );
    } catch (_) {
      return null; // canal absent (tests / bureau)
    }
  }

  /// Vrai si le téléphone se charge de sonner. iOS : le push d'Apple l'a déjà fait.
  static Future<bool> start({
    required String threadId,
    required String kind,
    required String callId,
    required String title,
    required String body,
  }) async {
    if (Platform.isIOS) return true;
    try {
      return await channel.invokeMethod<bool>('start', <String, String>{
            'threadId': threadId,
            'kind': kind,
            'callTs': callId,
            'title': title,
            'body': body,
          }) ??
          false;
    } catch (_) {
      return false;
    }
  }

  static Future<void> stop() => _send('stop');

  static Future<void> setInCall(bool value) => _send('setInCall', value);

  static Future<void> _send(String method, [Object? args]) async {
    try {
      await channel.invokeMethod<void>(method, args);
    } catch (_) {
      /* canal absent (tests / bureau) */
    }
  }
}
