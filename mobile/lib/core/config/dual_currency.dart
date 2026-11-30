import 'app_version.dart';
import 'market_config.dart';

/// Dual currency FC + US dollar (super admin, /public/client-config `currency`).
///
/// Off by default: the app shows only FC. When the admin switches it on for this app
/// (`senga` or `senga_driver`) and a dollar rate is set, prices also show in dollars.
/// Clients always pay in FC.
class DualCurrency {
  DualCurrency._();

  static bool _on = false;
  static double _rate = 0;

  static bool get enabled => _on && _rate > 0;
  static double get usdToCdfRate => _rate;

  /// Reads the `currency` block of the public config; anything unexpected = off.
  static void apply(Object? raw, {bool? driver}) {
    _on = false;
    _rate = 0;
    if (raw is! Map) return;
    final rate = raw['usdToCdfRate'];
    final flags = raw['dualCurrency'];
    final key = (driver ?? AppFlavor.isDriver) ? 'senga_driver' : 'senga';
    _rate = rate is num && rate > 0 ? rate.toDouble() : 0;
    _on = flags is Map && flags[key] == true;
  }

  static String formatUsd(num usd) {
    final cents = (usd * 100).round();
    final whole = cents ~/ 100;
    final rest = cents % 100;
    return rest == 0 ? '$whole \$' : '$whole,${rest.toString().padLeft(2, '0')} \$';
  }

  /// FC only when off. On: « 5 $ ≈ 14 000 FC » for a dollar-priced item,
  /// « 14 000 FC ≈ 5 $ » otherwise.
  static String label(int amountCdf, {Object? priceUsd}) {
    final fc = MarketConfig.formatCdf(amountCdf);
    if (!enabled) return fc;
    final usd = priceUsd is num && priceUsd > 0 ? priceUsd : null;
    if (usd != null) return '${formatUsd(usd)} ≈ $fc';
    if (amountCdf <= 0) return fc;
    return '$fc ≈ ${formatUsd(amountCdf / _rate)}';
  }
}
