import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';
import 'package:mova/core/api/api_client.dart';
import 'package:mova/core/error/result.dart';
import 'package:mova/core/offline/sync_queue.dart';
import 'package:mova/features/driver/pending_steps_card.dart';

void main() {
  testWidgets('shown while a step waits, then the mission is reloaded', (tester) async {
    const path = '/moving/m/driver-status';
    late Directory dir;
    await tester.runAsync(() async {
      dir = await Directory.systemTemp.createTemp('senga_card');
      Hive.init(dir.path);
      await Hive.openBox<String>('mova_sync_queue');
      await SyncQueue.initForTest();
      await SyncQueue.instance.enqueue(method: 'PATCH', path: path, body: {'status': 'COMPLETED'});
    });
    var reloads = 0;
    await tester.pumpWidget(ProviderScope(
      overrides: [apiClientProvider.overrideWithValue(ApiClient(syncQueue: SyncQueue.instance))],
      child: MaterialApp(home: Scaffold(body: PendingStepsCard(path: path, onSent: () => reloads++))),
    ));
    expect(find.byKey(const Key('pendingMissionSteps')), findsOneWidget);

    await tester.runAsync(() => SyncQueue.instance.flush((_, __, ___) async => const Success({})));
    await tester.pump();
    expect(find.byKey(const Key('pendingMissionSteps')), findsNothing);
    expect(reloads, 1);

    await tester.runAsync(() async {
      await Hive.deleteFromDisk();
      await dir.delete(recursive: true);
    });
  });
}
