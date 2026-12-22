import '../../core/i18n/i18n.dart';
import '../../core/voice/voice_command_button.dart';
import '../passenger/passenger_voice_announcer.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:latlong2/latlong.dart';
import '../../core/api/api_client.dart';
import '../../core/api/network_quality.dart';
import '../../core/api/ride_socket.dart';
import '../../core/billing/service_price_display.dart';
import '../../core/config/market_config.dart';
import '../../core/contact/contact_actions.dart';
import '../../core/error/result.dart';
import '../../core/services/cancel_eligibility.dart';
import '../../core/geo/geo_utils.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../chat/call_ring_service.dart';
import '../chat/chat_alert_service.dart';
import '../chat/chat_badge_icon.dart';
import '../chat/delivery_voice_call_screen.dart';
import '../chat/ride_chat_screen.dart';
import '../passenger/passenger_alert_service.dart';
import '../geo/suggest_place_screen.dart';
import '../billing/cash_paid_claim_button.dart';
import '../rating/rating_screen.dart';
import 'payment_screen.dart';
import 'widgets/driver_identity_card.dart';
import 'widgets/mova_ride_map.dart';
import '../../core/safety/sos_helper.dart';

List<Map<String, dynamic>> computeRideTimeline(String mobileStatus) {
  const steps = [
    'Recherche',
    'Chauffeur assigné',
    'En route',
    'Arrivé',
    'En course',
    'Terminé',
  ];
  if (mobileStatus == 'CANCELLED') {
    return [{'label': tr('Course annulée'), 'done': true}];
  }
  final normalized = switch (mobileStatus) {
    'ACCEPTED' => 'DRIVER_ASSIGNED',
    'SEARCHING' => 'MATCHING',
    'DRIVER_ARRIVED' => 'ARRIVING',
    _ => mobileStatus,
  };
  const order = ['REQUESTED', 'MATCHING', 'DRIVER_ASSIGNED', 'ARRIVING', 'IN_PROGRESS', 'COMPLETED'];
  var currentIdx = order.indexOf(normalized);
  if (currentIdx < 0) currentIdx = normalized == 'MATCHING' ? 1 : 0;
  const enRouteIdx = 2;
  return List.generate(steps.length, (idx) {
    final done = switch (idx) {
      0 => currentIdx >= 1,
      1 => currentIdx >= enRouteIdx,
      2 => currentIdx > enRouteIdx || (currentIdx == enRouteIdx && normalized == 'DRIVER_ASSIGNED'),
      3 => currentIdx >= 3,
      4 => currentIdx >= 4,
      _ => currentIdx >= 5,
    };
    return {'label': steps[idx], 'done': done};
  });
}

class TrackingScreen extends ConsumerStatefulWidget {
  const TrackingScreen({
    super.key,
    required this.rideId,
    this.estimatedFareCdf = 0,
  });

  final String rideId;
  final int estimatedFareCdf;

  @override
  ConsumerState<TrackingScreen> createState() => _TrackingScreenState();
}

class _TrackingScreenState extends ConsumerState<TrackingScreen>
    with WidgetsBindingObserver {
  /// Micro automatique: opens by itself a few seconds after a key status (the voice
  /// announcement plays first, so the micro does not hear it).
  final VoiceAutoTrigger _voiceMoment = VoiceAutoTrigger();
  Timer? _voiceMomentTimer;

  void _voiceMomentFor(String status) {
    if (!PassengerVoiceAnnouncer.autoListenActive) return;
    if (!PassengerVoiceAnnouncer.isVoiceMoment(status, delivery: false)) return;
    _voiceMomentTimer?.cancel();
    _voiceMomentTimer = Timer(const Duration(seconds: 4), () {
      if (mounted) _voiceMoment.fire();
    });
  }

  Map<String, dynamic>? _ride;
  Map<String, dynamic>? _driver;
  String _status = 'ACCEPTED';
  bool _finishing = false;
  String? _lastAlertedStatus;
  LatLng _pickup = MovaRideMap.mapDefaultCenter();
  LatLng? _dropoff;
  LatLng? _driverPos;
  List<LatLng> _routeTrace = [];
  int _etaMinutes = 5;
  double? _driverDistanceKm;
  bool _loading = true;
  bool _waitingDriver = false;
  bool _cancelling = false;
  bool _mock = false;
  String? _error;
  Timer? _pollTimer;
  Timer? _mockTimer;
  Timer? _trackingPollTimer;
  RideSocket? _socket;
  String? _userId;
  int _mockStep = 0;
  bool _autoPaymentLaunched = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) => _loadRide());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && mounted) {
      unawaited(_loadRide());
      unawaited(_connectSocket());
    }
  }

  @override
  void dispose() {
    _voiceMomentTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _pollTimer?.cancel();
    _mockTimer?.cancel();
    _trackingPollTimer?.cancel();
    _socket?.clearHandlers();
    super.dispose();
  }

  late final PollGuard _polls = PollGuard(ref.read(apiClientProvider).networkQuality);

  bool get _isTerminalStatus {
    final s = _status.toUpperCase();
    return s == 'COMPLETED' || s == 'CANCELLED';
  }

  bool get _isRoundTripReturn =>
      _ride?['roundTrip'] == true &&
      (_ride?['roundTripLeg']?.toString() == 'RETURN' ||
          _ride?['roundTripPhase']?.toString() == 'RETURN');

  bool get _isRoundTrip => _ride?['roundTrip'] == true;

  LatLng? get _activeDestination {
    final lat = (_ride?['activeDestinationLat'] as num?)?.toDouble();
    final lng = (_ride?['activeDestinationLng'] as num?)?.toDouble();
    if (lat != null && lng != null) return LatLng(lat, lng);
    if (_isRoundTripReturn) return _pickup;
    return _dropoff;
  }

  LatLng? get _approachTarget {
    if (_driverPos == null) return null;
    if (_status.toUpperCase() == 'IN_PROGRESS') {
      return _activeDestination ?? _dropoff ?? _pickup;
    }
    return _pickup;
  }

  String _normalizeWsStatus(String status) {
    return switch (status.toUpperCase()) {
      'ACCEPTED' => 'DRIVER_ASSIGNED',
      'SEARCHING' => 'MATCHING',
      'DRIVER_ARRIVED' => 'ARRIVING',
      _ => status,
    };
  }

  List<Map<String, dynamic>> get _timelineSteps => computeRideTimeline(_status);

  /// Libellé d'attente passager : distance + ETA du chauffeur, contextualisé par statut.
  String _etaLabel() {
    final km = _driverDistanceKm;
    final dist = (km != null && km > 0) ? ' · ${km.toStringAsFixed(1)} km' : '';
    return switch (_status.toUpperCase()) {
      'IN_PROGRESS' => _isRoundTripReturn
          ? trf('Retour au départ : ~{_etaMinutes} min{dist}', {'_etaMinutes': _etaMinutes, 'dist': dist})
          : (_isRoundTrip
              ? trf('Arrivée (aller) : ~{_etaMinutes} min{dist}', {'_etaMinutes': _etaMinutes, 'dist': dist})
              : trf('Arrivée à destination : ~{_etaMinutes} min{dist}', {'_etaMinutes': _etaMinutes, 'dist': dist})),
      'DRIVER_ARRIVED' => tr('Votre chauffeur est arrivé'),
      _ => trf('Chauffeur à ~{_etaMinutes} min{dist}', {'_etaMinutes': _etaMinutes, 'dist': dist}),
    };
  }

  bool get _canCancel => CancelEligibility.ride(_ride ?? {'status': _status});

  /// Paiement espèces déjà initié par le passager, en attente de la
  /// confirmation « Cash reçu » par le chauffeur (statut backend PENDING).
  /// Dans ce cas on ne redemande plus au client de payer.
  bool get _cashPaymentPending {
    if (_status.toUpperCase() != 'COMPLETED') return false;
    if (_ride?['isPaid'] == true) return false;
    return _ride?['paymentStatus']?.toString().toUpperCase() == 'PENDING';
  }

  bool get _cashDisputed => _ride?['cashDisputed'] == true;

  bool get _cashClaimed => _ride?['passengerClaimedPaid'] == true;

  Future<void> _claimCashPaid() async {
    final api = ref.read(apiClientProvider);
    final type = _ride?['type']?.toString().toUpperCase();
    final paymentRef = _ride?['paymentReferenceId']?.toString();
    final claim = type == 'RIDE_SHARE' && paymentRef != null && paymentRef.isNotEmpty
        ? await api.claimCashPaidService('RIDE_SHARE', paymentRef)
        : await api.claimCashPaidRide(widget.rideId);
    if (!mounted) return;
    await showCashClaimResult(
      context: context,
      claim: claim,
      onClaimed: () {
        final ride = _ride;
        if (ride == null) return;
        setState(() => _ride = {...ride, 'passengerClaimedPaid': true});
      },
    );
  }

  bool get _needsPayment {
    final s = _status.toUpperCase();
    if (s != 'COMPLETED') return _mock;
    if (_ride?['isPaid'] == true) return false;
    // Cash déjà réglé côté passager → attente confirmation chauffeur, pas de relance.
    if (_cashPaymentPending) return false;
    return true;
  }

  void _updateEtaFromRide(Map<String, dynamic> data) {
    final backendKm = (data['driverDistanceKm'] as num?)?.toDouble();
    if (backendKm != null && backendKm > 0) _driverDistanceKm = backendKm;
    final apiEta = (data['etaMinutes'] as num?)?.toInt();
    if (apiEta != null && apiEta > 0) {
      _etaMinutes = apiEta;
      if (_driverDistanceKm != null) return;
    }
    final driverLat = (data['driver']?['lat'] as num?)?.toDouble();
    final driverLng = (data['driver']?['lng'] as num?)?.toDouble();
    if (driverLat != null && driverLng != null) {
      final status = data['status']?.toString() ?? '';
      final inProgress = status == 'IN_PROGRESS';
      final onReturn = data['roundTrip'] == true &&
          (data['roundTripLeg']?.toString() == 'RETURN' ||
              data['roundTripPhase']?.toString() == 'RETURN');
      num? targetLat;
      num? targetLng;
      if (inProgress) {
        targetLat = (data['activeDestinationLat'] as num?) ??
            (onReturn ? data['pickupLat'] : data['dropoffLat']) as num?;
        targetLng = (data['activeDestinationLng'] as num?) ??
            (onReturn ? data['pickupLng'] : data['dropoffLng']) as num?;
      } else {
        targetLat = data['pickupLat'] as num?;
        targetLng = data['pickupLng'] as num?;
      }
      if (targetLat != null && targetLng != null) {
        _driverDistanceKm = GeoUtils.haversineKm(
          driverLat,
          driverLng,
          targetLat.toDouble(),
          targetLng.toDouble(),
        );
        if (apiEta == null || apiEta <= 0) {
          _etaMinutes = GeoUtils.etaMinutesFromDistanceKm(_driverDistanceKm!);
        }
      }
    }
  }

  void _updateEtaFromDriverPosition(LatLng driverPos) {
    if (_ride == null) return;
    final status = _status;
    final inProgress = status == 'IN_PROGRESS';
    num? targetLat;
    num? targetLng;
    if (inProgress) {
      final onReturn = _isRoundTripReturn;
      targetLat = (_ride!['activeDestinationLat'] as num?) ??
          (onReturn ? _ride!['pickupLat'] : _ride!['dropoffLat']) as num?;
      targetLng = (_ride!['activeDestinationLng'] as num?) ??
          (onReturn ? _ride!['pickupLng'] : _ride!['dropoffLng']) as num?;
    } else {
      targetLat = _ride!['pickupLat'] as num?;
      targetLng = _ride!['pickupLng'] as num?;
    }
    if (targetLat == null || targetLng == null) return;
    _driverDistanceKm = GeoUtils.haversineKm(
      driverPos.latitude,
      driverPos.longitude,
      targetLat.toDouble(),
      targetLng.toDouble(),
    );
    _etaMinutes = GeoUtils.etaMinutesFromDistanceKm(_driverDistanceKm!);
  }

  Map<String, dynamic>? _normalizeDriver(Map<String, dynamic>? raw) {
    if (raw == null) return null;
    final vehicle = raw['vehicle'] as Map<String, dynamic>?;
    return {
      'userId': raw['userId']?.toString(),
      'name': raw['name']?.toString() ??
          'Chauffeur ${raw['userId']?.toString().substring(0, 6) ?? ''}',
      'rating': (raw['rating'] as num?)?.toDouble(),
      'phone': raw['phone']?.toString() ?? '',
      'vehicleType': raw['vehicleType']?.toString() ?? vehicle?['type']?.toString() ?? 'Moto-taxi',
      'plateNumber': raw['plateNumber']?.toString() ?? vehicle?['plate']?.toString() ?? '—',
      'vehicleModel': raw['vehicleModel']?.toString() ??
          '${vehicle?['make'] ?? ''} ${vehicle?['model'] ?? ''}'.trim(),
      'vehicleColor': raw['vehicleColor']?.toString() ?? vehicle?['color']?.toString(),
      'photoUrl': raw['photoUrl']?.toString(),
      'vehiclePhotoUrl': raw['vehiclePhotoUrl']?.toString() ??
          ((vehicle?['photoUrls'] as List?)?.isNotEmpty == true
              ? (vehicle!['photoUrls'] as List).first?.toString()
              : null),
      'totalRides': raw['totalRides'] as num?,
    };
  }

  Future<void> _loadRide() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    await api.checkHealth();
    final result = await api.getRide(widget.rideId);
    if (!mounted) return;
    setState(() {
      _loading = false;
      switch (result) {
        case Success(:final data):
          _applyRideData(data, api);
          if (_needsPayment && !_autoPaymentLaunched) {
            WidgetsBinding.instance.addPostFrameCallback((_) => _triggerAutoPayment());
          }
        case Failure(:final error):
          _error = error.message;
          if (api.isMockMode) _applyMockDriver();
      }
    });
  }

  void _applyRideData(Map<String, dynamic> data, ApiClient api) {
    _ride = data['type'] == null ? {...data, 'type': 'RIDE'} : data;
    final newStatus = data['status']?.toString() ?? 'ACCEPTED';
    if (newStatus != _status) {
      PassengerAlertService.notifyRideStatus(newStatus);
      _lastAlertedStatus = newStatus;
      _voiceMomentFor(newStatus);
    }
    _status = newStatus;
    _driver = _normalizeDriver(data['driver'] as Map<String, dynamic>?);
    _pickup = LatLng(
      (data['pickupLat'] as num?)?.toDouble() ?? MarketConfig.defaultLat,
      (data['pickupLng'] as num?)?.toDouble() ?? MarketConfig.defaultLng,
    );
    final dLat = data['dropoffLat'] as num?;
    final dLng = data['dropoffLng'] as num?;
    if (dLat != null && dLng != null) {
      _dropoff = LatLng(dLat.toDouble(), dLng.toDouble());
    }
    final driverLat = (data['driver']?['lat'] as num?)?.toDouble();
    final driverLng = (data['driver']?['lng'] as num?)?.toDouble();
    if (driverLat != null && driverLng != null) {
      _driverPos = LatLng(driverLat, driverLng);
    }
    _routeTrace = MovaRideMap.parseGpsTrace(data['gpsTrace']);
    _updateEtaFromRide(data);

    final terminal = ['COMPLETED', 'CANCELLED'].contains(_status.toUpperCase());
    final paymentPending =
        _ride?['isPaid'] != true && _ride?['paymentStatus']?.toString().toUpperCase() == 'PENDING';
    if (!api.isMockMode && (!terminal || paymentPending)) {
      _connectSocket();
    }

    if (api.rideHasDriver(data)) {
      _waitingDriver = false;
      _pollTimer?.cancel();
      _startTrackingPoll();
      if (api.isMockMode && _driver == null) _applyMockDriver();
    } else if (!api.isMockMode) {
      _waitingDriver = true;
      _pollTimer ??= Timer.periodic(const Duration(seconds: 3), (_) => _polls.run('wait', _loadRide, weakEvery: const Duration(seconds: 8)));
    } else {
      _applyMockDriver();
      _connectSocket();
    }
  }

  void _applyMockDriver() {
    if (!ref.read(apiClientProvider).isMockMode) return;
    _mock = true;
    _driver ??= {
      'name': 'Jean Kabila',
      'rating': null,
      'phone': '+243812345678',
      'vehicleType': 'Moto-taxi',
      'plateNumber': 'KIN-4521',
      'vehicleModel': 'Honda Ace',
    };
    _driverPos ??= LatLng(_pickup.latitude + 0.008, _pickup.longitude + 0.005);
    _routeTrace = [_driverPos!];
    _dropoff ??= LatLng(MarketConfig.defaultLat - 0.03, MarketConfig.defaultLng + 0.04);
    _startMockSimulation();
  }

  void _startTrackingPoll() {
    if (_trackingPollTimer?.isActive == true) return;
    _trackingPollTimer = Timer.periodic(const Duration(seconds: 5), (_) {
      _polls.run(
        'ride',
        _pollTracking,
        // The live connection already brings position and status: this is the safety net.
        every: ref.read(rideSocketProvider).isConnected ? const Duration(seconds: 10) : null,
      );
    });
  }

  Future<void> _pollTracking() async {
    if (!mounted || _mock || _isTerminalStatus) return;
    final api = ref.read(apiClientProvider);
    if (api.isMockMode) return;
    final result = await api.getRide(widget.rideId);
    if (!mounted) return;
    if (result case Success(:final data)) {
      setState(() {
        _ride = data;
        final newStatus = data['status']?.toString() ?? _status;
        if (newStatus != _status && newStatus != _lastAlertedStatus) {
          PassengerAlertService.notifyRideStatus(newStatus);
          _lastAlertedStatus = newStatus;
        }
        _status = newStatus;
        _driver ??= _normalizeDriver(data['driver'] as Map<String, dynamic>?);
        final driverLat = (data['driver']?['lat'] as num?)?.toDouble();
        final driverLng = (data['driver']?['lng'] as num?)?.toDouble();
        if (driverLat != null && driverLng != null) {
          _driverPos = LatLng(driverLat, driverLng);
          _updateEtaFromDriverPosition(_driverPos!);
        }
        _routeTrace = MovaRideMap.parseGpsTrace(data['gpsTrace']);
        _updateEtaFromRide(data);
      });
    }
  }

  Future<void> _connectSocket() async {
    final api = ref.read(apiClientProvider);
    if (api.isMockMode) {
      setState(() => _mock = true);
      _startMockSimulation();
      return;
    }
    final token = await api.authToken();
    if (!mounted) return;
    final socket = ref.read(rideSocketProvider);
    _socket = socket;
    socket.connect(
      rideId: widget.rideId,
      token: token,
      onConnected: () {
        if (!mounted) return;
        _mockTimer?.cancel();
        setState(() => _mock = false);
      },
      onDisconnected: () {
        if (!mounted) return;
        if (api.isMockMode) {
          setState(() {
            _mock = true;
            _startMockSimulation();
          });
          return;
        }
        _startTrackingPoll();
      },
      onLocation: (payload) {
        final lat = payload['lat'] as num?;
        final lng = payload['lng'] as num?;
        if (lat != null && lng != null && mounted) {
          final pos = LatLng(lat.toDouble(), lng.toDouble());
          setState(() {
            _driverPos = pos;
            _appendTracePoint(pos);
            _updateEtaFromDriverPosition(pos);
          });
        }
      },
      onStatus: (payload) {
        final raw = payload['status']?.toString();
        if (raw == null || !mounted) return;
        final status = _normalizeWsStatus(raw);
        setState(() {
          _status = status;
          if (_ride != null) {
            _ride = {..._ride!, 'status': status};
          }
        });
        if (status == 'COMPLETED') _triggerAutoPayment();
        if (status == 'CANCELLED') Navigator.pop(context);
      },
      onChat: (payload) {
        if (payload['rideId']?.toString() != widget.rideId) return;
        final role = payload['senderRole']?.toString() ?? '';
        if (role == 'passenger') return;
        ChatAlertService.notifyIncoming(
          kind: 'ride',
          threadId: widget.rideId,
          senderRole: role,
          text: payload['text']?.toString() ?? '',
          peerLabel: _driver?['name']?.toString() ?? tr('Chauffeur'),
          messageId: payload['id']?.toString(),
        );
      },
      onPaymentCompleted: (payload) {
        if (!mounted) return;
        final wasPaid = _ride?['isPaid'] == true;
        final method = payload['method']?.toString() ?? _ride?['paymentMethod']?.toString();
        setState(() {
          _ride = {
            ...?_ride,
            'isPaid': true,
            'paymentStatus': payload['paymentStatus']?.toString() ?? 'COMPLETED',
            if (method != null) 'paymentMethod': method,
          };
        });
        if (!wasPaid) {
          final isCash = method?.toUpperCase() == 'CASH';
          final msg = isCash
              ? tr('Paiement espèces confirmé par le chauffeur')
              : tr('Paiement confirmé');
          ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
          unawaited(
            PassengerAlertService.notify(
              title: isCash ? tr('Paiement espèces confirmé') : tr('Paiement confirmé'),
              body: isCash
                  ? tr('Le chauffeur a validé votre paiement. Merci de noter la course.')
                  : msg,
            ),
          );
          if (_status == 'COMPLETED') {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (!mounted) return;
              Navigator.push(
                context,
                MaterialPageRoute(builder: (_) => RatingScreen(rideId: widget.rideId)),
              );
            });
          }
        }
      },
    );
    _userId ??= await api.currentUserId();
    socket.onDeliveryCall = (payload) {
      final id = payload['rideId']?.toString() ?? payload['deliveryId']?.toString();
      if (id != null && id != widget.rideId) return;
      final action = payload['action']?.toString() ?? 'start';
      if (action != 'start') {
        CallRingService.notifyPeerEnded(widget.rideId);
        unawaited(CallRingService.forceStop());
        return;
      }
      CallRingService.allowNewIncoming(widget.rideId);
      unawaited(CallRingService.startIncoming(
        deliveryId: widget.rideId,
        starterId: payload['starterId']?.toString() ?? '',
        myUserId: _userId,
        peerLabel: _driver?['name']?.toString() ?? tr('Chauffeur'),
        kind: 'ride',
        fromRealtime: true,
      ));
    };
  }

  Future<void> _openVoiceCall() {
    final peer = _driver?['name']?.toString() ?? tr('Chauffeur');
    unawaited(CallRingService.stop(deliveryId: widget.rideId));
    return Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => DeliveryVoiceCallScreen(
          threadId: widget.rideId,
          kind: VoiceCallKind.ride,
          peerLabel: peer,
          announce: true,
        ),
      ),
    );
  }

  void _appendTracePoint(LatLng pos) {
    if (_routeTrace.isNotEmpty) {
      final last = _routeTrace.last;
      final moved = (last.latitude - pos.latitude).abs() > 0.00001 ||
          (last.longitude - pos.longitude).abs() > 0.00001;
      if (!moved) return;
    }
    _routeTrace = [..._routeTrace, pos];
  }

  void _startMockSimulation() {
    if (!ref.read(apiClientProvider).isMockMode) return;
    if (_mockTimer?.isActive == true) return;
    const mockStatuses = ['ACCEPTED', 'ACCEPTED', 'DRIVER_ARRIVED', 'IN_PROGRESS'];
    _mockTimer = Timer.periodic(const Duration(seconds: 4), (_) {
      if (!mounted) return;
      setState(() {
        _mockStep = (_mockStep + 1).clamp(0, mockStatuses.length);
        if (_mockStep < mockStatuses.length) {
          _status = mockStatuses[_mockStep];
        }
        if (_driverPos != null) {
          _driverPos = LatLng(
            _driverPos!.latitude - 0.002,
            _driverPos!.longitude - 0.001,
          );
          _appendTracePoint(_driverPos!);
        }
        if (_mockStep >= mockStatuses.length - 1) {
          _mockTimer?.cancel();
          _triggerAutoPayment();
        }
      });
    });
  }

  void _triggerAutoPayment() {
    if (_autoPaymentLaunched || !_needsPayment) return;
    _autoPaymentLaunched = true;
    _goToPayment();
  }

  Future<void> _goToPayment() async {
    final api = ref.read(apiClientProvider);
    var pin = _ride?['completionPin']?.toString();
    var price = (_ride?['finalFareCdf'] ??
            _ride?['estimatedFareCdf'] ??
            widget.estimatedFareCdf) as int;
    Map<String, dynamic>? rideData = _ride;
    if (!api.isMockMode) {
      final result = await api.getRide(widget.rideId);
      if (result case Success(:final data)) {
        if (mounted) setState(() => _ride = data);
        rideData = data;
        pin = data['completionPin']?.toString() ?? pin;
        price = (data['finalFareCdf'] ?? data['estimatedFareCdf'] ?? price) as int;
        final myFare = data['paymentReferenceId'] != null
            ? (data['passengers'] is List
                ? (data['passengers'] as List).cast<dynamic>().whereType<Map>().cast<Map>().where((p) => p['id']?.toString() == data['paymentReferenceId']?.toString()).map((p) => p['fareCdf']).firstOrNull
                : null)
            : null;
        if (myFare is num) price = myFare.round();
      }
    }
    if (!mounted) return;
    final isShared = rideData?['isShared'] == true || rideData?['shared'] == true || rideData?['type'] == 'RIDE_SHARE';
    final bookingId = rideData?['paymentReferenceId']?.toString();
    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => isShared && bookingId != null && bookingId != widget.rideId
            ? PaymentScreen(
                serviceType: 'RIDE_SHARE',
                serviceId: bookingId,
                amountCdf: price,
                completionPin: pin,
              )
            : PaymentScreen(
                rideId: widget.rideId,
                amountCdf: price,
                completionPin: pin,
              ),
      ),
    );
    if (mounted) await _loadRide();
  }

  Future<void> _callDriver() async {
    final phone = _driver?['phone']?.toString();
    await showCallWhatsAppSheet(
      context,
      phone: phone,
      peerLabel: tr('le chauffeur'),
    );
  }

  Future<void> _shareTrip() async {
    final api = ref.read(apiClientProvider);
    final result = await api.createRideShareLink(widget.rideId);
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        final url = data['shareUrl']?.toString() ?? 'https://mova.cd/suivi/${widget.rideId}';
        final pickup = _ride?['pickupAddress']?.toString() ?? tr('Départ');
        final dropoff = _ride?['dropoffAddress']?.toString() ?? tr('Arrivée');
        final text = trf('Je suis en course SENGA ({pickup} → {dropoff}). Suivi : {url}', {'pickup': pickup, 'dropoff': dropoff, 'url': url});
        await Clipboard.setData(ClipboardData(text: text));
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(tr('Lien de suivi copié dans le presse-papiers'))),
        );
      case Failure():
        final pickup = _ride?['pickupAddress']?.toString() ?? tr('Départ');
        final dropoff = _ride?['dropoffAddress']?.toString() ?? tr('Arrivée');
        final text = 'Je suis en course SENGA ($pickup → $dropoff). https://mova.cd/suivi/${widget.rideId}';
        await Clipboard.setData(ClipboardData(text: text));
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(tr('Lien copié (mode secours)'))),
        );
    }
  }

  Future<void> _triggerSos({bool skipConfirm = false}) async {
    final fallback = _driverPos ?? _pickup;
    await triggerSosAlert(
      ref,
      context,
      skipConfirm: skipConfirm,
      // French on purpose: read by the SENGA team.
      description: 'SOS course ${widget.rideId}',
      rideId: widget.rideId,
      fallbackLat: fallback.latitude,
      fallbackLng: fallback.longitude,
    );
  }

  Future<void> _onTrackingVoice(String text) async {
    final intent = parsePassengerVoiceIntent(text);
    switch (intent) {
      case PassengerVoiceIntent.callDriver:
        await _callDriver();
      case PassengerVoiceIntent.share:
        await _shareTrip();
      case PassengerVoiceIntent.sos:
        // The SOS screen asks before sending.
        await _triggerSos();
      case PassengerVoiceIntent.cancel when _canCancel && !_cancelling:
        // The usual dialog asks first (fees).
        await _cancelRide();
      case PassengerVoiceIntent.pay when _needsPayment:
        await _goToPayment();
      case PassengerVoiceIntent.cashPaid when _status.toUpperCase() == 'COMPLETED' && _ride?['isPaid'] != true:
        if (await confirmVoiceAction(context, tr('Vous avez payé le chauffeur en espèces ?'), tr('Oui, j’ai payé'))) {
          await _claimCashPaid();
        }
      default:
        voiceNotUnderstood(context, text, tr('appeler, partager, SOS, annuler, payer, j’ai payé'));
    }
  }

  /// The driver's phone no longer answers (the server decides): the passenger can close the ride.
  bool get _canFinish => _ride?['canPassengerFinish'] == true && !_isTerminalStatus;

  Future<void> _finishRide() async {
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(tr('Course terminée ?')),
        content: Text(
          tr('Confirmez seulement si vous êtes arrivé. Vous pourrez ensuite payer, ou indiquer que vous avez payé en espèces : le chauffeur confirmera.'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('Non'))),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(tr('Oui, je suis arrivé'))),
        ],
      ),
    );
    if (confirm != true || !mounted) return;
    setState(() => _finishing = true);
    final result = await ref.read(apiClientProvider).finishRideAsPassenger(widget.rideId);
    if (!mounted) return;
    setState(() => _finishing = false);
    if (result case Failure(:final error)) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr(error.message))));
    }
    await _loadRide();
  }

  Future<void> _cancelRide() async {
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(tr('Annuler la course ?')),
        content: Text(
          tr('Annulation gratuite avant l\'arrivée du chauffeur. '
          'Des frais peuvent s\'appliquer après acceptation.'),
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
    _trackingPollTimer?.cancel();
    _socket?.dispose();
    final api = ref.read(apiClientProvider);
    final result = await api.cancelRide(widget.rideId, reason: 'Annulé par le passager');
    if (!mounted) return;
    setState(() => _cancelling = false);
    switch (result) {
      case Success(:final data):
        final fee = data['cancellationFeeFormatted']?.toString();
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(data['message']?.toString() ?? trf('Course annulée{v1}', {'v1': fee != null ? ' — $fee' : ''}))),
        );
        Navigator.pop(context);
      case Failure(:final error):
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr(error.message))));
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_waitingDriver && !_loading) {
      return MovaScreen(
        title: tr('Suivi de course'),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const CircularProgressIndicator(color: MovaColors.violet),
            const SizedBox(height: 16),
            Text(
              tr('En attente d\'assignation du chauffeur…'),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 24),
            MovaButton(
              label: tr('Actualiser'),
              isSecondary: true,
              icon: Icons.refresh,
              onPressed: _loadRide,
            ),
            if (_canCancel) ...[
              const SizedBox(height: 12),
              MovaButton(
                label: tr('Annuler la course'),
                isSecondary: true,
                icon: Icons.cancel_outlined,
                isLoading: _cancelling,
                onPressed: _cancelling ? null : _cancelRide,
              ),
            ],
          ],
        ),
      );
    }

    final driverName = _driver?['name']?.toString() ?? tr('Chauffeur');
    final vehicle = _driver?['vehicleType']?.toString() ??
        _driver?['vehicleModel']?.toString() ??
        'Moto-taxi';
    final vehicleTypeForIcon = _driver?['vehicleType']?.toString() ??
        _ride?['vehicleType']?.toString() ??
        vehicle;
    final isMoto = MarketConfig.isMotoType(vehicleTypeForIcon);
    final driverMapIcon = isMoto ? Icons.two_wheeler : Icons.local_taxi;

    return MovaScreen(
      title: tr('Suivi de course'),
      scrollable: false,
      padding: EdgeInsets.zero,
      actions: [
        VoiceCommandButton(
          onText: _onTrackingVoice,
          hint: tr('Dites : appeler, partager, SOS, annuler, payer, j’ai payé'),
          trigger: _voiceMoment,
          autoListenFor: const Duration(seconds: 8),
        ),
        sosAppBarButton(onPressed: ([bool skip = false]) => _triggerSos(skipConfirm: skip)),
        IconButton(
          icon: const Icon(Icons.share_outlined),
          tooltip: tr('Partager'),
          onPressed: _shareTrip,
        ),
      ],
      child: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error != null && _driver == null
              ? Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    children: [
                      MovaErrorBanner(message: _error!, onRetry: _loadRide),
                    ],
                  ),
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    MovaRideMap(
                      pickup: _pickup,
                      dropoff: _dropoff,
                      driver: _driverPos,
                      routeTrace: _routeTrace,
                      approachTarget: _approachTarget,
                      followDriver: !_isTerminalStatus && _driverPos != null,
                      height: 240,
                      pickupLabel: _ride?['pickupAddress']?.toString(),
                      dropoffLabel: _ride?['dropoffAddress']?.toString(),
                      driverIcon: driverMapIcon,
                    ),
                    Expanded(
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            MovaCard(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  DriverIdentityCard(
                                    driver: _driver,
                                    fallbackVehicleType: _ride?['vehicleType']?.toString(),
                                  ),
                                  const SizedBox(height: 4),
                                  Row(
                                    mainAxisAlignment: MainAxisAlignment.end,
                                    children: [
                                    IconButton(
                                      icon: ChatBadgeIcon(
                                        kind: 'ride',
                                        threadId: widget.rideId,
                                        color: MovaColors.violet,
                                      ),
                                      tooltip: tr('Chat'),
                                      onPressed: () {
                                        Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (_) => RideChatScreen(
                                              rideId: widget.rideId,
                                              myRole: 'passenger',
                                              peerLabel: driverName,
                                            ),
                                          ),
                                        );
                                      },
                                    ),
                                    IconButton(
                                      icon: const Icon(Icons.call_outlined, color: MovaColors.violet),
                                      tooltip: tr('Appel SENGA'),
                                      onPressed: _openVoiceCall,
                                    ),
                                    IconButton(
                                      icon: const Icon(Icons.phone, color: MovaColors.green),
                                      tooltip: tr('Appeler / WhatsApp'),
                                      onPressed: _callDriver,
                                    ),
                                    IconButton(
                                      icon: const Icon(Icons.chat, color: Color(0xFF25D366)),
                                      tooltip: tr('WhatsApp'),
                                      onPressed: () => launchWhatsApp(_driver?['phone']?.toString()),
                                    ),
                                    ],
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(height: 12),
                            if (_isRoundTrip) ...[
                              MovaCard(
                                child: Row(
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    const Icon(Icons.swap_horiz, color: MovaColors.violet),
                                    const SizedBox(width: 8),
                                    Flexible(
                                      child: Text(
                                        _ride?['roundTripLabel']?.toString() ??
                                            (_isRoundTripReturn
                                                ? tr('Aller-retour · Retour')
                                                : tr('Aller-retour · Aller')),
                                        textAlign: TextAlign.center,
                                        style: const TextStyle(
                                          fontWeight: FontWeight.w700,
                                          fontSize: 14,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            MovaCard(
                              child: Row(
                                mainAxisAlignment: MainAxisAlignment.center,
                                children: [
                                  Icon(
                                    _status.toUpperCase() == 'IN_PROGRESS'
                                        ? Icons.flag_outlined
                                        : driverMapIcon,
                                    color: MovaColors.violet,
                                  ),
                                  const SizedBox(width: 8),
                                  Flexible(
                                    child: Text(
                                      _etaLabel(),
                                      textAlign: TextAlign.center,
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                        fontSize: 16,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            if (_ride != null) ...[
                              const SizedBox(height: 12),
                              ServicePriceDisplay.passengerCard(
                                _ride!,
                                totalLabel: _status.toUpperCase() == 'COMPLETED'
                                    ? tr('Total course')
                                    : tr('Tarif estimé'),
                              ),
                            ],
                            const SizedBox(height: 16),
                            Text(tr('Statut'), style: Theme.of(context).textTheme.titleSmall),
                            const SizedBox(height: 8),
                            ..._timelineSteps.map((step) {
                              final label = tr(step['label']?.toString() ?? '');
                              final done = step['done'] == true;
                              final active = !done &&
                                  _timelineSteps.indexOf(step) ==
                                      _timelineSteps.indexWhere((s) => s['done'] != true);
                              return Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: Row(
                                  children: [
                                    Icon(
                                      done ? Icons.check_circle : Icons.radio_button_unchecked,
                                      color: active
                                          ? MovaColors.violet
                                          : done
                                              ? MovaColors.green
                                              : MovaColors.textSecondary,
                                      size: 20,
                                    ),
                                    const SizedBox(width: 10),
                                    Expanded(
                                      child: Text(
                                        label,
                                        style: TextStyle(
                                          fontWeight: active ? FontWeight.w600 : FontWeight.normal,
                                          color: done
                                              ? MovaColors.midnight
                                              : MovaColors.textSecondary,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              );
                            }),
                            const SizedBox(height: 16),
                            if (_status.toUpperCase() == 'COMPLETED') ...[
                              const SizedBox(height: 8),
                              MovaButton(
                                label: tr('Nommer ce lieu'),
                                isSecondary: true,
                                icon: Icons.edit_location_alt_outlined,
                                onPressed: () {
                                  final lat = (_ride?['dropoffLat'] as num?)?.toDouble();
                                  final lng = (_ride?['dropoffLng'] as num?)?.toDouble();
                                  SuggestPlaceScreen.open(
                                    context,
                                    lat: lat,
                                    lng: lng,
                                    name: _ride?['dropoffAddress']?.toString(),
                                    address: _ride?['dropoffAddress']?.toString(),
                                  );
                                },
                              ),
                            ],
                            if (_canFinish) ...[
                              Text(
                                tr('Votre chauffeur n’a pas encore terminé la course dans l’application. Si vous êtes arrivé, vous pouvez la terminer vous-même.'),
                                style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
                              ),
                              const SizedBox(height: 8),
                              MovaButton(
                                key: const Key('passengerFinish'),
                                label: tr('Course terminée'),
                                icon: Icons.flag_outlined,
                                isLoading: _finishing,
                                onPressed: _finishing ? null : _finishRide,
                              ),
                              const SizedBox(height: 8),
                            ],
                            if (_canCancel)
                              MovaButton(
                                label: tr('Annuler la course'),
                                isSecondary: true,
                                icon: Icons.cancel_outlined,
                                isLoading: _cancelling,
                                onPressed: _cancelling ? null : _cancelRide,
                              ),
                            if (_needsPayment) ...[
                              const SizedBox(height: 8),
                              MovaButton(
                                label: tr('Payer la course'),
                                icon: Icons.payment_outlined,
                                onPressed: _goToPayment,
                              ),
                            ] else if (_cashPaymentPending) ...[
                              const SizedBox(height: 8),
                              Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: MovaColors.orange.withValues(alpha: 0.1),
                                  borderRadius: BorderRadius.circular(12),
                                  border: Border.all(
                                    color: MovaColors.orange.withValues(alpha: 0.3),
                                  ),
                                ),
                                child: Row(
                                  children: [
                                    const Icon(Icons.schedule,
                                        color: MovaColors.orange, size: 20),
                                    const SizedBox(width: 10),
                                    Expanded(
                                      child: Text(
                                        _cashDisputed
                                            ? tr('Litige : le chauffeur signale ne pas avoir reçu les espèces. Déclarez le paiement ou réglez autrement.')
                                            : tr('Paiement espèces en attente — remettez l\'argent au chauffeur ; il confirmera « Cash reçu ».'),
                                        style: const TextStyle(
                                          color: MovaColors.orange,
                                          fontWeight: FontWeight.w600,
                                          fontSize: 13,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(height: 8),
                              CashPaidClaimButton(
                                claimed: _cashClaimed,
                                onPressed: _claimCashPaid,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
    );
  }
}
