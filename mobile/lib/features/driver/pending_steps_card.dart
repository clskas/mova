import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_widgets.dart';

/// « Étape enregistrée, en attente de connexion » on a mission screen, while steps tapped on a
/// weak network wait to be sent. [onSent] reloads the mission once they are gone.
class PendingStepsCard extends ConsumerStatefulWidget {
  const PendingStepsCard({super.key, required this.path, required this.onSent});

  final String path;
  final VoidCallback onSent;

  @override
  ConsumerState<PendingStepsCard> createState() => _PendingStepsCardState();
}

class _PendingStepsCardState extends ConsumerState<PendingStepsCard> {
  StreamSubscription<int>? _sub;
  bool _pending = false;
  bool _withPin = false;

  @override
  void initState() {
    super.initState();
    _read();
    _sub = ref.read(apiClientProvider).pendingStepsChanges?.listen((_) {
      if (!mounted) return;
      final before = _pending;
      setState(_read);
      if (before && !_pending) widget.onSent();
    });
  }

  void _read() {
    final steps = ref.read(apiClientProvider).pendingSteps(widget.path);
    _pending = steps.isNotEmpty;
    _withPin = steps.any((s) => s['deliveryPin'] != null || s['completionPin'] != null);
  }

  @override
  void dispose() {
    _sub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!_pending) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: MovaCard(
        key: const Key('pendingMissionSteps'),
        child: Row(
          children: [
            const Icon(Icons.cloud_upload_outlined, color: MovaColors.orange),
            const SizedBox(width: 12),
            Expanded(
              child: Text(
                _withPin
                    ? tr('Code PIN enregistré, il sera vérifié dès que le réseau revient. Gardez-le : s’il est refusé, l’application vous le redemandera.')
                    : tr('Étape enregistrée, en attente de connexion. Continuez la mission : elle sera envoyée dès que le réseau revient.'),
                style: const TextStyle(fontSize: 13),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
