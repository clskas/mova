import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mova/core/api/api_client.dart';
import 'package:mova/core/error/result.dart';
import 'package:mova/core/offline/sync_queue.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Weak signal: the phone says it has a network, but the server is never reached.
void main() {
  late Directory dir;

  setUp(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    SharedPreferences.setMockInitialValues({'auth_token': 't'});
    dir = await Directory.systemTemp.createTemp('senga_queue');
    Hive.init(dir.path);
    await Hive.openBox<String>('mova_sync_queue');
    await SyncQueue.initForTest();
  });

  tearDown(() async {
    await Hive.deleteFromDisk();
    await dir.delete(recursive: true);
  });

  ApiClient client(Future<http.Response> Function(http.Request) handler) =>
      ApiClient(client: MockClient(handler), syncQueue: SyncQueue.instance);

  test('a tap that does not get through is kept, and shown on the ride', () async {
    final api = client((_) async => throw const SocketException('weak'));
    final result = await api.updateRideStatus('r1', 'ARRIVING');

    expect((result as Success<Map<String, dynamic>>).data['offline'], isTrue);
    expect(api.hasPendingRideSteps('r1'), isTrue);
    expect(api.hasPendingRideSteps('other'), isFalse);
    expect(SyncQueue.instance.getAll().single.body['occurredAt'], isNotNull);
    // The rest of the ride (address, passenger…) is untouched.
    expect(
      api.withPendingRideSteps('r1', {'id': 'r1', 'status': 'DRIVER_ASSIGNED', 'pickupAddress': 'Gombe'}),
      {'id': 'r1', 'status': 'ARRIVING', 'pickupAddress': 'Gombe'},
    );
  });

  test('a refusal of the server is shown, never kept', () async {
    final api = client((_) async => http.Response(jsonEncode({'message': 'non'}), 409));
    expect(await api.updateRideStatus('r1', 'ARRIVING'), isA<Failure<Map<String, dynamic>>>());
    expect(SyncQueue.instance.pendingCount, 0);
  });

  test('the next step waits behind the one already kept', () async {
    var calls = 0;
    var up = false;
    final api = client((_) async {
      calls++;
      if (!up) throw const SocketException('weak');
      return http.Response('{}', 200);
    });
    await api.updateRideStatus('r1', 'ARRIVING');
    up = true;
    await api.updateRideStatus('r1', 'IN_PROGRESS');
    expect(calls, 1);

    final sent = <String>[];
    await SyncQueue.instance.flush((_, __, body) async {
      sent.add(body['status'] as String);
      return const Success({});
    });
    expect(sent, ['ARRIVING', 'IN_PROGRESS']);
    expect(api.hasPendingRideSteps('r1'), isFalse);
  });

  test('steps survive a long outage and are not sent out of order', () async {
    final q = SyncQueue.instance;
    await q.enqueue(method: 'PATCH', path: '/rides/r1/status', body: {'status': 'ARRIVING'});
    await q.enqueue(method: 'PATCH', path: '/rides/r1/status', body: {'status': 'IN_PROGRESS'});
    for (var i = 0; i < 40; i++) {
      await q.flush((_, __, ___) async => const Failure(NetworkFailure()));
    }
    expect(q.pendingCount, 2);

    final tried = <String>[];
    await q.flush((_, __, body) async {
      tried.add(body['status'] as String);
      return const Failure(ServerFailure());
    });
    expect(tried, ['ARRIVING']);
  });

  test('taps in the same clock tick are all kept, in order', () async {
    final q = SyncQueue.instance;
    await Future.wait([
      for (var i = 0; i < 200; i++)
        q.enqueue(method: 'PATCH', path: '/rides/r1/status', body: {'status': 'S$i'}),
    ]);
    expect(q.pendingRideSteps('r1').map((b) => b['status']), [for (var i = 0; i < 200; i++) 'S$i']);
  });

  test('two sendings at the same time do not send a step twice', () async {
    final q = SyncQueue.instance;
    await q.enqueue(method: 'PATCH', path: '/rides/r1/status', body: {'status': 'ARRIVING'});
    var calls = 0;
    Future<Result<Map<String, dynamic>>> send(String _, String __, Map<String, dynamic> ___) async {
      calls++;
      await Future<void>.delayed(const Duration(milliseconds: 20));
      return const Success({});
    }

    final results = await Future.wait([q.flush(send), q.flush(send)]);
    expect(calls, 1);
    expect(results.where((r) => r.skipped), hasLength(1));
  });

  test('the other missions keep their steps too', () async {
    final api = client((_) async => throw const SocketException('weak'));
    for (final path in [
      '/errands/m/driver-status',
      '/moving/m/driver-status',
      '/rides/scheduled/m/driver-status',
      '/rental/inquiries/m/driver-status',
    ]) {
      final result = await api.missionStep(path, {'status': 'IN_PROGRESS'});
      expect((result as Success<Map<String, dynamic>>).data, containsPair('offline', true));
      // The local id of the queue must not replace the id of the mission.
      expect(result.data.containsKey('id'), isFalse, reason: path);
      expect(api.withPendingSteps(path, {'id': 'm', 'status': 'ASSIGNED'}), {'id': 'm', 'status': 'IN_PROGRESS'});
    }
    await api.updateDeliveryStatus('d', 'IN_TRANSIT');
    expect(api.pendingSteps('/deliveries/d/status'), hasLength(1));
  });

  test('a refused PIN is sent once only', () async {
    final q = SyncQueue.instance;
    await q.enqueue(method: 'PATCH', path: '/deliveries/d/status', body: {'status': 'DELIVERED', 'deliveryPin': '0000'});
    var calls = 0;
    for (var i = 0; i < 3; i++) {
      await q.flush((_, __, ___) async {
        calls++;
        return const Failure(ValidationFailure('PIN'));
      });
    }
    expect(calls, 1);
    expect(q.pendingCount, 0);
  });

  test('a ride cancelled or finished on the server stays so', () {
    for (final status in ['CANCELLED', 'COMPLETED']) {
      expect(SyncQueue.applyRideSteps({'status': status}, [{'status': 'IN_PROGRESS'}])['status'], status);
    }
  });

  test('round trip: the first « Terminer » starts the return, a cancel is never kept', () {
    expect(
      SyncQueue.applyRideSteps(
        {'status': 'IN_PROGRESS', 'roundTripLeg': 'OUTBOUND'},
        [
          {'status': 'COMPLETED', 'leg': 'OUTBOUND'},
        ],
      ),
      containsPair('status', 'IN_PROGRESS'),
    );
    expect(
      SyncQueue.applyRideSteps({'status': 'IN_PROGRESS'}, [
        {'status': 'COMPLETED', 'leg': 'OUTBOUND'},
        {'status': 'COMPLETED', 'leg': 'RETURN'},
      ])['status'],
      'COMPLETED',
    );
    expect(SyncQueue.isRideStep('/rides/r1/status', {'status': 'CANCELLED'}), isFalse);
  });
}
