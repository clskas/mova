import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/auth/apple_sign_in.dart';
import '../../core/auth/compte_afrisoft.dart';
import '../../core/auth/google_sign_in.dart';
import '../../core/config/market_config.dart';
import '../../core/api/api_client.dart';
import '../../core/error/result.dart';
import '../../core/referral/referral_invite.dart';
import '../../core/theme/mova_colors.dart';
import '../../core/widgets/mova_widgets.dart';
import '../help/legal_screen.dart';
import 'local_pin_setup_screen.dart';
import 'otp_sms_autofill.dart';
import 'pin_session.dart';
import 'widgets/pin_digit_pad.dart';
import 'widgets/six_digit_pin_field.dart';
import '../../core/i18n/i18n.dart';

enum PhoneLoginStep { phone, pin, forgot, otp, googleOtp }

/// Écran de connexion téléphone : PIN local ou SMS OTP.
class PhoneLoginPanel extends ConsumerStatefulWidget {
  const PhoneLoginPanel({
    super.key,
    required this.appRole,
    required this.onAuthenticated,
    this.phoneHint = '+243',
    this.subtitle = 'Entrez votre numéro +243',
  });

  final String appRole;
  final Future<void> Function(Map<String, dynamic> data) onAuthenticated;
  final String phoneHint;
  final String subtitle;

  @override
  ConsumerState<PhoneLoginPanel> createState() => _PhoneLoginPanelState();
}

class _PhoneLoginPanelState extends ConsumerState<PhoneLoginPanel> {
  final _phoneController = TextEditingController();
  final _codeController = TextEditingController();
  final _pinController = TextEditingController();
  final _referralController = TextEditingController();

  /// Referral open in Admin → Automatisations (client-config growth.referral).
  bool _referralEnabled = false;
  bool _referralOpen = false;

  PhoneLoginStep _step = PhoneLoginStep.phone;
  bool _loading = false;
  bool _forgotPinRecovery = false;
  String? _error;
  String? _mockHint;
  String? _normalizedPhone;
  String? _googleChallengeId;
  String? _googleOtpChannel;
  String? _googleDestinationMasked;
  /// `google` | `apple` — which provider issued the email OTP challenge.
  String _socialProvider = 'google';
  bool _pinSubmitLock = false;
  bool _legalAccepted = false;

  /// Compte AfriSoft on: every button leads to it. Null (off or down): usual sign-in.
  AfrisoftConfig? _afrisoft;
  late final Future<void> _afrisoftRead;

  /// Session opened by the Compte AfriSoft, kept until the account's PIN is typed.
  Map<String, dynamic>? _awaitingPin;

  /// Link accepted, waiting for a sign-in made the usual way.
  String? _pendingTicket;

  /// Google Sign-In on phone / forgot. On iOS, shown only with Apple (Guideline 4.8).
  bool get _showGoogleSignIn =>
      (_step == PhoneLoginStep.phone || _step == PhoneLoginStep.forgot);

  /// Sign in with Apple — iOS only (App Store Guideline 4.8).
  /// Everywhere when the Compte AfriSoft offers it: its page works in any browser.
  bool get _showAppleSignIn =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.iOS || (_afrisoft?.methods.contains('apple') ?? false)) &&
      (_step == PhoneLoginStep.phone || _step == PhoneLoginStep.forgot);

  @override
  void initState() {
    super.initState();
    if (widget.phoneHint != '+243') {
      _phoneController.text = widget.phoneHint;
    }
    _afrisoftRead = CompteAfrisoft.loadConfig(ref.read(apiClientProvider)).then((c) {
      if (mounted) setState(() => _afrisoft = c);
    });
    _restoreSavedPhone();
    unawaited(_loadReferral());
    _pinController.addListener(_onPinOrOtpChanged);
    _codeController.addListener(_onPinOrOtpChanged);
  }

  /// Shows « J'ai un code de parrainage » when referral is open; an invitation link fills it.
  Future<void> _loadReferral() async {
    final code = await ReferralInvite.captureInstallReferrer();
    if (!mounted) return;
    if (code != null) {
      setState(() {
        _referralController.text = code;
        _referralOpen = true;
      });
    }
    final result = await ref.read(apiClientProvider).get('/public/client-config');
    if (!mounted) return;
    if (result case Success(:final data)) {
      final growth = data['growth'];
      final referral = growth is Map ? growth['referral'] : null;
      final on = referral is Map && referral['enabled'] == true;
      if (on != _referralEnabled) setState(() => _referralEnabled = on);
    }
  }

  /// False when the Compte AfriSoft is not used: the caller then signs in the usual way.
  Future<bool> _viaAfrisoft({String? method, String? phone}) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    await _afrisoftRead;
    final config = _afrisoft;
    if (!mounted || config == null || !config.methods.contains(method ?? 'phone')) return false;
    final opened = await CompteAfrisoft.authorize(config, method: method, phone: phone);
    if (!mounted) return true;
    switch (opened) {
      case Failure(:final error):
        _afrisoftFailed(error);
      case Success(data: null):
        setState(() => _loading = false);
      case Success(data: final code?):
        final result = await CompteAfrisoft.signIn(ref.read(apiClientProvider), code);
        if (mounted) await _handleAfrisoftResult(result);
    }
    return true;
  }

  /// Nobody is ever stuck: the usual sign-in comes back.
  void _afrisoftFailed(MovaFailure error) => setState(() {
        _loading = false;
        _afrisoft = null;
        _error = error.message;
      });

  Future<void> _handleAfrisoftResult(Result<Map<String, dynamic>> result) async {
    switch (result) {
      case Failure(:final error):
        _afrisoftFailed(error);
      case Success(:final data) when data['linkRequired'] == true:
        final needsProof = data['needsProof'] == true;
        final ticket = '${data['ticket']}';
        final agreed = await _askLink(needsProof: needsProof);
        if (!mounted) return;
        if (agreed && !needsProof) {
          final linked = await CompteAfrisoft.link(ref.read(apiClientProvider), ticket);
          if (mounted) await _handleAfrisoftResult(linked);
          return;
        }
        setState(() {
          _loading = false;
          _afrisoft = null; // refused, or proof needed: the usual sign-in is back
          if (agreed) _pendingTicket = ticket;
        });
      case Success(:final data):
        _awaitingPin = data;
        await _handleAuthResult(result, _normalizedPhone ?? '');
    }
  }

  Future<bool> _askLink({required bool needsProof}) async {
    final agreed = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => AlertDialog(
        scrollable: true,
        title: Text(tr('Votre compte SENGA')),
        content: Text(
          needsProof
              ? tr('Votre compte SENGA n’a pas servi depuis longtemps. Pour vérifier qu’il est bien à vous, connectez-vous une fois comme avant. Il sera ensuite relié à votre Compte AfriSoft.')
              : tr('Vous avez déjà un compte SENGA. Voulez-vous le relier à votre Compte AfriSoft ? Vos courses et votre portefeuille restent.'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('Annuler'))),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(needsProof ? tr('D’accord') : tr('Relier')),
          ),
        ],
      ),
    );
    return agreed == true;
  }

  /// Signed in the usual way after accepting the link: done now. A failure does not block the person.
  Future<void> _linkPending() async {
    final ticket = _pendingTicket;
    _pendingTicket = null;
    if (ticket == null) return;
    final api = ref.read(apiClientProvider);
    if (await CompteAfrisoft.link(api, ticket) case Success(data: {'accessToken': final String token})) {
      await api.saveToken(token);
    }
  }

  /// Sends the referral code once the account exists, then continues.
  Future<void> _finishAuthenticated(Map<String, dynamic> data) async {
    await _linkPending();
    await CompteAfrisoft.noteSignIn();
    final typed = ReferralInvite.normalize(_referralController.text);
    if (typed != null) await ReferralInvite.savePending(typed);
    final msg = await ReferralInvite.applyPending(ref.read(apiClientProvider), isNew: data['isNew'] == true);
    if (msg != null && mounted) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(
        content: Text(msg == 'ok' ? tr('Code de parrainage enregistré. Votre crédit arrivera après votre première course.') : msg),
      ));
    }
    await widget.onAuthenticated(data);
  }

  void _applyAutofilledOtp(String six) {
    if (!mounted) return;
    if (_step != PhoneLoginStep.otp && _step != PhoneLoginStep.googleOtp) return;
    if (_codeController.text == six) return;
    _codeController.value = TextEditingValue(
      text: six,
      selection: TextSelection.collapsed(offset: six.length),
    );
  }

  /// CGU / confidentialité : uniquement première connexion (téléphone / social), pas PIN ni PIN oublié.
  bool get _needsLegalAcceptance => _step == PhoneLoginStep.phone;

  bool _ensureLegalAccepted() {
    if (!_needsLegalAcceptance || _legalAccepted) return true;
    setState(() => _error = tr('Acceptez les CGU et la Politique de confidentialité pour continuer.'));
    return false;
  }

  void _onPinOrOtpChanged() {
    if (!mounted) return;
    setState(() {});
    if (_step == PhoneLoginStep.pin &&
        _pinController.text.trim().length == 6 &&
        !_loading &&
        !_pinSubmitLock) {
      _loginWithPin();
    }
    // Autofill SMS / saisie : valider dès 6 chiffres (comme WhatsApp).
    if (!_loading && _codeController.text.trim().length == 6) {
      if (_step == PhoneLoginStep.otp) {
        _verifyOtp();
      } else if (_step == PhoneLoginStep.googleOtp) {
        _verifyGoogleOtp();
      }
    }
  }

  /// Android User Consent — start before the SMS is requested.
  void _armOtpAutofill() {
    stopOtpSmsListen();
    unawaited(startOtpSmsListen(onCode: _applyAutofilledOtp));
  }

  Future<void> _restoreSavedPhone() async {
    final api = ref.read(apiClientProvider);
    final savedPhone = await api.loadUserPhone();
    if (!mounted || savedPhone == null || !isRememberedLoginIdentity(savedPhone)) return;
    _phoneController.text = savedPhone;
    _normalizedPhone = savedPhone;
    setState(() => _loading = true);
    final result = await api.post('/auth/login/options', {
      'phone': savedPhone,
      'role': widget.appRole,
    });
    if (!mounted) return;
    // Ne pas écraser un flux PIN oublié / OTP déjà en cours (course async).
    if (_forgotPinRecovery ||
        _step == PhoneLoginStep.forgot ||
        _step == PhoneLoginStep.otp ||
        _step == PhoneLoginStep.googleOtp) {
      setState(() => _loading = false);
      return;
    }
    switch (result) {
      case Success(:final data):
        if (data['pinEnabled'] == true) {
          setState(() {
            _loading = false;
            _step = PhoneLoginStep.pin;
          });
        } else {
          setState(() => _loading = false);
        }
      case Failure():
        setState(() => _loading = false);
    }
  }

  @override
  void dispose() {
    stopOtpSmsListen();
    _pinController.removeListener(_onPinOrOtpChanged);
    _codeController.removeListener(_onPinOrOtpChanged);
    _phoneController.dispose();
    _codeController.dispose();
    _pinController.dispose();
    _referralController.dispose();
    super.dispose();
  }

  Future<void> _continueFromPhone() async {
    if (!_ensureLegalAccepted()) return;
    _awaitingPin = null;
    final typed = MarketConfig.normalizePhone(_phoneController.text.trim());
    // A badly typed number or an e-mail is handled by the usual path below.
    if (!isEmailIdentity(_phoneController.text) && MarketConfig.validatePhone(typed)) {
      if (await _viaAfrisoft(phone: typed) || !mounted) return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    await api.checkHealth();
    final raw = _phoneController.text.trim();
    String identity;
    if (isEmailIdentity(raw)) {
      identity = raw.toLowerCase();
    } else {
      final phone = MarketConfig.normalizePhone(raw);
      if (!MarketConfig.validatePhone(phone)) {
        setState(() {
          _loading = false;
          _error = tr('Numéro invalide. Format: +243XXXXXXXXX');
        });
        return;
      }
      identity = phone;
    }
    _normalizedPhone = identity;
    final result = await api.post('/auth/login/options', {
      'phone': identity,
      'role': widget.appRole,
    });
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        final pinEnabled = data['pinEnabled'] == true;
        _normalizedPhone = identity;
        if (pinEnabled && !_forgotPinRecovery) {
          setState(() {
            _loading = false;
            _forgotPinRecovery = false;
            _step = PhoneLoginStep.pin;
          });
        } else if (isEmailIdentity(identity)) {
          setState(() {
            _loading = false;
            _error = tr('Aucun PIN pour cet e-mail. Connectez-vous avec Google.');
          });
        } else {
          setState(() => _step = PhoneLoginStep.otp);
          await _requestOtp(silent: true);
        }
      case Failure():
        if (isEmailIdentity(identity)) {
          setState(() {
            _loading = false;
            _error = tr('Impossible de vérifier le PIN. Utilisez Continuer avec Google.');
          });
          return;
        }
        _normalizedPhone = identity;
        setState(() => _step = PhoneLoginStep.otp);
        await _requestOtp(silent: true);
    }
  }

  Future<void> _requestOtp({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    final phone = _normalizedPhone ?? MarketConfig.normalizePhone(_phoneController.text);
    if (!MarketConfig.validatePhone(phone)) {
      setState(() {
        _error = tr('Numéro invalide. Format: +243XXXXXXXXX');
        _loading = false;
      });
      return;
    }
    _normalizedPhone = phone;
    final api = ref.read(apiClientProvider);
    // Show OTP field + focus before the SMS arrives (iOS QuickType / Android Consent).
    _codeController.clear();
    setState(() {
      _loading = true;
      _error = null;
      _step = PhoneLoginStep.otp;
    });
    _armOtpAutofill();
    final result = await api.post('/auth/otp/request', {
      'phone': phone,
      'role': widget.appRole,
    });
    if (!mounted) return;
    switch (result) {
      case Success(:final data):
        setState(() {
          _loading = false;
          _step = PhoneLoginStep.otp;
          _error = null;
          _mockHint = kDebugMode ? data['mockCode'] as String? : null;
        });
      case Failure(:final error):
        setState(() {
          _loading = false;
          _error = error.message;
        });
    }
  }

  Future<void> _loginWithPin() async {
    final pin = _pinController.text.trim();
    if (!RegExp(r'^\d{6}$').hasMatch(pin)) {
      setState(() => _error = tr('Le code PIN doit contenir 6 chiffres.'));
      return;
    }
    if (_pinSubmitLock) return;
    _pinSubmitLock = true;
    setState(() {
      _loading = true;
      _error = null;
    });
    final phone = _normalizedPhone;
    if (phone == null) {
      _pinSubmitLock = false;
      setState(() => _loading = false);
      return;
    }
    final api = ref.read(apiClientProvider);
    final result = await api.post('/auth/pin/login', {
      'phone': phone,
      'pin': pin,
      'role': widget.appRole,
    });
    await _handleAuthResult(result, phone, fromPin: true);
  }

  Future<void> _verifyOtp() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final phone = _normalizedPhone;
    if (phone == null) {
      setState(() {
        _loading = false;
        _error = tr('Numéro manquant. Recommencez.');
      });
      return;
    }
    final api = ref.read(apiClientProvider);
    final result = await api.post('/auth/otp/verify', {
      'phone': phone,
      'code': _codeController.text.trim(),
      'role': widget.appRole,
    });
    await _handleAuthResult(result, phone);
  }

  Future<void> _loginWithGoogle() async {
    // Première connexion seulement — pas lors d'une récupération PIN.
    if (_step == PhoneLoginStep.phone && !_ensureLegalAccepted()) return;
    if (await _viaAfrisoft(method: 'google') || !mounted) return;
    // Conserver le mode « PIN oublié » si on part de cet écran (nouveau PIN après Google).
    final keepForgot = _forgotPinRecovery || _step == PhoneLoginStep.forgot;
    setState(() {
      _loading = true;
      _error = null;
      _forgotPinRecovery = keepForgot;
      _socialProvider = 'google';
    });
    try {
      final idToken = await signInWithGoogleIdToken();
      if (!mounted) return;
      if (idToken == null || idToken.isEmpty) {
        setState(() {
          _loading = false;
          _error = tr('Connexion Google annulée.');
        });
        return;
      }
      final api = ref.read(apiClientProvider);
      await api.checkHealth();
      final result = await api.post('/auth/google', {
        'idToken': idToken,
        'role': widget.appRole,
      });
      if (!mounted) return;
      await _handleSocialAuthResult(result);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = googleSignInErrorMessage(e);
      });
    }
  }

  Future<void> _loginWithApple() async {
    if (_step == PhoneLoginStep.phone && !_ensureLegalAccepted()) return;
    if (await _viaAfrisoft(method: 'apple') || !mounted) return;
    final keepForgot = _forgotPinRecovery || _step == PhoneLoginStep.forgot;
    setState(() {
      _loading = true;
      _error = null;
      _forgotPinRecovery = keepForgot;
      _socialProvider = 'apple';
    });
    try {
      final apple = await signInWithAppleIdentityToken();
      if (!mounted) return;
      if (apple == null || apple.identityToken.isEmpty) {
        setState(() {
          _loading = false;
          _error = tr('Connexion Apple annulée.');
        });
        return;
      }
      final api = ref.read(apiClientProvider);
      await api.checkHealth();
      final body = <String, dynamic>{
        'identityToken': apple.identityToken,
        'role': widget.appRole,
      };
      if (apple.givenName != null && apple.givenName!.isNotEmpty) {
        body['givenName'] = apple.givenName;
      }
      if (apple.familyName != null && apple.familyName!.isNotEmpty) {
        body['familyName'] = apple.familyName;
      }
      final result = await api.post('/auth/apple', body);
      if (!mounted) return;
      await _handleSocialAuthResult(result);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = appleSignInErrorMessage(e);
      });
    }
  }

  Future<void> _handleSocialAuthResult(Result<Map<String, dynamic>> result) async {
    switch (result) {
      case Success(:final data):
        if (data['otpRequired'] == true) {
          setState(() {
            _loading = false;
            _googleChallengeId = data['challengeId']?.toString();
            _googleOtpChannel = data['otpChannel']?.toString();
            _googleDestinationMasked = data['destinationMasked']?.toString();
            _step = PhoneLoginStep.googleOtp;
            _codeController.clear();
            _mockHint = kDebugMode ? data['mockCode'] as String? : null;
            _error = null;
          });
          if (data['otpChannel']?.toString() == 'sms') {
            _armOtpAutofill();
          }
          return;
        }
        final phone = _normalizedPhone ?? MarketConfig.normalizePhone(_phoneController.text);
        await _handleAuthResult(result, phone);
      case Failure(:final error):
        setState(() {
          _loading = false;
          _error = error.message;
        });
    }
  }

  Future<void> _verifyGoogleOtp() async {
    final challengeId = _googleChallengeId;
    final providerLabel = _socialProvider == 'apple' ? 'Apple' : 'Google';
    if (challengeId == null || challengeId.isEmpty) {
      setState(() => _error = trf('Session {providerLabel} expirée. Recommencez.', {'providerLabel': providerLabel}));
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    final path = _socialProvider == 'apple' ? '/auth/apple/verify' : '/auth/google/verify';
    final result = await api.post(path, {
      'challengeId': challengeId,
      'code': _codeController.text.trim(),
      'role': widget.appRole,
    });
    final phone = _normalizedPhone ?? MarketConfig.normalizePhone(_phoneController.text);
    await _handleAuthResult(result, phone);
  }

  Future<void> _handleAuthResult(
    Result<Map<String, dynamic>> result,
    String phone, {
    bool fromPin = false,
  }) async {
    if (!mounted) return;
    _pinSubmitLock = false;
    setState(() => _loading = false);
    switch (result) {
      case Success(:final data):
        // Fermer le clavier avant toute navigation pour éviter l'assertion
        // Flutter `InheritedElement._dependents.isEmpty` (champ focalisé détruit
        // pendant la transition de route).
        FocusManager.instance.primaryFocus?.unfocus();
        final token = data['accessToken'] as String?;
        if (token == null) {
          setState(() => _error = tr('Connexion impossible. Veuillez réessayer.'));
          return;
        }
        final api = ref.read(apiClientProvider);
        final user = data['user'];
        final accountPhone = user is Map
            ? (user['phone']?.toString() ?? '').trim()
            : (data['phone']?.toString() ?? '').trim();
        final accountEmail = user is Map
            ? (user['email']?.toString() ?? '').trim()
            : (data['email']?.toString() ?? '').trim();
        final identity = loginIdentityFromAuth(
          accountPhone: accountPhone,
          accountEmail: accountEmail,
          fallback: phone,
        );
        if (identity.isNotEmpty) {
          await api.saveUserPhone(identity);
          _normalizedPhone = identity;
          if (isRdcPhoneIdentity(identity)) {
            _phoneController.text = identity;
          }
        }
        final seedDemo = isSeedDemoPhone(accountPhone.isNotEmpty ? accountPhone : phone);
        final pinConfigured = data['pinConfigured'] == true;
        if (!fromPin && !seedDemo && pinConfigured && !_forgotPinRecovery) {
          await api.clearToken(keepPhone: true);
          if (!mounted) return;
          setState(() {
            _step = PhoneLoginStep.pin;
            _pinController.clear();
            _codeController.clear();
            _googleChallengeId = null;
            _error = null;
          });
          return;
        }
        // PIN typed after the Compte AfriSoft: its session is the one kept.
        await api.saveToken(_awaitingPin?['accessToken'] as String? ?? token);
        _awaitingPin = null;
        await api.markSessionUnlocked();
        // Capturer avant les awaits UI — évite de perdre le mode reset.
        final resetPin = _forgotPinRecovery;
        final mustSetupPin = !seedDemo && (resetPin || !pinConfigured);
        if (mustSetupPin && mounted) {
          await _presentPinSetupScreen(data: data, reset: resetPin);
          return;
        }
        await _finishAuthenticated(data);
      case Failure(:final error):
        setState(() => _error = error.message);
    }
  }

  /// Plein écran via root navigator — fiable même si le panel est dans un scroll/Center.
  Future<void> _presentPinSetupScreen({
    required Map<String, dynamic> data,
    required bool reset,
  }) async {
    if (!mounted) return;
    // Laisser le unfocus/clavier se terminer avant d'empiler la route.
    await Future<void>.delayed(Duration.zero);
    if (!mounted) return;
    await Navigator.of(context, rootNavigator: true).push<void>(
      MaterialPageRoute<void>(
        fullscreenDialog: true,
        builder: (routeContext) => LocalPinSetupScreen(
          title: tr(reset ? pinResetHeadingFr : connectionPinHeadingFr),
          reset: reset,
          onCompleted: () async {
            if (Navigator.of(routeContext).canPop()) {
              Navigator.of(routeContext).pop();
            }
            if (!mounted) return;
            _forgotPinRecovery = false;
            await _finishAuthenticated(data);
          },
        ),
      ),
    );
  }

  void _openForgotOptions() {
    _awaitingPin = null;
    setState(() {
      _forgotPinRecovery = true;
      _step = PhoneLoginStep.forgot;
      _error = null;
      _pinController.clear();
      _codeController.clear();
      _loading = false;
      // SMS needs a +243 number — clear leftover Google e-mail from the field.
      if (isEmailIdentity(_phoneController.text) ||
          isEmailIdentity(_normalizedPhone ?? '')) {
        _phoneController.clear();
      }
    });
  }

  void _backToPin() {
    setState(() {
      _forgotPinRecovery = false;
      _step = PhoneLoginStep.pin;
      _error = null;
    });
  }

  Future<void> _sendForgotSms() async {
    final raw = _phoneController.text.trim();
    // Only the SMS destination matters — do not block on a stale Google e-mail
    // left in `_normalizedPhone` after the user typed a real +243 number.
    if (isEmailIdentity(raw)) {
      setState(() => _error = tr('Pas de SMS pour un e-mail. Utilisez Continuer avec Google.'));
      return;
    }
    final phone = MarketConfig.normalizePhone(raw);
    if (!MarketConfig.validatePhone(phone)) {
      setState(() => _error = tr('Numéro invalide. Format: +243XXXXXXXXX'));
      return;
    }
    _normalizedPhone = phone;
    setState(() {
      _forgotPinRecovery = true;
      _error = null;
    });
    await _requestOtp();
  }

  void _backToPhone() {
    stopOtpSmsListen();
    _awaitingPin = null;
    setState(() {
      _step = PhoneLoginStep.phone;
      _forgotPinRecovery = false;
      _error = null;
      _mockHint = null;
      _googleChallengeId = null;
      _googleOtpChannel = null;
      _googleDestinationMasked = null;
      _codeController.clear();
      _pinController.clear();
      if (_phoneController.text.contains('@')) {
        _phoneController.clear();
        _normalizedPhone = null;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          _step == PhoneLoginStep.pin
              ? connectionPinPrompt(_normalizedPhone ?? _phoneController.text)
              : _step == PhoneLoginStep.forgot
                  ? tr('PIN oublié : SMS, autre numéro, ou Google.')
                  : widget.subtitle,
          textAlign: TextAlign.center,
          style: const TextStyle(color: MovaColors.textSecondary),
        ),
        const SizedBox(height: 24),
        if (_step == PhoneLoginStep.phone || _step == PhoneLoginStep.forgot) ...[
          TextField(
            controller: _phoneController,
            keyboardType: TextInputType.phone,
            decoration: InputDecoration(
              labelText: _step == PhoneLoginStep.forgot ? tr('Numéro pour le SMS') : tr('Téléphone'),
              prefixIcon: const Icon(Icons.phone),
            ),
            enabled: !_loading,
          ),
          if (_step == PhoneLoginStep.phone && (_referralEnabled || _referralOpen)) ...[
            if (_referralOpen) ...[
              const SizedBox(height: 12),
              TextField(
                key: const Key('signupReferralCode'),
                controller: _referralController,
                textCapitalization: TextCapitalization.characters,
                decoration: InputDecoration(
                  labelText: tr('Code de parrainage (facultatif)'),
                  prefixIcon: const Icon(Icons.card_giftcard),
                ),
                enabled: !_loading,
              ),
            ] else
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  onPressed: _loading ? null : () => setState(() => _referralOpen = true),
                  icon: const Icon(Icons.card_giftcard, size: 18),
                  label: Text(tr('J’ai un code de parrainage')),
                ),
              ),
          ],
          if (_step == PhoneLoginStep.forgot) ...[
            const SizedBox(height: 8),
            TextButton(
              onPressed: _loading
                  ? null
                  : () {
                      _phoneController.clear();
                      setState(() => _error = null);
                    },
              child: Text(tr('Utiliser un autre numéro')),
            ),
          ],
        ],
        if (_step == PhoneLoginStep.pin) ...[
          const SizedBox(height: 8),
          Text(
            connectionLoginTitleFr,
            textAlign: TextAlign.center,
            style: const TextStyle(
              fontSize: 20,
              fontWeight: FontWeight.w700,
              color: MovaColors.midnight,
            ),
          ),
          const SizedBox(height: 16),
          PinDigitPad(
            value: _pinController.text,
            disabled: _loading,
            onChanged: (next) {
              _pinController.value = TextEditingValue(
                text: next,
                selection: TextSelection.collapsed(offset: next.length),
              );
            },
          ),
          const SizedBox(height: 8),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(
              onPressed: _loading ? null : _openForgotOptions,
              child: Text(tr('PIN oublié')),
            ),
          ),
          TextButton(
            onPressed: _loading ? null : _backToPhone,
            child: Text(tr('Ce n\'est pas moi')),
          ),
        ],
        if (_step == PhoneLoginStep.otp || _step == PhoneLoginStep.googleOtp) ...[
          const SizedBox(height: 16),
          if (_step == PhoneLoginStep.otp && _forgotPinRecovery) ...[
            Text(
              tr('Un code SMS vous permet de vous reconnecter et de définir un nouveau PIN.'),
              textAlign: TextAlign.center,
              style: TextStyle(color: MovaColors.textSecondary.withValues(alpha: 0.9), fontSize: 13),
            ),
            const SizedBox(height: 12),
          ],
          if (_step == PhoneLoginStep.googleOtp) ...[
            Text(
              _googleOtpChannel == 'email'
                  ? trf('Un code a été envoyé par e-mail{v1} (objet « Votre accès SENGA »). Vérifiez votre boîte de réception.', {'v1': _googleDestinationMasked != null && _googleDestinationMasked!.isNotEmpty ? ' ($_googleDestinationMasked)' : ''})
                  : trf('Un code SMS a été envoyé{v1}.', {'v1': _googleDestinationMasked != null && _googleDestinationMasked!.isNotEmpty ? ' ($_googleDestinationMasked)' : ''}),
              textAlign: TextAlign.center,
              style: TextStyle(color: MovaColors.textSecondary.withValues(alpha: 0.9), fontSize: 13),
            ),
            const SizedBox(height: 12),
          ],
          SixDigitPinField(
            controller: _codeController,
            label: _step == PhoneLoginStep.googleOtp && _googleOtpChannel == 'email'
                ? tr('Code reçu par e-mail')
                : tr('Code reçu par SMS'),
            autofocus: true,
            enabled: !_loading,
            forOneTimeCode: true,
          ),
          if (kDebugMode && _mockHint != null) ...[
            const SizedBox(height: 8),
            Text(
              trf('Code test : {_mockHint}', {'_mockHint': _mockHint}),
              style: const TextStyle(color: MovaColors.orange, fontSize: 13),
            ),
          ],
        ],
        if (_error != null) ...[
          const SizedBox(height: 16),
          MovaErrorBanner(message: _error!),
        ],
        if (_needsLegalAcceptance) ...[
          const SizedBox(height: 16),
          _LegalAcceptRow(
            accepted: _legalAccepted,
            onChanged: (v) => setState(() {
              _legalAccepted = v;
              if (v && _error != null && _error!.contains('CGU')) {
                _error = null;
              }
            }),
          ),
        ],
        const SizedBox(height: 16),
          MovaButton(
          label: switch (_step) {
            PhoneLoginStep.phone => tr('Continuer'),
            PhoneLoginStep.pin => tr('Se connecter'),
            PhoneLoginStep.forgot => tr('Recevoir un SMS'),
            PhoneLoginStep.otp || PhoneLoginStep.googleOtp => tr('Vérifier le code'),
          },
          isLoading: _loading,
          onPressed: (_needsLegalAcceptance && !_legalAccepted)
              ? null
              : switch (_step) {
                  PhoneLoginStep.phone => _continueFromPhone,
                  PhoneLoginStep.pin =>
                    _pinController.text.trim().length == 6 ? _loginWithPin : null,
                  PhoneLoginStep.forgot => _sendForgotSms,
                  PhoneLoginStep.otp =>
                    _codeController.text.trim().length == 6 ? _verifyOtp : null,
                  PhoneLoginStep.googleOtp =>
                    _codeController.text.trim().length == 6 ? _verifyGoogleOtp : null,
                },
          icon: switch (_step) {
            PhoneLoginStep.phone => Icons.arrow_forward,
            PhoneLoginStep.pin => Icons.login,
            PhoneLoginStep.forgot => Icons.sms,
            PhoneLoginStep.otp || PhoneLoginStep.googleOtp => Icons.check,
          },
        ),
        if (_step == PhoneLoginStep.forgot) ...[
          const SizedBox(height: 8),
          TextButton(
            onPressed: _loading ? null : _backToPin,
            child: Text(tr('Retour au PIN')),
          ),
        ],
        if (_step != PhoneLoginStep.phone && _step != PhoneLoginStep.pin && _step != PhoneLoginStep.forgot) ...[
          const SizedBox(height: 8),
          TextButton(
            onPressed: _loading ? null : _backToPhone,
            child: Text(_step == PhoneLoginStep.googleOtp ? tr('Retour') : tr('Changer de numéro')),
          ),
        ],
        if (_showAppleSignIn || _showGoogleSignIn) ...[
          const SizedBox(height: 20),
          Row(
            children: [
              const Expanded(child: Divider()),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12),
                child: Text(
                  tr('ou'),
                  style: TextStyle(color: MovaColors.textSecondary.withValues(alpha: 0.9), fontSize: 13),
                ),
              ),
              const Expanded(child: Divider()),
            ],
          ),
          if (_showAppleSignIn) ...[
            const SizedBox(height: 16),
            MovaButton(
              label: tr('Continuer avec Apple'),
              isSecondary: true,
              isLoading: _loading,
              onPressed: (_needsLegalAcceptance && !_legalAccepted) ? null : _loginWithApple,
              icon: Icons.apple,
            ),
          ],
          if (_showGoogleSignIn) ...[
            const SizedBox(height: 16),
            MovaButton(
              label: tr('Continuer avec Google'),
              isSecondary: true,
              isLoading: _loading,
              onPressed: (_needsLegalAcceptance && !_legalAccepted) ? null : _loginWithGoogle,
              icon: Icons.g_mobiledata,
            ),
          ],
          if (_afrisoft != null) ...[
            const SizedBox(height: 12),
            Text(
              tr('Téléphone, Google ou Apple : le même Compte AfriSoft, dans toutes les applications AfriSoft.'),
              textAlign: TextAlign.center,
              style: TextStyle(color: MovaColors.textSecondary.withValues(alpha: 0.9), fontSize: 13),
            ),
          ],
        ],
      ],
    );
  }
}

class _LegalAcceptRow extends StatelessWidget {
  const _LegalAcceptRow({required this.accepted, required this.onChanged});

  final bool accepted;
  final ValueChanged<bool> onChanged;

  void _openLegal(BuildContext context, {required String title, required String asset, String? apiPath}) {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => LegalScreen(title: title, asset: asset, apiPath: apiPath),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 24,
          height: 24,
          child: Checkbox(
            value: accepted,
            onChanged: (v) => onChanged(v ?? false),
            activeColor: MovaColors.violet,
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                tr("J'ai lu et j'accepte les "),
                style: TextStyle(fontSize: 13, color: MovaColors.textSecondary.withValues(alpha: 0.95)),
              ),
              GestureDetector(
                onTap: () => _openLegal(
                  context,
                  title: 'CGU',
                  asset: 'assets/legal/cgu_fr.md',
                  apiPath: '/public/cgu',
                ),
                child: const Text(
                  'CGU',
                  style: TextStyle(
                    fontSize: 13,
                    color: MovaColors.violet,
                    decoration: TextDecoration.underline,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              Text(
                tr(' et la '),
                style: TextStyle(fontSize: 13, color: MovaColors.textSecondary.withValues(alpha: 0.95)),
              ),
              GestureDetector(
                onTap: () => _openLegal(
                  context,
                  title: tr('Confidentialité'),
                  asset: 'assets/legal/privacy_fr.md',
                  apiPath: '/public/privacy',
                ),
                child: Text(
                  tr('Politique de confidentialité'),
                  style: TextStyle(
                    fontSize: 13,
                    color: MovaColors.violet,
                    decoration: TextDecoration.underline,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              Text(
                '.',
                style: TextStyle(fontSize: 13, color: MovaColors.textSecondary.withValues(alpha: 0.95)),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
