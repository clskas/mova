import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/api/api_client.dart';
import 'pending_steps_card.dart';
import '../../core/billing/service_price_display.dart';
import '../../core/error/result.dart';
import '../../core/geo/maps_launcher.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../history/history_detail_dialog.dart';
import '../../core/safety/sos_helper.dart';
import 'widgets/driver_cash_received_dialog.dart';
import '../../core/i18n/i18n.dart';
import '../../core/voice/voice_command_button.dart';

class DriverScheduledMissionScreen extends ConsumerStatefulWidget {
  const DriverScheduledMissionScreen({
    super.key,
    required this.rideId,
    this.initialMission,
  });

  final String rideId;
  final Map<String, dynamic>? initialMission;

  @override
  ConsumerState<DriverScheduledMissionScreen> createState() => _DriverScheduledMissionScreenState();
}

class _DriverScheduledMissionScreenState extends ConsumerState<DriverScheduledMissionScreen> {
  Map<String, dynamic>? _ride;
  bool _loading = true;
  bool _saving = false;
  bool _volunteering = false;
  String? _error;

  String get _stepPath => '/rides/scheduled/${widget.rideId}/driver-status';

  String get _status => _ride?['status']?.toString() ?? widget.initialMission?['status']?.toString() ?? 'CONFIRMED';

  @override
  void initState() {
    super.initState();
    if (widget.initialMission != null) {
      _ride = Map<String, dynamic>.from(widget.initialMission!);
    }
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = _ride == null;
      _error = null;
    });
    final result = await ref.read(apiClientProvider).get('/rides/scheduled/${widget.rideId}');
    if (!mounted) return;
    setState(() {
      _loading = false;
      switch (result) {
        case Success(:final data):
          _ride = data['scheduledRide'] as Map<String, dynamic>? ?? data;
          if (_ride != null && _ride!['type'] == null) {
            _ride = {..._ride!, 'type': 'SCHEDULED'};
          }
          if (_ride != null) {
            _ride = ref.read(apiClientProvider).withPendingSteps(_stepPath, _ride!);
          }
          _error = null;
        case Failure(:final error):
          _error = error.message;
      }
    });
  }

  Future<void> _advanceStatus(String nextStatus, String successMessage) async {
    setState(() {
      _saving = true;
      _error = null;
    });
    final result = await ref.read(apiClientProvider).missionStep(
      _stepPath,
      {'status': nextStatus},
    );
    if (!mounted) return;
    setState(() => _saving = false);
    switch (result) {
      case Success(:final data) when data['offline'] == true:
        // Kept on the phone: the card below says so, and reloads once it is sent.
        setState(() => _ride = {...?_ride, 'status': nextStatus});
      case Success(:final data):
        setState(() {
          final ride = data['scheduledRide'] as Map<String, dynamic>? ?? data;
          _ride = {
            ...?_ride,
            ...ride,
            'type': 'SCHEDULED',
          };
        });
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(successMessage)));
        if (nextStatus != 'COMPLETED') {
          await _load();
        }
      case Failure(:final error):
        setState(() => _error = error.message);
    }
  }

  Future<void> _volunteer() async {
    setState(() => _volunteering = true);
    final result = await ref.read(apiClientProvider).volunteerScheduledRide(widget.rideId);
    if (!mounted) return;
    setState(() => _volunteering = false);
    switch (result) {
      case Success():
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(tr('Candidature enregistrée pour ce créneau'))),
        );
      case Failure(:final error):
        setState(() => _error = error.message);
    }
  }

  Future<void> _confirmCash() async {
    final api = ref.read(apiClientProvider);
    final total = (_ride?['finalFareCdf'] ?? _ride?['estimatedFareCdf'] ?? _ride?['amountCdf']) as num?;
    final net = (_ride?['driverNetCdf'] ?? _ride?['driverEarningsCdf']) as num?;
    final dialogResult = await DriverCashReceivedDialog.show(
      context,
      passengerTotalCdf: total?.round(),
      driverNetCdf: net?.round(),
      confirm: () async {
        final result = await api.confirmCashService('SCHEDULED', widget.rideId);
        return switch (result) {
          Success() => (ok: true, message: null),
          Failure(:final error) => (ok: false, message: error.message),
        };
      },
      dispute: () async {
        final result = await api.disputeCashService(
          'SCHEDULED',
          widget.rideId,
          reason: 'CASH_NOT_RECEIVED',
        );
        return switch (result) {
          Success(:final data) => (
              ok: true,
              message: data['message']?.toString() ?? tr('Litige enregistré'),
            ),
          Failure(:final error) => (ok: false, message: error.message),
        };
      },
    );
    if (!mounted) return;
    if (dialogResult == CashDialogResult.disputed) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Litige enregistré — le client a été notifié'))),
      );
      return;
    }
    if (dialogResult != CashDialogResult.confirmed) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(tr('Paiement espèces confirmé'))),
    );
    Navigator.pop(context, true);
  }

  Future<void> _onMissionVoice(String text) async {
    final intent = parseDriverVoiceIntent(text);
    switch (intent) {
      case DriverVoiceIntent.start when _canStart:
        if (await confirmVoiceAction(context, tr('Démarrer la course ?'), tr('Oui, démarrer'))) {
          await _advanceStatus('IN_PROGRESS', 'Course démarrée');
        }
      case DriverVoiceIntent.finish when _status == 'IN_PROGRESS':
        if (await confirmVoiceAction(context, tr('Terminer la course ?'), tr('Oui, terminer'))) {
          await _advanceStatus('COMPLETED', 'Course terminée');
        }
      case DriverVoiceIntent.cashReceived || DriverVoiceIntent.cashNotReceived when _status == 'COMPLETED':
        await _confirmCash();
      case DriverVoiceIntent.navigate:
        await _openMaps(toPickup: _status != 'IN_PROGRESS');
      default:
        voiceNotUnderstood(context, text, tr('démarrer, terminer, itinéraire, cash reçu'));
    }
  }

  Future<void> _openMaps({required bool toPickup}) async {
    final lat = _ride?[toPickup ? 'pickupLat' : 'dropoffLat'] as num?;
    final lng = _ride?[toPickup ? 'pickupLng' : 'dropoffLng'] as num?;
    if (lat == null || lng == null) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(tr('Coordonnées GPS indisponibles pour la navigation'))),
        );
      }
      return;
    }
    final opened = await MapsLauncher.openDirections(
      destinationLat: lat.toDouble(),
      destinationLng: lng.toDouble(),
    );
    if (!opened && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Impossible d\'ouvrir Google Maps'))),
      );
    }
  }

  String? _formatScheduledAt() {
    final raw = _ride?['scheduledAt'] ?? widget.initialMission?['scheduledAt'];
    if (raw == null) return null;
    final dt = DateTime.tryParse(raw.toString())?.toLocal();
    if (dt == null) return raw.toString();
    return '${dt.day.toString().padLeft(2, '0')}/${dt.month.toString().padLeft(2, '0')} '
        '${dt.hour.toString().padLeft(2, '0')}:${dt.minute.toString().padLeft(2, '0')}';
  }

  bool get _canStart => _status == 'CONFIRMED' || _status == 'SCHEDULED';

  @override
  Widget build(BuildContext context) {
    if (_loading && _ride == null) {
      return MovaScreen(
        title: tr('Mission planifiée'),
        scrollable: false,
        child: Center(child: CircularProgressIndicator(color: MovaColors.violet)),
      );
    }

    final pickup = _ride?['pickupAddress']?.toString() ?? widget.initialMission?['pickupAddress']?.toString() ?? '—';
    final dropoff = _ride?['dropoffAddress']?.toString() ?? widget.initialMission?['dropoffAddress']?.toString() ?? '—';
    final vehicleType = _ride?['vehicleType'] ?? widget.initialMission?['vehicleType'];
    final scheduledAt = _formatScheduledAt();

    return MovaScreen(
      title: tr('Mission planifiée'),
      scrollable: false,
      actions: [
        VoiceCommandButton(
          onText: _onMissionVoice,
          hint: tr('Dites : démarrer, terminer, itinéraire, cash reçu'),
        ),
        sosAppBarButton(
          onPressed: ([bool skip = false]) => triggerSosAlert(
            skipConfirm: skip,
            ref,
            context,
            description: 'SOS chauffeur — course planifiée ${widget.rideId}',
            rideId: widget.rideId,
            referenceType: 'SCHEDULED',
            referenceId: widget.rideId,
          ),
        ),
      ],
      child: MovaFlexScroll(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            PendingStepsCard(path: _stepPath, onSent: _load),
            if (_error != null) ...[
              MovaCard(
                child: Text(_error!, style: const TextStyle(color: MovaColors.error)),
              ),
              const SizedBox(height: 12),
            ],
            MovaCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    _statusLabel(_status),
                    style: const TextStyle(fontWeight: FontWeight.bold, color: MovaColors.violet),
                  ),
                  if (scheduledAt != null) ...[
                    const SizedBox(height: 8),
                    Text(trf('Date prévue : {scheduledAt}', {'scheduledAt': scheduledAt})),
                  ],
                  const SizedBox(height: 12),
                  Text(tr('Départ'), style: TextStyle(fontSize: 12, color: Colors.grey.shade600)),
                  Text(pickup, style: const TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 8),
                  Text(tr('Arrivée'), style: TextStyle(fontSize: 12, color: Colors.grey.shade600)),
                  Text(dropoff, style: const TextStyle(fontWeight: FontWeight.w600)),
                  if (vehicleType != null) ...[
                    const SizedBox(height: 8),
                    Text(trf('Véhicule : {vehicleType}', {'vehicleType': vehicleType})),
                  ],
                ],
              ),
            ),
            if (_ride != null) ...[
              const SizedBox(height: 12),
              ServicePriceDisplay.driverMissionCard({..._ride!, 'type': 'SCHEDULED'}),
            ],
            const SizedBox(height: 12),
            MovaCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(tr('Suivi'), style: TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 8),
                  ...scheduledTimelineSteps(_status).map((step) {
                    final done = step['done'] == true;
                    return Padding(
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      child: Row(
                        children: [
                          Icon(
                            done ? Icons.check_circle : Icons.radio_button_unchecked,
                            size: 18,
                            color: done ? MovaColors.green : MovaColors.textSecondary,
                          ),
                          const SizedBox(width: 8),
                          Expanded(child: Text(tr(step['label']?.toString() ?? ''))),
                        ],
                      ),
                    );
                  }),
                ],
              ),
            ),
            const SizedBox(height: 12),
            if (_status == 'SCHEDULED' && (_ride?['driverId'] == null) && widget.initialMission?['volunteered'] != true)
              MovaButton(
                label: tr('Me porter volontaire'),
                isSecondary: true,
                icon: Icons.how_to_reg_outlined,
                isLoading: _volunteering,
                onPressed: _volunteering ? null : _volunteer,
              ),
            if (_status == 'SCHEDULED' && (_ride?['driverId'] == null) && widget.initialMission?['volunteered'] != true)
              const SizedBox(height: 8),
            if (widget.initialMission?['volunteered'] == true) ...[
              Padding(
                padding: EdgeInsets.only(bottom: 8),
                child: Text(
                  tr('Candidature enregistrée — SENGA vous notifiera si vous êtes assigné.'),
                  style: TextStyle(fontSize: 12, color: MovaColors.green),
                ),
              ),
            ],
            if (_canStart || _status == 'IN_PROGRESS') ...[
              MovaButton(
                label: _status == 'IN_PROGRESS' ? tr('Itinéraire arrivée') : tr('Itinéraire départ'),
                icon: Icons.map,
                onPressed: _saving ? null : () => _openMaps(toPickup: _status != 'IN_PROGRESS'),
              ),
              const SizedBox(height: 8),
            ],
            if (_canStart)
              MovaButton(
                label: tr('Démarrer la course'),
                icon: Icons.play_arrow,
                isLoading: _saving,
                onPressed: _saving
                    ? null
                    : () => _advanceStatus('IN_PROGRESS', 'Course démarrée'),
              ),
            if (_status == 'IN_PROGRESS')
              MovaButton(
                label: tr('Terminer la course'),
                icon: Icons.check,
                isLoading: _saving,
                onPressed: _saving
                    ? null
                    : () => _advanceStatus('COMPLETED', 'Course terminée'),
              ),
            if (_status == 'COMPLETED') ...[
              const SizedBox(height: 8),
              MovaButton(
                label: tr('Cash reçu'),
                isSecondary: true,
                icon: Icons.payments_outlined,
                onPressed: _saving ? null : _confirmCash,
              ),
            ],
          ],
        ),
      ),
    );
  }

  String _statusLabel(String status) {
    return switch (status.toUpperCase()) {
      'SCHEDULED' => tr('Planifiée — en attente'),
      'CONFIRMED' => tr('Confirmée — prêt à démarrer'),
      'IN_PROGRESS' => tr('Course en cours'),
      'COMPLETED' => tr('Terminée'),
      _ => status,
    };
  }
}
