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
import 'electricity_money.dart';
import 'electricity_chat_screen.dart';
import 'electricity_screen.dart';

/// Suivi d'une commande de courant : paiement, agent au guichet, code de recharge, reçu.
class ElectricityOrderScreen extends ConsumerStatefulWidget {
  const ElectricityOrderScreen({super.key, required this.orderId});

  final String orderId;

  @override
  ConsumerState<ElectricityOrderScreen> createState() => _ElectricityOrderScreenState();
}

class _ElectricityOrderScreenState extends ConsumerState<ElectricityOrderScreen> {
  Map<String, dynamic>? _order;
  String? _error;
  String? _token;
  bool _busy = false;
  Timer? _poll;

  static const _waitingStatuses = {'AWAITING_PAYMENT', 'PAID', 'IN_PROGRESS', 'REFUND_PENDING'};

  @override
  void initState() {
    super.initState();
    final api = ref.read(apiClientProvider);
    // La photo du reçu est privée : elle se charge avec la session du client.
    api.authToken().then((t) {
      if (mounted) setState(() => _token = t);
    });
    _load();
    _poll = Timer.periodic(const Duration(seconds: 15), (_) {
      if (_waitingStatuses.contains(_order?['status'])) _load();
    });
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    final result = await ref.read(apiClientProvider).get('/electricity/orders/${widget.orderId}', skipCache: true);
    if (!mounted) return;
    setState(() {
      switch (result) {
        case Success(:final data) when data is Map:
          _order = Map<String, dynamic>.from(data);
          _error = null;
        case Success():
          break;
        case Failure(:final error):
          _error = error.message;
      }
    });
  }

  Future<void> _pay() async {
    final o = _order;
    if (o == null) return;
    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => PaymentScreen(
          serviceType: 'ELECTRICITY',
          serviceId: widget.orderId,
          amountCdf: (o['totalCdf'] as num?)?.toInt() ?? 0,
        ),
      ),
    );
    if (mounted) await _load();
  }

  Future<void> _cancel() async {
    setState(() => _busy = true);
    final result = await ref.read(apiClientProvider).post(
          '/electricity/orders/${widget.orderId}/cancel',
          <String, dynamic>{},
          retries: 1,
          skipOffline: true,
        );
    if (!mounted) return;
    setState(() {
      _busy = false;
      switch (result) {
        case Success(:final data):
          _order = data;
        case Failure(:final error):
          _error = error.message;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final o = _order;
    return MovaScreen(
      title: kElectricityServiceName,
      child: o == null
          ? (_error != null
              ? MovaErrorBanner(message: _error!, onRetry: _load)
              : const Padding(padding: EdgeInsets.all(32), child: Center(child: CircularProgressIndicator())))
          : _content(Theme.of(context), o),
    );
  }

  Widget _content(ThemeData theme, Map<String, dynamic> o) {
    final status = o['status']?.toString() ?? '';
    final code = o['rechargeCode']?.toString();
    final photo = o['receiptPhotoUrl']?.toString();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        MovaCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(tr(o['statusLabel']?.toString() ?? status), style: theme.textTheme.titleMedium),
              const SizedBox(height: 8),
              Text(_statusHelp(status, o)),
            ],
          ),
        ),
        const SizedBox(height: 12),
        // En haut de l'écran : le client doit voir tout de suite qu'il peut répondre à l'agent.
        if (o['chatOpen'] == true) ...[
          FilledButton.tonalIcon(
            icon: const Icon(Icons.chat_bubble_outline),
            label: Text(tr('Discuter avec l’agent')),
            onPressed: () => Navigator.push(
              context,
              MaterialPageRoute(builder: (_) => ElectricityChatScreen(orderId: widget.orderId)),
            ),
          ),
          const SizedBox(height: 12),
        ],
        if (status == 'COMPLETED' && code != null) ...[
          MovaCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(tr('Code de recharge'), style: theme.textTheme.bodySmall),
                const SizedBox(height: 4),
                SelectableText(
                  code,
                  style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w700, letterSpacing: 1.5),
                ),
                const SizedBox(height: 8),
                OutlinedButton.icon(
                  icon: const Icon(Icons.copy),
                  label: Text(tr('Copier le code')),
                  onPressed: () {
                    Clipboard.setData(ClipboardData(text: code));
                    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('Code copié'))));
                  },
                ),
                const SizedBox(height: 4),
                Text(
                  tr('Tapez ce code sur le clavier de votre compteur.'),
                  style: theme.textTheme.bodySmall?.copyWith(color: MovaColors.textSecondary),
                ),
              ],
            ),
          ),
          const SizedBox(height: 12),
        ],
        if (status == 'COMPLETED' && photo != null && photo.isNotEmpty) ...[
          Text(tr('Photo du reçu'), style: theme.textTheme.titleSmall),
          const SizedBox(height: 8),
          ClipRRect(
            borderRadius: BorderRadius.circular(12),
            child: GestureDetector(
              onTap: () => _showPhoto(photo),
              child: _receiptImage(photo, height: 220),
            ),
          ),
          const SizedBox(height: 12),
        ],
        MovaCard(
          child: Column(
            children: [
              _line(tr('Compteur'), o['meterNumber']?.toString() ?? ''),
              _line(tr('Titulaire'), o['holderName']?.toString() ?? ''),
              if ((o['cityName']?.toString() ?? '').isNotEmpty) _line(tr('Ville'), o['cityName'].toString()),
              _line(tr('Courant'), electricityAmount(o, 'amountUsd', 'amountCdf')),
              _line(tr('Frais SENGA'), electricityAmount(o, 'feeUsd', 'feeCdf')),
              _line(tr('Total'), electricityAmount(o, 'totalUsd', 'totalCdf'), bold: true),
              if (o['totalUsd'] is num && o['payCurrency'] != 'USD')
                _line(tr('Payé en FC'), MarketConfig.formatCdf((o['totalCdf'] as num?)?.toInt() ?? 0)),
              if (o['payCurrency'] == 'USD') _line(tr('Payé en'), tr('dollars (Mobile Money)')),
            ],
          ),
        ),
        if (_error != null) ...[
          const SizedBox(height: 12),
          MovaErrorBanner(message: _error!),
        ],
        if (status == 'AWAITING_PAYMENT') ...[
          const SizedBox(height: 16),
          MovaButton(
            label: trf('Payer {total}', {'total': electricityPaidAmount(o)}),
            onPressed: _busy ? null : _pay,
          ),
          TextButton(
            onPressed: _busy ? null : _cancel,
            child: Text(tr('Annuler la commande')),
          ),
        ],
      ],
    );
  }

  String _statusHelp(String status, Map<String, dynamic> o) {
    switch (status) {
      case 'AWAITING_PAYMENT':
        return tr('Payez pour que notre agent achète votre courant.');
      case 'PAID':
        return o['outsideHours'] == true
            ? tr('Paiement reçu. Le guichet est fermé : votre commande sera traitée à l’ouverture.')
            : tr('Paiement reçu. Un agent SENGA va acheter votre courant au guichet.');
      case 'IN_PROGRESS':
        return tr('Notre agent achète votre courant au guichet. Vous recevrez le code par SMS.');
      case 'COMPLETED':
        return tr('Votre courant est acheté. Le code vous a aussi été envoyé par SMS.');
      case 'REFUND_PENDING':
        return tr('Achat impossible. Remboursement sur votre portefeuille SENGA en cours.');
      case 'REFUNDED':
        return trf('Achat impossible ({reason}). Vous avez été remboursé sur votre portefeuille SENGA.', {
          'reason': o['failureReason']?.toString() ?? '',
        });
      case 'CANCELLED':
        return tr('Commande annulée.');
      default:
        return '';
    }
  }

  Widget _receiptImage(String url, {double? height}) {
    final headers = _token == null || _token!.isEmpty ? null : {'Authorization': 'Bearer $_token'};
    return Image.network(
      MarketConfig.resolveMediaUrl(url),
      headers: headers,
      height: height,
      width: double.infinity,
      fit: height == null ? BoxFit.contain : BoxFit.cover,
      errorBuilder: (_, __, ___) => Container(
        height: height ?? 200,
        color: MovaColors.cloud,
        alignment: Alignment.center,
        child: const Icon(Icons.receipt_long_outlined, size: 48, color: MovaColors.textMuted),
      ),
    );
  }

  void _showPhoto(String url) {
    showDialog<void>(
      context: context,
      builder: (ctx) => Dialog(
        insetPadding: const EdgeInsets.all(16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Align(
              alignment: Alignment.topRight,
              child: IconButton(icon: const Icon(Icons.close), onPressed: () => Navigator.pop(ctx)),
            ),
            InteractiveViewer(child: _receiptImage(url)),
          ],
        ),
      ),
    );
  }

  Widget _line(String label, String value, {bool bold = false}) {
    final style = TextStyle(fontWeight: bold ? FontWeight.w700 : FontWeight.w400);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        children: [
          Expanded(child: Text(label, style: style.copyWith(color: MovaColors.textSecondary))),
          Flexible(child: Text(value, style: style, textAlign: TextAlign.end)),
        ],
      ),
    );
  }
}
