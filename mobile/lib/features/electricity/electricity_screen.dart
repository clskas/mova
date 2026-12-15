import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_client.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/i18n/i18n.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../booking/payment_screen.dart';
import 'electricity_order_screen.dart';

/// Nom de la tuile et du service (courant prépayé Enka acheté par un agent SENGA).
const kElectricityServiceName = 'Sombela nga Courant';

const _quickAmounts = [5000, 10000, 20000, 50000];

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
  }

  int? get _amount => int.tryParse(_amountController.text.replaceAll(RegExp(r'\D'), ''));

  void _onAmountChanged() {
    _debounce?.cancel();
    setState(() => _estimate = null);
    final amount = _amount;
    if (amount == null || amount <= 0) return;
    _debounce = Timer(const Duration(milliseconds: 400), () => _fetchEstimate(amount));
  }

  Future<void> _fetchEstimate(int amount) async {
    final result = await ref.read(apiClientProvider).post(
          '/electricity/estimate',
          {'amountCdf': amount},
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
      setState(() => _error = tr('Indiquez un montant de courant en FC.'));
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
          {'amountCdf': amount, 'meterNumber': meter, 'holderName': holder, 'phone': phone},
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
        final total = (data['totalCdf'] as num?)?.toInt() ?? amount;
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
                  for (final o in _orders.take(10)) _OrderTile(order: o, onChanged: _load),
                ],
              ],
            ),
    );
  }

  List<Widget> _form(ThemeData theme, Map<String, dynamic> config) {
    final min = (config['minAmountCdf'] as num?)?.toInt() ?? 0;
    final max = (config['maxAmountCdf'] as num?)?.toInt() ?? 0;
    final notice = (_estimate?['notice'] ?? config['notice'])?.toString();
    final total = (_estimate?['totalCdf'] as num?)?.toInt();
    final fee = (_estimate?['feeCdf'] as num?)?.toInt();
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
      TextField(
        controller: _amountController,
        keyboardType: TextInputType.number,
        inputFormatters: [FilteringTextInputFormatter.digitsOnly],
        decoration: InputDecoration(
          labelText: tr('Montant de courant (FC)'),
          helperText: trf('Entre {min} et {max}', {
            'min': MarketConfig.formatCdf(min),
            'max': MarketConfig.formatCdf(max),
          }),
        ),
        onChanged: (_) => _onAmountChanged(),
      ),
      const SizedBox(height: 8),
      Wrap(
        spacing: 8,
        children: [
          for (final a in _quickAmounts.where((a) => a >= min && (max == 0 || a <= max)))
            ActionChip(
              label: Text(MarketConfig.formatCdf(a)),
              onPressed: () {
                _amountController.text = '$a';
                _onAmountChanged();
              },
            ),
        ],
      ),
      const SizedBox(height: 12),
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
      if (total != null)
        MovaCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _line(tr('Courant'), MarketConfig.formatCdf(_amount ?? 0)),
              _line(tr('Frais SENGA'), MarketConfig.formatCdf(fee ?? 0)),
              const Divider(),
              _line(tr('Total à payer'), MarketConfig.formatCdf(total), bold: true),
            ],
          ),
        ),
      const SizedBox(height: 16),
      MovaButton(
        label: total != null
            ? trf('Payer {total}', {'total': MarketConfig.formatCdf(total)})
            : tr('Continuer'),
        onPressed: _submitting ? null : _order,
      ),
      const SizedBox(height: 8),
      Text(
        tr('Paiement par portefeuille SENGA ou Mobile Money. Si l’achat est impossible, vous êtes remboursé sur votre portefeuille SENGA.'),
        style: theme.textTheme.bodySmall?.copyWith(color: MovaColors.textSecondary),
      ),
    ];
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

class _OrderTile extends StatelessWidget {
  const _OrderTile({required this.order, required this.onChanged});

  final Map<String, dynamic> order;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final status = order['status']?.toString() ?? '';
    final color = switch (status) {
      'COMPLETED' => MovaColors.green,
      'REFUNDED' || 'REFUND_PENDING' => MovaColors.violet,
      'CANCELLED' => MovaColors.textMuted,
      'AWAITING_PAYMENT' => MovaColors.orange,
      _ => MovaColors.gold,
    };
    return MovaCard(
      margin: const EdgeInsets.only(bottom: 8),
      onTap: () async {
        await Navigator.push(
          context,
          MaterialPageRoute(builder: (_) => ElectricityOrderScreen(orderId: order['id'].toString())),
        );
        onChanged();
      },
      child: Row(
        children: [
          Icon(Icons.bolt, color: color),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '${MarketConfig.formatCdf((order['amountCdf'] as num?)?.toInt() ?? 0)} — ${order['meterNumber'] ?? ''}',
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
                Text(tr(order['statusLabel']?.toString() ?? status), style: TextStyle(color: color, fontSize: 13)),
              ],
            ),
          ),
          const Icon(Icons.chevron_right),
        ],
      ),
    );
  }
}
