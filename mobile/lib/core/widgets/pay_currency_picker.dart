import 'package:flutter/material.dart';

import '../i18n/i18n.dart';

/// « Payer en : Francs (FC) / Dollars (\$) » — same choice as « Sombela nga Courant ».
class PayCurrencyPicker extends StatelessWidget {
  const PayCurrencyPicker({super.key, required this.usd, required this.onChanged});

  final bool usd;

  /// Null = locked (payment being confirmed).
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final change = onChanged;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(tr('Payer en'), style: Theme.of(context).textTheme.titleSmall),
        const SizedBox(height: 4),
        Wrap(
          spacing: 8,
          children: [
            ChoiceChip(
              key: const Key('pay-currency-cdf'),
              label: Text(tr('Francs (FC)')),
              selected: !usd,
              onSelected: change == null ? null : (_) => change(false),
            ),
            ChoiceChip(
              key: const Key('pay-currency-usd'),
              label: Text(tr('Dollars (\$)')),
              selected: usd,
              onSelected: change == null ? null : (_) => change(true),
            ),
          ],
        ),
      ],
    );
  }
}
