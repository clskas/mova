import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_client.dart';
import '../../core/config/client_apps_config.dart';
import '../../core/error/result.dart';

import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_service_icons.dart';
import '../electricity/electricity_screen.dart';
import '../errands/errand_screen.dart';
import '../home/service_card.dart';
import 'express_delivery_screen.dart';
import 'food_delivery_screen.dart';
import 'parcel_delivery_screen.dart';
import '../../core/i18n/i18n.dart';

/// Hub regroupant tous les types de livraison SENGA.
class DeliveryHubScreen extends ConsumerStatefulWidget {
  const DeliveryHubScreen({super.key});

  @override
  ConsumerState<DeliveryHubScreen> createState() => _DeliveryHubScreenState();
}

class _DeliveryHubScreenState extends ConsumerState<DeliveryHubScreen> {
  /// « Sombela nga Courant » est ici par défaut ; l'admin peut la mettre sur l'accueil.
  bool _electricityHere = true;

  /// Admin → Services SENGA : tuiles masquées (repas, colis, express, courses).
  Map<String, bool> _serviceFlags = const {};

  bool _svc(String id) => _serviceFlags[id] != false;

  @override
  void initState() {
    super.initState();
    ref.read(apiClientProvider).get('/public/client-config').then((result) {
      if (!mounted) return;
      if (result case Success(:final data)) {
        final raw = data is Map ? data['passengerServices'] : null;
        setState(() {
          _electricityHere = !electricityTileOnHome(data);
          if (raw is Map) {
            _serviceFlags = {for (final e in raw.entries) e.key.toString(): e.value != false};
          }
        });
      }
    });
  }

  void _open(BuildContext context, Widget screen) {
    Navigator.push(context, MaterialPageRoute(builder: (_) => screen));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);

    return MovaScreen(
      title: tr('Livraisons'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            tr('Choisissez votre type de livraison'),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: MovaColors.textSecondary,
            ),
          ),
          const SizedBox(height: 20),
          LayoutBuilder(
            builder: (context, constraints) {
              const spacing = 12.0;
              final cardWidth = (constraints.maxWidth - spacing) / 2;

              Widget gridRow(List<Widget> cards) {
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    for (var i = 0; i < cards.length; i++) ...[
                      if (i > 0) const SizedBox(width: spacing),
                      SizedBox(width: cardWidth, child: cards[i]),
                    ],
                  ],
                );
              }

              final cards = <Widget>[
                if (_svc('food'))
                  ServiceCard(
                    icon: MovaServiceIcon.food(color: MovaColors.green),
                    iconColor: MovaColors.green,
                    title: tr('Livraison commerces'),
                    subtitle: tr('Restaurants, supermarchés…'),
                    onTap: () => _open(context, const FoodDeliveryScreen()),
                  ),
                if (_svc('parcel'))
                  ServiceCard(
                    icon: MovaServiceIcon.parcel(color: MovaColors.green),
                    iconColor: MovaColors.green,
                    title: tr('Livraison colis'),
                    subtitle: tr('Envoyez un colis en toute sécurité'),
                    onTap: () => _open(context, const ParcelDeliveryScreen()),
                  ),
                if (_svc('express'))
                  ServiceCard(
                    icon: const Icon(
                      Icons.bolt_outlined,
                      color: MovaColors.orange,
                      size: 28,
                    ),
                    iconColor: MovaColors.orange,
                    title: tr('Livraison express'),
                    subtitle: tr('Envoi urgent en moins de 45 min'),
                    onTap: () => _open(context, const ExpressDeliveryScreen()),
                  ),
                if (_svc('errand'))
                  ServiceCard(
                    icon: MovaServiceIcon.errand(color: MovaColors.orange),
                    iconColor: MovaColors.orange,
                    title: tr('Courses & commissions'),
                    subtitle: tr('Achats et courses pour vous'),
                    onTap: () => _open(context, const ErrandScreen()),
                  ),
                if (_electricityHere)
                  ServiceCard(
                    icon: const Icon(
                      Icons.electric_meter_outlined,
                      color: MovaColors.violet,
                      size: 28,
                    ),
                    iconColor: MovaColors.violet,
                    title: kElectricityServiceName,
                    subtitle: tr(
                      'Courant prépayé Enka, sans vous déplacer',
                    ),
                    onTap: () => _open(context, const ElectricityScreen()),
                  ),
              ];

              return Column(
                children: [
                  for (var i = 0; i < cards.length; i += 2) ...[
                    if (i > 0) const SizedBox(height: spacing),
                    gridRow(cards.sublist(i, i + 2 > cards.length ? cards.length : i + 2)),
                  ],
                ],
              );
            },
          ),
        ],
      ),
    );
  }
}
