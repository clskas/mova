import 'package:flutter/material.dart';

import '../../../core/i18n/i18n.dart';
import '../../../core/theme/mova_colors.dart';
import '../../../core/widgets/mova_widgets.dart';

/// Handover at the partner's: the courier reads the code to the partner once he holds the order.
class PickupCodeCard extends StatelessWidget {
  const PickupCodeCard({
    super.key,
    required this.code,
    required this.declared,
    required this.onDeclare,
  });

  final String code;

  /// The courier already left without the partner's confirmation.
  final bool declared;
  final VoidCallback? onDeclare;

  @override
  Widget build(BuildContext context) {
    return MovaCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(tr('Code de retrait'), style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
          const SizedBox(height: 8),
          FittedBox(
            fit: BoxFit.scaleDown,
            child: Text(
              code,
              semanticsLabel: code.split('').join(' '),
              style: const TextStyle(
                fontSize: 40,
                fontWeight: FontWeight.w800,
                letterSpacing: 12,
                color: MovaColors.violet,
              ),
            ),
          ),
          const SizedBox(height: 8),
          Text(
            declared
                ? tr('Le partenaire n’a pas encore confirmé. Il peut toujours taper ce code.')
                : tr('Vérifiez la commande. Donnez ce code au partenaire seulement quand vous l’avez en main.'),
            style: const TextStyle(color: MovaColors.textSecondary),
          ),
          if (!declared) ...[
            const SizedBox(height: 12),
            MovaButton(
              label: tr('Le partenaire ne peut pas valider'),
              isSecondary: true,
              icon: Icons.wifi_off_outlined,
              onPressed: onDeclare,
            ),
          ],
        ],
      ),
    );
  }
}
