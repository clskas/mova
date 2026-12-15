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

  @override
  void initState() {
    super.initState();
    ref.read(apiClientProvider).get('/public/client-config').then((result) {
      if (!mounted) return;
      if (result case Success(:final data)) {
        setState(() => _electricityHere = !electricityTileOnHome(data));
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

              return Column(
                children: [
                  gridRow([
                    ServiceCard(
                      icon: MovaServiceIcon.food(color: MovaColors.green),
                      iconColor: MovaColors.green,
                      title: tr('Livraison commerces'),
                      subtitle: tr('Restaurants, supermarchés…'),
                      onTap: () => _open(context, const FoodDeliveryScreen()),
                    ),
                    ServiceCard(
                      icon: MovaServiceIcon.parcel(color: MovaColors.green),
                      iconColor: MovaColors.green,
                      title: tr('Livraison colis'),
                      subtitle: tr('Envoyez un colis en toute sécurité'),
                      onTap: () => _open(context, const ParcelDeliveryScreen()),
                    ),
                  ]),
                  const SizedBox(height: spacing),
                  gridRow([
                    ServiceCard(
                      icon: const Icon(
                        Icons.bolt_outlined,
                        color: MovaColors.orange,
                        size: 28,
                      ),
                      iconColor: MovaColors.orange,
                      title: tr('Livraison express'),
                      subtitle: tr('Envoi urgent en moins de 45 min'),
                      onTap: () =>
                          _open(context, const ExpressDeliveryScreen()),
                    ),
                    ServiceCard(
                      icon: MovaServiceIcon.errand(color: MovaColors.orange),
                      iconColor: MovaColors.orange,
                      title: tr('Courses & commissions'),
                      subtitle: tr('Achats et courses pour vous'),
                      onTap: () => _open(context, const ErrandScreen()),
                    ),
                  ]),
                  if (_electricityHere) ...[
                    const SizedBox(height: spacing),
                    gridRow([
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
                    ]),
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
