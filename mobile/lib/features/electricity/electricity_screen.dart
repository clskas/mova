import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_client.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/i18n/i18n.dart';
import '../../core/location/location_service.dart';
import '../../core/location/service_area_gps.dart';
import '../../core/location/service_area_prefs.dart';
import '../../core/location/service_areas.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../booking/payment_screen.dart';
import '../../core/config/dual_currency.dart';
import 'electricity_money.dart';
import 'electricity_order_screen.dart';
import 'electricity_orders_screen.dart';

/// Nom de la tuile et du service (courant prépayé Enka acheté par un agent SENGA).
const kElectricityServiceName = 'Sombela nga Courant';

/// Montants proposés (en $) si le serveur n'en donne pas.
const _quickAmountsUsd = [5, 10, 20, 50];

/// Montants proposés quand le client saisit en FC.
const _quickAmountsCdf = [20000, 50000, 100000, 200000];

/// Commande de courant prépayé : le client paie, un agent SENGA achète au guichet
/// et lui envoie le code de recharge (notification + SMS).
class ElectricityScreen extends ConsumerStatefulWidget {
  const ElectricityScreen({super.key});

  @override
  ConsumerState<ElectricityScreen> createState() => _ElectricityScreenState();
}

class _ElectricityScreenState extends ConsumerState<ElectricityScreen> {
  final _amountController = TextEditingController();
  final _meterController = TextEditingController();
  final _holderController = TextEditingController();
  final _phoneController = TextEditingController();
  Map<String, dynamic>? _config;
  Map<String, dynamic>? _estimate;
  List<Map<String, dynamic>> _orders = [];
  bool _loading = true;
  bool _submitting = false;
  /// Monnaie de paiement choisie : FC (portefeuille ou Mobile Money) ou $ (Mobile Money).
  String _payCurrency = 'CDF';
  /// Monnaie dans laquelle le client tape le montant : $ ou FC (converti en $ entiers).
  String _inputCurrency = 'USD';
  /// Ville du compteur (Beni, Butembo…) : la commande va à l'agent Enka de cette ville.
  String? _city;
  /// Ville où se trouve le client (GPS). Null : position pas encore lue ou introuvable.
  ServiceArea? _gpsArea;
  bool _locating = false;
  bool _gpsTried = false;
  String? _error;
  Timer? _debounce;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _amountController.dispose();
    _meterController.dispose();
    _holderController.dispose();
    _phoneController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final api = ref.read(apiClientProvider);
    final config = await api.get('/electricity/config', skipCache: true);
    final orders = await api.get('/electricity/orders', skipCache: true);
    final phone = await api.loadUserPhone();
    if (!mounted) return;
    setState(() {
      _loading = false;
      if (config case Success(:final data) when data is Map) {
        _config = Map<String, dynamic>.from(data);
        _city ??= _defaultCity();
      } else if (config case Failure(:final error)) {
        _error = error.message;
      }
      if (orders case Success(:final data) when data is List) {
        _orders = data.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
        // Dernier compteur utilisé : pas besoin de le retaper.
        if (_orders.isNotEmpty && _meterController.text.isEmpty) {
          _meterController.text = _orders.first['meterNumber']?.toString() ?? '';
          _holderController.text = _orders.first['holderName']?.toString() ?? '';
        }
      }
      if (_phoneController.text.isEmpty) {
        _phoneController.text = phone ?? (_orders.isNotEmpty ? _orders.first['phone']?.toString() ?? '' : '');
      }
    });
    if (!_gpsTried && _cities.isNotEmpty) _locate();
  }

  /// La commande va à l'agent de la ville où se trouve le client : on la lit au GPS.
  /// Sans position (GPS coupé, refusé, iPad sans GPS), le client choisit sa ville.
  Future<void> _locate() async {
    setState(() => _locating = true);
    final location = await LocationService.getCurrentLocation();
    if (!mounted) return;
    final pos = location?.position;
    final area = pos != null && MarketConfig.isInDrcTerritory(pos.latitude, pos.longitude)
        ? ServiceAreaGps.areaForCoords(pos)
        : null;
    setState(() {
      _locating = false;
      _gpsTried = true;
      _gpsArea = area;
      if (area != null) _city = _gpsServed ? area.id : null;
    });
  }

  bool get _gpsServed => _gpsArea != null && _cities.any((c) => c['id']?.toString() == _gpsArea!.id);

  String get _servedNames => _cities.map((c) => c['name']?.toString() ?? '').join(', ');

  /// Villes servies par le fournisseur (vide = pas de choix de ville).
  List<Map<String, dynamic>> get _cities => [
        for (final c in (_config?['cities'] as List?) ?? const [])
          if (c is Map) Map<String, dynamic>.from(c),
      ];

  /// Ville proposée : celle de la dernière commande, sinon la ville choisie dans l'app.
  String? _defaultCity() {
    final ids = _cities.map((c) => c['id']?.toString()).toSet();
    final last = _orders.isNotEmpty ? _orders.first['city']?.toString() : null;
    if (last != null && ids.contains(last)) return last;
    final area = ref.read(selectedServiceAreaProvider).id;
    return ids.contains(area) ? area : null;
  }

  num get _rate => (_config?['enkaRateCdfPerUsd'] as num?) ?? 0;

  /// Montant de courant en dollars (Enka vend en $). Saisi en FC : converti au taux Enka,
  /// arrondi au dollar inférieur.
  double? get _amount => _inputCurrency == 'CDF'
      ? usdFromCdfInput(_amountController.text, _rate)?.toDouble()
      : parseUsdInput(_amountController.text);

  void _setInputCurrency(String currency) {
    if (currency == _inputCurrency) return;
    setState(() {
      _inputCurrency = currency;
      _amountController.clear();
      _estimate = null;
    });
  }

  void _onAmountChanged() {
    _debounce?.cancel();
    setState(() => _estimate = null);
    final amount = _amount;
    if (amount == null || amount <= 0) return;
    _debounce = Timer(const Duration(milliseconds: 400), () => _fetchEstimate(amount));
  }

  Future<void> _fetchEstimate(double amount) async {
    final result = await ref.read(apiClientProvider).post(
          '/electricity/estimate',
          {'amountUsd': amount},
          retries: 1,
          skipOffline: true,
        );
    if (!mounted || amount != _amount) return;
    setState(() {
      switch (result) {
        case Success(:final data):
          _estimate = data;
          _error = null;
        case Failure(:final error):
          _estimate = null;
          _error = error.message;
      }
    });
  }

  Future<void> _order() async {
    final amount = _amount;
    final meter = _meterController.text.trim();
    final holder = _holderController.text.trim();
    final phone = _phoneController.text.trim();
    if (amount == null || amount <= 0) {
      setState(() => _error = _inputCurrency == 'CDF'
          ? tr('Indiquez un montant en FC d’au moins 1 \$ de courant.')
          : tr('Indiquez un montant de courant en dollars.'));
      return;
    }
    if (_cities.isNotEmpty && _gpsArea != null && !_gpsServed) {
      setState(() => _error = trf('Sombela nga Courant n’est pas encore disponible à {city}. Villes servies : {cities}.', {
            'city': _gpsArea!.name,
            'cities': _servedNames,
          }));
      return;
    }
    if (_cities.isNotEmpty && _city == null) {
      setState(() => _error = tr('Choisissez la ville du compteur.'));
      return;
    }
    if (meter.isEmpty || holder.isEmpty || phone.isEmpty) {
      setState(() => _error = tr('Remplissez le numéro du compteur, le nom du titulaire et le téléphone.'));
      return;
    }
    setState(() {
      _submitting = true;
      _error = null;
    });
    final result = await ref.read(apiClientProvider).post(
          '/electricity/orders',
          {
            'amountUsd': amount,
            'payCurrency': _payCurrency,
            'meterNumber': meter,
            'holderName': holder,
            'phone': phone,
            if (_city != null) 'city': _city,
          },
          retries: 1,
          skipOffline: true,
        );
    if (!mounted) return;
    setState(() => _submitting = false);
    switch (result) {
      case Failure(:final error):
        setState(() => _error = error.message);
      case Success(:final data):
        final id = data['id']?.toString() ?? '';
        final total = (data['totalCdf'] as num?)?.toInt() ?? 0;
        await Navigator.push(
          context,
          MaterialPageRoute(
            builder: (_) => PaymentScreen(serviceType: 'ELECTRICITY', serviceId: id, amountCdf: total),
          ),
        );
        if (!mounted) return;
        await Navigator.push(
          context,
          MaterialPageRoute(builder: (_) => ElectricityOrderScreen(orderId: id)),
        );
        if (mounted) _load();
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final config = _config;
    final enabled = config?['enabled'] == true;
    final provider = config?['providerName']?.toString() ?? 'Enka';
    return MovaScreen(
      title: kElectricityServiceName,
      child: _loading
          ? const Padding(padding: EdgeInsets.all(32), child: Center(child: CircularProgressIndicator()))
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  trf(
                    'Achetez votre courant prépayé {provider} sans vous déplacer : vous payez, un agent SENGA l’achète au guichet et vous envoie le code de recharge.',
                    {'provider': provider},
                  ),
                  style: theme.textTheme.bodyMedium?.copyWith(color: MovaColors.textSecondary),
                ),
                const SizedBox(height: 16),
                if (_orders.isNotEmpty) ...[
                  _historyEntry(),
                  const SizedBox(height: 16),
                ],
                if (config != null && !enabled)
                  MovaCard(
                    child: Text(
                      tr('Ce service n’est pas encore disponible. Revenez bientôt.'),
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                  )
                else if (config != null) ..._form(theme, config),
                if (_error != null) ...[
                  const SizedBox(height: 12),
                  MovaErrorBanner(message: _error!),
                ],
                if (_orders.isNotEmpty) ...[
                  const SizedBox(height: 24),
                  Text(tr('Mes commandes de courant'), style: theme.textTheme.titleMedium),
                  const SizedBox(height: 8),
                  for (final o in _orders.take(3)) ElectricityOrderHistoryTile(order: o, onChanged: _load),
                  if (_orders.length > 3)
                    TextButton(onPressed: _openHistory, child: Text(tr('Voir tout l’historique'))),
                ],
              ],
            ),
    );
  }

  List<Widget> _form(ThemeData theme, Map<String, dynamic> config) {
    final min = (config['minAmountUsd'] as num?) ?? 0;
    final max = (config['maxAmountUsd'] as num?) ?? 0;
    final rate = (config['enkaRateCdfPerUsd'] as num?) ?? 0;
    final quick = (config['quickAmountsUsd'] is List)
        ? (config['quickAmountsUsd'] as List).whereType<num>().toList()
        : _quickAmountsUsd.where((a) => a >= min && (max == 0 || a <= max)).toList();
    final notice = (_estimate?['notice'] ?? config['notice'])?.toString();
    final totalCdf = (_estimate?['totalCdf'] as num?)?.toInt();
    final totalUsd = _estimate?['totalUsd'] as num?;
    final feeUsd = _estimate?['feeUsd'] as num?;
    final amountUsd = _estimate?['amountUsd'] as num?;
    final payLabel = totalUsd == null
        ? null
        : _payCurrency == 'USD'
            ? DualCurrency.formatUsd(totalUsd)
            : MarketConfig.formatCdf(totalCdf ?? 0);
    return [
      if (notice != null && notice.isNotEmpty)
        Container(
          margin: const EdgeInsets.only(bottom: 12),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: MovaColors.gold.withValues(alpha: 0.15),
            borderRadius: BorderRadius.circular(12),
          ),
          child: Text(notice),
        ),
      Text(tr('Saisir le montant en'), style: theme.textTheme.titleSmall),
      const SizedBox(height: 4),
      Wrap(
        spacing: 8,
        children: [
          ChoiceChip(
            label: Text(tr('Dollars (\$)')),
            selected: _inputCurrency == 'USD',
            onSelected: (_) => _setInputCurrency('USD'),
          ),
          if (rate > 0)
            ChoiceChip(
              label: Text(tr('Francs (FC)')),
              selected: _inputCurrency == 'CDF',
              onSelected: (_) => _setInputCurrency('CDF'),
            ),
        ],
      ),
      const SizedBox(height: 8),
      if (_inputCurrency == 'CDF')
        TextField(
          controller: _amountController,
          keyboardType: TextInputType.number,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
          decoration: InputDecoration(
            labelText: tr('Montant en FC'),
            helperText: tr('Converti en dollars au taux Enka, arrondi au dollar inférieur.'),
          ),
          onChanged: (_) => _onAmountChanged(),
        )
      else
        TextField(
          controller: _amountController,
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          inputFormatters: [FilteringTextInputFormatter.allow(RegExp(r'[0-9.,]'))],
          decoration: InputDecoration(
            labelText: tr('Montant de courant (\$)'),
            helperText: trf('Entre {min} et {max}. {provider} vend le courant en dollars.', {
              'min': DualCurrency.formatUsd(min),
              'max': DualCurrency.formatUsd(max),
              'provider': config['providerName']?.toString() ?? 'Enka',
            }),
          ),
          onChanged: (_) => _onAmountChanged(),
        ),
      if (_inputCurrency == 'CDF' && _amount != null) ...[
        const SizedBox(height: 4),
        Text(
          trf('= {usd} de courant ({cdf})', {
            'usd': DualCurrency.formatUsd(_amount!),
            'cdf': MarketConfig.formatCdf((_amount! * rate).round()),
          }),
          style: theme.textTheme.bodyMedium?.copyWith(fontWeight: FontWeight.w600),
        ),
      ],
      const SizedBox(height: 8),
      Wrap(
        spacing: 8,
        children: [
          if (_inputCurrency == 'CDF')
            for (final a in _quickAmountsCdf)
              ActionChip(
                label: Text(MarketConfig.formatCdf(a)),
                onPressed: () {
                  _amountController.text = '$a';
                  _onAmountChanged();
                },
              )
          else
            for (final a in quick)
              ActionChip(
                label: Text(DualCurrency.formatUsd(a)),
                onPressed: () {
                  _amountController.text = a == a.roundToDouble() ? '${a.round()}' : '$a';
                  _onAmountChanged();
                },
              ),
        ],
      ),
      if (rate > 0) ...[
        const SizedBox(height: 4),
        Text(
          trf('Taux {provider} : 1 \$ = {rate}', {
            'provider': config['providerName']?.toString() ?? 'Enka',
            'rate': MarketConfig.formatCdf(rate.round()),
          }),
          style: theme.textTheme.bodySmall?.copyWith(color: MovaColors.textSecondary),
        ),
      ],
      const SizedBox(height: 12),
      Text(tr('Payer en'), style: theme.textTheme.titleSmall),
      const SizedBox(height: 4),
      Wrap(
        spacing: 8,
        children: [
          ChoiceChip(
            label: Text(tr('Francs (FC)')),
            selected: _payCurrency == 'CDF',
            onSelected: (_) => setState(() => _payCurrency = 'CDF'),
          ),
          ChoiceChip(
            label: Text(tr('Dollars (\$)')),
            selected: _payCurrency == 'USD',
            onSelected: (_) => setState(() => _payCurrency = 'USD'),
          ),
        ],
      ),
      const SizedBox(height: 12),
      if (_cities.isNotEmpty && _locating) ...[
        Row(children: [
          const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
          const SizedBox(width: 8),
          Expanded(child: Text(tr('Recherche de votre ville…'))),
        ]),
        const SizedBox(height: 12),
      ] else if (_cities.isNotEmpty && _gpsArea != null) ...[
        Row(children: [
          Icon(_gpsServed ? Icons.location_on : Icons.location_off,
              size: 20, color: _gpsServed ? theme.colorScheme.primary : theme.colorScheme.error),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              _gpsServed
                  ? trf('Votre ville : {city} (selon votre position)', {'city': _gpsArea!.name})
                  : trf('Sombela nga Courant n’est pas encore disponible à {city}. Villes servies : {cities}.', {
                      'city': _gpsArea!.name,
                      'cities': _servedNames,
                    }),
              style: theme.textTheme.bodyMedium?.copyWith(
                fontWeight: FontWeight.w600,
                color: _gpsServed ? null : theme.colorScheme.error,
              ),
            ),
          ),
        ]),
        const SizedBox(height: 12),
      ] else if (_cities.isNotEmpty) ...[
        Text(tr('Ville du compteur'), style: theme.textTheme.titleSmall),
        Text(
          tr('Position introuvable : choisissez votre ville.'),
          style: theme.textTheme.bodySmall?.copyWith(color: MovaColors.textSecondary),
        ),
        TextButton.icon(
          onPressed: _locate,
          icon: const Icon(Icons.my_location, size: 18),
          label: Text(tr('Utiliser ma position')),
        ),
        Wrap(
          spacing: 8,
          children: [
            for (final c in _cities)
              ChoiceChip(
                label: Text(c['name']?.toString() ?? c['id']?.toString() ?? ''),
                selected: _city == c['id']?.toString(),
                onSelected: (_) => setState(() => _city = c['id']?.toString()),
              ),
          ],
        ),
        const SizedBox(height: 12),
      ],
      TextField(
        controller: _meterController,
        keyboardType: TextInputType.number,
        decoration: InputDecoration(
          labelText: tr('Numéro du compteur'),
          helperText: tr('Tel qu’il est écrit sur votre compteur ou votre carte'),
        ),
      ),
      const SizedBox(height: 12),
      TextField(
        controller: _holderController,
        textCapitalization: TextCapitalization.words,
        decoration: InputDecoration(labelText: tr('Nom du titulaire du compteur')),
      ),
      const SizedBox(height: 12),
      TextField(
        controller: _phoneController,
        keyboardType: TextInputType.phone,
        decoration: InputDecoration(
          labelText: tr('Téléphone'),
          helperText: tr('Vous recevrez le code de recharge par SMS à ce numéro'),
        ),
      ),
      const SizedBox(height: 16),
      if (totalUsd != null && payLabel != null)
        MovaCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _line(tr('Courant'), DualCurrency.formatUsd(amountUsd ?? 0)),
              _line(tr('Frais SENGA'), DualCurrency.formatUsd(feeUsd ?? 0)),
              const Divider(),
              _line(tr('Total'), DualCurrency.formatUsd(totalUsd), bold: _payCurrency == 'USD'),
              if (_payCurrency == 'CDF')
                _line(tr('Total à payer en FC'), MarketConfig.formatCdf(totalCdf ?? 0), bold: true),
            ],
          ),
        ),
      const SizedBox(height: 16),
      MovaButton(
        label: payLabel != null ? trf('Payer {total}', {'total': payLabel}) : tr('Continuer'),
        onPressed: _submitting ? null : _order,
      ),
      const SizedBox(height: 8),
      Text(
        _payCurrency == 'USD'
            ? tr('Paiement en dollars par Mobile Money (M-Pesa, Airtel Money ou Orange Money). Si l’achat est impossible, vous êtes remboursé sur votre portefeuille SENGA, en FC au taux de votre commande.')
            : tr('Paiement par portefeuille SENGA ou Mobile Money. Si l’achat est impossible, vous êtes remboursé sur votre portefeuille SENGA.'),
        style: theme.textTheme.bodySmall?.copyWith(color: MovaColors.textSecondary),
      ),
    ];
  }

  Future<void> _openHistory() async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => const ElectricityOrdersScreen()));
    _load();
  }

  /// En haut de la tuile : l'historique des commandes et les messages de l'agent.
  Widget _historyEntry() {
    final unread = _orders.fold<int>(0, (n, o) => n + ((o['unreadMessages'] as num?)?.toInt() ?? 0));
    return MovaCard(
      onTap: _openHistory,
      child: Row(
        children: [
          Badge(
            isLabelVisible: unread > 0,
            label: Text('$unread'),
            child: const Icon(Icons.history, color: MovaColors.violet),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(tr('Mes commandes et messages'), style: const TextStyle(fontWeight: FontWeight.w600)),
                Text(
                  unread > 0
                      ? trf('{count} nouveau(x) message(s) de l’agent', {'count': '$unread'})
                      : trf('{count} commande(s) — historique et chat avec l’agent', {'count': '${_orders.length}'}),
                  style: TextStyle(fontSize: 13, color: unread > 0 ? MovaColors.violet : MovaColors.textSecondary),
                ),
              ],
            ),
          ),
          const Icon(Icons.chevron_right),
        ],
      ),
    );
  }

  Widget _line(String label, String value, {bool bold = false}) {
    final style = TextStyle(fontWeight: bold ? FontWeight.w700 : FontWeight.w400);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        children: [
          Expanded(child: Text(label, style: style)),
          Text(value, style: style),
        ],
      ),
    );
  }
}
