import '../../core/config/dual_currency.dart';
import '../passenger/passenger_voice_announcer.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/api/api_client.dart';
import '../../core/api/network_quality.dart';
import '../../core/config/test_runtime_config.dart';
import '../../core/error/result.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import 'tracking_screen.dart';
import '../passenger/passenger_alert_service.dart';
import '../../core/i18n/i18n.dart';
import '../../core/voice/voice_command_button.dart';

class MatchingScreen extends ConsumerStatefulWidget {
  const MatchingScreen({
    super.key,
    required this.rideId,
    required this.pickupAddress,
    required this.dropoffAddress,
    required this.estimatedFareCdf,
    this.proposedPrice = false,
  });

  final String rideId;
  final String pickupAddress;
  final String dropoffAddress;
  final int estimatedFareCdf;
  /// The passenger proposed this price: they can raise it while searching.
  final bool proposedPrice;

  @override
  ConsumerState<MatchingScreen> createState() => _MatchingScreenState();
}

class _MatchingScreenState extends ConsumerState<MatchingScreen>
    with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  late final AnimationController _pulseController;
  bool _searching = true;
  bool _cancelling = false;
  String? _error;
  int _attempt = 0;
  int _driversFound = 0;
  double? _radiusKm;
  DateTime? _lastSearchAt;
  Timer? _pollTimer;
  late final PollGuard _polls = PollGuard(ref.read(apiClientProvider).networkQuality);
  Timer? _rescanTimer;
  String? _cancelFeeLabel;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _pulseController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1500),
    )..repeat();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _search();
      _loadCancelInfo();
    });
  }

  Future<void> _loadCancelInfo() async {
    final api = ref.read(apiClientProvider);
    final result = await api.getRide(widget.rideId);
    if (!mounted) return;
    if (result case Success(:final data)) {
      setState(() {
        _cancelFeeLabel = data['cancellationFeeFormatted']?.toString();
      });
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && mounted && _searching) {
      unawaited(_pollRide());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _pollTimer?.cancel();
    _rescanTimer?.cancel();
    _pulseController.dispose();
    super.dispose();
  }

  Future<void> _search() async {
    setState(() {
      _searching = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    await api.checkHealth();
    final result = await api.searchDrivers(widget.rideId);
    if (!mounted) return;

    switch (result) {
      case Success(:final data):
        final found = (data['driversFound'] as num?)?.toInt() ?? 0;
        setState(() {
          _attempt = (data['attempt'] as num?)?.toInt() ?? 0;
          _driversFound = found;
          _radiusKm = (data['radiusKm'] as num?)?.toDouble();
          _lastSearchAt = DateTime.now();
        });
        if (api.isMockMode) {
          if (movaSkipMatchingAutoTracking) return;
          await Future<void>.delayed(const Duration(seconds: 1));
          if (mounted) _goToTracking();
          return;
        }
        _startPollingForDriver();
        _scheduleRescan();
      case Failure(:final error):
        setState(() {
          _searching = false;
          _error = error.message;
        });
    }
  }

  void _startPollingForDriver() {
    _pollTimer?.cancel();
    _pollTimer = Timer.periodic(const Duration(seconds: 3), (_) => _polls.run('ride', _pollRide, weakEvery: const Duration(seconds: 8)));
    _pollRide();
  }

  void _scheduleRescan() {
    _rescanTimer?.cancel();
    _rescanTimer = Timer.periodic(const Duration(seconds: 30), (_) => _maybeRescan());
  }

  Future<void> _maybeRescan() async {
    if (!_searching || _lastSearchAt == null) return;
    final elapsed = DateTime.now().difference(_lastSearchAt!);
    if (elapsed.inSeconds < 30) return;
    final api = ref.read(apiClientProvider);
    final rideResult = await api.getRide(widget.rideId);
    if (!mounted) return;
    if (rideResult case Success(:final data)) {
      final status = data['status']?.toString() ?? '';
      if (status == 'MATCHING' || status == 'SEARCHING' || status == 'REQUESTED') {
        if (!api.rideHasDriver(data)) {
          await _search();
        }
      }
    }
  }

  Future<void> _pollRide() async {
    final api = ref.read(apiClientProvider);
    final result = await api.getRide(widget.rideId);
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        if (api.rideHasDriver(data)) {
          _pollTimer?.cancel();
          setState(() => _searching = false);
          _goToTracking();
        } else if ((data['status']?.toString() ?? '') == 'CANCELLED') {
          _pollTimer?.cancel();
          setState(() {
            _searching = false;
            _error = tr('Course annulée.');
          });
        }
      case Failure():
        break;
    }
  }

  void _goToTracking() {
    PassengerAlertService.notify(
      title: tr('Chauffeur trouvé'),
      body: tr('Votre chauffeur est en route vers vous.'),
    );
    PassengerVoiceAnnouncer.announce('Votre chauffeur est en route vers vous.');
    Navigator.pushReplacement(
      context,
      MaterialPageRoute(
        builder: (_) => TrackingScreen(
          rideId: widget.rideId,
          estimatedFareCdf: widget.estimatedFareCdf,
        ),
      ),
    );
  }

  Future<void> _onSearchVoice(String text) async {
    if (parsePassengerVoiceIntent(text) == PassengerVoiceIntent.cancel) {
      if (await confirmVoiceAction(context, tr('Annuler la recherche ?'), tr('Oui, annuler'))) await _cancel();
      return;
    }
    if (!mounted) return;
    voiceNotUnderstood(context, text, tr('annuler'));
  }

  int? _fare;
  bool _raising = false;

  /// Raise the proposed price by 500 FC (bounded by the server).
  Future<void> _raisePrice() async {
    setState(() => _raising = true);
    final next = (_fare ?? widget.estimatedFareCdf) + 500;
    final r = await ref.read(apiClientProvider).post('/rides/${widget.rideId}/proposed-fare', {'proposedFareCdf': next});
    if (!mounted) return;
    setState(() => _raising = false);
    switch (r) {
      case Success(:final data):
        final p = (data['proposedFareCdf'] as num?)?.toInt();
        if (p != null) setState(() => _fare = p);
      case Failure(:final error):
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  Future<void> _cancel() async {
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(tr('Annuler la course ?')),
        content: Text(
          _cancelFeeLabel != null && _cancelFeeLabel!.isNotEmpty
              ? trf('Annulation gratuite avant l\'arrivée du chauffeur. Des frais de {fee} peuvent s\'appliquer après acceptation.',
                  {'fee': _cancelFeeLabel})
              : tr('Annulation gratuite avant l\'arrivée du chauffeur. Des frais peuvent s\'appliquer après acceptation.'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('Non'))),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(tr('Oui, annuler')),
          ),
        ],
      ),
    );
    if (confirm != true || !mounted) return;

    setState(() => _cancelling = true);
    _pollTimer?.cancel();
    final api = ref.read(apiClientProvider);
    await api.cancelRide(widget.rideId, reason: 'Annulé par le passager');
    if (!mounted) return;
    setState(() => _cancelling = false);
    Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop || _cancelling) return;
        await _cancel();
      },
      child: MovaScreen(
      title: tr('Recherche'),
      scrollable: false,
      actions: [
        VoiceCommandButton(onText: _onSearchVoice, hint: tr('Dites « annuler » pour arrêter la recherche')),
      ],
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: MovaFlexScroll(
              padding: const EdgeInsets.symmetric(horizontal: 0),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const SizedBox(height: 16),
                  Center(
                    child: AnimatedBuilder(
                      animation: _pulseController,
                      builder: (context, child) {
                        final scale = 1.0 + (_pulseController.value * 0.15);
                        return Transform.scale(scale: scale, child: child);
                      },
                      child: Container(
                        width: 100,
                        height: 100,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: MovaColors.violet.withValues(alpha: 0.12),
                          border: Border.all(color: MovaColors.violet, width: 2),
                        ),
                        child: const Icon(Icons.search, size: 48, color: MovaColors.violet),
                      ),
                    ),
                  ),
                  const SizedBox(height: 24),
                  Text(
                    _searching ? tr('Recherche d\'un chauffeur…') : tr('Chauffeur trouvé !'),
                    textAlign: TextAlign.center,
                    style: const TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    '${widget.pickupAddress} → ${widget.dropoffAddress}',
                    textAlign: TextAlign.center,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(color: MovaColors.textSecondary),
                  ),
                  if (_attempt > 0) ...[
                    const SizedBox(height: 8),
                    Text(
                      trf('Tentative {_attempt}', {'_attempt': _attempt}),
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 13, color: MovaColors.textSecondary),
                    ),
                  ],
                  if (_radiusKm != null) ...[
                    const SizedBox(height: 4),
                    Text(
                      trf('Rayon de recherche : {v1} km', {'v1': _radiusKm!.toStringAsFixed(0)}),
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 13, color: MovaColors.textSecondary),
                    ),
                  ],
                  if (_driversFound > 0) ...[
                    const SizedBox(height: 12),
                    MovaCard(
                      child: Row(
                        children: [
                          const Icon(Icons.check_circle_outline, color: MovaColors.green),
                          const SizedBox(width: 10),
                          Expanded(
                            child: Text(
                              _driversFound == 1
                                  ? tr('1 chauffeur disponible — en attente d\'acceptation…')
                                  : trf('{_driversFound} chauffeurs disponibles — en attente d\'acceptation…', {'_driversFound': _driversFound}),
                              style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ] else if (_searching && _attempt > 1) ...[
                    const SizedBox(height: 12),
                    Text(
                      tr('Élargissement du rayon de recherche…'),
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 13, color: MovaColors.orange),
                    ),
                  ],
                  const SizedBox(height: 16),
                  MovaCard(
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        const Icon(Icons.lock_outline, color: MovaColors.green),
                        const SizedBox(width: 8),
                        Flexible(
                          child: Text(
                            widget.proposedPrice
                                ? trf('Votre prix : {v1}', {'v1': DualCurrency.label(_fare ?? widget.estimatedFareCdf)})
                                : trf('Tarif estimé : {v1}', {'v1': DualCurrency.label(widget.estimatedFareCdf)}),
                            textAlign: TextAlign.center,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 16),
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 16),
                  if (_searching)
                    const LinearProgressIndicator(color: MovaColors.violet)
                  else
                    const Center(
                      child: Icon(Icons.check_circle, color: MovaColors.green, size: 32),
                    ),
                  if (_error != null) ...[
                    const SizedBox(height: 16),
                    MovaErrorBanner(message: _error!, onRetry: _search),
                  ],
                  const SizedBox(height: 16),
                ],
              ),
            ),
          ),
          MovaStickyActions(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const SizedBox(height: 8),
                if (widget.proposedPrice && _searching) ...[
                  MovaButton(
                    key: const Key('raisePrice'),
                    label: tr('Augmenter mon prix (+500 FC)'),
                    icon: Icons.trending_up,
                    isLoading: _raising,
                    onPressed: _raising ? null : _raisePrice,
                  ),
                  const SizedBox(height: 8),
                ],
                MovaButton(
                  label: tr('Annuler la recherche'),
                  isSecondary: true,
                  isLoading: _cancelling,
                  icon: Icons.close,
                  onPressed: _searching && !_cancelling ? _cancel : null,
                ),
                const SizedBox(height: 6),
                Text(
                  tr('Annulation gratuite avant acceptation du chauffeur.'),
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 11, color: MovaColors.textSecondary),
                ),
              ],
            ),
          ),
        ],
      ),
    ),
    );
  }
}
