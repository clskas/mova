import '../../core/config/dual_currency.dart';
import '../../core/i18n/i18n.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:latlong2/latlong.dart';
import '../billing/cash_paid_claim_button.dart';
import '../../core/api/api_client.dart';
import '../../core/api/network_quality.dart';
import '../../core/voice/voice_command_button.dart';
import '../passenger/passenger_voice_announcer.dart';
import '../../core/config/test_runtime_config.dart';
import '../../core/location/destination_coords.dart';
import '../../core/location/location_service.dart';
import '../../core/widgets/destination_coord_panel.dart';
import '../../core/widgets/saved_places_bar.dart';
import '../../core/location/saved_places_store.dart';
import '../../core/location/service_area_location.dart';
import '../../core/location/service_area_prefs.dart';
import '../../core/location/service_areas.dart';
import '../../core/config/client_apps_config.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/geo_autocomplete_field.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../../widgets/promo_code_field.dart';
import 'matching_screen.dart';
import 'tracking_screen.dart';
import '../geo/suggest_place_screen.dart';
import 'widgets/mova_ride_map.dart';
import 'widgets/passenger_count_selector.dart';
import 'widgets/vehicle_selector.dart';
import '../growth/growth_widgets.dart';
import '../growth/growth_lot2_widgets.dart';
import '../../core/cache/user_profile_cache.dart';

class BookingScreen extends ConsumerStatefulWidget {
  const BookingScreen({
    super.key,
    this.initialPickupAddress,
    this.initialDropoffAddress,
    this.initialVehicleType,
    this.initialDropoffLat,
    this.initialDropoffLng,
  });

  final String? initialPickupAddress;
  final String? initialDropoffAddress;
  final String? initialVehicleType;
  final double? initialDropoffLat;
  final double? initialDropoffLng;

  @override
  ConsumerState<BookingScreen> createState() => _BookingScreenState();
}

class _BookingScreenState extends ConsumerState<BookingScreen> {
  final _pickupController = TextEditingController(text: tr('Ma position'));
  final _destinationController = TextEditingController();
  final _promoController = TextEditingController();

  String _vehicleType = 'MOTO_TAXI';
  LatLng _pickup = ServiceAreaLocation.defaultCenter;
  LatLng? _dropoff;
  bool _dropoffFromSuggestion = false;
  bool _dropoffFromManualCoords = false;
  Map<String, VehicleEstimate> _estimates = {};
  Map<String, Map<String, dynamic>> _estimateDetails = {};
  Map<String, dynamic>? _selectedEstimate;
  bool _loadingEstimate = false;
  bool _loadingConfirm = false;
  bool _loadingGps = false;
  String? _error;
  String? _validationError;
  bool _pickupFromGps = true;
  bool _pickupFromSuggestion = false;
  bool _roundTrip = false;
  bool _sharedPool = false;
  /// Admin switch (client-config features.passengerCountEnabled); hidden until confirmed on.
  bool _passengerCountEnabled = false;
  int _passengerCount = 1;
  /// Admin switch « gamme Familiale » (6–8 places); hidden until confirmed on.
  bool _familialeEnabled = false;

  /// Admin switch « gamme Tricycle » (tricycle à passagers, 1–3 places).
  bool _tricycleEnabled = false;
  /// Admin → Automatisations (prix proposé, chauffeure femme…).
  GrowthConfig _growth = GrowthConfig.empty;
  int? _proposedFare;
  bool _womenOnly = false;
  bool _isWoman = false;
  bool _forOther = false;
  bool _insurance = false;
  final _riderNameController = TextEditingController();
  final _riderPhoneController = TextEditingController();
  List<Map<String, dynamic>> _poiPlaces = [];
  String? _poiCategoryFilter;
  int _poiLoadGeneration = 0;
  List<Map<String, dynamic>> _nearbyVehicles = [];
  List<Map<String, dynamic>> _userCatalog = [];
  int _nearbyLoadGeneration = 0;
  Timer? _nearbyPollTimer;
  late final PollGuard _polls = PollGuard(ref.read(apiClientProvider).networkQuality);

  static const _poiFilters = [
    (null, 'Tous'),
    ('MARKET', 'Marchés'),
    ('HOSPITAL', 'Hôpitaux'),
    ('UNIVERSITY', 'Universités'),
    ('PHARMACY', 'Pharmacies'),
  ];

  @override
  void initState() {
    super.initState();
    if (widget.initialPickupAddress != null && widget.initialPickupAddress!.trim().isNotEmpty) {
      _pickupController.text = widget.initialPickupAddress!.trim();
      _pickupFromGps = false;
    }
    if (widget.initialDropoffAddress != null && widget.initialDropoffAddress!.trim().isNotEmpty) {
      _destinationController.text = widget.initialDropoffAddress!.trim();
    }
    if (widget.initialVehicleType != null && widget.initialVehicleType!.trim().isNotEmpty) {
      _vehicleType = MarketConfig.normalizeVehicleType(widget.initialVehicleType!);
    }
    final initLat = widget.initialDropoffLat;
    final initLng = widget.initialDropoffLng;
    if (initLat != null && initLng != null) {
      _dropoff = LatLng(initLat, initLng);
      _dropoffFromManualCoords = true;
      if (_destinationController.text.trim().isEmpty) {
        _destinationController.text = LocationService.coordsLabel(_dropoff!);
      }
    }
    if (!movaDisableAutoGps && widget.initialPickupAddress == null) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _useMyLocation());
    } else {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _loadNearbyPoi();
        _loadNearbyVehicles();
      });
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _checkUnpaidRide();
      _loadUserCatalog();
      _loadFeatureFlags();
    });
    _nearbyPollTimer = Timer.periodic(const Duration(seconds: 12), (_) => _polls.run('nearby', _loadNearbyVehicles, weakEvery: const Duration(seconds: 40)));
  }

  Future<void> _loadFeatureFlags() async {
    final result = await ref.read(apiClientProvider).get('/public/client-config');
    if (!mounted) return;
    if (result case Success(:final data)) {
      final growth = GrowthConfig.from(data['growth']);
      final snap = await UserProfileCache.load();
      if (!mounted) return;
      setState(() {
        _growth = growth;
        _isWoman = snap.profile?['gender'] == 'F';
        if (!growth.on('priceOffer')) _proposedFare = null;
        if (!growth.on('womenPreference')) _womenOnly = false;
      });
      final seats = data['seatLimits'];
      if (seats is Map) applySeatLimits(Map<String, dynamic>.from(seats));
      final enabled = passengerCountFeatureEnabled(data['features']);
      final familiale = familialeFeatureEnabled(data['features']);
      final familialeChanged = familiale != _familialeEnabled;
      final tricycle = tricycleFeatureEnabled(data['features']);
      final tricycleChanged = tricycle != _tricycleEnabled;
      if (enabled != _passengerCountEnabled || familialeChanged || tricycleChanged) {
        setState(() {
          _passengerCountEnabled = enabled;
          _familialeEnabled = familiale;
          _tricycleEnabled = tricycle;
          if (!tricycle && _vehicleType == 'TRICYCLE') {
            _vehicleType = 'STANDARD';
            _selectedEstimate = _estimateDetails['STANDARD'];
          }
          if (!enabled) _passengerCount = 1;
          if (!familiale && _vehicleType == 'FAMILIALE') {
            _vehicleType = 'STANDARD';
            _selectedEstimate = _estimateDetails['STANDARD'];
          }
          if (_passengerCount > _passengerMax) _passengerCount = _passengerMax;
        });
        if ((familialeChanged || tricycleChanged) && (_dropoff != null || _destinationController.text.trim().isNotEmpty)) {
          unawaited(_fetchAllEstimates());
        }
      }
    }
  }

  /// Familiale is offered for exclusive rides only (Pool books seats, not a vehicle).
  bool get _showFamiliale => _familialeEnabled && !_sharedPool;

  /// Tricycle is offered for exclusive rides only, like Familiale.
  bool get _showTricycle => _tricycleEnabled && !_sharedPool;

  /// A tricycle carries 3; without Familiale every car is a 4-seat car.
  int get _passengerMax {
    if (_vehicleType == 'TRICYCLE') return kTricyclePassengerLimit;
    return _showFamiliale ? kMaxRidePassengerCount : kCarPassengerLimit;
  }

  String? get _passengerNote {
    if (_vehicleType == 'TRICYCLE' && _passengerCount >= kTricyclePassengerLimit) {
      return trf('Tricycle : {n} passagers maximum.', {'n': kTricyclePassengerLimit});
    }
    if (_vehicleType != 'FAMILIALE' || _passengerCount <= kCarPassengerLimit) return null;
    if (_passengerCount > defaultPassengerSeats('FAMILIALE')) {
      return trf('Gamme Familiale : seuls les véhicules de {_passengerCount} places recevront la course, l\'attente peut être plus longue.', {'_passengerCount': _passengerCount});
    }
    return trf('Plus de {car} passagers : gamme Familiale ({min} à {max} places) sélectionnée.', {
      'car': kCarPassengerLimit,
      'min': kFamilialeMinSeats,
      'max': kFamilialeMaxSeats,
    });
  }

  /// Voice order: the sentence is understood on the server (places + vehicle), the screen is
  /// filled in, and the passenger still checks the price and confirms.
  Future<void> _onVoiceOrder(String text) async {
    final api = ref.read(apiClientProvider);
    final result = await api.post('/rides/voice-parse', {
      'text': text,
      'city': _autocompleteCity,
      'lat': _pickup.latitude,
      'lng': _pickup.longitude,
    });
    if (!mounted) return;
    void say(String m) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(m)));
    switch (result) {
      case Failure(:final error):
        say(error.message);
        return;
      case Success(:final data):
        if (data['available'] != true) {
          say(data['message']?.toString() ?? tr('Commande vocale indisponible. Tapez votre destination.'));
          return;
        }
        final vt = data['vehicleType']?.toString() ?? '';
        if (vt.isNotEmpty) setState(() => _vehicleType = MarketConfig.normalizeVehicleType(vt));
        final pc = (data['passengerCount'] as num?)?.toInt();
        if (pc != null && pc > 1 && _passengerCountEnabled) _onPassengerCountChanged(pc.clamp(1, _passengerMax));
        List<Map<String, dynamic>> list(Object? raw) =>
            raw is List ? raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const [];
        final pickups = list(data['pickupCandidates']);
        if (pickups.isNotEmpty) {
          final p = await _chooseVoicePlace(tr('Départ'), pickups);
          if (p != null && mounted) _onPickupSuggestionSelected(p);
        }
        final dropoffs = list(data['dropoffCandidates']);
        if (dropoffs.isNotEmpty) {
          final d = await _chooseVoicePlace(tr('Destination'), dropoffs);
          if (d != null && mounted) _onDestinationSuggestionSelected(d);
        }
        final clarification = data['clarification']?.toString() ?? '';
        if (clarification.isNotEmpty) {
          say(clarification);
        } else if (dropoffs.isNotEmpty) {
          say(tr('Vérifiez le trajet et le prix, puis confirmez.'));
        }
    }
  }

  Future<Map<String, dynamic>?> _chooseVoicePlace(String title, List<Map<String, dynamic>> places) async {
    if (places.length == 1) return places.first;
    return showModalBottomSheet<Map<String, dynamic>>(
      context: context,
      builder: (ctx) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            ListTile(title: Text(trf('{title} : lequel ?', {'title': title}), style: const TextStyle(fontWeight: FontWeight.bold))),
            ...places.map(
              (p) => ListTile(
                leading: const Icon(Icons.place_outlined),
                title: Text(p['label']?.toString() ?? ''),
                subtitle: Text(p['address']?.toString() ?? ''),
                onTap: () => Navigator.pop(ctx, p),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 5+ passengers move a Standard / Confort / VIP booking to Familiale.
  void _onPassengerCountChanged(int n) {
    final upgrade = n > kCarPassengerLimit && isFourSeatGamme(_vehicleType) && _showFamiliale;
    setState(() {
      _passengerCount = n;
      if (upgrade) {
        _vehicleType = 'FAMILIALE';
        _selectedEstimate = _estimateDetails['FAMILIALE'];
      }
    });
    unawaited(_loadNearbyVehicles());
  }

  /// Group size sent to the API: only for exclusive car rides with the feature on.
  int get _effectivePassengerCount =>
      _passengerCountEnabled && _vehicleCategory == 'TAXI' && !_sharedPool ? _passengerCount : 1;

  Future<void> _loadUserCatalog() async {
    final chips = await SavedPlacesStore.chips();
    if (!mounted) return;
    setState(() => _userCatalog = chips.map((p) => p.toSuggestion()).toList());
  }

  Future<void> _loadNearbyPoi() async {
    if (!mounted) return;
    final generation = ++_poiLoadGeneration;
    final city = ServiceAreas.cityNameForCoords(_pickup);
    final result = await ref.read(apiClientProvider).geoPlaces(
      city: city,
      category: _poiCategoryFilter,
      lat: _pickup.latitude,
      lng: _pickup.longitude,
      radiusKm: _poiCategoryFilter == null ? 8 : 15,
      skipCache: true,
    );
    if (!mounted || generation != _poiLoadGeneration) return;
    if (result case Success(:final data)) {
      setState(() => _poiPlaces = data);
    }
  }

  Future<void> _checkUnpaidRide() async {
    final api = ref.read(apiClientProvider);
    final result = await api.getUnpaidRide();
    if (!mounted) return;
    if (result case Success(:final data?) when data['id'] != null) {
      final rideId = data['id'].toString();
      final amount = (data['finalFareCdf'] ?? data['estimatedFareCdf'] ?? 0) as int;
      final cashDispute = data['cashDisputed'] == true;
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(cashDispute ? tr('Litige : espèces non reçues') : tr('Paiement en attente')),
          content: Text(
            cashDispute
                ? tr('Le chauffeur a signalé ne pas avoir reçu les espèces de cette course. '
                    'Ce n’est pas une alerte SOS. Réglez ce litige (ou contactez le support) avant de commander.')
                : tr('Votre dernière course n\'est pas encore réglée dans l\'application. Vous avez déjà payé le chauffeur en espèces ? Appuyez sur « Payer maintenant » puis choisissez « Espèces » : rien ne sera prélevé, le chauffeur confirmera.'),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('Fermer'))),
            if (cashDispute)
              TextButton(
                onPressed: () async {
                  final type = data['type']?.toString().toUpperCase();
                  final paymentRef = data['paymentReferenceId']?.toString();
                  final claim = type == 'RIDE_SHARE' && paymentRef != null && paymentRef.isNotEmpty
                      ? await api.claimCashPaidService('RIDE_SHARE', paymentRef)
                      : await api.claimCashPaidRide(rideId);
                  if (!ctx.mounted) return;
                  Navigator.pop(ctx);
                  if (!context.mounted) return;
                  await showCashClaimResult(
                    context: context,
                    claim: claim,
                    onClaimed: () {},
                  );
                },
                child: Text(tr('J\'ai payé en espèces')),
              ),
            FilledButton(
              onPressed: () {
                Navigator.pop(ctx);
                Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => TrackingScreen(
                      rideId: rideId,
                      estimatedFareCdf: amount,
                    ),
                  ),
                );
              },
              child: Text(tr('Payer maintenant')),
            ),
          ],
        ),
      );
    }
  }

  @override
  void dispose() {
    _nearbyPollTimer?.cancel();
    _pickupController.dispose();
    _riderNameController.dispose();
    _riderPhoneController.dispose();
    _destinationController.dispose();
    _promoController.dispose();
    super.dispose();
  }

  String get _vehicleCategory => MarketConfig.vehicleCategory(_vehicleType);

  Future<void> _loadNearbyVehicles() async {
    // Called after awaits (position, estimates): the screen may be closed by then (Sentry SENGA-MOBILE-2).
    if (!mounted) return;
    final generation = ++_nearbyLoadGeneration;
    final result = await ref.read(apiClientProvider).nearbyRideVehicles(
          lat: _pickup.latitude,
          lng: _pickup.longitude,
          vehicleType: _vehicleType,
          passengerCount: _effectivePassengerCount,
        );
    if (!mounted || generation != _nearbyLoadGeneration) return;
    if (result case Success(:final data)) {
      setState(() => _nearbyVehicles = data);
    }
  }

  String get _autocompleteCity => ServiceAreas.autocompleteCity(
        coords: _pickup,
        preferredArea: ref.read(selectedServiceAreaProvider),
      );

  void _onPickupSuggestionSelected(Map<String, dynamic> suggestion) {
    final label = suggestion['label']?.toString() ??
        suggestion['address']?.toString() ??
        '';
    final lat = (suggestion['lat'] as num?)?.toDouble();
    final lng = (suggestion['lng'] as num?)?.toDouble();
    if (lat == null || lng == null) return;
    setState(() {
      _pickup = ServiceAreaLocation.ensureInServiceArea(LatLng(lat, lng), address: label);
      _pickupController.text = label;
      _pickupFromSuggestion = true;
      _pickupFromGps = false;
      _selectedEstimate = null;
      _estimates = {};
    });
    if (_destinationController.text.trim().isNotEmpty) {
      _fetchAllEstimates();
    }
    _loadNearbyPoi();
    _loadNearbyVehicles();
  }

  void _onPickupUserInput() {
    setState(() {
      _pickupFromGps = false;
      _pickupFromSuggestion = false;
      _validationError = null;
      _selectedEstimate = null;
      _estimates = {};
    });
  }

  void _onDestinationUserInput() {
    setState(() {
      _selectedEstimate = null;
      _estimates = {};
      _dropoff = null;
      _dropoffFromSuggestion = false;
      _dropoffFromManualCoords = false;
    });
  }

  void _onDestinationSuggestionSelected(Map<String, dynamic> suggestion) {
    final label = suggestion['label']?.toString() ??
        suggestion['address']?.toString() ??
        '';
    _destinationController.text = label;
    _dropoff = ServiceAreaLocation.ensureInServiceArea(
      LatLng(
        (suggestion['lat'] as num?)?.toDouble() ?? MarketConfig.defaultLat - 0.03,
        (suggestion['lng'] as num?)?.toDouble() ?? MarketConfig.defaultLng + 0.04,
      ),
      address: label,
    );
    setState(() {
      _dropoffFromSuggestion = true;
      _dropoffFromManualCoords = false;
    });
    _fetchAllEstimates();
  }

  int get _visiblePoiCount => _poiPlaces.length;

  void _setDropoffFromCoords(LatLng coords, String label) {
    _dropoff = ServiceAreaLocation.ensureInServiceArea(coords, address: label);
    _destinationController.text = label;
    setState(() {
      _dropoffFromSuggestion = false;
      _dropoffFromManualCoords = true;
      _selectedEstimate = null;
      _estimates = {};
    });
    _fetchAllEstimates();
  }

  void _applySavedPlace(SavedPlace place) {
    _setDropoffFromCoords(place.coords, place.name);
  }

  Future<void> _nameMapPin(LatLng raw) async {
    if (!ServiceAreaLocation.isInBounds(raw)) {
      if (mounted) setState(() => _validationError = ServiceAreaLocation.outOfAreaMessage());
      return;
    }
    _setDropoffFromCoords(raw, LocationService.coordsLabel(raw));
    if (!mounted) return;
    await SuggestPlaceScreen.open(
      context,
      lat: raw.latitude,
      lng: raw.longitude,
      city: ServiceAreas.cityNameForCoords(raw),
      address: LocationService.coordsLabel(raw),
    );
    if (!mounted) return;
    await _loadUserCatalog();
  }

  Future<void> _onMapDropoffTap(LatLng raw) async {
    if (!ServiceAreaLocation.isInBounds(raw)) {
      if (mounted) setState(() => _validationError = ServiceAreaLocation.outOfAreaMessage());
      return;
    }
    final coords = raw;
    _setDropoffFromCoords(coords, LocationService.coordsLabel(coords));
    final label = await ServiceAreaLocation.labelForCoords(coords);
    if (!mounted || !_dropoffFromManualCoords) return;
    _destinationController.text = label;
    setState(() {});
  }

  Future<void> _useMyLocation() async {
    setState(() {
      _loadingGps = true;
      _validationError = null;
    });
    final result = await LocationService.getCurrentLocation();
    if (!mounted) return;
    if (result == null) {
      setState(() {
        _loadingGps = false;
        _validationError =
            tr('Impossible d\'obtenir votre position. Activez le GPS et autorisez la localisation.');
      });
      return;
    }
    setState(() {
      _loadingGps = false;
      _pickup = ServiceAreaLocation.ensureInServiceArea(
        result.position,
        address: result.label,
      );
      _pickupController.text = result.label;
      _pickupFromGps = true;
      _pickupFromSuggestion = false;
      _selectedEstimate = null;
      _estimates = {};
    });
    if (_destinationController.text.trim().isNotEmpty) {
      await _fetchAllEstimates();
    }
    await _loadNearbyPoi();
    await _loadNearbyVehicles();
  }

  Future<String?> _resolveCoords() async {
    if (!_pickupFromGps) {
      if (_pickupFromSuggestion && ServiceAreaLocation.isInBounds(_pickup)) {
        _pickup = ServiceAreaLocation.ensureInServiceArea(
          _pickup,
          address: _pickupController.text,
        );
      } else {
        var resolved = ServiceAreaLocation.coordsFromAddress(
          _pickupController.text,
          near: _pickup,
        );
        if (!ServiceAreaLocation.isInBounds(resolved)) {
          final api = ref.read(apiClientProvider);
          final result = await api.geoAutocomplete(
            _pickupController.text.trim(),
            city: ServiceAreas.cityNameForCoords(_pickup),
            lat: _pickup.latitude,
            lng: _pickup.longitude,
          );
          if (result case Success(:final data) when data.isNotEmpty) {
            final s = data.first;
            resolved = LatLng(
              (s['lat'] as num?)?.toDouble() ?? MarketConfig.defaultLat,
              (s['lng'] as num?)?.toDouble() ?? MarketConfig.defaultLng,
            );
            if (ServiceAreaLocation.isInBounds(resolved)) {
              _pickup = resolved;
              _pickupFromSuggestion = true;
            } else {
              return tr('Point de départ hors zone SENGA.');
            }
          } else {
            return tr('Adresse de départ introuvable — choisissez une suggestion ou utilisez le GPS.');
          }
        }
        _pickup = ServiceAreaLocation.ensureInServiceArea(
          resolved,
          address: _pickupController.text,
        );
      }
    } else {
      _pickup = ServiceAreaLocation.ensureInServiceArea(
        _pickup,
        address: _pickupController.text,
      );
    }

    if (_dropoffFromManualCoords && _dropoff != null && ServiceAreaLocation.isInBounds(_dropoff!)) {
      return null;
    }

    final fromTextCoords = DestinationCoords.parseText(_destinationController.text);
    if (fromTextCoords != null && ServiceAreaLocation.isInBounds(fromTextCoords)) {
      _dropoff = fromTextCoords;
      _dropoffFromManualCoords = true;
      _dropoffFromSuggestion = false;
      return null;
    }

    if (_dropoff == null || !ServiceAreaLocation.isInBounds(_dropoff!)) {
      var resolved = ServiceAreaLocation.coordsFromAddress(
        _destinationController.text,
        near: _pickup,
      );
      if (!ServiceAreaLocation.destinationInServiceArea(
        _destinationController.text,
        coords: resolved,
        fromSuggestion: _dropoffFromSuggestion,
      )) {
        final api = ref.read(apiClientProvider);
        final result = await api.geoAutocomplete(
          _destinationController.text.trim(),
          city: ServiceAreas.cityNameForCoords(_pickup),
          lat: _pickup.latitude,
          lng: _pickup.longitude,
        );
        if (result case Success(:final data) when data.isNotEmpty) {
          final s = data.first;
          resolved = LatLng(
            (s['lat'] as num?)?.toDouble() ?? MarketConfig.defaultLat,
            (s['lng'] as num?)?.toDouble() ?? MarketConfig.defaultLng,
          );
          if (ServiceAreaLocation.isInBounds(resolved)) {
            _dropoff = resolved;
            _dropoffFromSuggestion = true;
            return null;
          }
        }
        return ServiceAreaLocation.outOfAreaMessage();
      }
      _dropoff = ServiceAreaLocation.ensureInServiceArea(
        resolved,
        address: _destinationController.text,
      );
    } else if (!ServiceAreaLocation.destinationInServiceArea(
      _destinationController.text,
      coords: _dropoff,
      fromSuggestion: _dropoffFromSuggestion,
    )) {
      return ServiceAreaLocation.outOfAreaMessage();
    }
    return null;
  }

  Map<String, dynamic> _estimatePayload(String vehicleType) {
    final dropoff = _dropoff ?? ServiceAreaLocation.defaultDropoffOffset(near: _pickup);
    return {
      'pickupLat': _pickup.latitude,
      'pickupLng': _pickup.longitude,
      'dropoffLat': dropoff.latitude,
      'dropoffLng': dropoff.longitude,
      'vehicleType': MarketConfig.apiVehicleType(vehicleType),
      if (_promoController.text.trim().isNotEmpty) 'promoCode': _promoController.text.trim(),
      if (_roundTrip) 'roundTrip': true,
    };
  }

  String? _validate() {
    if (_pickupController.text.trim().isEmpty) {
      return tr('Indiquez le point de départ.');
    }
    if (_destinationController.text.trim().isEmpty) {
      return tr('Indiquez votre destination.');
    }
    return null;
  }

  Future<void> _fetchAllEstimates() async {
    if (!mounted) return;
    final validation = _validate();
    if (validation != null) {
      setState(() => _validationError = validation);
      return;
    }
    setState(() {
      _loadingEstimate = true;
      _error = null;
      _validationError = null;
      _estimates = {
        for (final v in MarketConfig.bookableVehicleTypes(includeFamiliale: _showFamiliale, includeTricycle: _showTricycle))
          v.id: VehicleEstimate(vehicleType: v.id, loading: true),
      };
    });
    try {
      final coordError = await _resolveCoords();
      if (!mounted) return;
      if (coordError != null) {
        setState(() {
          _loadingEstimate = false;
          _validationError = coordError;
          _estimates = {};
        });
        return;
      }

      final api = ref.read(apiClientProvider);
      await api.checkHealth();

      final results = await Future.wait(
        MarketConfig.bookableVehicleTypes(includeFamiliale: _showFamiliale, includeTricycle: _showTricycle).map((v) async {
          final payload = _estimatePayload(v.id);
          final usePool = _sharedPool && MarketConfig.vehicleCategory(v.id) == 'TAXI';
          final result = usePool
              ? await api.estimateSharedRide(payload)
              : await api.post('/rides/estimate', payload);
          return (v.id, result);
        }),
      );

      if (!mounted) return;
      final estimates = <String, VehicleEstimate>{};
      Map<String, dynamic>? selectedData;
      String? errorMessage;
      for (final (type, result) in results) {
        switch (result) {
          case Success(:final data):
            final price = (data['estimatedFareCdf'] ?? data['estimatedPriceCdf']) as int?;
            final enriched = Map<String, dynamic>.from(data);
            estimates[type] = VehicleEstimate(vehicleType: type, priceCdf: price);
            _estimateDetails[type] = enriched;
            if (type == _vehicleType) selectedData = enriched;
          case Failure(:final error):
            estimates[type] = VehicleEstimate(vehicleType: type);
            errorMessage ??= error.message;
        }
      }
      if (selectedData == null) {
        errorMessage ??= tr('Estimation indisponible. Réessayez.');
      }

      setState(() {
        _loadingEstimate = false;
        _estimates = estimates;
        _selectedEstimate = selectedData;
        _error = selectedData == null ? errorMessage : null;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loadingEstimate = false;
        _estimates = {};
        _error = tr('Estimation indisponible. Réessayez.');
      });
    }
  }

  void _onVehicleSelected(String type) {
    final normalized = MarketConfig.normalizeVehicleType(type);
    final capped = isFourSeatGamme(normalized) && _passengerCount > kCarPassengerLimit;
    final tricycleCapped = normalized == 'TRICYCLE' && _passengerCount > kTricyclePassengerLimit;
    setState(() {
      _vehicleType = normalized;
      _selectedEstimate = _estimateDetails[normalized];
      if (capped) _passengerCount = kCarPassengerLimit;
      if (tricycleCapped) _passengerCount = kTricyclePassengerLimit;
    });
    if ((capped || tricycleCapped) && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            tricycleCapped
                ? trf('Tricycle : {n} passagers maximum.', {'n': kTricyclePassengerLimit})
                : trf('Standard, Confort et VIP : {car} passagers maximum. Pour {from} à {to}, choisissez Familiale.', {
                    'car': kCarPassengerLimit,
                    'from': kCarPassengerLimit + 1,
                    'to': kFamilialeMaxSeats,
                  }),
          ),
        ),
      );
    }
    _loadNearbyVehicles();
  }

  void _onCategorySelected(String category) {
    if (MarketConfig.vehicleCategory(_vehicleType) == category) return;
    _onVehicleSelected(MarketConfig.defaultTypeForCategory(category));
  }

  String _selectedVehicleLabel() {
    for (final v in MarketConfig.vehicleTypes) {
      if (v.id == MarketConfig.normalizeVehicleType(_vehicleType)) return v.label;
    }
    return _vehicleType;
  }

  Future<void> _confirmRide() async {
    final validation = _validate();
    if (validation != null) {
      setState(() => _validationError = validation);
      return;
    }
    if (_selectedEstimate == null) {
      await _fetchAllEstimates();
      if (_selectedEstimate == null) {
        setState(() => _validationError = tr('Estimation indisponible. Réessayez.'));
        return;
      }
    }

    final coordError = await _resolveCoords();
    if (!mounted) return;
    if (coordError != null) {
      setState(() => _validationError = coordError);
      return;
    }

    setState(() {
      _loadingConfirm = true;
      _error = null;
      _validationError = null;
    });

    final api = ref.read(apiClientProvider);
    final usePool = _sharedPool && MarketConfig.vehicleCategory(_vehicleType) == 'TAXI';
    final result = usePool
        ? await api.requestSharedRide({
            ..._estimatePayload(_vehicleType),
            'vehicleType': MarketConfig.apiVehicleType(_vehicleType),
            'pickupAddress': _pickupController.text.trim(),
            'dropoffAddress': _destinationController.text.trim(),
            'seats': 1,
          })
        : await api.createRide({
            ..._estimatePayload(_vehicleType),
            'vehicleType': MarketConfig.apiVehicleType(_vehicleType),
            'pickupAddress': _pickupController.text.trim(),
            'dropoffAddress': _destinationController.text.trim(),
            if (_effectivePassengerCount > 1) 'passengerCount': _effectivePassengerCount,
            if (_proposedFare != null) 'proposedFareCdf': _proposedFare,
            if (_womenOnly) 'womenDriverOnly': true,
            if (_forOther && _riderPhoneController.text.trim().isNotEmpty) ...{
              'riderPhone': _riderPhoneController.text.trim(),
              'riderName': _riderNameController.text.trim(),
            },
            if (_insurance) 'insurance': true,
          });

    if (!mounted) return;
    setState(() => _loadingConfirm = false);

    switch (result) {
      case Success(:final data):
        final ride = data['ride'] is Map
            ? Map<String, dynamic>.from(data['ride'] as Map)
            : data;
        final rideId = (ride['id'] ?? data['id'])?.toString();
        final fare = (_selectedEstimate?['estimatedFareCdf'] ??
                _selectedEstimate?['estimatedPriceCdf']) as int? ??
            0;
        if (rideId != null) {
          final joined = data['joined'] == true;
          final hasDriver = (ride['driverId'] ?? data['driverId'])?.toString().isNotEmpty == true;
          // Pool déjà rattaché à un chauffeur → suivi direct (pas de nouvelle recherche).
          if (joined && hasDriver) {
            Navigator.pushReplacement(
              context,
              MaterialPageRoute(
                builder: (_) => TrackingScreen(
                  rideId: rideId,
                  estimatedFareCdf: fare,
                ),
              ),
            );
          } else {
            Navigator.pushReplacement(
              context,
              MaterialPageRoute(
                builder: (_) => MatchingScreen(
                  rideId: rideId,
                  pickupAddress: _pickupController.text.trim(),
                  dropoffAddress: _destinationController.text.trim(),
                  estimatedFareCdf: (!usePool ? _proposedFare : null) ?? fare,
                  proposedPrice: !usePool && _proposedFare != null,
                ),
              ),
            );
          }
        }
      case Failure(:final error):
        setState(() => _error = error.message);
    }
  }

  String? get _peakLabel {
    // Server label: peak / night and « Forte demande » together.
    final label = _selectedEstimate?['surchargeLabel']?.toString();
    if (label != null && label.isNotEmpty) return tr(label);
    final multiplier = (_selectedEstimate?['surchargeMultiplier'] as num?)?.toDouble();
    if (multiplier != null && multiplier > 1.0) {
      final pct = ((multiplier - 1) * 100).round();
      return trf('Heure de pointe (+{pct} %)', {'pct': pct});
    }
    return _selectedEstimate?['peakHourLabel']?.toString();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final distance = (_selectedEstimate?['distanceKm'] as num?)?.toDouble();
    final duration = (_selectedEstimate?['durationMin'] ?? _selectedEstimate?['etaMinutes']) as num?;
    final total = (_selectedEstimate?['estimatedFareCdf'] ??
        _selectedEstimate?['estimatedPriceCdf']) as int?;
    final api = ref.read(apiClientProvider);
    final autocompleteCity = _autocompleteCity;

    return MovaScreen(
      title: tr('Taxi / Moto-taxi'),
      scrollable: false,
      padding: EdgeInsets.zero,
      actions: [
        IconButton(
          icon: const Icon(Icons.add_location_alt_outlined),
          tooltip: tr('Suggérer un lieu'),
          onPressed: () {
            Navigator.push(
              context,
              MaterialPageRoute(builder: (_) => const SuggestPlaceScreen()),
            );
          },
        ),
      ],
      child: MovaMapFormLayout(
        maxMapHeight: 320,
        mapBuilder: (height) => MovaRideMap(
          pickup: _pickup,
          dropoff: _dropoff,
          height: height,
          onDropoffTap: _onMapDropoffTap,
          onNamePlace: _nameMapPin,
          dropoffEditable: true,
          pickupLabel: _pickupController.text,
          dropoffLabel: _destinationController.text,
          places: _poiPlaces,
          placesCategoryFilter: _poiCategoryFilter,
          nearbyVehicles: _nearbyVehicles,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  ..._poiFilters.map((f) {
                  final selected = _poiCategoryFilter == f.$1;
                  return Padding(
                    padding: const EdgeInsets.only(right: 8, bottom: 8),
                    child: FilterChip(
                      label: Text(tr(f.$2)),
                      selected: selected,
                      onSelected: (on) {
                        setState(() => _poiCategoryFilter = on ? f.$1 : null);
                        _loadNearbyPoi();
                      },
                    ),
                  );
                }),
                  ActionChip(
                    avatar: const Icon(Icons.add_location_alt_outlined, size: 18, color: MovaColors.green),
                    label: Text(tr('Suggérer un lieu')),
                    onPressed: () {
                      Navigator.push(
                        context,
                        MaterialPageRoute(builder: (_) => const SuggestPlaceScreen()),
                      );
                    },
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                _poiPlaces.isEmpty
                    ? tr('Lieux d\'intérêt : aucun repère à proximité (rayon 8 km). Activez le GPS ou suggérez un lieu.')
                    : trf('Lieux sur la carte : {_visiblePoiCount} affiché(s) — filtrent les marqueurs orange uniquement.', {'_visiblePoiCount': _visiblePoiCount}),
                style: const TextStyle(fontSize: 11, color: MovaColors.textSecondary),
              ),
            ),
            SavedPlacesBar(
              onSelected: _applySavedPlace,
            ),
            GeoAutocompleteField(
              controller: _pickupController,
              api: api,
              city: autocompleteCity,
              category: _poiCategoryFilter,
              userCatalog: _userCatalog,
              proximityLat: _pickup.latitude,
              proximityLng: _pickup.longitude,
              label: tr('Départ'),
              hint: tr('Point de prise en charge'),
              prefixIcon: Icons.my_location,
              onUserInput: _onPickupUserInput,
              onSelected: _onPickupSuggestionSelected,
              suffixIcon: IconButton(
                icon: const Icon(Icons.gps_fixed, color: MovaColors.violet),
                tooltip: tr('Ma position'),
                onPressed: _loadingGps ? null : _useMyLocation,
              ),
            ),
            Align(
              alignment: Alignment.centerRight,
              child: Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  Flexible(
                    child: Text(
                      tr('Commander à la voix'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
                    ),
                  ),
                  VoiceCommandButton(
                    onText: _onVoiceOrder,
                    hint: tr('Dites par exemple : « une moto pour Limete, 7e rue »'),
                    // Micro automatique: opens by itself a few seconds on this screen.
                    autoListen: PassengerVoiceAnnouncer.autoListenActive,
                    autoListenFor: const Duration(seconds: 8),
                  ),
                ],
              ),
            ),
            GeoAutocompleteField(
              controller: _destinationController,
              api: api,
              city: autocompleteCity,
              category: _poiCategoryFilter,
              proximityLat: _pickup.latitude,
              proximityLng: _pickup.longitude,
              label: tr('Destination'),
              hint: tr('Ex: Goma, chez Mama X, ou pin sur la carte'),
              prefixIcon: Icons.place,
              userCatalog: _userCatalog,
              onUserInput: _onDestinationUserInput,
              onSelected: _onDestinationSuggestionSelected,
            ),
                  DestinationCoordPanel(
                    initialLat: _dropoff?.latitude,
                    initialLng: _dropoff?.longitude,
                    onApply: _setDropoffFromCoords,
                  ),
                  const SizedBox(height: 12),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(
                      tr('Aller-retour'),
                      style: TextStyle(fontWeight: FontWeight.w600),
                    ),
                    subtitle: Text(
                      tr('Même chauffeur : aller puis retour immédiat (tarif ≈ 2×)'),
                      style: TextStyle(fontSize: 12, color: MovaColors.textSecondary),
                    ),
                    value: _roundTrip,
                    onChanged: _sharedPool
                        ? null
                        : (v) {
                            setState(() => _roundTrip = v);
                            if (_dropoff != null || _destinationController.text.trim().isNotEmpty) {
                              unawaited(_fetchAllEstimates());
                            }
                          },
                  ),
                  if (_vehicleCategory == 'TAXI')
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        tr('Partagé (Pool)'),
                        style: TextStyle(fontWeight: FontWeight.w600),
                      ),
                      subtitle: Text(
                        tr('Tarif réduit SENGA : trajet partagé avec d\'autres passagers. '
                        'Le covoiturage planifié reste dans le menu Covoiturage.'),
                        style: TextStyle(fontSize: 12, color: MovaColors.textSecondary),
                      ),
                      value: _sharedPool,
                      onChanged: (v) {
                        setState(() {
                          _sharedPool = v;
                          if (v) _roundTrip = false;
                          if (v && (_vehicleType == 'FAMILIALE' || _vehicleType == 'TRICYCLE')) {
                            _vehicleType = 'STANDARD';
                            _selectedEstimate = _estimateDetails['STANDARD'];
                          }
                          if (_passengerCount > _passengerMax ||
                              (isFourSeatGamme(_vehicleType) && _passengerCount > kCarPassengerLimit)) {
                            _passengerCount = kCarPassengerLimit;
                          }
                        });
                        if (_dropoff != null || _destinationController.text.trim().isNotEmpty) {
                          unawaited(_fetchAllEstimates());
                        }
                      },
                    ),
                  const SizedBox(height: 8),
                  Text(tr('Taxi ou moto'), style: theme.textTheme.titleSmall),
                  const SizedBox(height: 8),
                  VehicleCategoryChips(
                    category: _vehicleCategory,
                    onSelected: _onCategorySelected,
                  ),
                  if (_nearbyVehicles.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        _vehicleCategory == 'MOTO'
                            ? trf('{length} moto(s) à proximité', {'length': _nearbyVehicles.length})
                            : trf('{length} taxi(s) à proximité', {'length': _nearbyVehicles.length}),
                        style: const TextStyle(fontSize: 11, color: MovaColors.textSecondary),
                      ),
                    ),
                  if (_vehicleCategory == 'TAXI') ...[
                    const SizedBox(height: 12),
                    Text(tr('Gamme'), style: theme.textTheme.titleSmall),
                    const SizedBox(height: 8),
                    VehicleSelector(
                      selected: _vehicleType,
                      estimates: _estimates,
                      onSelected: _onVehicleSelected,
                      types: MarketConfig.vehicleTypesForCategory(
                        'TAXI',
                        includeFamiliale: _showFamiliale,
                        includeTricycle: _showTricycle,
                      ),
                    ),
                    if (_passengerCountEnabled && !_sharedPool) ...[
                      const SizedBox(height: 12),
                      PassengerCountSelector(
                        count: _passengerCount,
                        max: _passengerMax,
                        note: _passengerNote,
                        onChanged: _onPassengerCountChanged,
                      ),
                    ],
                  ],
                  if (_selectedEstimate != null && !_sharedPool) ...[
                    const SizedBox(height: 12),
                    GrowthBookingOptions(
                      config: _growth,
                      estimateCdf: ((_selectedEstimate?['estimatedFareCdf'] ??
                              _selectedEstimate?['estimatedPriceCdf']) as num?)
                              ?.toInt() ??
                          0,
                      proposedCdf: _proposedFare,
                      onProposed: (v) => setState(() => _proposedFare = v),
                      showWomen: _growth.on('womenPreference') && _isWoman,
                      womenOnly: _womenOnly,
                      onWomenOnly: (v) => setState(() => _womenOnly = v),
                    ),
                    const SizedBox(height: 12),
                    FamilyInsuranceOptions(
                      config: _growth,
                      forOther: _forOther,
                      onForOther: (v) => setState(() => _forOther = v),
                      nameController: _riderNameController,
                      phoneController: _riderPhoneController,
                      insurance: _insurance,
                      onInsurance: (v) => setState(() => _insurance = v),
                    ),
                  ],
                  if (_selectedEstimate != null && total != null) ...[
                    const SizedBox(height: 16),
                    MovaCard(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  _roundTrip
                                      ? trf('Estimation aller-retour · {v1}', {'v1': _selectedVehicleLabel()})
                                      : 'Estimation · ${_selectedVehicleLabel()}',
                                  style: const TextStyle(fontSize: 16),
                                ),
                              ),
                              Flexible(
                                child: Text(
                                  DualCurrency.label(total),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  textAlign: TextAlign.end,
                                  style: const TextStyle(
                                    fontSize: 20,
                                    fontWeight: FontWeight.bold,
                                    color: MovaColors.green,
                                  ),
                                ),
                              ),
                            ],
                          ),
                          if (_roundTrip) ...[
                            const SizedBox(height: 4),
                            Text(
                              tr('Aller + retour (même chauffeur)'),
                              style: TextStyle(fontSize: 12, color: MovaColors.textSecondary),
                            ),
                          ],
                          if (_sharedPool) ...[
                            const SizedBox(height: 4),
                            Text(
                              (_selectedEstimate!['savingsCdf'] is num &&
                                      (_selectedEstimate!['savingsCdf'] as num) > 0)
                                  ? trf('Pool · économie {v1} vs course seule', {'v1': DualCurrency.label((_selectedEstimate!['savingsCdf'] as num).round())})
                                  : tr('Pool · tarif partagé'),
                              style: const TextStyle(fontSize: 12, color: MovaColors.green),
                            ),
                          ],
                          const SizedBox(height: 8),
                          _breakdownRow(
                            'Base',
                            (_selectedEstimate!['baseFareCdf'] as num?)?.toInt(),
                          ),
                          _breakdownRow(
                            'Distance',
                            (_selectedEstimate!['distanceFareCdf'] as num?)?.toInt(),
                          ),
                          _breakdownRow(
                            'Durée',
                            (_selectedEstimate!['durationFareCdf'] as num?)?.toInt(),
                          ),
                          if (((_selectedEstimate!['discountCdf'] as num?)?.toInt() ?? 0) > 0) ...[
                            _breakdownRow(
                              trf('Code promo{v1}', {'v1': _selectedEstimate!['promoCode'] != null ? ' (${_selectedEstimate!['promoCode']})' : ''}),
                              -((_selectedEstimate!['discountCdf'] as num).toInt()),
                            ),
                          ],
                          if (distance != null || duration != null) ...[
                            const Divider(height: 16),
                            Row(
                              children: [
                                if (distance != null) ...[
                                  const Icon(Icons.straighten, size: 16, color: MovaColors.textSecondary),
                                  const SizedBox(width: 4),
                                  Flexible(
                                    child: Text(
                                      '${distance.toStringAsFixed(1)} km',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  const SizedBox(width: 12),
                                ],
                                if (duration != null) ...[
                                  const Icon(Icons.schedule, size: 16, color: MovaColors.textSecondary),
                                  const SizedBox(width: 4),
                                  Flexible(
                                    child: Text(
                                      '${duration.ceil()} min',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          ],
                          if (_peakLabel != null) ...[
                            const SizedBox(height: 8),
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                              decoration: BoxDecoration(
                                color: MovaColors.orange.withValues(alpha: 0.12),
                                borderRadius: BorderRadius.circular(8),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  const Icon(Icons.access_time_filled, size: 14, color: MovaColors.orange),
                                  const SizedBox(width: 6),
                                  Text(
                                    _peakLabel!,
                                    style: const TextStyle(
                                      color: MovaColors.orange,
                                      fontWeight: FontWeight.w600,
                                      fontSize: 12,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                  if (_validationError != null) ...[
                    const SizedBox(height: 12),
                    MovaErrorBanner(message: _validationError!),
                  ],
                  const SizedBox(height: 16),
                  PromoCodeField(
                    controller: _promoController,
                    onChanged: () => setState(() {
                      _estimates = {};
                      _selectedEstimate = null;
                    }),
                  ),
                  if (_error != null) ...[
                    const SizedBox(height: 12),
                    MovaErrorBanner(message: _error!, onRetry: _fetchAllEstimates),
                  ],
                  const SizedBox(height: 16),
                  if (_selectedEstimate == null)
                    MovaButton(
                      label: tr('Estimer le prix'),
                      isLoading: _loadingEstimate,
                      icon: Icons.calculate_outlined,
                      onPressed: _loadingEstimate ? null : _fetchAllEstimates,
                    )
                  else
                    MovaButton(
                      label: tr('Confirmer la course'),
                      isLoading: _loadingConfirm,
                      icon: Icons.check_circle_outline,
                      onPressed: _loadingConfirm ? null : _confirmRide,
                    ),
          ],
        ),
      ),
    );
  }

  Widget _breakdownRow(String label, int? amount) {
    if (amount == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13)),
          Text(DualCurrency.label(amount), style: const TextStyle(fontSize: 13)),
        ],
      ),
    );
  }
}
