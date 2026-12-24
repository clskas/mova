import '../../core/config/dual_currency.dart';
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:qr_flutter/qr_flutter.dart';
import '../../core/api/api_client.dart';
import '../../core/config/client_apps_config.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/error/user_friendly_error.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../../core/widgets/pay_currency_picker.dart';
import '../billing/receipt_screen.dart';
import '../../core/wallet/mobile_money_prompt.dart';
import '../../core/i18n/i18n.dart';

const _allPaymentMethods = [
  ('WALLET', 'Portefeuille SENGA', Icons.account_balance_wallet, MovaColors.violet),
  ('ORANGE_MONEY', 'Orange Money', Icons.phone_android, MovaColors.orange),
  ('MPESA', 'M-Pesa', Icons.phone_android, Color(0xFFE60000)),
  ('AIRTEL_MONEY', 'Airtel Money', Icons.phone_android, Color(0xFFED1C24)),
  ('CASH', 'Espèces', Icons.payments_outlined, MovaColors.green),
];

const _mobileMoneyMethods = {'ORANGE_MONEY', 'MPESA', 'AIRTEL_MONEY'};

class PaymentScreen extends ConsumerStatefulWidget {
  const PaymentScreen({
    super.key,
    this.rideId,
    this.serviceType,
    this.serviceId,
    required this.amountCdf,
    this.completionPin,
    this.promptCashPinOnSelect,
  }) : assert(rideId != null || (serviceType != null && serviceId != null));

  /// Course taxi — utilise POST /payments/rides/:id
  final String? rideId;

  /// Livraison, course, etc. — utilise POST /payments/services/:type/:id
  final String? serviceType;
  final String? serviceId;

  final int amountCdf;
  final String? completionPin;

  /// Ouvre automatiquement la fenêtre PIN espèces à la sélection (livraisons).
  final bool? promptCashPinOnSelect;

  @override
  ConsumerState<PaymentScreen> createState() => _PaymentScreenState();
}

class _PaymentScreenState extends ConsumerState<PaymentScreen> {
  final _phoneController = TextEditingController(text: '+243');
  String _method = 'WALLET';
  bool _loading = false;
  bool _loadingDetails = true;
  bool _paymentReady = true;
  bool _escrowCollect = false;
  bool _cashAllowed = true;
  String? _error;
  late int _amountCdf;
  bool _awaitingMobileMoney = false;
  Timer? _mmPollTimer;
  int _mmPollAttempts = 0;
  Set<String> _enabledMm = {'MPESA', 'AIRTEL_MONEY'};

  /// The passenger's company, when it pays their rides (Admin → Comptes entreprises).
  String? _companyName;

  /// Service payé en dollars (courant Enka) : montant en $, Mobile Money seulement.
  double? _amountUsd;

  /// The customer chose « Dollars » on this screen (admin switch, off by default).
  bool _usdChosen = false;

  /// FC / \$ choice shown: switch on, at least 1 \$, a Mobile Money operator available.
  /// Electricity orders already carry their currency (chosen on the order screen).
  bool get _canChooseCurrency =>
      _amountUsd == null &&
      widget.serviceType?.toUpperCase() != 'ELECTRICITY' &&
      _enabledMm.isNotEmpty &&
      DualCurrency.canPayAmountInUsd(_amountCdf);

  /// Dollars to pay for that choice, null when paying in FC.
  double? get _chosenUsd =>
      _usdChosen && _canChooseCurrency ? DualCurrency.usdCentsFor(_amountCdf) / 100 : null;

  double? get _payUsd => _amountUsd ?? _chosenUsd;

  void _chooseCurrency(bool usd) {
    setState(() {
      _usdChosen = usd;
      _error = null;
      if (usd && !_mobileMoneyMethods.contains(_method)) {
        _method = _paymentMethods.isNotEmpty ? _paymentMethods.first.$1 : _enabledMm.first;
      }
    });
  }

  String get _amountLabel => _payUsd != null ? DualCurrency.formatUsd(_payUsd!) : DualCurrency.label(_amountCdf);

  List<(String, String, IconData, Color)> get _paymentMethods => [
        // Company first: rides only (services are paid another way).
        if (_companyName != null && widget.rideId != null && _payUsd == null)
          ('CORPORATE', trf('Payé par {company}', {'company': _companyName!}), Icons.business, MovaColors.violet),
        ..._allPaymentMethods
            .where((m) => !_mobileMoneyMethods.contains(m.$1) || _enabledMm.contains(m.$1))
            // En dollars : le portefeuille SENGA (en FC) et les espèces ne sont pas proposés.
            .where((m) => _payUsd == null || _mobileMoneyMethods.contains(m.$1)),
      ];

  Future<void> _loadCompany() async {
    final result = await ref.read(apiClientProvider).get('/payments/corporate/me', skipCache: true);
    if (!mounted) return;
    if (result case Success(:final data) when data is Map && data['membership'] is Map) {
      setState(() => _companyName = (data['membership'] as Map)['name']?.toString());
    }
  }

  @override
  void initState() {
    super.initState();
    _amountCdf = widget.amountCdf;
    _loadPhone();
    _loadPaymentDetails();
    _loadMmVisibility();
    _loadCompany();
  }

  Future<void> _loadMmVisibility({bool fresh = false}) async {
    final api = ref.read(apiClientProvider);
    final result = await api.get('/public/client-config', skipCache: fresh);
    if (!mounted) return;
    if (result case Success(:final data)) {
      // Today's dollar rate and switch, before the customer chooses the currency.
      if (data is Map && data['currency'] is Map) setState(() => DualCurrency.apply(data['currency']));
      final mm = data['mobileMoney'];
      final row = mm is Map ? mm['senga'] : null;
      if (row is Map) {
        final next = <String>{};
        for (final id in _mobileMoneyMethods) {
          if (mmOperatorEnabledFor(row, id, 'topup')) next.add(id);
        }
        if (next.isNotEmpty) {
          setState(() {
            _enabledMm = next;
            if (_mobileMoneyMethods.contains(_method) && !_enabledMm.contains(_method)) {
              _method = _payUsd != null ? _enabledMm.first : 'WALLET';
            }
          });
        }
      }
    }
  }

  @override
  void dispose() {
    _mmPollTimer?.cancel();
    _phoneController.dispose();
    super.dispose();
  }

  Future<void> _loadPhone() async {
    final api = ref.read(apiClientProvider);
    final phone = await api.loadUserPhone();
    if (phone != null && mounted) {
      setState(() => _phoneController.text = phone);
    }
  }

  Future<void> _loadPaymentDetails() async {
    final api = ref.read(apiClientProvider);
    if (widget.serviceType != null && widget.serviceId != null) {
      final preview = await api.getServicePaymentInfo(widget.serviceType!, widget.serviceId!);
      if (preview case Success(:final data)) {
        final amount = data['amountCdf'] as int?;
        final ready = data['paymentReady'] != false;
        final usd = data['currency'] == 'USD' ? (data['amountUsd'] as num?)?.toDouble() : null;
        if (mounted) {
          setState(() {
            if (amount != null && amount > 0) _amountCdf = amount;
            if (usd != null && usd > 0) {
              _amountUsd = usd;
              if (!_mobileMoneyMethods.contains(_method)) {
                _method = _paymentMethods.isNotEmpty ? _paymentMethods.first.$1 : 'MPESA';
              }
            }
            _paymentReady = ready;
            _escrowCollect = data['escrowCollect'] == true;
            _cashAllowed = data['cashAllowed'] != false;
            if (!ready) {
              _error = switch (widget.serviceType) {
                'RENTAL' =>
                  tr('Le paiement sera disponible après le retour du véhicule. Le partenaire doit cliquer « Véhicule rendu ».'),
                'DELIVERY' =>
                  tr('Le paiement espèces sera disponible après la livraison.'),
                'ERRAND' =>
                  tr('Le paiement espèces sera disponible après la fin des courses.'),
                _ => null,
              };
            }
          });
        }
      }
    }
    if (widget.rideId != null) {
      final result = await api.getRide(widget.rideId!);
      if (result case Success(:final data)) {
        if (!mounted) return;
        setState(() {
          _amountCdf = (data['finalFareCdf'] ?? data['estimatedFareCdf'] ?? _amountCdf) as int;
          _loadingDetails = false;
        });
        return;
      }
    }
    if (!mounted) return;
    setState(() => _loadingDetails = false);
  }

  void _onMethodSelected(String method) {
    setState(() => _method = method);
  }

  bool get _needsPhone => _mobileMoneyMethods.contains(_method);

  bool get _showQrPayment => _needsPhone && widget.rideId != null;

  String get _qrPayload {
    final ref = widget.rideId!.replaceAll('-', '').substring(0, 8).toUpperCase();
    return jsonEncode({
      'app': 'SENGA',
      'type': 'RIDE_PAYMENT',
      'rideId': widget.rideId,
      'amountCdf': _amountCdf,
      if (_payUsd != null) 'amountUsd': _payUsd,
      'method': _method,
      'ref': 'SENGA-$ref',
    });
  }

  String get _paymentRef {
    final id = widget.rideId ?? widget.serviceId ?? '';
    if (id.isEmpty) return 'SENGA';
    return 'SENGA-${id.replaceAll('-', '').substring(0, 8).toUpperCase()}';
  }

  Future<void> _goToReceipt({bool pendingCash = false}) async {
    if (!mounted) return;
    if (widget.rideId != null) {
      Navigator.pushReplacement(
        context,
        MaterialPageRoute(
          builder: (_) => ReceiptScreen(
            rideId: widget.rideId,
            showRatingAfter: true,
            pendingCash: pendingCash,
            amountCdf: pendingCash ? _amountCdf : null,
          ),
        ),
      );
      return;
    }
    final isErrand = widget.serviceType?.toUpperCase() == 'ERRAND';
    if (_escrowCollect) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(tr('Montant sécurisé. Le livreur peut partir — il sera payé après votre confirmation.')),
        ),
      );
      Navigator.pop(context, true);
      return;
    }
    if (!pendingCash && !isErrand) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Paiement effectué avec succès'))),
      );
    }
    Navigator.pushReplacement(
      context,
      MaterialPageRoute(
        builder: (_) => ReceiptScreen(
          serviceType: widget.serviceType,
          serviceId: widget.serviceId,
          pendingCash: pendingCash,
          amountCdf: pendingCash ? _amountCdf : null,
          showRatingAfter: isErrand,
        ),
      ),
    );
  }

  void _stopMmPoll() {
    _mmPollTimer?.cancel();
    _mmPollTimer = null;
  }

  /// Stop waiting and void the PENDING MM payment so Cancel on the operator
  /// PIN sheet does not leave a sticky intent that re-opens the dialog.
  Future<void> _cancelMobileMoneyWait() async {
    _stopMmPoll();
    if (!mounted) return;
    setState(() {
      _awaitingMobileMoney = false;
      _error =
          tr('Paiement Mobile Money annulé. Si le PIN réapparaît encore une fois, refusez-le ; '
          'puis réessayez le paiement dans l\'app.');
    });
    final api = ref.read(apiClientProvider);
    if (widget.rideId != null) {
      await api.post('/payments/rides/${widget.rideId}/mobile-money/cancel-pending', {});
    } else if (widget.serviceType != null && widget.serviceId != null) {
      await api.post(
        '/payments/services/${widget.serviceType}/${widget.serviceId}/mobile-money/cancel-pending',
        {},
      );
    }
  }

  Future<void> _startMobileMoneyWait() async {
    _stopMmPoll();
    _mmPollAttempts = 0;
    setState(() {
      _awaitingMobileMoney = true;
      _loading = false;
      _error = null;
    });
    await _pollMobileMoneyOnce();
    if (!mounted || !_awaitingMobileMoney) return;
    _mmPollTimer = Timer.periodic(const Duration(seconds: 3), (_) => _pollMobileMoneyOnce());
  }

  Future<void> _pollMobileMoneyOnce() async {
    if (!mounted || !_awaitingMobileMoney) return;
    _mmPollAttempts++;
    if (_mmPollAttempts > 60) {
      _stopMmPoll();
      setState(() {
        _awaitingMobileMoney = false;
        _error =
            tr('Toujours en attente de confirmation Mobile Money. Vérifiez votre téléphone, puis réessayez.');
      });
      return;
    }
    final api = ref.read(apiClientProvider);
    final Result<Map<String, dynamic>> result;
    if (widget.rideId != null) {
      result = await api.getRidePaymentStatus(widget.rideId!);
    } else {
      result = await api.getServicePaymentStatus(widget.serviceType!, widget.serviceId!);
    }
    if (!mounted || !_awaitingMobileMoney) return;
    switch (result) {
      case Success(:final data):
        if (data['isPaid'] == true || data['status']?.toString() == 'COMPLETED') {
          _stopMmPoll();
          setState(() => _awaitingMobileMoney = false);
          await _goToReceipt();
          return;
        }
        final status = data['status']?.toString();
        if (status == 'FAILED') {
          _stopMmPoll();
          setState(() {
            _awaitingMobileMoney = false;
            _error = sanitizeUserMessage(
              data['failureReason']?.toString(),
              fallback: 'Paiement Mobile Money refusé ou annulé. Réessayez.',
            );
          });
        }
      case Failure():
        // Keep waiting — transient network errors while confirming Mobile Money.
        break;
    }
  }

  Future<void> _pay() async {
    if (_loading || _awaitingMobileMoney) return;
    if (!_paymentReady) {
      final msg = switch (widget.serviceType) {
        'DELIVERY' =>
          tr('Le paiement espèces sera disponible après la livraison du colis.'),
        'ERRAND' =>
          tr('Le paiement espèces sera disponible après la fin des courses.'),
        'RENTAL' =>
          tr('Le paiement sera disponible après le retour du véhicule. Le partenaire doit cliquer « Véhicule rendu ».'),
        _ => tr('Le paiement n\'est pas encore disponible pour cette course.'),
      };
      setState(() => _error = msg);
      return;
    }
    if (_needsPhone) {
      final phone = MarketConfig.normalizePhone(_phoneController.text);
      if (!MarketConfig.validatePhone(phone)) {
        setState(() => _error = tr('Numéro mobile money invalide (+243XXXXXXXXX).'));
        return;
      }
    }

    setState(() {
      _loading = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    final Result<Map<String, dynamic>> result;
    if (widget.rideId != null) {
      result = await api.payRide(
        widget.rideId!,
        method: _method,
        phone: _needsPhone ? MarketConfig.normalizePhone(_phoneController.text) : null,
        amountUsd: _chosenUsd,
      );
    } else {
      result = await api.payService(
        widget.serviceType!,
        widget.serviceId!,
        method: _method,
        phone: _needsPhone ? MarketConfig.normalizePhone(_phoneController.text) : null,
        amountUsd: _chosenUsd,
      );
    }
    if (!mounted) return;
    setState(() => _loading = false);

    switch (result) {
      case Success(:final data):
        if (_method == 'CASH' && data['pendingCash'] == true) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(tr('Paiement espèces en attente — remettez l\'argent au livreur.')),
            ),
          );
          await _goToReceipt(pendingCash: true);
          return;
        }
        if (data['pendingMobileMoney'] == true) {
          await openMobileMoneyPrompt(
            paymentUrl: data['paymentUrl']?.toString(),
            providerRef: data['providerRef']?.toString() ?? data['paymentId']?.toString(),
          );
          if (!mounted) return;
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                sanitizeUserMessage(
                  data['message']?.toString(),
                  fallback:
                      'Confirmez le paiement sur votre téléphone avec votre PIN Mobile Money.',
                ),
              ),
            ),
          );
          await _startMobileMoneyWait();
          return;
        }
        await _goToReceipt();
      case Failure(:final error):
        setState(() {
          _error = error.message;
        });
        // The rate may have just changed: show the new amount before a retry.
        if (_chosenUsd != null) await _loadMmVisibility(fresh: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    return MovaScreen(
      title: tr('Paiement'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          MovaCard(
            child: Column(
              children: [
                Text(tr('Montant à payer'), style: TextStyle(color: MovaColors.textSecondary)),
                const SizedBox(height: 8),
                Text(
                  _amountLabel,
                  style: const TextStyle(
                    fontSize: 28,
                    fontWeight: FontWeight.bold,
                    color: MovaColors.green,
                  ),
                ),
                if (_chosenUsd != null) ...[
                  const SizedBox(height: 4),
                  Text(
                    trf('Prix : {cdf} — 1 \$ = {rate}', {
                      'cdf': MarketConfig.formatCdf(_amountCdf),
                      'rate': MarketConfig.formatCdf(DualCurrency.usdToCdfRate.round()),
                    }),
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: MovaColors.textSecondary, fontSize: 12),
                  ),
                ],
                if (_needsPhone) ...[
                  const SizedBox(height: 8),
                  Text(
                    tr('Montant fixé par SENGA — sur votre téléphone Mobile Money, confirmez uniquement le PIN (ne saisissez pas un autre montant).'),
                    textAlign: TextAlign.center,
                    style: TextStyle(color: MovaColors.textSecondary.withValues(alpha: 0.95), fontSize: 12),
                  ),
                ],
                if (_loadingDetails)
                  const Padding(
                    padding: EdgeInsets.only(top: 12),
                    child: SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  )
                else if (_method == 'CASH') ...[
                  const SizedBox(height: 12),
                  Text(
                    tr('Remettez l\'argent au chauffeur ou livreur. Il confirmera « Cash reçu » dans son app — aucun code à communiquer.'),
                    textAlign: TextAlign.center,
                    style: TextStyle(color: MovaColors.textSecondary, fontSize: 12),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 20),
          if (_escrowCollect) ...[
            Text(
              tr('Livraison garantie : le livreur ne part qu\'après ce paiement. Il n\'est payé qu\'à la réception (PIN).'),
              style: TextStyle(color: MovaColors.textSecondary, fontSize: 13),
            ),
            const SizedBox(height: 12),
          ],
          if (_canChooseCurrency) ...[
            PayCurrencyPicker(
              usd: _usdChosen,
              onChanged: _loading || _awaitingMobileMoney ? null : _chooseCurrency,
            ),
            if (_chosenUsd != null)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  tr('En dollars : M-Pesa, Airtel Money ou Orange Money seulement. Le wallet SENGA et les espèces restent en FC.'),
                  style: const TextStyle(color: MovaColors.textSecondary, fontSize: 12),
                ),
              ),
            const SizedBox(height: 16),
          ],
          Text(tr('Mode de paiement'), style: Theme.of(context).textTheme.titleSmall),
          const SizedBox(height: 8),
          ..._paymentMethods.where((m) => _cashAllowed || m.$1 != 'CASH').map((m) {
            final (id, label, icon, color) = m;
            return Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: MovaCard(
                onTap: () => _onMethodSelected(id),
                child: Row(
                  children: [
                    Icon(icon, color: color),
                    const SizedBox(width: 12),
                    Expanded(child: Text(tr(label))),
                    Radio<String>(
                      value: id,
                      groupValue: _method,
                      onChanged: (v) {
                        if (v != null) _onMethodSelected(v);
                      },
                      activeColor: MovaColors.violet,
                    ),
                  ],
                ),
              ),
            );
          }),
          if (_needsPhone) ...[
            const SizedBox(height: 8),
            TextField(
              controller: _phoneController,
              keyboardType: TextInputType.phone,
              decoration: InputDecoration(
                labelText: tr('Numéro mobile money'),
                hintText: tr('+243XXXXXXXXX'),
                prefixIcon: Icon(Icons.phone),
              ),
            ),
            if (_showQrPayment) ...[
              const SizedBox(height: 16),
              MovaCard(
                child: Column(
                  children: [
                    Text(
                      tr('Paiement rapide par QR'),
                      style: TextStyle(fontWeight: FontWeight.w600),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      tr('Scannez ce code avec l\'app mobile money ou partagez la référence au guichet.'),
                      textAlign: TextAlign.center,
                      style: TextStyle(color: MovaColors.textSecondary, fontSize: 12),
                    ),
                    const SizedBox(height: 12),
                    Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: Colors.white,
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: MovaColors.cloud),
                      ),
                      child: QrImageView(
                        data: _qrPayload,
                        version: QrVersions.auto,
                        size: 180,
                        eyeStyle: const QrEyeStyle(
                          eyeShape: QrEyeShape.square,
                          color: MovaColors.violet,
                        ),
                        dataModuleStyle: const QrDataModuleStyle(
                          dataModuleShape: QrDataModuleShape.square,
                          color: MovaColors.violet,
                        ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      trf('Réf. {_paymentRef}', {'_paymentRef': _paymentRef}),
                      style: const TextStyle(fontWeight: FontWeight.bold, letterSpacing: 1.2),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      _amountLabel,
                      style: const TextStyle(color: MovaColors.green, fontWeight: FontWeight.w600),
                    ),
                  ],
                ),
              ),
            ],
          ],
          if (_awaitingMobileMoney) ...[
            const SizedBox(height: 16),
            MovaCard(
              child: Column(
                children: [
                  const SizedBox(
                    width: 28,
                    height: 28,
                    child: CircularProgressIndicator(strokeWidth: 2.5),
                  ),
                  const SizedBox(height: 12),
                  Text(
                    tr('Confirmez sur votre téléphone'),
                    style: TextStyle(fontWeight: FontWeight.w600),
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 6),
                  Text(
                    tr('Une demande Mobile Money a été envoyée. Validez avec votre PIN sur le téléphone ; '
                    'nous confirmerons automatiquement.'),
                    textAlign: TextAlign.center,
                    style: TextStyle(color: MovaColors.textSecondary, fontSize: 13),
                  ),
                  const SizedBox(height: 12),
                  TextButton(
                    onPressed: _cancelMobileMoneyWait,
                    child: Text(tr('Annuler (PIN Cancel)')),
                  ),
                ],
              ),
            ),
          ],
          if (_error != null) ...[
            const SizedBox(height: 12),
            MovaErrorBanner(message: _error!, onRetry: _pay),
          ],
          const SizedBox(height: 24),
          MovaButton(
            label: _awaitingMobileMoney
                ? tr('En attente de confirmation…')
                : trf('Payer {v1}', {'v1': _amountLabel}),
            isLoading: _loading,
            icon: Icons.lock_outline,
            onPressed: _loading || !_paymentReady || _awaitingMobileMoney ? null : _pay,
          ),
        ],
      ),
    );
  }
}
