import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import 'compte_afrisoft.dart';
import 'google_sign_in.dart';
import '../../features/auth/otp_screen.dart';
import '../../features/driver/driver_otp_screen.dart';
import '../../features/passenger/passenger_push_service.dart';

/// Logout of the running app, set once by its launcher (logoutPassenger or logoutDriver).
///
/// Shared screens must call this, never pick with `AppFlavor.isDriver`: the compiler cannot
/// resolve that flag, so it would keep the other app's login screen in the build (the
/// driver AAB then failed the flavor check with « Bienvenue sur SENGA »).
/// No default on purpose: a default would pull one app's login screen into the other build.
Future<void> Function(BuildContext context, WidgetRef ref)? logoutCurrentApp;

/// Déconnexion complète : token, caches locaux, retour à l'écran OTP.
Future<void> logoutPassenger(BuildContext context, WidgetRef ref) async {
  final api = ref.read(apiClientProvider);
  await PassengerPushService.onLogout();
  await api.clearToken(keepPhone: true);
  await CompteAfrisoft.noteSignOut();
  await signOutGoogle();
  if (!context.mounted) return;
  Navigator.of(context).pushAndRemoveUntil(
    MaterialPageRoute(builder: (_) => const OtpScreen()),
    (_) => false,
  );
}

Future<void> logoutDriver(BuildContext context, WidgetRef ref) async {
  final api = ref.read(apiClientProvider);
  await api.clearToken(keepPhone: true);
  await CompteAfrisoft.noteSignOut();
  await signOutGoogle();
  if (!context.mounted) return;
  Navigator.of(context).pushAndRemoveUntil(
    MaterialPageRoute(builder: (_) => const DriverOtpScreen()),
    (_) => false,
  );
}
