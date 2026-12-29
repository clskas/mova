import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';
import 'package:geolocator/geolocator.dart';
import '../../core/api/api_client.dart';
import '../../core/api/network_quality.dart';
import 'pending_steps_card.dart';
import '../../core/api/ride_socket.dart';
import '../../core/geo/maps_launcher.dart';
import '../../core/error/result.dart';
import '../../core/media/image_pick_util.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../chat/call_ring_service.dart';
import '../chat/chat_alert_service.dart';
import '../chat/chat_badge_icon.dart';
import '../chat/delivery_chat_screen.dart';
import '../chat/delivery_voice_call_screen.dart';
import '../chat/errand_chat_screen.dart';
import '../../core/billing/service_price_display.dart';
import '../../core/safety/sos_helper.dart';
import '../delivery/delivery_payment_state.dart';
import 'widgets/driver_cash_pin_dialog.dart';
import 'widgets/driver_cash_received_dialog.dart';
import 'widgets/pickup_code_card.dart';
import '../../core/location/location_permission.dart';
import '../../core/i18n/i18n.dart';
import '../../core/voice/voice_command_button.dart';
import 'driver_alert_prefs.dart';
import '../../core/geo/geo_utils.dart';

class ActiveDeliveryScreen extends ConsumerStatefulWidget {
  const ActiveDeliveryScreen({
    super.key,
    required this.delivery,
    this.autoOpenCashPin = false,
    /// Après acceptation : ouvre Maps (pickup / client) sans 2ᵉ tap.
    this.autoOpenNavigation = false,
  });

  final Map<String, dynamic> delivery;
  /// Ouvre automatiquement la saisie du PIN espèces (ex. événement socket ou accueil chauffeur).
  final bool autoOpenCashPin;
  final bool autoOpenNavigation;

  @override
  ConsumerState<ActiveDeliveryScreen> createState() => _ActiveDeliveryScreenState();
}

class _ActiveDeliveryScreenState extends ConsumerState<ActiveDeliveryScreen> {
  late Map<String, dynamic> _delivery;
  bool _loading = false;
  bool _uploadingProof = false;
  String? _error;
  Timer? _locationTimer;
  Timer? _paymentPollTimer;
  String? _userId;
  bool _cashDialogOpen = false;
  bool _skipNextCashAutoOpen = false;
  bool _autoNavTriggered = false;

  late final PollGuard _polls = PollGuard(ref.read(apiClientProvider).networkQuality);

  String get _deliveryId => _delivery['id']?.toString() ?? '';
  String get _status => _delivery['status']?.toString() ?? 'PENDING';
  bool get _isPaid => _delivery['isPaid'] == true;
  bool get _cashDisputed => _delivery['cashDisputed'] == true;
  String get _stepPath =>
      _isErrand ? '/errands/$_deliveryId/driver-status' : '/deliveries/$_deliveryId/status';
  bool get _hasPendingSteps => ref.read(apiClientProvider).pendingSteps(_stepPath).isNotEmpty;

  bool get _cashPending {
    // The server does not know yet that it is delivered: it would refuse the cash.
    if (_hasPendingSteps) return false;
    final done = _isErrand ? _status == 'COMPLETED' : _status == 'DELIVERED';
    return done &&
        !_isPaid &&
        !_cashDisputed &&
        _delivery['paymentStatus']?.toString().toUpperCase() == 'PENDING';
  }

  String get _typeLabel {
    return switch (_delivery['type']?.toString()) {
      'FOOD' => tr('Livraison repas'),
      'EXPRESS' => 'Express',
      'PARCEL' => tr('Colis'),
      'ERRAND' => tr('Courses & commissions'),
      _ => tr('Livraison'),
    };
  }

  bool get _isErrand => _delivery['type']?.toString() == 'ERRAND';

  bool get _isFood => _delivery['type']?.toString() == 'FOOD';

  /// Sent only while the partner may still type it.
  String? get _pickupCode {
    final code = _delivery['pickupCode']?.toString() ?? '';
    if (_isErrand || code.isEmpty) return null;
    return _status == 'READY_FOR_PICKUP' || _status == 'IN_TRANSIT' ? code : null;
  }

  /// No network at the partner's: the courier says he has the order. He then answers for it.
  Future<void> _declarePickup() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        scrollable: true,
        title: Text(tr('Avez-vous la commande en main ?')),
        content: Text(tr('Vous déclarez l’avoir reçue du partenaire. Elle est alors sous votre responsabilité.')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('Annuler'))),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(tr('Oui, je l’ai'))),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    await _advanceStatus('IN_TRANSIT', tr('Statut mis à jour'));
  }

  String get _restaurantName {
    final restaurant = _delivery['restaurant'];
    if (restaurant is Map) {
      return restaurant['name']?.toString() ?? tr('Restaurant');
    }
    return _delivery['restaurantName']?.toString() ?? tr('Restaurant');
  }

  String? get _restaurantContact {
    final phone = _delivery['restaurantPhone']?.toString().trim();
    final email = _delivery['restaurantEmail']?.toString().trim();
    final parts = <String>[
      if (phone != null && phone.isNotEmpty) phone,
      if (email != null && email.isNotEmpty) email,
    ];
    return parts.isEmpty ? null : parts.join(' · ');
  }

  /// Read in initState: `ref` can no longer be used in dispose().
  late final RideSocket _rideSocket;

  @override
  void initState() {
    super.initState();
    _delivery = Map<String, dynamic>.from(widget.delivery);
    _rideSocket = ref.read(rideSocketProvider);
    _bootstrapTracking();
  }

  @override
  void dispose() {
    _locationTimer?.cancel();
    _paymentPollTimer?.cancel();
    _rideSocket.clearHandlers();
    super.dispose();
  }

  Future<void> _bootstrapTracking() async {
    final api = ref.read(apiClientProvider);
    final profile = await api.getDriverProfile();
    if (profile case Success(:final data)) {
      _userId = data['userId']?.toString();
    }
    await _refresh();
    await _connectTrackingSocket();
    _startLocationUpdates();
    _syncPaymentPolling();
    // Only open after refresh — ignore stale autoOpenCashPin on CANCELLED.
    if (_cashPending) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _autoOpenCashConfirm());
    }
    if (widget.autoOpenNavigation) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        unawaited(_maybeAutoOpenNavigation());
      });
    }
  }

  Future<void> _maybeAutoOpenNavigation() async {
    if (_autoNavTriggered || !mounted) return;
    final status = _status.toUpperCase();
    if (status == 'CANCELLED' || status == 'CANCELED' || status == 'DELIVERED' || status == 'COMPLETED') {
      return;
    }
    _autoNavTriggered = true;
    await Future<void>.delayed(const Duration(milliseconds: 450));
    if (!mounted) return;
    await _openMaps();
  }

  Future<void> _connectTrackingSocket() async {
    final api = ref.read(apiClientProvider);
    if (api.isMockMode) return;
    final token = await api.authToken();
    if (!mounted) return;
    final socket = ref.read(rideSocketProvider);
    socket.connectDelivery(
      deliveryId: _deliveryId,
      token: token,
      referenceType: _isErrand ? 'ERRAND' : 'DELIVERY',
      driverUserId: _userId,
      onCashPending: (payload) async {
        final deliveryId = payload['deliveryId']?.toString();
        if (deliveryId != null && deliveryId != _deliveryId) return;
        await _refresh();
        if (!mounted || !_cashPending) return;
        WidgetsBinding.instance.addPostFrameCallback((_) => _autoOpenCashConfirm());
      },
      onChat: (payload) {
        final id = payload['deliveryId']?.toString() ?? payload['rideId']?.toString();
        if (id != null && id != _deliveryId) return;
        final role = payload['senderRole']?.toString() ?? '';
        if (role == 'driver') return;
        final text = payload['text']?.toString() ?? '';
        ChatAlertService.notifyIncoming(
          kind: _isErrand ? 'errand' : 'delivery',
          threadId: _deliveryId,
          senderRole: role,
          text: text,
          peerLabel: tr('Client'),
          messageId: payload['id']?.toString(),
        );
      },
      onDeliveryCall: (payload) {
        final id = payload['deliveryId']?.toString();
        if (id != null && id != _deliveryId) return;
        final action = payload['action']?.toString() ?? 'start';
        if (action != 'start') {
          CallRingService.notifyPeerEnded(_deliveryId);
          unawaited(CallRingService.forceStop());
          return;
        }
        CallRingService.allowNewIncoming(_deliveryId);
        unawaited(CallRingService.startIncoming(
          deliveryId: _deliveryId,
          starterId: payload['starterId']?.toString() ?? '',
          myUserId: _userId,
          peerLabel: tr('Client'),
          kind: payload['kind']?.toString() == 'ride' ? 'ride' : 'delivery',
          fromRealtime: true,
        ));
      },
    );
  }

  void _autoOpenCashConfirm() {
    if (!mounted || _cashDialogOpen || _isPaid || _skipNextCashAutoOpen) return;
    // Re-check after refresh: CANCELLED / return-to-sender must never open cash.
    if (!_cashPending) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _cashDialogOpen || _isPaid || !_cashPending) return;
      _confirmCash(auto: true);
    });
  }

  void _syncPaymentPolling() {
    _paymentPollTimer?.cancel();
    final awaitingPayment = _isErrand
        ? _status == 'COMPLETED' && !_isPaid
        : _status == 'DELIVERED' && !_isPaid;
    if (_status == 'READY_FOR_PICKUP' && _pickupCode != null) {
      // The partner types the code on his side: the screen must follow by itself.
      _paymentPollTimer = Timer.periodic(const Duration(seconds: 6), (_) => _polls.run('refresh', _refresh));
    } else if (awaitingPayment) {
      _paymentPollTimer = Timer.periodic(const Duration(seconds: 5), (_) => _polls.run('refresh', _refresh));
    }
  }

  void _startLocationUpdates() {
    _locationTimer?.cancel();
    _locationTimer = Timer.periodic(const Duration(seconds: 12), (_) => _polls.run('gps', _pushLocation));
    _pushLocation();
  }

  Future<void> _pushLocation() async {
    if (!await Geolocator.isLocationServiceEnabled()) return;
    var permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied) {
      permission = await LocationPermissionGate.request();
    }
    if (permission == LocationPermission.denied || permission == LocationPermission.deniedForever) {
      return;
    }
    final pos = await Geolocator.getCurrentPosition();
    _checkVoiceMoments(pos.latitude, pos.longitude);
    final api = ref.read(apiClientProvider);
    await api.updateDriverLocation(pos.latitude, pos.longitude);

    final socket = ref.read(rideSocketProvider);
    if (!socket.isConnected && !api.isMockMode) {
      await _connectTrackingSocket();
    }
    socket.emitCourierLocation(
      userId: _userId ?? '',
      lat: pos.latitude,
      lng: pos.longitude,
      deliveryId: _deliveryId,
      referenceType: _isErrand ? 'ERRAND' : 'DELIVERY',
    );
    if (!api.isMockMode) {
      await api.recordTrackingPoint(
        _isErrand ? 'errand' : 'delivery',
        _deliveryId,
        pos.latitude,
        pos.longitude,
      );
    }
  }

  Future<void> _refresh() async {
    final api = ref.read(apiClientProvider);
    final path = _isErrand ? '/errands/$_deliveryId' : '/deliveries/$_deliveryId';
    final result = await api.get(path);
    if (!mounted) return;
    if (result case Success(:final data)) {
      final merged = mergeDeliveryApiPayload(Map<String, dynamic>.from(data));
      setState(() => _delivery = api.withPendingSteps(_stepPath, merged));
      _syncPaymentPolling();
      if (_cashPending && !_skipNextCashAutoOpen) _autoOpenCashConfirm();
    } else {
      // Nothing gets through: still show the step that was just kept.
      setState(() => _delivery = api.withPendingSteps(_stepPath, _delivery));
    }
  }

  Future<void> _advanceStatus(String nextStatus, String successMessage, {int? purchaseTotalCdf, String? deliveryPin}) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    final Result<Map<String, dynamic>> result;
    if (_isErrand) {
      result = await api.missionStep(_stepPath, {
        'status': nextStatus,
        if (purchaseTotalCdf != null) 'purchaseTotalCdf': purchaseTotalCdf,
        if (deliveryPin != null && deliveryPin.isNotEmpty) 'completionPin': deliveryPin,
      });
    } else {
      result = await api.updateDeliveryStatus(_deliveryId, nextStatus, deliveryPin: deliveryPin);
    }
    if (!mounted) return;
    setState(() => _loading = false);
    switch (result) {
      case Success(:final data) when data['offline'] == true:
        setState(() => _delivery = api.withPendingSteps(_stepPath, _delivery));
      case Success(:final data):
        setState(() {
          _delivery = mergeDeliveryApiPayload(Map<String, dynamic>.from(data));
        });
        _syncPaymentPolling();
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(successMessage)));
        if (_cashPending) _autoOpenCashConfirm();
      case Failure(:final error):
        setState(() => _error = error.message);
    }
  }

  Future<void> _completeErrandWithPurchase() async {
    if (_delivery['proofPhotoUrl'] == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Ajoutez d\'abord une photo preuve d\'achat.'))),
      );
      return;
    }
    FocusManager.instance.primaryFocus?.unfocus();
    final purchase = await showDialog<int>(
      context: context,
      builder: (ctx) => const _ErrandPurchaseTotalDialog(),
    );
    if (purchase == null || !mounted) return;
    final api = ref.read(apiClientProvider);
    final pin = await DriverCashPinDialog.show(
      context,
      title: tr('PIN destinataire'),
      label: tr('Code PIN du demandeur'),
      validate: (enteredPin) async {
        final result = await api.missionStep(_stepPath, {
          'status': 'COMPLETED',
          'purchaseTotalCdf': purchase,
          'completionPin': enteredPin,
        });
        return switch (result) {
          Success() => (ok: true, message: null),
          Failure(:final error) => (ok: false, message: error.message),
        };
      },
    );
    if (pin == null || pin.isEmpty || !mounted) return;
    await _refresh();
    if (!mounted || _hasPendingSteps) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(tr('Courses terminées — fonds libérés après PIN'))),
    );
  }

  Future<void> _uploadProofPhoto() async {
    final picker = ImagePicker();
    final picked = await pickMovaImage(picker, ImageSource.camera);
    if (picked == null || !mounted) {
      if (mounted) showImagePickError(context);
      return;
    }
    setState(() => _uploadingProof = true);
    final api = ref.read(apiClientProvider);
    final upload = await api.uploadParcelPhoto(File(picked.path));
    if (!mounted) return;
    switch (upload) {
      case Success(:final data):
        final photoUrl = data;
        final patch = await api.uploadErrandProofPhoto(_deliveryId, photoUrl);
        if (!mounted) return;
        setState(() => _uploadingProof = false);
        switch (patch) {
          case Success(:final data):
            setState(() {
              _delivery = data['errand'] as Map<String, dynamic>? ?? data;
            });
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(content: Text(tr('Photo preuve enregistrée'))),
            );
          case Failure(:final error):
            setState(() => _error = error.message);
        }
      case Failure(:final error):
        setState(() {
          _uploadingProof = false;
          _error = error.message;
        });
    }
  }

  Future<void> _handleNextAction() async {
    if (_isErrand && _nextAction == 'COMPLETED') {
      await _completeErrandWithPurchase();
      return;
    }
    if (_nextAction == 'DELIVERED') {
      final api = ref.read(apiClientProvider);
      final pin = await DriverCashPinDialog.show(
        context,
        title: tr('Confirmer la livraison'),
        label: tr('Code PIN du destinataire'),
        validate: (enteredPin) async {
          final result = await api.updateDeliveryStatus(
            _deliveryId,
            'DELIVERED',
            deliveryPin: enteredPin,
          );
          return switch (result) {
            Success() => (ok: true, message: null),
            Failure(:final error) => (ok: false, message: error.message),
          };
        },
      );
      if (pin == null || pin.isEmpty || !mounted) return;
      _skipNextCashAutoOpen = true;
      await _refresh();
      if (!mounted || _hasPendingSteps) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Livraison terminée'))),
      );
      return;
    }
    if (_nextAction != null) {
      await _advanceStatus(
        _nextAction!,
        'Statut mis à jour',
      );
    }
  }

  /// Key moments: the micro opens on its own once (near the pickup, after arriving, near the
  /// destination), when the admin and the driver allow it.
  final VoiceAutoTrigger _voiceMoment = VoiceAutoTrigger();
  final Set<String> _voiceMomentsDone = {};

  void _voiceMomentOnce(String key) {
    if (!kDriverVoiceAutoListen || !DriverAlertPrefs.voiceAutoListen) return;
    if (!_voiceMomentsDone.add(key)) return;
    _voiceMoment.fire();
  }

  double? _kmTo(Object? lat, Object? lng, double? fromLat, double? fromLng) {
    if (lat is! num || lng is! num || fromLat == null || fromLng == null) return null;
    return GeoUtils.haversineKm(fromLat, fromLng, lat.toDouble(), lng.toDouble());
  }

  void _checkVoiceMoments(double lat, double lng) {
    if (_isErrand || !mounted) return;
    if (_status == 'PICKED_UP' || _status == 'IN_TRANSIT') {
      final km = _kmTo(_delivery['dropoffLat'] ?? _delivery['deliveryLat'], _delivery['dropoffLng'] ?? _delivery['deliveryLng'], lat, lng);
      if (km != null && km <= 0.15) _voiceMomentOnce('delivered');
    }
  }

  /// Voice commands on a delivery / errand. Delivered asks the recipient PIN, as with the button.
  Future<void> _onDeliveryVoice(String text) async {
    final intent = parseDriverVoiceIntent(text);
    final next = _nextAction;
    switch (intent) {
      case DriverVoiceIntent.start || DriverVoiceIntent.arrived || DriverVoiceIntent.passengerPicked
          when next == 'IN_TRANSIT' || next == 'IN_PROGRESS':
        await _handleNextAction();
      case DriverVoiceIntent.finish when next == 'DELIVERED' || next == 'COMPLETED':
        if (next == 'COMPLETED' &&
            !await confirmVoiceAction(context, tr('Marquer les courses comme terminées ?'), tr('Oui, terminé'))) {
          return;
        }
        await _handleNextAction();
      case DriverVoiceIntent.unreachable when !_isErrand && (_status == 'IN_TRANSIT' || _status == 'PICKED_UP'):
        if (await confirmVoiceAction(context, tr('Destinataire injoignable ?'), tr('Oui, injoignable'))) {
          await _markUnreachable();
        }
      case DriverVoiceIntent.cashReceived || DriverVoiceIntent.cashNotReceived when _awaitingCashConfirm || _cashDisputed:
        await _confirmCash();
      case DriverVoiceIntent.navigate:
        await _openMaps();
      case DriverVoiceIntent.callPassenger when !_isErrand && _deliveryId.isNotEmpty:
        await _openVoiceCall();
      default:
        voiceNotUnderstood(context, text, tr('en route, livré, injoignable, itinéraire, appeler, cash reçu'));
    }
  }

  Future<void> _markUnreachable() async {
    final api = ref.read(apiClientProvider);
    final result = await api.markDeliveryUnreachable(_deliveryId);
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        final returned = data['returnedToSender'] == true;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              returned
                  ? tr('Retour expéditeur : frais de course pour vous, reliquat remboursé au client.')
                  : trf('Tentative enregistrée ({v1}/3). Après 30 min et 3 essais : retour.', {'v1': data['unreachableAttempts'] ?? '?'}),
            ),
          ),
        );
        await _refresh();
      case Failure(:final error):
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr(error.message))));
    }
  }

  Future<void> _confirmCash({bool auto = false}) async {
    if (_cashDialogOpen) return;
    if (!_awaitingCashConfirm) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              tr('Cette livraison n’attend plus d’encaissement espèces (annulée ou déjà réglée).'),
            ),
          ),
        );
      }
      return;
    }
    _cashDialogOpen = true;
    final api = ref.read(apiClientProvider);
    final refType = _isErrand ? 'ERRAND' : 'DELIVERY';
    final total = (_delivery['passengerTotalCdf'] ??
            _delivery['finalPriceCdf'] ??
            _delivery['estimatedPriceCdf'] ??
            _delivery['amountCdf'] ??
            _delivery['totalCdf']) as num?;
    final net = (_delivery['driverNetCdf'] ?? _delivery['driverEarningsCdf'] ?? _delivery['courierFeeCdf']) as num?;
    final dialogResult = await DriverCashReceivedDialog.show(
      context,
      title: auto ? tr('Le client paie en espèces') : tr('Cash reçu ?'),
      passengerTotalCdf: total?.round(),
      driverNetCdf: net?.round(),
      confirm: () async {
        final result = await api.confirmCashService(refType, _deliveryId);
        return switch (result) {
          Success() => (ok: true, message: null),
          Failure(:final error) => (ok: false, message: error.message),
        };
      },
      dispute: () async {
        final result = await api.disputeCashService(
          refType,
          _deliveryId,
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
    _cashDialogOpen = false;
    if (!mounted) return;
    if (dialogResult == CashDialogResult.disputed) {
      _skipNextCashAutoOpen = true;
      setState(() => _delivery = {..._delivery, 'cashDisputed': true});
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Litige enregistré — le client a été notifié'))),
      );
      await _refresh();
      return;
    }
    if (dialogResult != CashDialogResult.confirmed) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(tr('Paiement espèces confirmé'))),
    );
    await _refresh();
    if (!auto && mounted) Navigator.pop(context, true);
  }

  bool get _awaitingCashConfirm {
    if (_isErrand) return _status == 'COMPLETED' && !_isPaid;
    return _status == 'DELIVERED' && !_isPaid;
  }

  Future<void> _openChat({required String peerLabel}) {
    return Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => _isErrand
            ? ErrandChatScreen(
                errandId: _deliveryId,
                myRole: 'driver',
                peerLabel: peerLabel,
              )
            : DeliveryChatScreen(
                deliveryId: _deliveryId,
                myRole: 'driver',
                peerLabel: peerLabel,
              ),
      ),
    );
  }

  Future<void> _openVoiceCall() {
    unawaited(CallRingService.stop(deliveryId: _deliveryId));
    return Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => DeliveryVoiceCallScreen(
          threadId: _deliveryId,
          kind: VoiceCallKind.delivery,
          peerLabel: _isFood ? _restaurantName : tr('Client'),
          announce: true,
        ),
      ),
    );
  }

  bool get _navigateToPickup {
    if (_isErrand) return _status == 'ASSIGNED';
    return _status == 'READY_FOR_PICKUP' || _status == 'PENDING';
  }

  String get _navigationLabel {
    if (!_navigateToPickup) return tr('Navigation — client');
    if (_isFood) return tr('Navigation — restaurant');
    return tr('Navigation — prendre colis');
  }

  Future<void> _openMaps() async {
    final toPickup = _navigateToPickup;
    final lat = (toPickup
            ? _delivery['pickupLat']
            : (_delivery['dropoffLat'] ?? _delivery['deliveryLat']))
        as num?;
    final lng = (toPickup
            ? _delivery['pickupLng']
            : (_delivery['dropoffLng'] ?? _delivery['deliveryLng']))
        as num?;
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

  String? get _nextAction {
    if (_isErrand) {
      return switch (_status) {
        'ASSIGNED' => 'IN_PROGRESS',
        'IN_PROGRESS' => 'COMPLETED',
        _ => null,
      };
    }
    return switch (_status) {
      'PICKED_UP' => 'IN_TRANSIT',
      'IN_TRANSIT' => 'DELIVERED',
      _ => null,
    };
  }

  String get _actionLabel {
    if (_isErrand) {
      return switch (_status) {
        'ASSIGNED' => tr('Démarrer les courses'),
        'IN_PROGRESS' => tr('Marquer comme terminé'),
        _ => tr('Actualiser'),
      };
    }
    return switch (_status) {
      'PICKED_UP' => tr('En route vers le client'),
      'IN_TRANSIT' => tr('Marquer comme livré (PIN destinataire)'),
      _ => tr('Actualiser'),
    };
  }

  @override
  Widget build(BuildContext context) {
    return MovaScreen(
      title: tr('Livraison active'),
      scrollable: false,
      actions: [
        VoiceCommandButton(
          onText: _onDeliveryVoice,
          trigger: _voiceMoment,
          autoListenFor: Duration(seconds: kDriverVoiceAutoListenSeconds),
          hint: tr('Dites : en route, livré, injoignable, itinéraire, appeler'),
        ),
        sosAppBarButton(
          onPressed: _deliveryId.isEmpty
              ? ([bool skip = false]) {
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(tr('Livraison introuvable — réessayez'))),
                  );
                }
              : ([bool skip = false]) => triggerSosAlert(
                    skipConfirm: skip,
                    ref,
                    context,
                    // French on purpose: read by the SENGA team.
                    description: _isErrand ? 'SOS chauffeur — courses $_deliveryId' : 'SOS chauffeur — livraison $_deliveryId',
                    referenceType: _isErrand ? 'ERRAND' : 'DELIVERY',
                    referenceId: _deliveryId,
                  ),
        ),
        IconButton(
          icon: ChatBadgeIcon(
            kind: _isErrand ? 'errand' : 'delivery',
            threadId: _deliveryId,
          ),
          tooltip: tr('Chat client'),
          onPressed: _deliveryId.isEmpty ? null : () => _openChat(peerLabel: tr('Client')),
        ),
        IconButton(
          icon: const Icon(Icons.refresh),
          onPressed: _loading ? null : _refresh,
        ),
      ],
      child: MovaFlexScroll(
        child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          MovaCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  _typeLabel,
                  style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 18),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (_isFood) ...[
                  const SizedBox(height: 4),
                  Text(
                    _restaurantName,
                    style: const TextStyle(color: MovaColors.textSecondary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if (_restaurantContact != null)
                    Text(
                      _restaurantContact!,
                      style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                ],
                const SizedBox(height: 8),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Icon(Icons.trip_origin, color: MovaColors.green, size: 18),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _delivery['pickupAddress']?.toString() ?? '—',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Icon(Icons.location_on, color: MovaColors.violet, size: 18),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _delivery['dropoffAddress']?.toString() ??
                            _delivery['deliveryAddress']?.toString() ??
                            '—',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Text(trf('Statut : {_status}', {'_status': _status}), style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13)),
                if (_status == 'DELIVERED' || (_isErrand && _status == 'COMPLETED')) ...[
                  const SizedBox(height: 8),
                  _DeliveryPaymentStatusChip(isPaid: _isPaid),
                ],
              ],
            ),
          ),
          const SizedBox(height: 12),
          ServicePriceDisplay.driverMissionCard(_delivery),
          if (_error != null) ...[
            const SizedBox(height: 12),
            MovaErrorBanner(message: _error!),
          ],
          const SizedBox(height: 16),
          if (_pickupCode != null) ...[
            PickupCodeCard(
              code: _pickupCode!,
              declared: _status == 'IN_TRANSIT',
              onDeclare: _loading ? null : _declarePickup,
            ),
            const SizedBox(height: 16),
          ],
          PendingStepsCard(path: _stepPath, onSent: _refresh),
          if (_isErrand && _status == 'IN_PROGRESS') ...[
            MovaButton(
              label: _delivery['proofPhotoUrl'] != null ? tr('Photo preuve ajoutée') : tr('Photo preuve d\'achat'),
              icon: Icons.camera_alt_outlined,
              isSecondary: _delivery['proofPhotoUrl'] != null,
              onPressed: _uploadingProof || _loading ? null : _uploadProofPhoto,
            ),
            const SizedBox(height: 8),
          ],
          if (_nextAction != null && !_awaitingCashConfirm)
            MovaButton(
              label: _actionLabel,
              icon: Icons.delivery_dining,
              onPressed: _loading ? null : _handleNextAction,
            ),
          if (!_isErrand && (_status == 'IN_TRANSIT' || _status == 'PICKED_UP')) ...[
            const SizedBox(height: 8),
            MovaButton(
              label: tr('Destinataire injoignable'),
              isSecondary: true,
              icon: Icons.phone_disabled_outlined,
              onPressed: _loading ? null : _markUnreachable,
            ),
          ],
          if (_awaitingCashConfirm || _cashDisputed) ...[
            const SizedBox(height: 8),
            if (_cashDisputed)
              Padding(
                padding: EdgeInsets.only(bottom: 8),
                child: Text(
                  tr('Litige : espèces non reçues (pas une alerte SOS). Le client a été notifié. '
                  'Si vous avez finalement reçu l’argent, confirmez pour clôturer ce litige.'),
                  style: TextStyle(fontSize: 13),
                ),
              ),
            MovaButton(
              label: _cashDisputed ? tr('J’ai reçu les espèces') : tr('Cash reçu'),
              isSecondary: true,
              icon: Icons.payments_outlined,
              onPressed: _loading ? null : () => _confirmCash(),
            ),
          ],
          const SizedBox(height: 8),
          ValueListenableBuilder<Map<String, int>>(
            valueListenable: ChatAlertService.unreadByThread,
            builder: (context, unread, _) {
              final n = unread[ChatAlertService.threadKey(_isErrand ? 'errand' : 'delivery', _deliveryId)] ?? 0;
              return MovaButton(
                label: n > 0 ? trf('Chat avec le client ({n})', {'n': n}) : 'Chat avec le client',
                isSecondary: true,
                icon: Icons.chat_bubble_outline,
                onPressed: _deliveryId.isEmpty ? null : () => _openChat(peerLabel: tr('Client')),
              );
            },
          ),
          if (_isFood) ...[
            const SizedBox(height: 8),
            MovaButton(
              label: tr('Chat restaurant'),
              isSecondary: true,
              icon: Icons.storefront_outlined,
              onPressed: _deliveryId.isEmpty ? null : () => _openChat(peerLabel: _restaurantName),
            ),
          ],
          if (!_isErrand) ...[
            const SizedBox(height: 8),
            MovaButton(
              label: tr('Appel vocal'),
              isSecondary: true,
              icon: Icons.call_outlined,
              onPressed: _deliveryId.isEmpty ? null : _openVoiceCall,
            ),
          ],
          const SizedBox(height: 8),
          MovaButton(
            label: _navigationLabel,
            isSecondary: true,
            icon: Icons.map_outlined,
            onPressed: _loading ? null : _openMaps,
          ),
          const SizedBox(height: 8),
          MovaButton(
            label: tr('Actualiser'),
            isSecondary: true,
            icon: Icons.refresh,
            onPressed: _loading ? null : _refresh,
          ),
        ],
        ),
      ),
    );
  }
}

/// Dialogue montant achats — StatefulWidget pour gérer le cycle de vie du [TextEditingController].
class _ErrandPurchaseTotalDialog extends StatefulWidget {
  const _ErrandPurchaseTotalDialog();

  @override
  State<_ErrandPurchaseTotalDialog> createState() => _ErrandPurchaseTotalDialogState();
}

class _ErrandPurchaseTotalDialogState extends State<_ErrandPurchaseTotalDialog> {
  final _controller = TextEditingController(text: '0');
  String? _error;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _submit() {
    final parsed = int.tryParse(_controller.text.trim());
    if (parsed == null || parsed < 0) {
      setState(() => _error = tr('Saisissez un montant valide (0 ou plus).'));
      return;
    }
    FocusScope.of(context).unfocus();
    Navigator.pop(context, parsed);
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      title: Text(tr('Montant des achats')),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          TextField(
            controller: _controller,
            keyboardType: TextInputType.number,
            autofocus: true,
            decoration: InputDecoration(
              labelText: tr('Total achats (CDF)'),
              hintText: tr('0 si aucun achat'),
              errorText: _error,
            ),
            onSubmitted: (_) => _submit(),
            onChanged: (_) {
              if (_error != null) setState(() => _error = null);
            },
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: Text(tr('Annuler'))),
        TextButton(onPressed: _submit, child: Text(tr('Valider'))),
      ],
    );
  }
}

class _DeliveryPaymentStatusChip extends StatelessWidget {
  const _DeliveryPaymentStatusChip({required this.isPaid});

  final bool isPaid;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: (isPaid ? MovaColors.green : MovaColors.orange).withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: (isPaid ? MovaColors.green : MovaColors.orange).withValues(alpha: 0.35)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            isPaid ? Icons.check_circle_outline : Icons.schedule,
            size: 16,
            color: isPaid ? MovaColors.green : MovaColors.orange,
          ),
          const SizedBox(width: 6),
          Text(
            isPaid ? tr('Payée') : tr('En attente de paiement'),
            style: TextStyle(
              color: isPaid ? MovaColors.green : MovaColors.orange,
              fontWeight: FontWeight.w600,
              fontSize: 12,
            ),
          ),
        ],
      ),
    );
  }
}
