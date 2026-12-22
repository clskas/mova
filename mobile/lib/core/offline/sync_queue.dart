import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:hive_flutter/hive_flutter.dart';

import '../error/result.dart';
import '../../core/i18n/i18n.dart';

final syncQueueProvider = Provider<SyncQueue>((ref) => SyncQueue.instance);

typedef SyncDispatcher = Future<Result<Map<String, dynamic>>> Function(
  String method,
  String path,
  Map<String, dynamic> body,
);

/// Action HTTP mise en attente pendant le mode hors ligne.
class PendingAction {
  PendingAction({
    required this.id,
    required this.method,
    required this.path,
    required this.body,
    required this.createdAt,
    this.retries = 0,
  });

  final String id;
  final String method;
  final String path;
  final Map<String, dynamic> body;
  final DateTime createdAt;
  int retries;

  Map<String, dynamic> toJson() => {
        'id': id,
        'method': method,
        'path': path,
        'body': body,
        'createdAt': createdAt.toIso8601String(),
        'retries': retries,
      };

  factory PendingAction.fromJson(Map<String, dynamic> json) => PendingAction(
        id: json['id'] as String,
        method: json['method'] as String,
        path: json['path'] as String,
        body: Map<String, dynamic>.from(json['body'] as Map),
        createdAt: DateTime.parse(json['createdAt'] as String),
        retries: json['retries'] as int? ?? 0,
      );
}

class FlushResult {
  const FlushResult({this.synced = 0, this.failed = 0, this.skipped = false});

  final int synced;
  final int failed;
  final bool skipped;
}

/// File de synchronisation persistante (Hive) pour les écritures hors ligne.
class SyncQueue {
  SyncQueue._();

  static const _boxName = 'mova_sync_queue';
  static SyncQueue? _instance;

  static SyncQueue get instance {
    if (_instance == null) {
      throw StateError(tr('SyncQueue.init() must be called before use'));
    }
    return _instance!;
  }

  late Box<String> _box;
  DateTime? _lastAt;
  final _countController = StreamController<int>.broadcast();

  Stream<int> get pendingCountStream => _countController.stream;

  static Future<void> init() async {
    await Hive.initFlutter();
    if (!Hive.isBoxOpen(_boxName)) {
      await Hive.openBox<String>(_boxName);
    }
    _instance = SyncQueue._();
    _instance!._box = Hive.box<String>(_boxName);
    _instance!._emitCount();
  }

  /// Tests: the box is already open (no path_provider plugin there).
  @visibleForTesting
  static Future<void> initForTest() async {
    _instance = SyncQueue._().._box = Hive.box<String>(_boxName);
  }

  int get pendingCount => _box.length;

  List<PendingAction> getAll() {
    return _box.values
        .map((raw) => PendingAction.fromJson(jsonDecode(raw) as Map<String, dynamic>))
        .toList()
      ..sort((a, b) => a.createdAt.compareTo(b.createdAt));
  }

  static final _rideStatusPath = RegExp(r'^/rides/([^/]+)/status$');

  /// Trip steps of the driver (arrived / started / finished): kept even when the phone has a
  /// network but the server cannot be reached (weak signal). A cancel is never kept: it must
  /// not go out later, once the ride has moved on.
  static bool isRideStep(String path, Map<String, dynamic> body) =>
      _rideStatusPath.hasMatch(path) && body['status']?.toString().toUpperCase() != 'CANCELLED';

  static final _missionStepPath = RegExp(
    r'^/(rides/[^/]+/status|deliveries/[^/]+/status|(errands|moving|rides/scheduled|rental/inquiries)/[^/]+/driver-status)$',
  );

  /// Steps of this mission not sent yet, oldest first ([path]: the address they are sent to).
  List<Map<String, dynamic>> pendingSteps(String path) => getAll()
      .where((a) => a.method == 'PATCH' && a.path == path)
      .map((a) => a.body)
      .toList();

  List<Map<String, dynamic>> pendingRideSteps(String rideId) => pendingSteps('/rides/$rideId/status');

  static const _closedStatuses = {'COMPLETED', 'DELIVERED', 'RETURNED', 'PAID', 'CLOSED', 'CANCELLED'};

  /// The ride as the driver left it: the server copy plus the steps still waiting. Without
  /// this, each refresh would bring the old button back.
  static Map<String, dynamic> applyRideSteps(
    Map<String, dynamic> ride,
    List<Map<String, dynamic>> steps,
  ) {
    // Cancelled or finished on the server meanwhile: that is the truth, not our late taps.
    if (_closedStatuses.contains(ride['status']?.toString().toUpperCase())) return ride;
    var out = ride;
    for (final step in steps) {
      final status = step['status']?.toString();
      if (status == null) continue;
      out = status == 'COMPLETED' && step['leg'] == 'OUTBOUND'
          // First « Terminer » of a round trip: the outbound leg is over, not the ride.
          ? {...out, 'status': 'IN_PROGRESS', 'roundTripLeg': 'RETURN', 'roundTripPhase': 'RETURN'}
          : {...out, 'status': status};
    }
    return out;
  }

  Future<String> enqueue({
    required String method,
    required String path,
    required Map<String, dynamic> body,
  }) async {
    // Always later than the previous one: two actions in the same clock tick would share an id
    // (the second erasing the first) or lose their order.
    var at = DateTime.now();
    if (_lastAt != null && !at.isAfter(_lastAt!)) at = _lastAt!.add(const Duration(microseconds: 1));
    _lastAt = at;
    final id = 'pending-${at.microsecondsSinceEpoch}';
    if (isRideStep(path, body)) {
      // Real time of the tap: the server must not bill waiting time for a late sending.
      body = {...body, 'occurredAt': at.toUtc().toIso8601String()};
    }
    final action = PendingAction(
      id: id,
      method: method,
      path: path,
      body: body,
      createdAt: at,
    );
    await _box.put(id, jsonEncode(action.toJson()));
    _emitCount();
    return id;
  }

  static const maxRetries = 15;
  bool _flushing = false;

  /// Vide la file lorsque le réseau et la passerelle sont disponibles.
  Future<FlushResult> flush(SyncDispatcher dispatch) async {
    // The timer and « back online » can both ask: never send the same action twice at once.
    if (_flushing) return const FlushResult(skipped: true);
    _flushing = true;
    try {
      return await _flush(dispatch);
    } finally {
      _flushing = false;
    }
  }

  Future<FlushResult> _flush(SyncDispatcher dispatch) async {
    var synced = 0;
    var failed = 0;
    final actions = getAll();
    final blockedPaths = <String>{};

    for (final action in actions) {
      // Keep the order: « démarrer » must not go before a refused « arrivé ».
      if (blockedPaths.contains(action.path)) continue;
      final result = await dispatch(action.method, action.path, action.body);
      if (result is Success) {
        await _box.delete(action.id);
        synced++;
      } else if (result case Failure(error: NetworkFailure() || OfflineFailure())) {
        // Server not reached: nothing was refused, keep everything for the next try.
        failed++;
        break;
      } else if (result case Failure(error: ValidationFailure()) when _missionStepPath.hasMatch(action.path)) {
        // Wrong PIN: sending it again would only use up the tries. The screen asks for it again.
        blockedPaths.add(action.path);
        await _box.delete(action.id);
        failed++;
      } else {
        blockedPaths.add(action.path);
        action.retries++;
        if (action.retries >= maxRetries) {
          await _box.delete(action.id);
        } else {
          await _box.put(action.id, jsonEncode(action.toJson()));
        }
        failed++;
      }
    }

    _emitCount();
    return FlushResult(synced: synced, failed: failed);
  }

  void _emitCount() {
    if (!_countController.isClosed) {
      _countController.add(_box.length);
    }
  }

  /// GPS / tracking : inutiles hors ligne (positions périmées) et engorgent la file.
  static bool isEphemeralPath(String path) {
    return path == '/drivers/location' ||
        RegExp(r'^/tracking/[^/]+/[^/]+/points$').hasMatch(path);
  }

  /// Supprime les positions GPS déjà empilées (anciennes builds).
  Future<int> pruneEphemeral() async {
    var removed = 0;
    for (final key in _box.keys.toList()) {
      try {
        final raw = _box.get(key);
        if (raw == null) continue;
        final action =
            PendingAction.fromJson(jsonDecode(raw) as Map<String, dynamic>);
        if (isEphemeralPath(action.path)) {
          await _box.delete(key);
          removed++;
        }
      } catch (_) {
        await _box.delete(key);
        removed++;
      }
    }
    if (removed > 0) _emitCount();
    return removed;
  }

  /// Chemins éligibles à la mise en file (créations / profil / statut course).
  static bool shouldQueue(String method, String path) {
    if (isEphemeralPath(path)) return false;
    if (method == 'PATCH' && path == '/users/me') return true;
    if (method == 'PATCH') {
      if (RegExp(r'^/rides/[^/]+/status$').hasMatch(path)) return true;
      if (RegExp(r'^/deliveries/[^/]+/status$').hasMatch(path)) return true;
      // Moving and scheduled missions: start / finish replayed when the network is back.
      if (RegExp(r'^/moving/[^/]+/driver-status$').hasMatch(path)) return true;
      if (RegExp(r'^/rides/scheduled/[^/]+/driver-status$').hasMatch(path)) return true;
      return false;
    }
    if (method == 'POST') {
      if (RegExp(r'^/rides/[^/]+/accept$').hasMatch(path)) return true;
      if (RegExp(r'^/rides/[^/]+/reject$').hasMatch(path)) return true;
      if (RegExp(r'^/deliveries/[^/]+/accept$').hasMatch(path)) return true;
      if (RegExp(r'^/deliveries/[^/]+/reject$').hasMatch(path)) return true;
      // Pool: passenger picked up / dropped off.
      if (RegExp(r'^/rides/[^/]+/share-passengers/[^/]+/(pickup|dropoff)$').hasMatch(path)) return true;
    }
    if (method != 'POST') return false;
    if (path.contains('/auth/')) return false;
    if (path.contains('/payments/')) return false;
    if (path.contains('/wallet/')) return false;
    if (path.contains('/uploads/')) return false;
    if (path.contains('/estimate')) return false;
    if (path.contains('/search')) return false;

    const exactPaths = {
      '/rides',
      '/express',
      '/moving',
      '/errands',
      '/carpool',
      '/deliveries/parcel',
      '/deliveries/food',
      '/deliveries/express',
      '/deliveries/errand',
      '/rides/scheduled',
      '/rental/bookings',
      '/rental/inquiries',
    };
    return exactPaths.contains(path);
  }

  /// Réponse optimiste locale pour une action mise en file.
  static Map<String, dynamic> optimisticResponse(
    String path,
    Map<String, dynamic> body,
    String pendingId,
  ) {
    final localId = 'offline-$pendingId';
    const message = 'Enregistré hors ligne, synchronisation à la reconnexion';
    final meta = {
      'offline': true,
      'pendingSyncId': pendingId,
      'message': message,
    };

    if (_missionStepPath.hasMatch(path)) {
      return {'status': body['status'], 'success': true, ...meta};
    }
    if (path == '/rides' || path.startsWith('/rides/scheduled')) {
      final key = path.contains('scheduled') ? 'scheduledRide' : 'ride';
      return {
        key: {
          'id': localId,
          'status': 'PENDING',
          ...body,
          ...meta,
        },
        'ride': {
          'id': localId,
          'status': 'PENDING',
          ...body,
          ...meta,
        },
        ...meta,
      };
    }
    if (path.contains('/deliveries/') ||
        path == '/express' ||
        path.contains('/express')) {
      return {
        'delivery': {
          'id': localId,
          'status': 'PENDING',
          ...body,
          ...meta,
        },
        ...meta,
      };
    }
    if (path == '/errands' || path.contains('/deliveries/errand')) {
      final order = {'id': localId, 'status': 'PENDING', ...body, ...meta};
      return {'order': order, 'errand': order, ...meta};
    }
    if (path.contains('/wallet/top')) {
      return {
        'status': 'PENDING_SYNC',
        'amountCdf': body['amountCdf'],
        ...meta,
      };
    }
    if (path.contains('/carpool')) {
      final trip = {'id': localId, 'status': 'PENDING', ...body, ...meta};
      return {'trip': trip, 'ride': trip, ...meta};
    }
    if (path == '/moving') {
      return {
        'moving': {'id': localId, 'status': 'PENDING', ...body, ...meta},
        ...meta,
      };
    }
    if (path.contains('/rental/')) {
      return {
        'booking': {'id': localId, 'status': 'PENDING', ...body, ...meta},
        'inquiry': {'id': localId, 'status': 'PENDING', ...body, ...meta},
        ...meta,
      };
    }
    if (path == '/users/me') {
      return {...body, ...meta};
    }
    if (RegExp(r'^/rides/[^/]+/accept$').hasMatch(path)) {
      final rideId = path.split('/')[2];
      return {'ride': {'id': rideId, 'status': 'ACCEPTED', ...meta}, 'success': true, ...meta};
    }
    if (RegExp(r'^/rides/[^/]+/reject$').hasMatch(path) ||
        RegExp(r'^/deliveries/[^/]+/reject$').hasMatch(path)) {
      return {'success': true, ...meta};
    }
    if (RegExp(r'^/deliveries/[^/]+/accept$').hasMatch(path)) {
      final deliveryId = path.split('/')[2];
      return {'delivery': {'id': deliveryId, 'status': 'PICKED_UP', ...meta}, 'success': true, ...meta};
    }
    if (path == '/drivers/location') {
      return {'success': true, ...meta};
    }
    return {'id': localId, ...meta};
  }
}
