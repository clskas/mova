import 'package:flutter/material.dart';

import '../../core/config/market_config.dart';
import '../../core/i18n/i18n.dart';

/// Photo en plein écran (reçu Enka, photo du chat) : pincer pour zoomer et lire les écrits.
Future<void> showElectricityPhoto(BuildContext context, String url, {Map<String, String>? headers}) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(
      fullscreenDialog: true,
      builder: (ctx) => Scaffold(
        backgroundColor: Colors.black,
        appBar: AppBar(
          backgroundColor: Colors.black,
          foregroundColor: Colors.white,
          title: Text(tr('Pincez pour zoomer'), style: const TextStyle(fontSize: 14)),
        ),
        body: InteractiveViewer(
          minScale: 1,
          maxScale: 6,
          child: Center(
            child: Image.network(
              MarketConfig.resolveMediaUrl(url),
              headers: headers,
              fit: BoxFit.contain,
              errorBuilder: (_, __, ___) => const Icon(Icons.image_not_supported_outlined, color: Colors.white54, size: 48),
            ),
          ),
        ),
      ),
    ),
  );
}
