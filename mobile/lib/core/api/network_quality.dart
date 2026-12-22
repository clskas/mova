import 'dart:async';

/// How the network answers right now, from the last requests of the app. On a weak network the
/// screens ask the server less often: repeated requests only fill a line that is already slow
/// and delay what matters (accept, « Terminer », payment).
class NetworkQuality {
  static const slow = Duration(seconds: 4);
  static const _weakAt = 2;
  static const _max = 4;

  int _strikes = 0;

  /// Two slow or failed requests are needed, so one hiccup changes nothing.
  bool get isWeak => _strikes >= _weakAt;

  void record(Duration took, {required bool ok}) {
    if (!ok || took >= slow) {
      if (_strikes < _max) _strikes++;
    } else if (_strikes > 0) {
      _strikes--;
    }
  }
}

/// Repeated requests of one screen: never two of the same kind at once, and spaced out on a
/// weak network. The timers keep their pace; this decides which ticks really go out.
class PollGuard {
  PollGuard(this._quality, {DateTime Function()? now}) : _now = now ?? DateTime.now;

  final NetworkQuality _quality;
  final DateTime Function() _now;
  final Map<String, DateTime> _last = {};
  final Set<String> _busy = {};

  /// After this, a stuck request no longer holds the next one back.
  static const giveUp = Duration(seconds: 20);

  /// [every] is the spacing on a good network (none: each tick), [weakEvery] on a weak one.
  Future<void> run(
    String key,
    Future<void> Function() request, {
    Duration? every,
    Duration weakEvery = const Duration(seconds: 15),
  }) async {
    if (_busy.contains(key)) return;
    final gap = _quality.isWeak ? weakEvery : every;
    final last = _last[key];
    final now = _now();
    // Half a second of margin: timers are never exact.
    if (gap != null && last != null && now.difference(last) < gap - const Duration(milliseconds: 500)) {
      return;
    }
    _last[key] = now;
    _busy.add(key);
    try {
      await request().timeout(giveUp, onTimeout: () {});
    } finally {
      _busy.remove(key);
    }
  }
}
