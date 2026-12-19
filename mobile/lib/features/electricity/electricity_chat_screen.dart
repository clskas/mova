import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

import '../../core/api/api_client.dart';
import '../../core/config/market_config.dart';
import '../../core/error/result.dart';
import '../../core/i18n/i18n.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import 'electricity_photo_viewer.dart';

/// Chat entre le client et l'agent SENGA sur une commande de courant
/// (ouvert du paiement jusqu'à 48 h après la fin).
class ElectricityChatScreen extends ConsumerStatefulWidget {
  const ElectricityChatScreen({super.key, required this.orderId});

  final String orderId;

  @override
  ConsumerState<ElectricityChatScreen> createState() => _ElectricityChatScreenState();
}

class _ElectricityChatScreenState extends ConsumerState<ElectricityChatScreen> {
  final _text = TextEditingController();
  final _scroll = ScrollController();
  List<Map<String, dynamic>> _messages = const [];
  bool _open = true;
  bool _loading = true;
  bool _sending = false;
  String? _error;
  String? _token;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    ref.read(apiClientProvider).authToken().then((t) {
      if (mounted) setState(() => _token = t);
    });
    _load();
    _poll = Timer.periodic(const Duration(seconds: 10), (_) => _load());
  }

  @override
  void dispose() {
    _poll?.cancel();
    _text.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _apply(Map<String, dynamic> data) {
    final raw = data['messages'];
    final count = _messages.length;
    _messages = raw is List ? raw.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : const [];
    _open = data['open'] != false;
    if (_messages.length != count) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_scroll.hasClients) _scroll.jumpTo(_scroll.position.maxScrollExtent);
      });
    }
  }

  Future<void> _load() async {
    final result = await ref.read(apiClientProvider).get('/electricity/orders/${widget.orderId}/messages', skipCache: true);
    if (!mounted) return;
    setState(() {
      _loading = false;
      switch (result) {
        case Success(:final data) when data is Map:
          _apply(Map<String, dynamic>.from(data));
          _error = null;
        case Success():
          break;
        case Failure(:final error):
          _error = error.message;
      }
    });
  }

  Future<void> _send({String? photoUrl}) async {
    final text = _text.text.trim();
    if (text.isEmpty && photoUrl == null) return;
    setState(() => _sending = true);
    final result = await ref.read(apiClientProvider).post(
          '/electricity/orders/${widget.orderId}/messages',
          {'text': text, if (photoUrl != null) 'photoUrl': photoUrl},
          retries: 1,
          skipOffline: true,
        );
    if (!mounted) return;
    setState(() {
      _sending = false;
      switch (result) {
        case Success(:final data):
          _apply(data);
          _text.clear();
          _error = null;
        case Failure(:final error):
          _error = error.message;
      }
    });
  }

  Future<void> _sendPhoto() async {
    final picked = await ImagePicker().pickImage(source: ImageSource.camera, imageQuality: 70, maxWidth: 1600);
    if (picked == null || !mounted) return;
    setState(() => _sending = true);
    final upload = await ref.read(apiClientProvider).uploadParcelPhoto(File(picked.path));
    if (!mounted) return;
    switch (upload) {
      case Success(:final data) when data.isNotEmpty:
        await _send(photoUrl: data);
      case Success():
        setState(() => _sending = false);
      case Failure(:final error):
        setState(() {
          _sending = false;
          _error = error.message;
        });
    }
  }

  @override
  Widget build(BuildContext context) {
    return MovaScreen(
      title: tr('Discuter avec l’agent'),
      scrollable: false,
      child: Column(
        children: [
          Text(
            tr('Un agent SENGA vous répond ici. Vous recevez une notification à chaque réponse.'),
            style: Theme.of(context).textTheme.bodySmall?.copyWith(color: MovaColors.textSecondary),
          ),
          const SizedBox(height: 8),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _messages.isEmpty
                    ? Center(child: Text(tr('Écrivez votre question à l’agent SENGA.')))
                    : ListView.builder(
                        controller: _scroll,
                        itemCount: _messages.length,
                        itemBuilder: (_, i) => _bubble(_messages[i]),
                      ),
          ),
          if (_error != null) ...[
            const SizedBox(height: 8),
            MovaErrorBanner(message: _error!),
          ],
          const SizedBox(height: 8),
          if (!_open)
            Text(tr('Le chat est fermé pour cette commande. Contactez le service client SENGA.'))
          else
            Row(
              children: [
                IconButton(
                  icon: const Icon(Icons.photo_camera_outlined),
                  tooltip: tr('Envoyer une photo'),
                  onPressed: _sending ? null : _sendPhoto,
                ),
                Expanded(
                  child: TextField(
                    controller: _text,
                    minLines: 1,
                    maxLines: 4,
                    maxLength: 1000,
                    decoration: InputDecoration(hintText: tr('Votre message'), counterText: ''),
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.send),
                  tooltip: tr('Envoyer'),
                  onPressed: _sending ? null : () => _send(),
                ),
              ],
            ),
        ],
      ),
    );
  }

  Widget _bubble(Map<String, dynamic> m) {
    final mine = m['mine'] == true;
    final photo = m['photoUrl']?.toString();
    final text = m['text']?.toString() ?? '';
    final headers = _token == null || _token!.isEmpty ? null : {'Authorization': 'Bearer $_token'};
    return Align(
      alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.symmetric(vertical: 4),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.75),
        decoration: BoxDecoration(
          color: mine ? MovaColors.violet : MovaColors.cloud,
          borderRadius: BorderRadius.circular(16),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (!mine)
              Text(
                tr(m['senderName']?.toString() ?? 'Agent SENGA'),
                style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600),
              ),
            if (photo != null && photo.isNotEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: GestureDetector(
                  onTap: () => showElectricityPhoto(context, photo, headers: headers),
                  child: ClipRRect(
                  borderRadius: BorderRadius.circular(10),
                  child: Image.network(
                    MarketConfig.resolveMediaUrl(photo),
                    headers: headers,
                    height: 180,
                    fit: BoxFit.cover,
                    errorBuilder: (_, __, ___) => const Icon(Icons.image_not_supported_outlined),
                  ),
                ),
                ),
              ),
            if (text.isNotEmpty) Text(text, style: TextStyle(color: mine ? Colors.white : null)),
          ],
        ),
      ),
    );
  }
}
