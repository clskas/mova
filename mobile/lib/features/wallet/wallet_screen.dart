import 'dart:async';

import 'package:flutter/material.dart';
import '../growth/growth_widgets.dart';
import '../growth/automation_widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/config/client_apps_config.dart';
import '../../core/config/dual_currency.dart';
import '../../core/config/market_config.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_screen.dart';
import '../../core/widgets/mova_widgets.dart';
import '../../core/widgets/pay_currency_picker.dart';
import '../electricity/electricity_money.dart' show parseUsdInput;
import '../../core/api/api_client.dart';
import '../../core/cache/wallet_cache.dart';
import '../../core/error/result.dart';
import '../../core/error/user_friendly_error.dart';
import '../../core/widgets/offline_shell.dart';
import '../../core/wallet/wallet_movements.dart';
import '../../core/wallet/mobile_money_prompt.dart';
import '../../core/i18n/i18n.dart';

int _readCdf(dynamic value) {
  if (value is int) return value;
  if (value is num) return value.round();
  return int.tryParse(value?.toString().replaceAll(RegExp(r'[\s\u00A0\u202F]'), '') ?? '') ?? 0;
}

int? parseWithdrawAmountCdf(String raw) {
  final cleaned = raw.trim().replaceAll(RegExp(r'[\s\u00A0\u202F]'), '').replaceAll(',', '.');
  if (cleaned.isEmpty) return null;
  final asInt = int.tryParse(cleaned);
  if (asInt != null) return asInt;
  final asDouble = double.tryParse(cleaned);
  if (asDouble == null) return null;
  if (asDouble != asDouble.roundToDouble()) return null;
  return asDouble.round();
}

class WalletScreen extends ConsumerStatefulWidget {
  const WalletScreen({super.key});

  @override
  ConsumerState<WalletScreen> createState() => _WalletScreenState();
}

enum _WalletTxFilter { all, recharge, withdraw }

class _WalletScreenState extends ConsumerState<WalletScreen> {
  int _balance = 0;
  List<Map<String, dynamic>> _transactions = [];
  int _txTotal = 0;
  bool _txLoadingMore = false;
  _WalletTxFilter _txFilter = _WalletTxFilter.all;
  bool _loading = true;
  bool _topUpLoading = false;
  String? _pendingTopUpRef;
  bool _withdrawLoading = false;
  bool _topUpSheetOpen = false;
  bool _withdrawSheetOpen = false;
  String? _error;
  DateTime? _lastSync;
  bool _fromCache = false;
  Timer? _topUpPollTimer;
  /// Recharge cards — filtered by admin « Opérateurs Mobile Money » (`senga`).
  List<MobileMoneyProvider> _topUpProviders = MarketConfig.mobileMoneyProviders
      .where((p) => p.id != 'ORANGE_MONEY')
      .toList();

  @override
  void initState() {
    super.initState();
    _loadWallet();
    _loadTopUpProviders();
  }

  Future<void> _loadTopUpProviders({bool fresh = false}) async {
    final api = ref.read(apiClientProvider);
    final result = await api.get('/public/client-config', skipCache: fresh);
    if (!mounted) return;
    if (result case Success(:final data)) {
      // Today's dollar rate and switch, before the customer chooses the currency.
      if (data is Map && data['currency'] is Map) DualCurrency.apply(data['currency']);
      final mm = data['mobileMoney'];
      final row = mm is Map ? mm['senga'] : null;
      if (row is Map) {
        final next = MarketConfig.mobileMoneyProviders
            .where((p) => mmOperatorEnabledFor(row, p.id, 'topup'))
            .toList();
        if (next.isNotEmpty) {
          setState(() => _topUpProviders = next);
        }
      }
    }
  }

  @override
  void dispose() {
    _topUpPollTimer?.cancel();
    super.dispose();
  }

  void _applyWalletData({
    required int balance,
    required List<Map<String, dynamic>> transactions,
    String? error,
  }) {
    _balance = balance;
    _transactions = transactions;
    _loading = false;
    _error = error;
    if (!_topUpSheetOpen && !_withdrawSheetOpen && mounted) {
      setState(() {});
    }
  }

  Future<void> _loadWallet() async {
    if (!_topUpSheetOpen && !_withdrawSheetOpen && mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    } else {
      _loading = true;
      _error = null;
    }

    final cached = await WalletCache.load();
    if (!cached.isEmpty && mounted && !_topUpSheetOpen && !_withdrawSheetOpen) {
      setState(() {
        _balance = cached.balanceCdf;
        _transactions = cached.transactions;
        _lastSync = cached.syncedAt;
        _fromCache = true;
        _loading = false;
      });
    }

    final api = ref.read(apiClientProvider);
    await api.loadToken();
    await api.checkHealth();
    final results = await Future.wait([
      api.get('/wallet'),
      api.get('/wallet/transactions?limit=100&offset=0'),
    ]);
    if (!mounted) return;
    List<Map<String, dynamic>> txs = _transactions;
    switch (results[0]) {
      case Success(:final data):
        _balance = _readCdf(data['availableBalanceCdf'] ?? data['balanceCdf']);
        _fromCache = data['cached'] == true;
        final syncedRaw = data['syncedAt']?.toString();
        _lastSync = syncedRaw != null
            ? DateTime.tryParse(syncedRaw)
            : (_fromCache ? _lastSync : DateTime.now());
        if (!_fromCache) _lastSync = DateTime.now();
      case Failure(:final error):
        _error = error.message;
    }
    switch (results[1]) {
      case Success(:final data):
        final raw = data['data'] as List? ?? data['transactions'] as List? ?? [];
        txs = raw.cast<Map<String, dynamic>>();
        _txTotal = data['total'] as int? ?? txs.length;
      case Failure():
        break;
    }
    _applyWalletData(balance: _balance, transactions: txs, error: _error);
    if (!_topUpSheetOpen && !_withdrawSheetOpen && mounted) setState(() {});
  }

  List<Map<String, dynamic>> get _filteredTransactions {
    return _transactions.where((tx) {
      switch (_txFilter) {
        case _WalletTxFilter.recharge:
          return WalletMovements.isRecharge(tx);
        case _WalletTxFilter.withdraw:
          return WalletMovements.isWithdraw(tx);
        case _WalletTxFilter.all:
          return true;
      }
    }).toList();
  }

  int get _rechargeCount => _transactions.where(WalletMovements.isRecharge).length;
  int get _withdrawCount => _transactions.where(WalletMovements.isWithdraw).length;
  bool get _hasMoreTransactions => _transactions.length < _txTotal;

  Future<void> _loadMoreTransactions() async {
    if (_txLoadingMore || !_hasMoreTransactions) return;
    setState(() => _txLoadingMore = true);
    final api = ref.read(apiClientProvider);
    final offset = _transactions.length;
    final result = await api.get('/wallet/transactions?limit=100&offset=$offset');
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        final raw = data['data'] as List? ?? [];
        final batch = raw.cast<Map<String, dynamic>>();
        setState(() {
          _transactions = [..._transactions, ...batch];
          _txTotal = data['total'] as int? ?? _transactions.length;
          _txLoadingMore = false;
        });
      case Failure():
        setState(() => _txLoadingMore = false);
    }
  }

  String _formatDate(String? raw) {
    if (raw == null) return '';
    try {
      final dt = DateTime.parse(raw);
      final d = dt.day.toString().padLeft(2, '0');
      final m = dt.month.toString().padLeft(2, '0');
      return '$d/$m/${dt.year}';
    } catch (_) {
      return raw;
    }
  }

  Future<void> _showTopUpSheet(MobileMoneyProvider provider) async {
    final stored = await ref.read(apiClientProvider).loadUserPhone();
    final initialPhone =
        (stored != null && MarketConfig.validatePhone(MarketConfig.normalizePhone(stored)))
            ? MarketConfig.normalizePhone(stored)
            : '';
    if (!mounted) return;

    setState(() => _topUpSheetOpen = true);
    final confirmed = await showModalBottomSheet<({int amount, double? usd, String phone})>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => _WalletTopUpSheet(
        provider: provider,
        initialPhone: initialPhone,
      ),
    );
    if (!mounted) return;
    setState(() => _topUpSheetOpen = false);

    if (confirmed != null) {
      await _topUp(provider.id, confirmed.amount, confirmed.phone, usd: confirmed.usd);
    }
  }

  Future<void> _showWithdrawSheet({bool resumeOtp = false}) async {
    if (_balance < MarketConfig.minWalletAmountCdf) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Solde insuffisant — montant minimum : 2 300 FC'))),
      );
      return;
    }
    final initialPhone =
        await ref.read(apiClientProvider).loadUserPhone() ?? '+243812345678';
    if (!mounted) return;

    setState(() {
      _withdrawSheetOpen = true;
      if (resumeOtp) _error = null;
    });
    final confirmed = await showModalBottomSheet<
        ({int amount, String phone, String provider, String otp})>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => _WalletWithdrawSheet(
        maxAmount: _balance,
        initialPhone: initialPhone,
        startOnOtpStep: resumeOtp,
      ),
    );
    if (!mounted) return;
    setState(() => _withdrawSheetOpen = false);

    if (confirmed != null) {
      await _withdraw(confirmed.amount, confirmed.provider, confirmed.phone, confirmed.otp);
    }
  }

  Future<void> _withdraw(int amountCdf, String provider, String phone, String otp) async {
    if (_withdrawLoading) return;
    setState(() => _withdrawLoading = true);
    final api = ref.read(apiClientProvider);
    await api.checkHealth();
    final body = <String, dynamic>{
      'provider': provider,
      'amountCdf': amountCdf,
      'phone': MarketConfig.normalizePhone(phone),
    };
    final trimmedOtp = otp.trim();
    if (trimmedOtp.isNotEmpty) {
      body['otp'] = trimmedOtp;
    }
    final result = await api.post('/wallet/withdraw', body);
    if (!mounted) return;
    setState(() => _withdrawLoading = false);
    switch (result) {
      case Success(:final data):
        final newBalance = data['balanceCdf'] as int?;
        if (newBalance != null) {
          setState(() => _balance = newBalance);
        }
        await _loadWallet();
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                data['message']?.toString() ?? trf('Retrait de {v1} en cours', {'v1': MarketConfig.formatCdf(amountCdf)}),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          );
        }
      case Failure(:final error):
        if (isWithdrawOtpChallengeMessage(error.message)) {
          setState(() => _error = null);
          await _showWithdrawSheet(resumeOtp: true);
        } else {
          setState(() => _error = error.message);
        }
    }
  }

  /// [usd]: paid in dollars by Mobile Money; [amountCdf] is then the credit in FC.
  Future<void> _topUp(String provider, int amountCdf, String phone, {double? usd}) async {
    if (_topUpLoading) return;
    setState(() => _topUpLoading = true);
    final api = ref.read(apiClientProvider);
    await api.checkHealth();
    final result = await api.post('/wallet/top-up', {
      'provider': provider,
      'amountCdf': amountCdf,
      if (usd != null) ...{'currency': 'USD', 'amountUsd': usd},
      'phone': MarketConfig.normalizePhone(phone),
    });
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        if (data['offline'] == true) {
          setState(() => _topUpLoading = false);
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text(
                  data['message']?.toString() ??
                      tr('Enregistré hors ligne, synchronisation à la reconnexion'),
                ),
              ),
            );
          }
          return;
        }
        if (data['pendingMobileMoney'] == true) {
          final providerRef = data['providerRef']?.toString();
          if (providerRef == null || providerRef.isEmpty) {
            setState(() {
              _topUpLoading = false;
              _error = tr('Recharge initiée mais référence manquante. Réessayez.');
            });
            return;
          }
          _pendingTopUpRef = providerRef;
          await openMobileMoneyPrompt(
            paymentUrl: data['paymentUrl']?.toString(),
            providerRef: providerRef,
          );
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text(
                  sanitizeUserMessage(
                    data['message']?.toString(),
                    fallback:
                        'Confirmez la recharge sur votre téléphone avec votre PIN Mobile Money.',
                  ),
                ),
              ),
            );
          }
          await _waitTopUpConfirmation(providerRef, amountCdf);
          return;
        }
        setState(() => _topUpLoading = false);
        final newBalance = data['balanceCdf'] as int?;
        if (newBalance != null) {
          setState(() => _balance = newBalance);
        }
        await _loadWallet();
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                data['message']?.toString() ??
                    trf('Recharge de {v1} effectuée', {'v1': MarketConfig.formatCdf(amountCdf)}),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          );
        }
      case Failure(:final error):
        setState(() {
          _topUpLoading = false;
          _error = error.message;
        });
        // The rate may have just changed: read it again before a retry.
        if (usd != null) await _loadTopUpProviders(fresh: true);
    }
  }

  Future<void> _waitTopUpConfirmation(String providerRef, int amountCdf) async {
    _topUpPollTimer?.cancel();
    var attempts = 0;
    final api = ref.read(apiClientProvider);

    Future<bool> pollOnce() async {
      attempts++;
      if (attempts > 60) {
        if (mounted) {
          setState(() {
            _topUpLoading = false;
            _error =
                tr('Toujours en attente de confirmation Mobile Money. Vérifiez votre téléphone, puis réessayez.');
          });
        }
        return true;
      }
      final status = await api.getWalletTopUpStatus(providerRef);
      if (!mounted) return true;
      switch (status) {
        case Success(:final data):
          if (data['isPaid'] == true || data['status']?.toString() == 'COMPLETED') {
            final newBalance = data['balanceCdf'] as int?;
            setState(() {
              _topUpLoading = false;
              if (newBalance != null) _balance = newBalance;
            });
            await _loadWallet();
            if (mounted) {
              ScaffoldMessenger.of(context).showSnackBar(
                SnackBar(
                  content: Text(
                    trf('Recharge de {v1} confirmée', {'v1': MarketConfig.formatCdf(amountCdf)}),
                  ),
                ),
              );
            }
            return true;
          }
          if (data['status']?.toString() == 'FAILED') {
            setState(() {
              _topUpLoading = false;
              _error = tr('Recharge Mobile Money refusée ou annulée.');
            });
            return true;
          }
        case Failure():
          break;
      }
      return false;
    }

    if (await pollOnce()) return;
    final completer = Completer<void>();
    _topUpPollTimer = Timer.periodic(const Duration(seconds: 3), (timer) async {
      if (await pollOnce()) {
        timer.cancel();
        if (!completer.isCompleted) completer.complete();
      }
    });
    await completer.future;
  }

  @override
  Widget build(BuildContext context) {
    return MovaScreen(
      title: tr('Portefeuille'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const LoyaltyCard(),
          const WalletAutomationCards(),
          MovaCard(
            child: Column(
              children: [
                Text(tr('Solde disponible')),
                const SizedBox(height: 8),
                Text(
                  _loading ? '…' : MarketConfig.formatCdf(_balance),
                  style: const TextStyle(
                    fontSize: 32,
                    fontWeight: FontWeight.bold,
                    color: MovaColors.green,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  MarketConfig.minWalletAmountLabel,
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    color: MovaColors.textSecondary,
                    fontSize: 12,
                  ),
                ),
                if (_lastSync != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    formatLastSync(_lastSync),
                    style: TextStyle(
                      color: _fromCache ? MovaColors.orange : MovaColors.textSecondary,
                      fontSize: 12,
                    ),
                  ),
                ],
                const SizedBox(height: 16),
                MovaButton(
                  label: _withdrawLoading ? tr('Retrait…') : tr('Retirer vers Mobile Money'),
                  icon: Icons.arrow_upward,
                  isSecondary: true,
                  isLoading: _withdrawLoading,
                  onPressed: _withdrawLoading ||
                          _topUpLoading ||
                          _loading ||
                          _balance < MarketConfig.minWalletAmountCdf
                      ? null
                      : _showWithdrawSheet,
                ),
              ],
            ),
          ),
          if (_error != null) ...[
            const SizedBox(height: 16),
            MovaErrorBanner(
              message: isWithdrawOtpChallengeMessage(_error) ? withdrawOtpPromptFr : _error!,
              onRetry: isWithdrawOtpChallengeMessage(_error)
                  ? () => _showWithdrawSheet(resumeOtp: true)
                  : _loadWallet,
            ),
          ],
          if (_topUpLoading) ...[
            const SizedBox(height: 16),
            MovaCard(
              child: Column(
                children: [
                  Text(
                    tr('Confirmez sur votre téléphone'),
                    style: TextStyle(fontWeight: FontWeight.w600),
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 8),
                  Text(
                    tr('Validez ou annulez le PIN Mobile Money sur le téléphone. '
                    'Ne relancez pas tout de suite si vous avez appuyé sur Annuler.'),
                    textAlign: TextAlign.center,
                    style: TextStyle(color: MovaColors.textSecondary, fontSize: 13),
                  ),
                  TextButton(
                    onPressed: () async {
                      _topUpPollTimer?.cancel();
                      final pendingRef = _pendingTopUpRef;
                      setState(() {
                        _topUpLoading = false;
                        _pendingTopUpRef = null;
                        _error =
                            tr('Recharge annulée. Si le PIN réapparaît, refusez-le puis réessayez.');
                      });
                      if (pendingRef != null && pendingRef.isNotEmpty) {
                        await ref.read(apiClientProvider).post(
                          '/wallet/top-up/cancel-pending',
                          {'providerRef': pendingRef},
                        );
                      }
                    },
                    child: Text(tr('Annuler (PIN Cancel)')),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 24),
          Text(tr('Recharger avec'), style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 12),
          if (ref.read(apiClientProvider).isMockMode)
            MovaCard(
              margin: const EdgeInsets.only(bottom: 8),
              onTap: _topUpLoading
                  ? null
                  : () async {
                      final phone =
                          await ref.read(apiClientProvider).loadUserPhone() ?? '+243900000010';
                      await _topUp('MOCK', 50000, phone);
                    },
              child: Row(
                children: [
                  Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      color: MovaColors.violet.withValues(alpha: 0.15),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: const Icon(Icons.science_outlined, color: MovaColors.violet),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(tr('Recharge test (simulation)'), style: TextStyle(fontWeight: FontWeight.w600)),
                        Text(
                          tr('+50 000 FC instantanés (simulation hors production)'),
                          style: TextStyle(fontSize: 12, color: MovaColors.textSecondary),
                        ),
                      ],
                    ),
                  ),
                  const Icon(Icons.bolt, color: MovaColors.green),
                ],
              ),
            ),
          if (_topUpProviders.isEmpty)
            Padding(
              padding: EdgeInsets.only(bottom: 8),
              child: Text(
                tr('Aucun opérateur Mobile Money disponible pour la recharge.'),
                style: TextStyle(color: MovaColors.textSecondary, fontSize: 13),
              ),
            )
          else
            ..._topUpProviders.map((p) => MovaCard(
                  margin: const EdgeInsets.only(bottom: 8),
                  onTap: _topUpLoading ? null : () => _showTopUpSheet(p),
                  child: Row(
                    children: [
                      Container(
                        width: 40,
                        height: 40,
                        decoration: BoxDecoration(
                          color: Color(p.color),
                          borderRadius: BorderRadius.circular(8),
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Text(
                          tr(p.name),
                          style: const TextStyle(fontWeight: FontWeight.w600),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      const Icon(Icons.add_circle_outline, color: MovaColors.violet),
                    ],
                  ),
                )),
          const SizedBox(height: 24),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(tr('Historique'), style: Theme.of(context).textTheme.titleMedium),
              if (!_loading)
                IconButton(
                  icon: const Icon(Icons.refresh),
                  onPressed: _loadWallet,
                  tooltip: tr('Actualiser'),
                ),
            ],
          ),
          const SizedBox(height: 8),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                ChoiceChip(
                  label: Text(trf('Tout ({length})', {'length': _transactions.length})),
                  selected: _txFilter == _WalletTxFilter.all,
                  onSelected: (_) => setState(() => _txFilter = _WalletTxFilter.all),
                ),
                const SizedBox(width: 8),
                ChoiceChip(
                  label: Text(trf('Recharges ({_rechargeCount})', {'_rechargeCount': _rechargeCount})),
                  selected: _txFilter == _WalletTxFilter.recharge,
                  onSelected: (_) => setState(() => _txFilter = _WalletTxFilter.recharge),
                ),
                const SizedBox(width: 8),
                ChoiceChip(
                  label: Text(trf('Retraits ({_withdrawCount})', {'_withdrawCount': _withdrawCount})),
                  selected: _txFilter == _WalletTxFilter.withdraw,
                  onSelected: (_) => setState(() => _txFilter = _WalletTxFilter.withdraw),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            )
          else if (_filteredTransactions.isEmpty)
            Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Text(
                tr('Aucune opération pour ce filtre'),
                textAlign: TextAlign.center,
                style: TextStyle(color: MovaColors.textSecondary),
              ),
            )
          else
            ..._filteredTransactions.map((tx) {
              final amount = tx['amountCdf'] as int? ?? 0;
              final isCredit = amount >= 0;
              final isRecharge = WalletMovements.isRecharge(tx);
              final isWithdraw = WalletMovements.isWithdraw(tx);
              return Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: MovaCard(
                  child: Row(
                    children: [
                      Icon(
                        isRecharge
                            ? Icons.add_circle_outline
                            : isWithdraw
                                ? Icons.remove_circle_outline
                                : isCredit
                                    ? Icons.arrow_downward
                                    : Icons.arrow_upward,
                        color: isRecharge
                            ? MovaColors.green
                            : isWithdraw
                                ? MovaColors.orange
                                : isCredit
                                    ? MovaColors.green
                                    : MovaColors.midnight,
                        size: 20,
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              WalletMovements.label(tx),
                              style: const TextStyle(fontWeight: FontWeight.w600),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            Text(
                              _formatDate(tx['createdAt']?.toString()),
                              style: const TextStyle(
                                color: MovaColors.textSecondary,
                                fontSize: 12,
                              ),
                            ),
                          ],
                        ),
                      ),
                      Text(
                        '${isCredit ? '+' : ''}${MarketConfig.formatCdf(amount.abs())}',
                        style: TextStyle(
                          fontWeight: FontWeight.bold,
                          color: isCredit ? MovaColors.green : MovaColors.midnight,
                        ),
                      ),
                    ],
                  ),
                ),
              );
            }),
          if (!_loading && _hasMoreTransactions)
            Padding(
              padding: const EdgeInsets.only(top: 8, bottom: 16),
              child: OutlinedButton(
                onPressed: _txLoadingMore ? null : _loadMoreTransactions,
                child: Text(
                  _txLoadingMore
                      ? tr('Chargement…')
                      : trf('Charger plus ({length} / {_txTotal})', {'length': _transactions.length, '_txTotal': _txTotal}),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _WalletWithdrawSheet extends ConsumerStatefulWidget {
  const _WalletWithdrawSheet({
    required this.maxAmount,
    required this.initialPhone,
    this.startOnOtpStep = false,
  });

  final int maxAmount;
  final String initialPhone;
  final bool startOnOtpStep;

  @override
  ConsumerState<_WalletWithdrawSheet> createState() => _WalletWithdrawSheetState();
}

class _WalletWithdrawSheetState extends ConsumerState<_WalletWithdrawSheet> {
  late final TextEditingController _amountController;
  late final TextEditingController _phoneController;
  late final TextEditingController _otpController;
  late String _providerId;
  bool _otpSent = false;
  bool _otpLoading = false;
  String? _otpPhone;
  String? _otpDeliveryHint;
  String? _formError;
  List<MobileMoneyProvider> _providers = MarketConfig.mobileMoneyProviders
      .where((p) => p.id != 'ORANGE_MONEY')
      .toList();

  @override
  void initState() {
    super.initState();
    _amountController = TextEditingController(
      text: widget.maxAmount >= 5000 ? '5000' : '${widget.maxAmount}',
    );
    _phoneController = TextEditingController(text: widget.initialPhone);
    _otpController = TextEditingController(text: '000000');
    _providerId = _providers.isNotEmpty
        ? _providers.firstWhere((p) => p.id == 'MPESA', orElse: () => _providers.first).id
        : MarketConfig.mobileMoneyProviders.first.id;
    if (widget.startOnOtpStep) {
      _otpSent = true;
      _otpPhone = MarketConfig.normalizePhone(widget.initialPhone);
    }
    _loadProviders();
  }

  Future<void> _loadProviders() async {
    final api = ref.read(apiClientProvider);
    final result = await api.get('/public/client-config');
    if (!mounted) return;
    if (result case Success(:final data)) {
      final mm = data['mobileMoney'];
      final row = mm is Map ? mm['senga'] : null;
      if (row is Map) {
        final next = MarketConfig.mobileMoneyProviders
            .where((p) => mmOperatorEnabledFor(row, p.id, 'withdraw'))
            .toList();
        if (next.isNotEmpty) {
          setState(() {
            _providers = next;
            if (!_providers.any((p) => p.id == _providerId)) {
              _providerId = _providers.first.id;
            }
          });
        }
      }
    }
  }

  @override
  void dispose() {
    _amountController.dispose();
    _phoneController.dispose();
    _otpController.dispose();
    super.dispose();
  }

  ({int amount, String phone})? _validatedAmountPhone() {
    final amount = parseWithdrawAmountCdf(_amountController.text);
    if (amount == null) {
      setState(() => _formError = tr('Montant invalide. Entrez un nombre entier en FC.'));
      return null;
    }
    if (amount < MarketConfig.minWalletAmountCdf) {
      setState(() => _formError =
          tr('Montant minimum : 1 000 FC. Vous pouvez retirer une partie du solde si ce montant reste ≥ 1 000 FC.'));
      return null;
    }
    if (amount > widget.maxAmount) {
      setState(() => _formError = trf('Maximum : {v1}', {'v1': MarketConfig.formatCdf(widget.maxAmount)}));
      return null;
    }
    final phone = MarketConfig.normalizePhone(_phoneController.text.trim());
    if (!MarketConfig.validatePhone(phone)) {
      setState(() => _formError = tr('Numéro Mobile Money invalide. Format : +243XXXXXXXXX'));
      return null;
    }
    final mismatch = MarketConfig.mmPrefixMismatchFr(_providerId, phone);
    if (mismatch != null) {
      setState(() => _formError = mismatch);
      return null;
    }
    setState(() => _formError = null);
    return (amount: amount, phone: phone);
  }

  Future<void> _sendOtp() async {
    final parsed = _validatedAmountPhone();
    if (parsed == null || _otpLoading) return;
    setState(() => _otpLoading = true);
    final api = ref.read(apiClientProvider);
    final result = await api.post('/wallet/withdraw/otp', {
      'provider': _providerId,
      'amountCdf': parsed.amount,
      'phone': parsed.phone,
    });
    if (!mounted) return;
    setState(() => _otpLoading = false);
    switch (result) {
      case Success(:final data):
        final map = data is Map ? Map<String, dynamic>.from(data as Map) : <String, dynamic>{};
        final skipOtp = map['skipOtp'] == true || map['otpRequired'] == false;
        if (skipOtp) {
          Navigator.pop(
            context,
            (amount: parsed.amount, phone: parsed.phone, provider: _providerId, otp: ''),
          );
          return;
        }
        final msg = map['message']?.toString();
        setState(() {
          _otpSent = true;
          _otpPhone = parsed.phone;
          _otpDeliveryHint = (msg != null && msg.isNotEmpty) ? msg : null;
          _formError = null;
        });
      case Failure(:final error):
        setState(() => _formError = error.message);
    }
  }

  void _confirm() {
    final parsed = _validatedAmountPhone();
    if (parsed == null) return;
    // Same button triggers OTP first, then confirms after the code is entered.
    if (!_otpSent || _otpPhone != parsed.phone) {
      _sendOtp();
      return;
    }
    final otp = _otpController.text.trim();
    if (!RegExp(r'^\d{6}$').hasMatch(otp)) {
      setState(() => _formError = withdrawOtpPromptFr);
      return;
    }
    Navigator.pop(
      context,
      (amount: parsed.amount, phone: parsed.phone, provider: _providerId, otp: otp),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: EdgeInsets.only(
        left: 16,
        right: 16,
        top: 24,
        bottom: MediaQuery.of(context).viewInsets.bottom + 24,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              tr('Retirer vers Mobile Money'),
              style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Text(
              trf('Solde disponible : {v1}', {'v1': MarketConfig.formatCdf(widget.maxAmount)}),
              style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
            ),
            const SizedBox(height: 8),
            Text(
              tr('Vous pouvez retirer une partie du solde (minimum : 1 000 FC). Le reste reste sur le portefeuille.'),
              style: TextStyle(color: MovaColors.textSecondary, fontSize: 13),
            ),
            const SizedBox(height: 8),
            Text(
              tr('SMS temporairement indisponibles : tous les clients confirment avec le code 000000 (en attendant les crédits SMS).'),
              style: TextStyle(color: MovaColors.textSecondary, fontSize: 13),
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              value: _providers.any((p) => p.id == _providerId)
                  ? _providerId
                  : (_providers.isNotEmpty ? _providers.first.id : _providerId),
              decoration: InputDecoration(
                labelText: tr('Opérateur'),
                prefixIcon: Icon(Icons.account_balance_wallet_outlined),
              ),
              items: _providers
                  .map((p) => DropdownMenuItem(value: p.id, child: Text(tr(p.name))))
                  .toList(),
              onChanged: _otpSent
                  ? null
                  : (v) {
                      if (v != null) setState(() => _providerId = v);
                    },
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _amountController,
              enabled: !_otpSent,
              keyboardType: TextInputType.number,
              decoration: InputDecoration(
                labelText: tr('Montant (FC)'),
                helperText: tr('Minimum : 1 000 FC — pas besoin de vider tout le solde'),
                prefixIcon: const Icon(Icons.payments_outlined),
                suffixIcon: !_otpSent && widget.maxAmount >= MarketConfig.minWalletAmountCdf
                    ? TextButton(
                        onPressed: () => setState(() {
                          _amountController.text = '${widget.maxAmount}';
                          _formError = null;
                        }),
                        child: Text(tr('Tout')),
                      )
                    : null,
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _phoneController,
              enabled: !_otpSent,
              keyboardType: TextInputType.phone,
              decoration: InputDecoration(
                labelText: tr('Numéro Mobile Money'),
                prefixIcon: Icon(Icons.phone_outlined),
              ),
            ),
            const SizedBox(height: 12),
            Text(
              _otpSent
                  ? (_otpDeliveryHint ??
                      tr('Code envoyé. Saisissez les 6 chiffres (SMS ou e-mail) pour confirmer le versement.'))
                  : tr('Le code à 6 chiffres s’affiche ici après envoi — ce n’est pas une erreur.'),
              style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _otpController,
              enabled: !_otpLoading,
              keyboardType: TextInputType.number,
              maxLength: 6,
              decoration: InputDecoration(
                labelText: tr('Code à 6 chiffres'),
                prefixIcon: Icon(Icons.pin_outlined),
                counterText: '',
              ),
            ),
            if (_otpSent)
              TextButton(
                onPressed: _otpLoading
                    ? null
                    : () => setState(() {
                          _otpSent = false;
                          _otpPhone = null;
                          _otpDeliveryHint = null;
                          _otpController.clear();
                          _formError = null;
                        }),
                child: Text(tr('Renvoyer le code / modifier le numéro')),
              ),
            if (_formError != null) ...[
              const SizedBox(height: 12),
              Text(
                _formError!,
                style: TextStyle(
                  color: isWithdrawOtpChallengeMessage(_formError)
                      ? MovaColors.textSecondary
                      : MovaColors.error,
                  fontSize: 13,
                ),
              ),
            ],
            const SizedBox(height: 20),
            MovaButton(
              label: _otpLoading
                  ? tr('Envoi du code…')
                  : _otpSent
                      ? tr('Confirmer le retrait')
                      : tr('Envoyer le code'),
              icon: _otpSent ? Icons.check : Icons.pin_outlined,
              isLoading: _otpLoading,
              onPressed: _otpLoading ? null : _confirm,
            ),
          ],
        ),
      ),
    );
  }
}

class _WalletTopUpSheet extends StatefulWidget {
  const _WalletTopUpSheet({
    required this.provider,
    required this.initialPhone,
  });

  final MobileMoneyProvider provider;
  final String initialPhone;

  @override
  State<_WalletTopUpSheet> createState() => _WalletTopUpSheetState();
}

class _WalletTopUpSheetState extends State<_WalletTopUpSheet> {
  late final TextEditingController _amountController;
  late final TextEditingController _phoneController;

  /// Top-up paid in dollars (admin switch, off by default). The wallet stays in FC.
  bool _usd = false;

  int get _usdCents => ((parseUsdInput(_amountController.text) ?? 0) * 100).round();

  void _chooseCurrency(bool usd) {
    if (usd == _usd) return;
    setState(() {
      _usd = usd;
      _amountController.text = usd ? '5' : '10000';
    });
  }

  void _confirmUsd() {
    final cents = _usdCents;
    if (cents < DualCurrency.minPayCents || cents > DualCurrency.maxPayCents) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(trf('Montant en dollars : entre {min} et {max}.', {
            'min': DualCurrency.formatUsd(DualCurrency.minPayCents / 100),
            'max': DualCurrency.formatUsd(DualCurrency.maxPayCents / 100),
          })),
        ),
      );
      return;
    }
    final phone = _phoneController.text.trim();
    final mismatch = MarketConfig.mmPrefixMismatchFr(widget.provider.id, phone);
    if (mismatch != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(mismatch)));
      return;
    }
    Navigator.pop(context, (amount: DualCurrency.walletCdfFor(cents), usd: cents / 100, phone: phone));
  }

  @override
  void initState() {
    super.initState();
    _amountController = TextEditingController(text: '10000');
    _phoneController = TextEditingController(text: widget.initialPhone);
  }

  @override
  void dispose() {
    _amountController.dispose();
    _phoneController.dispose();
    super.dispose();
  }

  void _confirm() {
    if (_usd) return _confirmUsd();
    final amount = int.tryParse(_amountController.text.trim()) ?? 0;
    if (amount < MarketConfig.minWalletAmountCdf) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(tr('Montant minimum : 2 300 FC'))),
      );
      return;
    }
    final phone = _phoneController.text.trim();
    final mismatch = MarketConfig.mmPrefixMismatchFr(widget.provider.id, phone);
    if (mismatch != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(mismatch)));
      return;
    }
    Navigator.pop(
      context,
      (amount: amount, usd: null, phone: phone),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: EdgeInsets.only(
        left: 16,
        right: 16,
        top: 24,
        bottom: MediaQuery.of(context).viewInsets.bottom + 24,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              trf('Recharger via {name}', {'name': widget.provider.name}),
              style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Text(
              _usd
                  ? tr('Vous payez en dollars par Mobile Money. Votre wallet reste en FC.')
                  : widget.provider.id == 'ORANGE_MONEY'
                  ? tr('Numéro Orange (80 / 84 / 85 / 89), minimum 2 300 FC. Si aucune confirmation n’apparaît, utilisez M-Pesa ou Airtel Money.')
                  : tr('Confirmez le paiement sur votre téléphone (PIN Mobile Money). Minimum 2 300 FC.'),
              style: const TextStyle(color: MovaColors.textSecondary, fontSize: 13),
            ),
            const SizedBox(height: 16),
            if (DualCurrency.canPayInUsd) ...[
              PayCurrencyPicker(usd: _usd, onChanged: _chooseCurrency),
              const SizedBox(height: 12),
            ],
            TextField(
              controller: _amountController,
              keyboardType: _usd ? const TextInputType.numberWithOptions(decimal: true) : TextInputType.number,
              onChanged: _usd ? (_) => setState(() {}) : null,
              decoration: InputDecoration(
                labelText: _usd ? tr('Montant (\$)') : tr('Montant (FC)'),
                helperText: _usd
                    ? trf('Votre wallet recevra {cdf} (1 \$ = {rate}).', {
                        'cdf': MarketConfig.formatCdf(DualCurrency.walletCdfFor(_usdCents)),
                        'rate': MarketConfig.formatCdf(DualCurrency.usdToCdfRate.round()),
                      })
                    : MarketConfig.minWalletAmountLabel,
                helperMaxLines: 2,
                prefixIcon: const Icon(Icons.payments_outlined),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _phoneController,
              keyboardType: TextInputType.phone,
              decoration: InputDecoration(
                labelText: tr('Numéro mobile money'),
                prefixIcon: Icon(Icons.phone_outlined),
              ),
            ),
            const SizedBox(height: 20),
            MovaButton(
              label: tr('Confirmer la recharge'),
              icon: Icons.check,
              onPressed: _confirm,
            ),
          ],
        ),
      ),
    );
  }
}
