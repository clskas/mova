import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:latlong2/latlong.dart';
import '../../core/api/api_client.dart';
import '../../core/api/network_quality.dart';
import '../../core/billing/service_price_display.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/home/active_shipments_refresh.dart';
import '../../core/services/cancel_eligibility.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../passenger/passenger_alert_service.dart';
import '../booking/payment_screen.dart';
import '../billing/cash_paid_claim_button.dart';
import '../chat/chat_alert_service.dart';
import '../chat/delivery_chat_screen.dart';
import 'delivery_live_tracking.dart';
import 'delivery_payment_state.dart';
import 'widgets/delivery_tracking_map.dart';
import '../../core/i18n/i18n.dart';
import '../../core/voice/voice_command_button.dart';
import '../passenger/passenger_voice_announcer.dart';

class ParcelTrackingScreen extends ConsumerStatefulWidget {
  const ParcelTrackingScreen({super.key, required this.parcelId});

  final String parcelId;

  @override
  ConsumerState<ParcelTrackingScreen> createState() => _ParcelTrackingScreenState();
}

class _ParcelTrackingScreenState extends ConsumerState<ParcelTrackingScreen> {
  /// Micro automatique: opens by itself a few seconds after a key status (the voice
  /// announcement plays first, so the micro does not hear it).
  final VoiceAutoTrigger _voiceMoment = VoiceAutoTrigger();
  Timer? _voiceMomentTimer;

  void _voiceMomentFor(String status) {
    if (!PassengerVoiceAnnouncer.autoListenActive) return;
    if (!PassengerVoiceAnnouncer.isVoiceMoment(status, delivery: true)) return;
    _voiceMomentTimer?.cancel();
    _voiceMomentTimer = Timer(const Duration(seconds: 4), () {
      if (mounted) _voiceMoment.fire();
    });
  }

  Map<String, dynamic>? _delivery;
  bool _loading = true;
  bool _cancelling = false;
  bool _paymentNavigated = false;
  String? _error;
  Timer? _pollTimer;
  late final PollGuard _polls = PollGuard(ref.read(apiClientProvider).networkQuality);
  String? _lastStatus;
  bool _lastIsPaid = false;
  late final DeliveryLiveTracking _liveTracking;

  @override
  void initState() {
    super.initState();
    _liveTracking = DeliveryLiveTracking(
      deliveryId: widget.parcelId,
      ref: ref,
      setState: setState,
      mounted: () => mounted,
      onPaymentCompleted: _handlePaymentCompleted,
    );
    _load();
    _pollTimer = Timer.periodic(const Duration(seconds: 5), (_) => _polls.run('load', () => _load(silent: true)));
  }

  @override
  void dispose() {
    _voiceMomentTimer?.cancel();
    _pollTimer?.cancel();
    _liveTracking.dispose();
    super.dispose();
  }

  void _handlePaymentCompleted(Map<String, dynamic> payload) {
    if (!mounted) return;
    final wasPaid = deliveryIsPaid(_delivery);
    final method = payload['method']?.toString() ?? _delivery?['paymentMethod']?.toString();
    setState(() {
      _delivery = {
        ...?_delivery,
        'isPaid': true,
        'paymentStatus': payload['paymentStatus']?.toString() ?? 'COMPLETED',
        if (method != null) 'paymentMethod': method,
        'paymentReady': false,
      };
      _lastIsPaid = true;
    });
    if (!wasPaid) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(paymentConfirmedMessage(method: method))),
      );
    }
  }

  void _applyDeliveryPayload(Map<String, dynamic> data) {
    final merged = mergeDeliveryApiPayload(data);
    final hadPrevious = _delivery != null;
    final wasPaid = _lastIsPaid;
    final isPaid = deliveryIsPaid(merged);
    _delivery = merged;
    final newStatus = _delivery?['status']?.toString();
    if (newStatus != null && newStatus != _lastStatus) {
      _lastStatus = newStatus;
      PassengerAlertService.notifyDeliveryStatus(newStatus);
      _voiceMomentFor(newStatus);
    }
    if (hadPrevious && isPaid && !wasPaid) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            paymentConfirmedMessage(method: merged['paymentMethod']?.toString()),
          ),
        ),
      );
    }
    _lastIsPaid = isPaid;
    _maybeGoToPayment();
    unawaited(_liveTracking.syncWithDelivery(_delivery));
  }

  Future<void> _load({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    final api = ref.read(apiClientProvider);
    await api.loadToken();
    final result = await api.get('/deliveries/${widget.parcelId}');
    if (!mounted) return;
    setState(() {
      _loading = silent ? _loading : false;
      switch (result) {
        case Success(:final data):
          _applyDeliveryPayload(data);
          _error = null;
        case Failure(:final error):
          if (!silent) _error = error.message;
      }
    });
  }

  String _statusLabel(String? status) {
    final base = switch (status) {
      'PENDING' => tr('Commande confirmée'),
      'READY_FOR_PICKUP' => tr('En attente du livreur'),
      'PICKED_UP' => tr('Colis pris en charge'),
      'IN_TRANSIT' => tr('Livreur en route'),
      'DELIVERED' => tr('Livré'),
      _ => status ?? '',
    };
    if (deliveryIsPaid(_delivery)) return trf('{base} · Payée', {'base': base});
    if (deliveryCashPaymentPending(_delivery)) return trf('{base} · Paiement espèces en attente', {'base': base});
    if (deliveryPaymentDue(_delivery)) return trf('{base} · Paiement en attente', {'base': base});
    return base;
  }

  List<Map<String, dynamic>> get _timeline {
    final raw = _delivery?['timeline'] as List? ?? _delivery?['tracking'] as List?;
    if (raw != null && raw.isNotEmpty) return raw.cast<Map<String, dynamic>>();
    final status = _delivery?['status']?.toString().toUpperCase() ?? 'PENDING';
    final step = switch (status) {
      'DELIVERED' => 3,
      'IN_TRANSIT' => 2,
      'PICKED_UP' || 'READY_FOR_PICKUP' => 1,
      _ => 0,
    };
    const labels = ['Commande confirmée', 'Pris en charge', 'En route', 'Livré'];
    return labels.asMap().entries.map((e) {
      return {'label': e.value, 'done': e.key <= step};
    }).toList();
  }

  int get _totalCdf =>
      _delivery?['estimatedPriceCdf'] as int? ??
      _delivery?['priceCdf'] as int? ??
      _delivery?['finalPriceCdf'] as int? ??
      0;

  bool get _canCancel => CancelEligibility.delivery(_delivery);

  bool get _canConfirmReceipt {
    final status = _delivery?['status']?.toString();
    return status == 'IN_TRANSIT' || status == 'PICKED_UP';
  }

  Future<void> _confirmReceipt() async {
    final api = ref.read(apiClientProvider);
    final result = await api.confirmDeliveryReceipt(widget.parcelId);
    if (!mounted) return;
    switch (result) {
      case Success():
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(tr('Réception confirmée. Le livreur est payé.'))),
        );
        await _load(silent: true);
      case Failure(:final error):
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr(error.message))));
    }
  }

  bool get _paymentDue => deliveryPaymentDue(_delivery);

  bool get _escrowPaymentDue => deliveryEscrowPaymentDue(_delivery);

  bool get _cashSettlementDue => deliveryCashSettlementDue(_delivery);

  bool get _cashPaymentPending => deliveryCashPaymentPending(_delivery);

  Future<void> _claimCashPaid() async {
    final api = ref.read(apiClientProvider);
    final claim = await api.claimCashPaidService('DELIVERY', widget.parcelId);
    if (!mounted) return;
    await showCashClaimResult(
      context: context,
      claim: claim,
      onClaimed: () {
        final current = _delivery;
        if (current == null) return;
        setState(() => _delivery = {...current, 'passengerClaimedPaid': true});
      },
    );
  }

  Future<void> _openPayment() async {
    if (!mounted || _totalCdf <= 0) return;
    final api = ref.read(apiClientProvider);
    var pin = _delivery?['deliveryPin']?.toString();
    if (!api.isMockMode) {
      final result = await api.get('/deliveries/${widget.parcelId}');
      if (result case Success(:final data)) {
        final map = data is Map ? Map<String, dynamic>.from(data) : null;
        if (map != null && mounted) {
          final delivery = map['delivery'] is Map
              ? Map<String, dynamic>.from(map['delivery'] as Map)
              : map;
          setState(() => _delivery = delivery);
          pin = delivery['deliveryPin']?.toString() ??
              map['deliveryPin']?.toString() ??
              pin;
        }
      }
    }
    if (!mounted) return;
    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => PaymentScreen(
          serviceType: 'DELIVERY',
          serviceId: widget.parcelId,
          amountCdf: _totalCdf,
          completionPin: pin,
        ),
      ),
    );
    if (mounted) await _load(silent: true);
  }

  void _maybeGoToPayment() {
    // Auto-nav only for prepaid escrow — COD waits for explicit CTA after DELIVERED.
    if (_paymentNavigated || !mounted || !_escrowPaymentDue || _cashPaymentPending) return;
    _paymentNavigated = true;
    _openPayment();
  }

  Future<void> _onDeliveryVoice(String text) async {
    final intent = parsePassengerVoiceIntent(text);
    switch (intent) {
      case PassengerVoiceIntent.cancel when _canCancel && !_cancelling:
        await _cancelDelivery();
      case PassengerVoiceIntent.pay when _paymentDue:
        await _openPayment();
      case PassengerVoiceIntent.cashPaid when _cashPaymentPending:
        if (await confirmVoiceAction(context, tr('Vous avez payé le livreur en espèces ?'), tr('Oui, j’ai payé'))) {
          await _claimCashPaid();
        }
      case PassengerVoiceIntent.received when _canConfirmReceipt:
        if (await confirmVoiceAction(context, tr('Confirmer la réception ?'), tr('Oui, reçu'))) {
          await _confirmReceipt();
        }
      default:
        voiceNotUnderstood(context, text, tr('annuler, payer, j’ai payé, colis reçu'));
    }
  }

  Future<void> _cancelDelivery() async {
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(tr('Annuler la livraison ?')),
        content: Text(tr('La livraison sera annulée si le coursier n\'a pas encore pris en charge le colis.')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('Non'))),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(tr('Oui, annuler'))),
        ],
      ),
    );
    if (confirm != true || !mounted) return;
    setState(() => _cancelling = true);
    _pollTimer?.cancel();
    final api = ref.read(apiClientProvider);
    final result = await api.cancelDelivery(widget.parcelId);
    if (!mounted) return;
    setState(() => _cancelling = false);
    switch (result) {
      case Success():
        refreshActiveShipmentsHome(ref);
        if (!mounted) return;
        Navigator.popUntil(context, (r) => r.isFirst);
      case Failure(:final error):
        setState(() => _error = error.message);
        _pollTimer = Timer.periodic(const Duration(seconds: 5), (_) => _polls.run('load', () => _load(silent: true)));
    }
  }

  LatLng get _pickup => LatLng(
        (_delivery?['pickupLat'] as num?)?.toDouble() ?? MarketConfig.defaultLat,
        (_delivery?['pickupLng'] as num?)?.toDouble() ?? MarketConfig.defaultLng,
      );

  LatLng? get _dropoff {
    final lat = (_delivery?['dropoffLat'] ?? _delivery?['deliveryLat']) as num?;
    final lng = (_delivery?['dropoffLng'] ?? _delivery?['deliveryLng']) as num?;
    if (lat == null || lng == null) return null;
    return LatLng(lat.toDouble(), lng.toDouble());
  }

  @override
  Widget build(BuildContext context) {
    final courier = _delivery?['courier'] as Map<String, dynamic>?;
    final courierLoc = _liveTracking.effectiveCourier(_delivery);
    final eta = _liveTracking.effectiveEta(_delivery);
    final pin = _delivery?['deliveryPin']?.toString();

    return MovaScreen(
      title: tr('Suivi colis'),
      scrollable: false,
      padding: EdgeInsets.zero,
      actions: [
        VoiceCommandButton(
          onText: _onDeliveryVoice,
          hint: tr('Dites : annuler, payer, j’ai payé, colis reçu'),
          trigger: _voiceMoment,
          autoListenFor: const Duration(seconds: 8),
        ),
        IconButton(icon: const Icon(Icons.refresh), onPressed: () => _load()),
      ],
      child: _loading && _delivery == null
          ? const Center(child: CircularProgressIndicator())
          : _error != null && _delivery == null
              ? Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    children: [
                      MovaErrorBanner(message: _error!, onRetry: _load),
                      const SizedBox(height: 16),
                      MovaButton(
                        label: tr('Retour'),
                        isSecondary: true,
                        icon: Icons.arrow_back,
                        onPressed: () => Navigator.pop(context),
                      ),
                    ],
                  ),
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Expanded(
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            if (_cashPaymentPending && pin != null && pin.isNotEmpty) ...[
                              MovaCard(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.stretch,
                                  children: [
                                    Text(
                                      _delivery?['cashDisputed'] == true
                                          ? tr('Litige : espèces non reçues')
                                          : tr('Paiement espèces en attente'),
                                      style: const TextStyle(fontWeight: FontWeight.w600),
                                    ),
                                    const SizedBox(height: 4),
                                    Text(
                                      _delivery?['cashDisputed'] == true
                                          ? tr('Le livreur signale ne pas avoir reçu les espèces. Déclarez le paiement ci-dessous, ou réglez autrement.')
                                          : tr('Remettez le montant au livreur et communiquez-lui ce code PIN :'),
                                      style: const TextStyle(color: MovaColors.textSecondary, fontSize: 12),
                                    ),
                                    const SizedBox(height: 8),
                                    Text(
                                      pin,
                                      textAlign: TextAlign.center,
                                      style: const TextStyle(
                                        fontSize: 28,
                                        fontWeight: FontWeight.bold,
                                        letterSpacing: 6,
                                        color: MovaColors.green,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (_cashPaymentPending) ...[
                              CashPaidClaimButton(
                                claimed: _delivery?['passengerClaimedPaid'] == true,
                                onPressed: _claimCashPaid,
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (_escrowPaymentDue && !deliveryIsPaid(_delivery)) ...[
                              MovaCard(
                                child: Text(
                                  tr('Payez maintenant pour sécuriser le montant. Aucun livreur n\'est contacté avant paiement.'),
                                  style: TextStyle(fontWeight: FontWeight.w600),
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (_cashSettlementDue && !deliveryIsPaid(_delivery)) ...[
                              MovaCard(
                                child: Text(
                                  tr('Colis livré. Payez le livreur en espèces (ou via l\'app) et communiquez-lui le PIN affiché.'),
                                  style: TextStyle(fontWeight: FontWeight.w600),
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (deliveryIsPaid(_delivery)) ...[
                              MovaCard(
                                child: Row(
                                  children: [
                                    const Icon(Icons.check_circle, color: MovaColors.green),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: Text(
                                        _delivery?['paymentMethod']?.toString().toUpperCase() == 'CASH'
                                            ? tr('Livraison payée (espèces confirmées)')
                                            : (_delivery?['guaranteed'] == true &&
                                                    _delivery?['status']?.toString() != 'DELIVERED')
                                                ? tr('Montant sécurisé. Donnez le PIN uniquement au livreur à la réception.')
                                                : tr('Livraison payée'),
                                        style: const TextStyle(fontWeight: FontWeight.w600),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (deliveryIsCod(_delivery) && !_cashSettlementDue && !deliveryIsPaid(_delivery)) ...[
                              MovaCard(
                                child: Text(
                                  tr('Livraison non garantie (espèces). SENGA ne bloque pas les fonds — paiement à la remise.'),
                                  style: TextStyle(fontSize: 13),
                                ),
                              ),
                              const SizedBox(height: 12),
                            ],
                            if (_canConfirmReceipt) ...[
                              MovaButton(
                                label: tr('J\'ai reçu le colis'),
                                onPressed: _confirmReceipt,
                              ),
                              const SizedBox(height: 12),
                            ],
                            DeliveryTrackingMap(
                              pickup: _pickup,
                              dropoff: _dropoff,
                              courier: courierLoc,
                              routeTrace: _liveTracking.effectiveTrace(_delivery),
                              etaMinutes: eta,
                              deliveryPin: pin,
                              courierName: courier?['name']?.toString(),
                              courierRating: (courier?['rating'] as num?)?.toDouble(),
                              courierPositionEstimated: _liveTracking.effectiveEstimated(_delivery),
                              followCourier: _liveTracking.shouldFollowCourier(_delivery),
                              pickupLabel: _delivery?['pickupAddress']?.toString(),
                              dropoffLabel: _delivery?['dropoffAddress']?.toString(),
                            ),
                            const SizedBox(height: 12),
                            MovaCard(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    trf('Colis #{v1}', {'v1': widget.parcelId.length > 8 ? widget.parcelId.substring(0, 8) : widget.parcelId}),
                                    style: const TextStyle(
                                      fontWeight: FontWeight.bold,
                                      fontSize: 16,
                                    ),
                                  ),
                                  const SizedBox(height: 8),
                                  Text(
                                    '${_delivery?['pickupAddress'] ?? tr('Enlèvement')} → '
                                    '${_delivery?['dropoffAddress'] ?? tr('Livraison')}',
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                  const SizedBox(height: 8),
                                  Text(
                                    _statusLabel(_delivery?['status']?.toString()),
                                    style: const TextStyle(
                                      color: MovaColors.violet,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            if (_delivery != null && _totalCdf > 0) ...[
                              const SizedBox(height: 12),
                              ServicePriceDisplay.passengerCard(
                                _delivery,
                                totalLabel: tr('Frais de livraison'),
                              ),
                            ],
                            const SizedBox(height: 20),
                            Text(tr('Statuts'), style: Theme.of(context).textTheme.titleSmall),
                            const SizedBox(height: 12),
                            ..._timeline.map((map) {
                              final done = map['done'] == true;
                              return Padding(
                                padding: const EdgeInsets.only(bottom: 12),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Icon(
                                      done ? Icons.check_circle : Icons.radio_button_unchecked,
                                      color: done ? MovaColors.green : MovaColors.textSecondary,
                                      size: 22,
                                    ),
                                    const SizedBox(width: 12),
                                    Expanded(
                                      child: Text(
                                        tr(map['label']?.toString() ?? ''),
                                        style: TextStyle(
                                          fontWeight: done ? FontWeight.w600 : FontWeight.normal,
                                          color: done ? MovaColors.midnight : MovaColors.textSecondary,
                                        ),
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ),
                                  ],
                                ),
                              );
                            }),
                          ],
                        ),
                      ),
                    ),
                    MovaStickyActions(
                      child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          if (courier != null || _delivery?['driverId'] != null) ...[
                            ValueListenableBuilder<Map<String, int>>(
                              valueListenable: ChatAlertService.unreadByThread,
                              builder: (context, unread, _) {
                                final n = unread[ChatAlertService.threadKey('delivery', widget.parcelId)] ?? 0;
                                return MovaButton(
                                  label: n > 0 ? trf('Contacter le livreur ({n})', {'n': n}) : 'Contacter le livreur',
                                  isSecondary: true,
                                  icon: Icons.chat_bubble_outline,
                                  onPressed: () {
                                    Navigator.push(
                                      context,
                                      MaterialPageRoute(
                                        builder: (_) => DeliveryChatScreen(
                                          deliveryId: widget.parcelId,
                                          myRole: 'passenger',
                                          peerLabel: courier?['firstName']?.toString() ?? tr('Livreur'),
                                        ),
                                      ),
                                    );
                                  },
                                );
                              },
                            ),
                            const SizedBox(height: 8),
                          ],
                          if (_canCancel)
                            MovaButton(
                              label: tr('Annuler la livraison'),
                              isSecondary: true,
                              isLoading: _cancelling,
                              icon: Icons.cancel_outlined,
                              onPressed: _cancelling ? null : _cancelDelivery,
                            ),
                          if (_canCancel) const SizedBox(height: 8),
                          if (_paymentDue) ...[
                            MovaButton(
                              label: _cashSettlementDue ? tr('Payer en espèces') : tr('Payer la livraison'),
                              icon: Icons.payment_outlined,
                              onPressed: _openPayment,
                            ),
                            const SizedBox(height: 8),
                          ],
                          MovaButton(
                            label: tr('Retour à l\'accueil'),
                            isSecondary: true,
                            icon: Icons.home_outlined,
                            onPressed: () => Navigator.popUntil(context, (r) => r.isFirst),
                          ),
                        ],
                      ),
                    ),
                    ),
                  ],
                ),
    );
  }
}
