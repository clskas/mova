import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_client.dart';
import '../../core/error/result.dart';
import '../../core/i18n/i18n.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import 'electricity_chat_screen.dart';
import 'electricity_money.dart';
import 'electricity_order_screen.dart';

/// Historique des commandes de courant du client, avec l'accès au chat de chaque commande.
class ElectricityOrdersScreen extends ConsumerStatefulWidget {
  const ElectricityOrdersScreen({super.key});

  @override
  ConsumerState<ElectricityOrdersScreen> createState() => _ElectricityOrdersScreenState();
}

class _ElectricityOrdersScreenState extends ConsumerState<ElectricityOrdersScreen> {
  List<Map<String, dynamic>> _orders = const [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final result = await ref.read(apiClientProvider).get('/electricity/orders', skipCache: true);
    if (!mounted) return;
    setState(() {
      _loading = false;
      switch (result) {
        case Success(:final data) when data is List:
          _orders = data.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
          _error = null;
        case Failure(:final error):
          _error = error.message;
        default:
          break;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    return MovaScreen(
      title: tr('Mes commandes de courant'),
      child: _loading
          ? const Padding(padding: EdgeInsets.all(32), child: Center(child: CircularProgressIndicator()))
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (_error != null) MovaErrorBanner(message: _error!, onRetry: _load),
                if (_orders.isEmpty && _error == null)
                  Padding(
                    padding: const EdgeInsets.all(24),
                    child: Text(tr('Aucune commande de courant pour le moment.'), textAlign: TextAlign.center),
                  ),
                for (final o in _orders) ElectricityOrderHistoryTile(order: o, onChanged: _load),
              ],
            ),
    );
  }
}

String _shortDate(Object? iso) {
  final d = DateTime.tryParse(iso?.toString() ?? '')?.toLocal();
  if (d == null) return '';
  String two(int n) => n.toString().padLeft(2, '0');
  return '${two(d.day)}/${two(d.month)}/${d.year} ${two(d.hour)}:${two(d.minute)}';
}

/// Une commande : montant, compteur, statut, date, messages non lus et bouton « Discuter ».
class ElectricityOrderHistoryTile extends StatelessWidget {
  const ElectricityOrderHistoryTile({super.key, required this.order, required this.onChanged});

  final Map<String, dynamic> order;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final status = order['status']?.toString() ?? '';
    final id = order['id'].toString();
    final unread = (order['unreadMessages'] as num?)?.toInt() ?? 0;
    final color = switch (status) {
      'COMPLETED' => MovaColors.green,
      'REFUNDED' || 'REFUND_PENDING' => MovaColors.violet,
      'CANCELLED' => MovaColors.textMuted,
      'AWAITING_PAYMENT' => MovaColors.orange,
      _ => MovaColors.gold,
    };
    Future<void> open(Widget screen) async {
      await Navigator.push(context, MaterialPageRoute(builder: (_) => screen));
      onChanged();
    }

    return MovaCard(
      margin: const EdgeInsets.only(bottom: 8),
      onTap: () => open(ElectricityOrderScreen(orderId: id)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(Icons.bolt, color: color),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${electricityAmount(order, 'amountUsd', 'amountCdf')} — ${order['meterNumber'] ?? ''}',
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                    Text(tr(order['statusLabel']?.toString() ?? status), style: TextStyle(color: color, fontSize: 13)),
                    Text(
                      _shortDate(order['paidAt'] ?? order['createdAt']),
                      style: const TextStyle(color: MovaColors.textMuted, fontSize: 12),
                    ),
                  ],
                ),
              ),
              const Icon(Icons.chevron_right),
            ],
          ),
          if (order['chatOpen'] == true || unread > 0) ...[
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: FilledButton.tonalIcon(
                icon: Badge(
                  isLabelVisible: unread > 0,
                  label: Text('$unread'),
                  child: const Icon(Icons.chat_bubble_outline),
                ),
                label: Text(unread > 0 ? tr('Nouveau message de l’agent') : tr('Discuter avec l’agent')),
                onPressed: () => open(ElectricityChatScreen(orderId: id)),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
