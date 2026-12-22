import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/api/network_quality.dart';

void main() {
  test('weak after two slow or failed requests, good again after quick ones', () {
    final q = NetworkQuality();
    q.record(const Duration(seconds: 6), ok: true);
    expect(q.isWeak, isFalse);
    q.record(const Duration(seconds: 1), ok: false);
    expect(q.isWeak, isTrue);
    q.record(const Duration(milliseconds: 300), ok: true);
    expect(q.isWeak, isFalse);
  });

  test('ticks are spaced out on a weak network only', () async {
    var now = DateTime(2026);
    final q = NetworkQuality();
    final guard = PollGuard(q, now: () => now);
    Future<int> sentInOneMinute() async {
      var sent = 0;
      for (var s = 0; s < 60; s += 3) {
        now = now.add(const Duration(seconds: 3));
        await guard.run('a', () async => sent++);
      }
      return sent;
    }

    expect(await sentInOneMinute(), 20);
    q
      ..record(Duration.zero, ok: false)
      ..record(Duration.zero, ok: false);
    expect(await sentInOneMinute(), 4);
  });

  test('never two of the same request at once', () async {
    final guard = PollGuard(NetworkQuality());
    final answer = Completer<void>();
    var sent = 0;
    Future<void> slow() {
      sent++;
      return answer.future;
    }

    final first = guard.run('a', slow);
    await guard.run('a', slow);
    expect(sent, 1);
    answer.complete();
    await first;
    await guard.run('a', slow);
    expect(sent, 2);
  });
}
