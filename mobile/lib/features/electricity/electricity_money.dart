import '../../core/config/dual_currency.dart';
import '../../core/config/market_config.dart';

/// Enka vend le courant en dollars : les commandes récentes ont leurs montants en $
/// (`amountUsd`, `feeUsd`, `totalUsd`) ; les anciennes seulement en FC.
String electricityAmount(Map<String, dynamic> o, String usdKey, String cdfKey) {
  final usd = o[usdKey];
  if (usd is num) return DualCurrency.formatUsd(usd);
  return MarketConfig.formatCdf((o[cdfKey] as num?)?.toInt() ?? 0);
}

/// Ce que le client paie, dans la monnaie qu'il a choisie.
String electricityPaidAmount(Map<String, dynamic> o) {
  final usd = o['totalUsd'];
  if (o['payCurrency'] == 'USD' && usd is num) return DualCurrency.formatUsd(usd);
  return MarketConfig.formatCdf((o['totalCdf'] as num?)?.toInt() ?? 0);
}

/// Montant saisi (« 20 », « 7,5 », « 12.50 ») → dollars, ou null.
double? parseUsdInput(String raw) {
  final s = raw.trim().replaceAll(' ', '').replaceAll(',', '.');
  if (s.isEmpty || !RegExp(r'^\d+(\.\d{0,2})?$').hasMatch(s)) return null;
  final v = double.tryParse(s);
  return v == null || v <= 0 ? null : v;
}
