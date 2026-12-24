import 'app_version.dart';
import 'market_config.dart';

/// Dual currency FC + US dollar (super admin, /public/client-config `currency`).
///
/// Off by default: the app shows only FC. When the admin switches it on for this app
/// (`senga` or `senga_driver`) and a dollar rate is set, prices also show in dollars.
/// A second switch (`payInUsd`) lets the customer choose dollars to pay by Mobile Money or
/// to top up the wallet; the wallet itself stays in FC.
class DualCurrency {
  DualCurrency._();

  static bool _on = false;
  static bool _payOn = false;
  static double _rate = 0;

  static bool get enabled => _on && _rate > 0;
  static double get usdToCdfRate => _rate;

  /// The customer may choose « $ » to pay or top up in this app (off by default).
  static bool get canPayInUsd => _payOn && _rate > 0;

  /// Bounds of one payment in dollars (same as the server).
  static const minPayCents = 100;
  static const maxPayCents = 200000;

  static double _trimNoise(double n) => (n * 10000).round() / 10000;

  /// Dollar cents for a price in FC, rounded up (same formula as the server, which checks it).
  static int usdCentsFor(int amountCdf) =>
      _rate > 0 && amountCdf > 0 ? _trimNoise(amountCdf * 100 / _rate).ceil() : 0;

  /// FC credited on the wallet for a top-up in dollars, rounded down.
  static int walletCdfFor(int usdCents) =>
      _rate > 0 && usdCents > 0 ? _trimNoise(usdCents * _rate / 100).floor() : 0;

  /// This price can be paid in dollars (switch on, at least 1 \$).
  static bool canPayAmountInUsd(int amountCdf) {
    final cents = usdCentsFor(amountCdf);
    return canPayInUsd && cents >= minPayCents && cents <= maxPayCents;
  }

  /// Reads the `currency` block of the public config; anything unexpected = off.
  static void apply(Object? raw, {bool? driver}) {
    _on = false;
    _payOn = false;
    _rate = 0;
    if (raw is! Map) return;
    final rate = raw['usdToCdfRate'];
    final flags = raw['dualCurrency'];
    final key = (driver ?? AppFlavor.isDriver) ? 'senga_driver' : 'senga';
    _rate = rate is num && rate > 0 ? rate.toDouble() : 0;
    _on = flags is Map && flags[key] == true;
    final pay = raw['payInUsd'];
    _payOn = pay is Map && pay[key] == true;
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
