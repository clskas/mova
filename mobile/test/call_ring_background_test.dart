import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mova/features/chat/call_ring_service.dart';
import 'package:mova/features/chat/native_call_ring.dart';

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  final calls = <MethodCall>[];
  Map<String, Object?>? pending;

  setUp(() {
    calls.clear();
    pending = null;
    binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeCallRing.channel, (call) async {
      calls.add(call);
      return switch (call.method) {
        'consumePending' => pending,
        'start' => true,
        _ => null,
      };
    });
  });

  tearDown(() async {
    await CallRingService.forceStop();
    CallRingService.onAnswerRequested = null;
    CallRingService.currentUserId = null;
  });

  Map<String, dynamic> push(String thread, String ts, {String type = 'CALL'}) => {
        'type': type,
        'kind': 'ride',
        'threadId': thread,
        'senderId': 'x',
        'senderRole': 'driver',
        'callTs': ts,
      };

  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 50));

  test('a call push shows the incoming call, the stop push removes it', () async {
    expect(CallRingService.handlePushData(push('t1', '1')), isTrue);
    await settle();
    expect(CallRingService.incoming.value?.deliveryId, 't1');
    expect(CallRingService.incoming.value?.kind, 'ride');
    expect(CallRingService.handlePushData(push('t1', '2', type: 'CALL_STOP')), isTrue);
    await settle();
    expect(CallRingService.incoming.value, isNull);
  });

  test('the caller never rings for its own call', () async {
    CallRingService.currentUserId = () async => 'x';
    CallRingService.handlePushData(push('t0', '5'));
    await settle();
    expect(CallRingService.incoming.value, isNull);
  });

  test('other pushes are left to the usual handlers', () {
    expect(CallRingService.handlePushData({'type': 'CHAT_MESSAGE', 'threadId': 't'}), isFalse);
  });

  test('an answered call does not ring again from a late push or chat line', () async {
    CallRingService.handlePushData(push('t2', '10'));
    await settle();
    CallRingService.markInCall('t2');
    await CallRingService.stop(deliveryId: 't2');
    CallRingService.handlePushData(push('t2', '10'));
    await CallRingService.startIncoming(deliveryId: 't2', starterId: 'x', fromRealtime: true);
    await settle();
    expect(CallRingService.incoming.value, isNull);
    // A new call on the same ride rings.
    CallRingService.handlePushData(push('t2', '11'));
    await settle();
    expect(CallRingService.incoming.value?.callId, '11');
  });

  test('back on screen, the call ringing in the notification is shown', () async {
    pending = {'threadId': 't3', 'kind': 'delivery', 'callId': '20', 'answer': false};
    await CallRingService.onAppResumed();
    expect(CallRingService.incoming.value?.deliveryId, 't3');
    expect(CallRingService.incoming.value?.kind, 'delivery');
  });

  test('« Décrocher » in the notification answers directly', () async {
    IncomingCallInfo? answered;
    CallRingService.onAnswerRequested = (info) => answered = info;
    pending = {'threadId': 't4', 'kind': 'ride', 'callId': '30', 'answer': true};
    await CallRingService.onAppResumed();
    expect(answered?.deliveryId, 't4');
  });

  test('off screen, the phone rings by itself (Android)', () async {
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    CallRingService.handlePushData(push('t5', '40'));
    await settle();
    final start = calls.singleWhere((c) => c.method == 'start');
    expect((start.arguments as Map)['callTs'], '40');
    // The notification is gone (refused or ended): no ghost call screen.
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await CallRingService.onAppResumed();
    expect(CallRingService.incoming.value, isNull);
  });
}
