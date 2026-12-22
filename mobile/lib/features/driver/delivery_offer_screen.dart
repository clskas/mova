import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:geolocator/geolocator.dart';
import 'package:latlong2/latlong.dart';
import '../../core/api/api_client.dart';
import '../../core/api/network_quality.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/geo/geo_utils.dart';
import '../../core/billing/driver_earnings_display.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../booking/widgets/mova_ride_map.dart';
import 'driver_alert_prefs.dart';
import 'driver_job_alert_service.dart';
import '../../core/voice/voice_command_button.dart';
import '../../core/location/location_permission.dart';
import '../../core/i18n/i18n.dart';

class DeliveryOfferScreen extends ConsumerStatefulWidget {
  const DeliveryOfferScreen({super.key, required this.offer});

  final Map<String, dynamic> offer;

  @override
  ConsumerState<DeliveryOfferScreen> createState() => _DeliveryOfferScreenState();
}

class _DeliveryOfferScreenState extends ConsumerState<DeliveryOfferScreen> {
  int _countdown = 30;
  bool _loading = false;
  /// Set while this driver's own accept is in flight (see RideOfferScreen._accepting).
  bool _accepting = false;
  String? _error;
  Timer? _timer;
  Timer? _statusPollTimer;
  late final PollGuard _polls = PollGuard(ref.read(apiClientProvider).networkQuality);
  StreamSubscription<DriverJobStopEvent>? _jobStopSub;
  double? _pickupDistanceKm;
  int? _pickupEtaMin;
  LatLng? _driverPosition;
  bool _closing = false;
  bool _voiceListening = false;

  String get _deliveryId => widget.offer['id']?.toString() ?? '';

  String get _typeLabel {
    return switch (widget.offer['type']?.toString()) {
      'FOOD' => tr('Livraison repas'),
      'PARCEL' => tr('Colis'),
      'EXPRESS' => 'Express',
      'ERRAND' => tr('Courses & commissions'),
      _ => tr('Livraison'),
    };
  }

  String? get _parcelPhotoUrl {
    final type = widget.offer['type']?.toString();
    if (type != 'PARCEL' && type != 'EXPRESS') return null;
    final url = widget.offer['photoUrl']?.toString();
    if (url == null || url.isEmpty) return null;
    return url;
  }

  LatLng? get _pickupPoint {
    final lat = (widget.offer['pickupLat'] as num?)?.toDouble();
    final lng = (widget.offer['pickupLng'] as num?)?.toDouble();
    if (lat == null || lng == null) return null;
    return LatLng(lat, lng);
  }

  LatLng? get _dropoffPoint {
    final lat = (widget.offer['dropoffLat'] as num?)?.toDouble() ??
        (widget.offer['deliveryLat'] as num?)?.toDouble();
    final lng = (widget.offer['dropoffLng'] as num?)?.toDouble() ??
        (widget.offer['deliveryLng'] as num?)?.toDouble();
    if (lat == null || lng == null) return null;
    return LatLng(lat, lng);
  }

  @override
  void initState() {
    super.initState();
    _resolvePickupProximity();
    _timer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      if (_countdown <= 0) {
        _timer?.cancel();
        _expireOffer();
        return;
      }
      setState(() => _countdown--);
    });
    _statusPollTimer = Timer.periodic(const Duration(seconds: 1), (_) => _polls.run('open', _pollStillOpen, every: const Duration(seconds: 2), weakEvery: const Duration(seconds: 6)));
    _jobStopSub = DriverJobAlertService.onJobStop.listen((ev) {
      if (_closing || !mounted) return;
      final matchesId = ev.referenceId == _deliveryId;
      final matchesKey =
          ev.offerKey == DriverJobAlertService.offerKey('delivery', _deliveryId);
      if (!matchesId && !matchesKey) return;
      if (ev.reason == 'taken' && _accepting) return; // our own accept — wait for its answer
      _closeOffer(ev.reason == 'taken' ? 'taken' : 'cancelled');
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _pollStillOpen());
  }

  Future<void> _pollStillOpen() async {
    if (_closing || _loading || _accepting || !mounted || _deliveryId.isEmpty) return;
    final api = ref.read(apiClientProvider);
    final result = await api.get('/deliveries/$_deliveryId', skipCache: true);
    if (!mounted || _closing || _accepting) return;
    if (result case Success(:final data)) {
      final status = (data['status']?.toString() ?? '').toUpperCase();
      if (status == 'CANCELLED' || status == 'CANCELED') {
        _closeOffer('cancelled');
      } else if (status.isNotEmpty &&
          status != 'PENDING' &&
          status != 'SEARCHING' &&
          status != 'MATCHING' &&
          status != 'REQUESTED') {
        // Déjà prise / assignée ailleurs.
        _closeOffer('taken');
      }
    }
  }

  void _closeOffer(String result) {
    if (_closing || !mounted) return;
    _closing = true;
    _timer?.cancel();
    _statusPollTimer?.cancel();
    unawaited(
      DriverJobAlertService.stopRinging(
        offerKey: DriverJobAlertService.offerKey('delivery', _deliveryId),
      ),
    );
    _popOffer(result);
  }

  Future<void> _resolvePickupProximity() async {
    final backendKm = (widget.offer['distanceToPickupKm'] as num?)?.toDouble();
    if (backendKm != null && backendKm >= 0) {
      setState(() {
        _pickupDistanceKm = backendKm;
        _pickupEtaMin = GeoUtils.etaMinutesFromDistanceKm(backendKm);
      });
    }

    final pickup = _pickupPoint;
    if (pickup == null) return;
    try {
      if (!await Geolocator.isLocationServiceEnabled()) return;
      var permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        permission = await LocationPermissionGate.request();
      }
      if (permission == LocationPermission.denied ||
          permission == LocationPermission.deniedForever) {
        return;
      }
      final pos = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(
          accuracy: LocationAccuracy.high,
          timeLimit: Duration(seconds: 8),
        ),
      );
      if (!mounted) return;
      final km = GeoUtils.haversineKm(pos.latitude, pos.longitude, pickup.latitude, pickup.longitude);
      setState(() {
        _driverPosition = LatLng(pos.latitude, pos.longitude);
        if (_pickupDistanceKm == null) {
          _pickupDistanceKm = km;
          _pickupEtaMin = GeoUtils.etaMinutesFromDistanceKm(km);
        }
      });
    } catch (_) {
      /* GPS indisponible */
    }
  }

  /// Closes this offer with [result]. When something was opened on top of it (e.g. the cash
  /// dialog of a previous ride), a plain pop closed that dialog instead and crashed
  /// (Sentry SENGA-MOBILE-8): remove only the offer's own route then.
  void _popOffer([Object? result]) {
    if (!mounted) return;
    final route = ModalRoute.of(context);
    if (route == null || route.isCurrent) {
      Navigator.pop(context, result);
    } else {
      Navigator.of(context).removeRoute(route, result);
    }
  }

  @override
  void dispose() {
    _jobStopSub?.cancel();
    _timer?.cancel();
    _statusPollTimer?.cancel();
    super.dispose();
  }

  /// Pas de réponse : ne pas rejeter côté serveur — la livraison sera reproposée plus tard.
  void _onAutoListenChanged(bool listening) {
    if (listening) {
      unawaited(DriverJobAlertService.pauseRingForVoice());
    } else if (mounted && !_loading && !_closing) {
      unawaited(DriverJobAlertService.resumeRingAfterVoice());
    }
    if (mounted) setState(() => _voiceListening = listening);
  }

  Future<void> _onOfferVoice(String text) async {
    final intent = parseDriverVoiceIntent(text);
    if (intent == DriverVoiceIntent.accept) return _accept();
    if (intent == DriverVoiceIntent.reject) return _reject();
    if (!mounted) return;
    voiceNotUnderstood(context, text, tr('« accepter » ou « refuser »'));
  }

  Future<void> _expireOffer() async {
    _timer?.cancel();
    _popOffer('timeout');
  }

  Future<void> _reject() async {
    _timer?.cancel();
    if (_deliveryId.isNotEmpty) {
      await ref.read(apiClientProvider).rejectDelivery(_deliveryId);
    }
    _popOffer('rejected');
  }

  Future<void> _accept() async {
    _accepting = true;
    setState(() {
      _loading = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    final result = await api.acceptDelivery(_deliveryId);
    if (!mounted) return;
    setState(() => _loading = false);
    switch (result) {
      case Success():
        _timer?.cancel();
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(tr('Livraison acceptée'))),
          );
          _popOffer(result.data);
        }
      case Failure(:final error):
        _accepting = false;
        setState(() => _error = error.message);
    }
  }

  @override
  Widget build(BuildContext context) {
    final driverNet = DriverEarningsDisplay.netFromMap(widget.offer);
    final tripKm = (widget.offer['tripDistanceKm'] as num?)?.toDouble() ??
        (widget.offer['distanceKm'] as num?)?.toDouble();
    final pickup = _pickupPoint;
    final dropoff = _dropoffPoint;

    return MovaScreen(
      title: tr('Nouvelle livraison'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (pickup != null && dropoff != null) ...[
            ClipRRect(
              borderRadius: BorderRadius.circular(16),
              child: MovaRideMap(
                height: 200,
                pickup: pickup,
                dropoff: dropoff,
                driver: _driverPosition,
                approachTarget: pickup,
                pickupLabel: MovaRideMap.mapLabel(
                  widget.offer['pickupAddress']?.toString(),
                  fallback: 'Prise en charge',
                ),
                dropoffLabel: MovaRideMap.mapLabel(
                  widget.offer['dropoffAddress']?.toString() ??
                      widget.offer['deliveryAddress']?.toString(),
                  fallback: 'Livraison',
                ),
              ),
            ),
            const SizedBox(height: 12),
          ],
          if (_parcelPhotoUrl != null) ...[
            ClipRRect(
              borderRadius: BorderRadius.circular(16),
              child: Image.network(
                MarketConfig.resolveMediaUrl(_parcelPhotoUrl!),
                height: 180,
                width: double.infinity,
                fit: BoxFit.cover,
                errorBuilder: (_, __, ___) => Container(
                  height: 180,
                  color: Colors.grey.shade200,
                  child: const Center(
                    child: Icon(Icons.broken_image_outlined, color: MovaColors.textSecondary),
                  ),
                ),
              ),
            ),
            const SizedBox(height: 8),
            Text(
              tr('Photo du colis'),
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: MovaColors.textSecondary,
              ),
            ),
            const SizedBox(height: 12),
          ],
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
                if (widget.offer['restaurantName'] != null && widget.offer['type']?.toString() != 'ERRAND') ...[
                  Text(
                    widget.offer['restaurantName']?.toString() ?? '',
                    style: const TextStyle(color: MovaColors.textSecondary),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  if ((widget.offer['restaurantPhone'] ?? widget.offer['restaurantEmail']) != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        [
                          widget.offer['restaurantPhone']?.toString(),
                          widget.offer['restaurantEmail']?.toString(),
                        ].where((s) => s != null && s.trim().isNotEmpty).join(' · '),
                        style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                ],
                if (widget.offer['description'] != null)
                  Text(
                    widget.offer['description']?.toString() ?? '',
                    style: const TextStyle(color: MovaColors.textSecondary),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                const SizedBox(height: 12),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Icon(Icons.trip_origin, color: MovaColors.green, size: 18),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        widget.offer['pickupAddress']?.toString() ?? '—',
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
                        widget.offer['dropoffAddress']?.toString() ??
                            widget.offer['deliveryAddress']?.toString() ??
                            '—',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Text(
                  driverNet != null ? MarketConfig.formatCdf(driverNet) : '—',
                  style: const TextStyle(
                    fontWeight: FontWeight.bold,
                    color: MovaColors.green,
                    fontSize: 22,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  driverNet != null
                      ? DriverEarningsDisplay.deliveryNetLabel(
                          data: widget.offer,
                          type: widget.offer['type']?.toString(),
                        )
                      : tr('Revenu net indisponible'),
                  style: TextStyle(color: MovaColors.textSecondary.withValues(alpha: 0.9), fontSize: 12),
                ),
                const SizedBox(height: 10),
                if (_pickupDistanceKm != null)
                  _distanceRow(
                    Icons.near_me,
                    'Vous → prise en charge',
                    GeoUtils.formatDistanceKm(_pickupDistanceKm!),
                    _pickupEtaMin,
                  ),
                if (tripKm != null) ...[
                  const SizedBox(height: 6),
                  _distanceRow(
                    Icons.route,
                    'Trajet livraison',
                    GeoUtils.formatDistanceKm(tripKm),
                    GeoUtils.etaMinutesFromDistanceKm(tripKm),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 16),
          Text(
            trf('Expire dans {_countdown} s', {'_countdown': _countdown}),
            textAlign: TextAlign.center,
            style: const TextStyle(color: MovaColors.orange, fontWeight: FontWeight.w600),
          ),
          if (_error != null) ...[
            const SizedBox(height: 16),
            MovaErrorBanner(message: _error!),
          ],
          const SizedBox(height: 16),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              VoiceCommandButton(
                onText: _onOfferVoice,
                hint: tr('Dites « accepter » ou « refuser »'),
                autoListen: kDriverVoiceAutoListen && DriverAlertPrefs.voiceAutoListen,
                autoListenFor: Duration(seconds: kDriverVoiceAutoListenSeconds),
                onAutoListenChanged: _onAutoListenChanged,
              ),
              Flexible(
                child: Text(
                  _voiceListening ? tr('Je vous écoute : « accepter » ou « refuser »') : tr('Répondre à la voix'),
                  style: TextStyle(
                    color: _voiceListening ? MovaColors.violet : MovaColors.textSecondary,
                    fontSize: 13,
                    fontWeight: _voiceListening ? FontWeight.w600 : FontWeight.normal,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          MovaButton(
            label: tr('Accepter la livraison'),
            isLoading: _loading,
            icon: Icons.delivery_dining,
            onPressed: _loading ? null : _accept,
          ),
          const SizedBox(height: 12),
          MovaButton(
            label: tr('Refuser'),
            isSecondary: true,
            onPressed: _loading ? null : _reject,
          ),
        ],
      ),
    );
  }

  Widget _distanceRow(IconData icon, String label, String distance, int? etaMin) {
    return Row(
      children: [
        Icon(icon, size: 18, color: MovaColors.orange),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            '$label : $distance${etaMin != null ? trf(' · ~{etaMin} min', {'etaMin': etaMin}) : ''}',
            style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
          ),
        ),
      ],
    );
  }
}
