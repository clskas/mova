import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { computeOtpDeliveryStats } from './otp-delivery-stats';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Prisma, User, UserRole, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import {
  MOVA_EVENTS,
  MovaErrorCode,
  MovaHttpException,
  UserCreatedPayload,
  normalizePhoneRdc,
  parseLoginHandle,
  serviceUrl,
  validatePhoneRdc,
  INTERNAL_API_KEY,
  formatMovaPublicId,
  maskPhoneRdc,
  maskEmail,
  userNeedsPinSetup,
  isTestOtpAllowedForPhone,
  matchesSeedTestOtp,
  otpCodesToIssue,
  TEST_OTP_CODE,
  SMS_UNAVAILABLE_USER_MESSAGE,
  mapSmsDeliveryFailureToUserMessage,
  denyJwtJti,
  isMockOtpAllowed,
  isDemoUserInsertForbidden,
  isSeedDemoPhone,
  isPlayPrelaunchAccount,
  isProductionRuntime,
  sanitizeAdminPermissions,
  resolveAdminPermissions,
  isAdminPanelRole,
  postStaffAlert,
} from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '@mova/shared';
import { UsersService } from '../users/users.service';
import { SmsService } from './sms.providers';
import {
  EMAIL_UNAVAILABLE_USER_MESSAGE,
  EmailOtpMailer,
  SengaAccessMailPortal,
  emailOtpFailureMessage,
  mapSmtpFailureToAdminMessage,
} from './email-otp.mailer';
import { generateSecureLocalPin, hashLocalPin, isValidLocalPin, verifyLocalPin } from './local-pin.util';
import {
  defaultPartnerDisplayName,
  isAllowedPartnerSelfRegisterRole,
  isPartnerPortalRole,
  isStaffAuthRole,
  missingInviteOnlyAccountMessage,
  mismatchedPartnerRoleMessage,
  OWNER_SUPER_ADMIN_PHONE,
  isOwnerSuperAdminEmail,
  roleFromPartnerPortal,
  sanitizeIntendedAuthRole,
  shouldRefusePassengerAutoRegister,
  STAFF_ON_PARTNER_PORTAL_MESSAGE,
} from './partner-auth.util';
import { hashOtpCode } from './otp-code.util';
import { LocalAttemptCounter } from './local-attempt-counter';
import {
  ActionCurrency,
  ChallengeView,
  StaffSecondFactor,
  formatAmount,
  isStaffSecondFactorOff,
  isStaffSecondFactorOn,
} from './staff-second-factor.service';
import { GoogleIdentity, GoogleTokenVerifier } from './google-id-token';
import { AppleIdentity, AppleNameHint, AppleTokenVerifier } from './apple-id-token';
import { ModerationService } from '../moderation/moderation.service';

/** Roles that the fixed demo code 123456 may open (store review accounts only). */
export function demoCodeAllowedForRole(role: UserRole): boolean {
  if (!isProductionRuntime()) return true;
  return role === UserRole.PASSENGER || role === UserRole.DRIVER;
}

/** Fallback counters when Redis is down (one per instance). */
const localAttempts = new LocalAttemptCounter();

const PIN_FAIL_PREFIX = 'auth:pin:fail:';
const PIN_FAIL_MAX = 5;
const PIN_FAIL_TTL_SEC = 15 * 60;

const OTP_FAIL_PREFIX = 'auth:otp:fail:';
const OTP_FAIL_MAX = 5;
const OTP_FAIL_TTL_SEC = 15 * 60;

/** SMS OTP sends per phone (SMS cost / pumping). Mobile resend timer is ≥ 30 s. */
const OTP_SEND_PREFIX = 'auth:otp:send:';
const OTP_SEND_MAX = 6;
/** Codes still accepted for one number: the new one plus the 2 sent just before. */
const OTP_LIVE_CODES = 3;
const OTP_SEND_TTL_SEC = 15 * 60;

const GOOGLE_CHALLENGE_PREFIX = 'auth:google:ch:';
const GOOGLE_CHALLENGE_TTL_SEC = 10 * 60;

const APPLE_CHALLENGE_PREFIX = 'auth:apple:ch:';
const APPLE_CHALLENGE_TTL_SEC = 10 * 60;

type GoogleOtpChannel = 'sms' | 'email';

type GoogleOtpChallengeResult = {
  success: true;
  otpRequired: true;
  challengeId: string;
  otpChannel: GoogleOtpChannel;
  destinationMasked: string;
  message: string;
  mockCode?: string;
};

/** What the person has already proved before the second code. */
type FirstFactor = 'pin' | 'sms' | 'email' | 'google' | 'apple';

type StaffChallengeResult = ChallengeView & {
  success: true;
  otpRequired: true;
  secondFactor: true;
  isNew: false;
  message: string;
};

type GoogleChallenge = {
  googleId: string;
  email: string | null;
  givenName: string | null;
  familyName: string | null;
  picture: string | null;
  userId: string | null;
  isNew: boolean;
  role?: UserRole;
  destination: string;
  channel: GoogleOtpChannel;
};

type AppleChallenge = {
  appleId: string;
  email: string | null;
  givenName: string | null;
  familyName: string | null;
  userId: string | null;
  isNew: boolean;
  role?: UserRole;
  destination: string;
  channel: GoogleOtpChannel;
};

const PASSENGER_ON_DRIVER_APP_MESSAGE =
  'Ce numéro est un compte passager. Utilisez l\'application SENGA passager, ou attendez qu\'un administrateur vous promeuve chauffeur (après KYC).';
const PASSENGER_GOOGLE_ON_DRIVER_APP_MESSAGE =
  'Ce Google est un compte passager. Inscrivez-vous chauffeur avec votre numéro, puis liez Google dans Compte.';
const PASSENGER_APPLE_ON_DRIVER_APP_MESSAGE =
  'Ce compte Apple est un compte passager. Inscrivez-vous chauffeur avec votre numéro, puis liez Apple dans Compte.';
const STAFF_ON_DRIVER_APP_MESSAGE = 'Compte staff — connexion réservée à la console admin.';
const STAFF_GOOGLE_ON_DRIVER_APP_MESSAGE =
  'Compte administrateur. Utilisez la console admin, ou inscrivez-vous chauffeur avec votre numéro.';
const STAFF_APPLE_ON_DRIVER_APP_MESSAGE =
  'Compte administrateur. Utilisez la console admin, ou inscrivez-vous chauffeur avec votre numéro.';
const NO_DRIVER_ACCOUNT_MESSAGE =
  'Aucun compte chauffeur pour ce numéro. Utilisez l\'application SENGA passager, ou attendez une promotion chauffeur après validation KYC.';

function userHasSocialLogin(user: { googleId?: string | null; appleId?: string | null }): boolean {
  return Boolean(user.googleId || user.appleId);
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly secondFactor: StaffSecondFactor;
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private redis: RedisService,
    private sms: SmsService,
    private googleTokens: GoogleTokenVerifier,
    private appleTokens: AppleTokenVerifier,
    private emailOtp: EmailOtpMailer,
    @Optional() private users?: UsersService,
    @Optional() private moderation?: ModerationService,
  ) {
    this.secondFactor = new StaffSecondFactor(redis, sms, emailOtp);
  }

  private async assertNotBlacklisted(opts: {
    phone?: string | null;
    email?: string | null;
    userId?: string | null;
  }) {
    if (!this.moderation) return;
    const hit = await this.moderation.isBlocked(opts);
    if (hit.blocked) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        `Accès refusé (liste noire) : ${hit.reason}`,
      );
    }
  }

  /** Prefer User.email; recover Google mailbox when wiped (same as Utilisateurs list). */
  private async resolveContactEmail(userId: string, fallback?: string | null): Promise<string> {
    const existing = fallback?.trim() || '';
    if (existing) return existing.toLowerCase();
    if (!this.users) return '';
    return (await this.users.ensureContactEmail(userId))?.trim().toLowerCase() || '';
  }

  async requestOtp(
    phone: string,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
    androidSmsHash?: string,
  ) {
    const requestedRole = this.resolveRequestedAuthRole(role, portal, intendedRole);
    if (phone == null || typeof phone !== 'string' || !phone.trim()) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_PHONE,
        HttpStatus.BAD_REQUEST,
        'Numéro de téléphone requis.',
      );
    }
    const parsed = parseLoginHandle(phone);
    if (!parsed || parsed.kind === 'userId') {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
    }
    if (parsed.kind === 'email') {
      await this.assertNotBlacklisted({ email: parsed.value });
      return this.requestEmailOtp(parsed.value, requestedRole);
    }
    const normalized = parsed.value;
    await this.assertNotBlacklisted({ phone: normalized });
    await this.assertInviteOnlyAccountExists(normalized, requestedRole);
    const useTestOtp = isTestOtpAllowedForPhone(normalized);
    if (!useTestOtp) await this.consumeOtpSendQuota(normalized);
    const liveCode = useTestOtp ? TEST_OTP_CODE : crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    try {
      await this.retireOlderOtpCodes(normalized);
      for (const code of otpCodesToIssue(normalized, liveCode)) {
        await this.prisma.otpCode.create({
          data: { phone: normalized, code: hashOtpCode(code), expiresAt },
        });
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      this.logger.error(`OTP persist failed for ${maskPhoneRdc(normalized)}: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        SMS_UNAVAILABLE_USER_MESSAGE,
      );
    }

    if (useTestOtp) {
      this.logger.warn(`TEST OTP ${TEST_OTP_CODE} for whitelisted phone ${maskPhoneRdc(normalized)}`);
      return {
        success: true,
        message: 'Code OTP envoyé (mode test)',
        phone: normalized,
        ...(process.env.NODE_ENV !== 'production' ? { mockCode: TEST_OTP_CODE } : {}),
      };
    }

    let smsResult: { success: boolean; message?: string };
    try {
      smsResult = await this.sms.sendOtp(normalized, liveCode, androidSmsHash);
    } catch (e) {
      this.logger.error(`OTP SMS threw for ${maskPhoneRdc(normalized)}: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        mapSmsDeliveryFailureToUserMessage((e as Error).message),
      );
    }
    if (!smsResult.success) {
      this.logger.error(`OTP SMS failed for ${maskPhoneRdc(normalized)}: ${smsResult.message}`);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        mapSmsDeliveryFailureToUserMessage(smsResult.message),
      );
    }
    return { success: true, message: smsResult.message ?? 'Code OTP envoyé', phone: normalized };
  }

  async getLoginOptions(
    phone: string | undefined,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
    userId?: string,
  ) {
    const requestedRole = this.resolveRequestedAuthRole(role, portal, intendedRole);
    let found = await this.findUserByLoginHandle(phone, userId);
    // App Review: provision seed driver so Continuers sees the PIN pad (not OTP-only).
    if ((!found.user || !found.user.localPinHash) && requestedRole === UserRole.DRIVER) {
      await this.ensureAppReviewSeedDriver(found.normalized);
      found = await this.findUserByLoginHandle(phone, userId);
    }
    if (!found.user || !found.user.localPinHash) {
      return { success: true, phone: found.normalized, pinEnabled: false };
    }
    try {
      this.assertRoleAccess(found.user, requestedRole);
    } catch {
      return { success: true, phone: found.normalized, pinEnabled: false };
    }
    return { success: true, phone: found.normalized, pinEnabled: true };
  }

  async loginWithPin(
    phone: string | undefined,
    pin: string,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
    userId?: string,
  ) {
    const requestedRole = this.resolveRequestedAuthRole(role, portal, intendedRole);
    let found = await this.findUserByLoginHandle(phone, userId);
    // App Review: create/repair seed driver before PIN check (ASC demo +243900000023 / 123456).
    if ((!found.user || !found.user.localPinHash) && requestedRole === UserRole.DRIVER) {
      await this.ensureAppReviewSeedDriver(found.normalized);
      found = await this.findUserByLoginHandle(phone, userId);
    }
    await this.assertPinNotLocked(found.lockKey);
    const user = found.user;
    if (!user?.localPinHash) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_PIN_NOT_SET,
        HttpStatus.BAD_REQUEST,
        'Aucun code PIN configuré. Connectez-vous par SMS.',
      );
    }
    this.assertRoleAccess(user, requestedRole);
    await this.assertNotBlacklisted({ userId: user.id, phone: user.phone, email: user.email });
    // App Review (ASC): seed demos accept PIN 123456 when ALLOW_TEST_OTP=true,
    // same standing code as SMS OTP — reviewers type password into the PIN pad.
    const seedDemoPinOk =
      Boolean(user.phone) && matchesSeedTestOtp(user.phone!, pin) && demoCodeAllowedForRole(user.role);
    if (!seedDemoPinOk && !verifyLocalPin(pin, user.localPinHash)) {
      await this.registerPinFailure(found.lockKey);
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PIN, HttpStatus.UNAUTHORIZED);
    }
    await this.clearPinFailures(found.lockKey);
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN, 'Compte suspendu. Contactez le support SENGA.');
    }
    return this.openSession(user, { isNew: false, requestedRole, first: 'pin' });
  }

  /**
   * Ensures App Review / Play seed driver exists with PIN 123456 + KYC approved
   * when ALLOW_TEST_OTP=true. No-op otherwise.
   */
  private async ensureAppReviewSeedDriver(phone: string): Promise<User | null> {
    if (process.env.ALLOW_TEST_OTP !== 'true') return null;
    if (!isSeedDemoPhone(phone) || isDemoUserInsertForbidden(phone)) return null;
    const normalized = normalizePhoneRdc(phone);
    if (!normalized) return null;

    let user = await this.prisma.user.findUnique({ where: { phone: normalized } });
    if (!user) {
      user = await this.prisma.user.create({
        data: {
          phone: normalized,
          role: UserRole.DRIVER,
          status: UserStatus.ACTIVE,
          firstName: 'Alain',
          lastName: 'Kabeya',
          localPinHash: hashLocalPin(TEST_OTP_CODE),
          localPinSetAt: new Date(),
        },
      });
      await this.provisionUser(user.id, user.role);
      await this.approveSeedDemoDriver(user.id);
      this.logger.log(`App Review seed driver provisioned: ${maskPhoneRdc(normalized)}`);
      return user;
    }

    // Never turn a staff / partner account into the demo driver (security audit 2026-11-24).
    if (!demoCodeAllowedForRole(user.role)) return null;
    const needsPin = !user.localPinHash;
    const needsActive = user.status !== UserStatus.ACTIVE;
    const needsRole = user.role !== UserRole.DRIVER;
    if (needsPin || needsActive || needsRole) {
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          ...(needsPin
            ? { localPinHash: hashLocalPin(TEST_OTP_CODE), localPinSetAt: new Date() }
            : {}),
          ...(needsActive ? { status: UserStatus.ACTIVE } : {}),
          ...(needsRole ? { role: UserRole.DRIVER } : {}),
          ...(isSeedDemoPhone(normalized)
            ? { firstName: user.firstName || 'Alain', lastName: user.lastName || 'Kabeya' }
            : {}),
        },
      });
    }
    await this.approveSeedDemoDriver(user.id);
    return user;
  }

  async verifyLoginPin(userId: string, pin: string) {
    const trimmed = String(pin ?? '').trim();
    if (!/^\d{6}$/.test(trimmed)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PIN, HttpStatus.UNAUTHORIZED);
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.localPinHash || !verifyLocalPin(trimmed, user.localPinHash)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PIN, HttpStatus.UNAUTHORIZED);
    }
    return { success: true };
  }

  async setupLocalPin(userId: string, pin: string, confirmPin: string) {
    if (pin !== confirmPin) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Les codes PIN ne correspondent pas.',
      );
    }
    if (!isValidLocalPin(pin)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Choisissez un code PIN à 6 chiffres plus sécurisé (évitez 123456 ou chiffres identiques).',
      );
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        localPinHash: hashLocalPin(pin),
        localPinSetAt: new Date(),
      },
    });
    return { success: true, message: 'Code PIN enregistré', pinConfigured: true };
  }

  /** App Review seed drivers: KYC APPROVED + activation skipped when ALLOW_TEST_OTP=true. */
  private async approveSeedDemoDriver(userId: string) {
    const headers = { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY };
    try {
      const res = await fetch(serviceUrl('driver', `/internal/drivers/${userId}/kyc`), {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          approved: true,
          autoActivate: true,
          notes: 'App Review seed demo (ALLOW_TEST_OTP)',
        }),
      });
      if (!res.ok) {
        this.logger.warn(`Seed demo KYC approve HTTP ${res.status} for ${userId}`);
      }
    } catch (e) {
      this.logger.warn(`Seed demo KYC approve failed for ${userId}: ${(e as Error).message}`);
    }
  }

  private async provisionUser(userId: string, role: UserRole) {
    const headers = { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_API_KEY };
    try {
      const walletRes = await fetch(serviceUrl('payment', '/internal/wallets'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId }),
      });
      if (!walletRes.ok) {
        this.logger.warn(`Wallet provision HTTP ${walletRes.status} for ${userId}`);
      }
    } catch (e) {
      this.logger.warn(`Wallet provision failed for ${userId}: ${(e as Error).message}`);
    }
    if (role === UserRole.DRIVER) {
      try {
        const driverRes = await fetch(serviceUrl('driver', '/internal/profiles'), {
          method: 'POST',
          headers,
          body: JSON.stringify({ userId }),
        });
        if (!driverRes.ok) {
          this.logger.warn(`Driver profile provision HTTP ${driverRes.status} for ${userId}`);
        }
      } catch (e) {
        this.logger.warn(`Driver profile provision failed for ${userId}: ${(e as Error).message}`);
      }
    }
    if (role === UserRole.RESTAURANT) {
      try {
        const restoRes = await fetch(serviceUrl('ride', '/internal/restaurants/ensure'), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            ownerUserId: userId,
            name: defaultPartnerDisplayName(UserRole.RESTAURANT),
          }),
        });
        if (!restoRes.ok) {
          this.logger.warn(`Restaurant profile provision HTTP ${restoRes.status} for ${userId}`);
        }
      } catch (e) {
        this.logger.warn(`Restaurant profile provision failed for ${userId}: ${(e as Error).message}`);
      }
    }
    if (role === UserRole.RENTAL_PARTNER) {
      try {
        const rentalRes = await fetch(serviceUrl('ride', '/internal/rental-partners/ensure'), {
          method: 'POST',
          headers,
          body: JSON.stringify({ ownerUserId: userId }),
        });
        if (!rentalRes.ok) {
          this.logger.warn(`Rental partner profile provision HTTP ${rentalRes.status} for ${userId}`);
        }
      } catch (e) {
        this.logger.warn(`Rental partner profile provision failed for ${userId}: ${(e as Error).message}`);
      }
    }
  }

  async verifyOtp(phone: string, code: string, role?: UserRole, portal?: string, intendedRole?: string) {
    const requestedRole = this.resolveRequestedAuthRole(role, portal, intendedRole);
    const parsed = parseLoginHandle(phone);
    if (parsed?.kind === 'email') {
      await this.assertNotBlacklisted({ email: parsed.value });
      return this.verifyEmailOtp(parsed.value, code, requestedRole);
    }
    const normalized = await this.consumeValidOtp(phone, code);
    await this.assertNotBlacklisted({ phone: normalized });

    let user = await this.prisma.user.findUnique({ where: { phone: normalized } });
    if (user) await this.assertNotBlacklisted({ userId: user.id, phone: user.phone, email: user.email });
    let isNew = false;
    if (!user) {
      if (isDemoUserInsertForbidden(normalized)) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Les comptes démo (+2439000000xx) ne peuvent pas être créés en production.',
        );
      }
      if (requestedRole === UserRole.DRIVER) {
        const seedDemo = isSeedDemoPhone(normalized) && process.env.ALLOW_TEST_OTP === 'true';
        user = await this.prisma.user.create({
          data: {
            phone: normalized,
            role: UserRole.DRIVER,
            status: seedDemo ? UserStatus.ACTIVE : UserStatus.PENDING_KYC,
            ...(seedDemo ? { firstName: 'Alain', lastName: 'Kabeya' } : {}),
          },
        });
        isNew = true;
        await this.provisionUser(user.id, user.role);
        if (seedDemo) {
          await this.approveSeedDemoDriver(user.id);
        }
        try {
          const payload: UserCreatedPayload = { userId: user.id, phone: user.phone ?? undefined, role: user.role };
          await this.redis.publish(MOVA_EVENTS.USER_CREATED, payload);
        } catch (e) {
          this.logger.warn(`USER_CREATED publish failed: ${(e as Error).message}`);
        }
      } else if (isStaffAuthRole(requestedRole) || normalized === OWNER_SUPER_ADMIN_PHONE) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          missingInviteOnlyAccountMessage(normalized, requestedRole),
        );
      }
      // A new driver was just created above: do not create the account a second time
      // (it failed on the unique phone and showed an error at the first sign-up — Sentry SENGA-BACKEND-1C).
      if (!user) {
        if (shouldRefusePassengerAutoRegister(normalized, requestedRole)) {
          throw new MovaHttpException(
            MovaErrorCode.AUTH_FORBIDDEN,
            HttpStatus.FORBIDDEN,
            missingInviteOnlyAccountMessage(normalized, requestedRole),
          );
        }
        const createdRole = isAllowedPartnerSelfRegisterRole(requestedRole)
          ? requestedRole!
          : UserRole.PASSENGER;
        user = await this.prisma.user.create({
          data: {
            phone: normalized,
            role: createdRole,
            status: UserStatus.ACTIVE,
          },
        });
        isNew = true;
        await this.provisionUser(user.id, user.role);
        try {
          const payload: UserCreatedPayload = { userId: user.id, phone: user.phone ?? undefined, role: user.role };
          await this.redis.publish(MOVA_EVENTS.USER_CREATED, payload);
        } catch (e) {
          this.logger.warn(`USER_CREATED publish failed: ${(e as Error).message}`);
        }
      }
    }
    this.assertDemoPhoneRoleAllowed(user);
    this.assertRoleAccess(user, requestedRole);
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN, 'Compte suspendu. Contactez le support SENGA.');
    }
    // Staff: the PIN can be their second proof, one SMS must not give new tries.
    if (!isStaffAuthRole(user.role)) try {
      await this.clearPinFailures(normalized);
    } catch (e) {
      this.logger.warn(`clearPinFailures failed: ${(e as Error).message}`);
    }
    return this.openSession(user, { isNew, requestedRole, first: 'sms' });
  }

  /**
   * Step 1: verify Google ID token.
   * Restaurant / rental / passenger / driver: always email OTP
   * (objet « Votre accès SENGA… », jamais « OTP » / « code PIN »),
   * then the connection-PIN window. Staff on the admin console: second code (see openSession).
   */
  async loginWithGoogle(
    idToken: string,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
  ): Promise<GoogleOtpChallengeResult | StaffChallengeResult | ReturnType<AuthService['buildAuthResponse']>> {
    const requestedRole = this.resolveRequestedAuthRole(role, portal, intendedRole);
    const identity = await this.googleTokens.verify(idToken);
    let user = await this.resolveGoogleLoginUser(identity, requestedRole);

    if (!user) {
      this.assertGoogleCanAutoRegister(requestedRole, identity.email);
      await this.assertNotBlacklisted({ email: identity.email });
    } else {
      this.assertRoleAccess(user, requestedRole, 'google');
      await this.assertNotBlacklisted({ userId: user.id, phone: user.phone, email: user.email ?? identity.email });
      if (user.status === UserStatus.SUSPENDED) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Compte suspendu. Contactez le support SENGA.',
        );
      }
    }

    const channel: GoogleOtpChannel = 'email';
    const destination = (identity.email ?? user?.email ?? '').trim().toLowerCase();
    if (!destination.includes('@')) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_GOOGLE,
        HttpStatus.BAD_REQUEST,
        'Votre compte Google n\'a pas d\'e-mail. Liez un numéro +243 ou utilisez un autre compte Google.',
      );
    }
    if (identity.email && identity.emailVerified === false) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_GOOGLE,
        HttpStatus.BAD_REQUEST,
        'E-mail Google non vérifié. Vérifiez-le chez Google, ou liez un numéro +243.',
      );
    }

    if (!this.requiresGoogleEmailOtp(requestedRole, user)) {
      return this.finalizeGoogleSession(identity, user, requestedRole);
    }

    const issued = await this.issueOtpToDestination(destination, channel, requestedRole);
    const challengeId = await this.storeGoogleChallenge({
      googleId: identity.googleId,
      email: identity.email,
      givenName: identity.givenName,
      familyName: identity.familyName,
      picture: identity.picture,
      userId: user?.id ?? null,
      isNew: !user,
      role: requestedRole,
      destination,
      channel,
    });
    return {
      success: true,
      otpRequired: true,
      challengeId,
      otpChannel: channel,
      destinationMasked: maskEmail(destination),
      message: 'Code envoyé par e-mail. Vérifiez votre boîte de réception.',
      ...(issued.mock && !isProductionRuntime() ? { mockCode: TEST_OTP_CODE } : {}),
    };
  }

  /**
   * Step 2: consume the Google OTP challenge and issue the session JWT.
   * New Google-only passengers or pending drivers are created here (one wallet).
   * Existing users keep the same id — no silent role promote.
   */
  async verifyGoogleOtp(
    challengeId: string,
    code: string,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
  ) {
    const challenge = await this.loadGoogleChallenge(challengeId);
    const requestedRole = this.resolveRequestedAuthRole(role ?? challenge.role, portal, intendedRole);
    await this.consumeValidOtp(challenge.destination, code, { email: challenge.channel === 'email' });

    const existing = challenge.userId
      ? await this.prisma.user.findUnique({ where: { id: challenge.userId } })
      : null;

    const destinationEmail = challenge.destination.includes('@')
      ? challenge.destination.trim().toLowerCase()
      : null;
    const identity: GoogleIdentity = {
      googleId: challenge.googleId,
      email: challenge.email?.trim().toLowerCase() || destinationEmail,
      emailVerified: true,
      givenName: challenge.givenName,
      familyName: challenge.familyName,
      picture: challenge.picture,
      audience: '',
    };

    const result = await this.finalizeGoogleSession(identity, existing, requestedRole);
    await this.clearGoogleChallenge(challengeId);
    return result;
  }

  /**
   * Attach Google to the JWT user. Does not change role (no self-promote).
   * Rejects if this googleId already belongs to someone else.
   */
  async linkGoogle(userId: string, idToken: string, otpCode?: string) {
    const identity = await this.googleTokens.verify(idToken);
    const user = await this.requireActiveUser(userId);
    if (user.phone && otpCode) {
      await this.consumeValidOtp(user.phone, otpCode);
    }
    const linked = await this.attachGoogleIdentity(user, identity);
    return this.buildLinkResponse(linked);
  }

  /**
   * Attach a verified +243 to the JWT user (OTP already requested via /auth/otp/request).
   * Rejects if the phone belongs to another account. Does not change role.
   */
  async linkPhone(userId: string, phone: string, otpCode: string) {
    const normalized = await this.consumeValidOtp(phone, otpCode);
    const user = await this.requireActiveUser(userId);
    if (user.phone && user.phone !== normalized) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.CONFLICT,
        'Ce compte a déjà un numéro. Déliez-le d\'abord pour en changer.',
      );
    }
    const taken = await this.prisma.user.findUnique({ where: { phone: normalized } });
    if (taken && taken.id !== user.id) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_IDENTITY_TAKEN,
        HttpStatus.CONFLICT,
        'Ce numéro est déjà utilisé par un autre compte SENGA.',
      );
    }
    const updated =
      user.phone === normalized
        ? user
        : await this.prisma.user.update({
            where: { id: user.id },
            data: { phone: normalized },
          });
    return this.buildLinkResponse(updated);
  }

  async unlinkGoogle(userId: string) {
    const user = await this.requireActiveUser(userId);
    if (!user.googleId) {
      return this.buildLinkResponse(user, 'Google n\'est pas lié à ce compte.');
    }
    if (!user.phone && !user.appleId) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.CONFLICT,
        'Impossible de délier Google : ajoutez d\'abord un numéro +243 ou Apple.',
      );
    }
    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { googleId: null },
    });
    return this.buildLinkResponse(updated, 'Compte Google délié.');
  }

  /**
   * Step 1: verify Apple identity token.
   * Same email-OTP gate as Google when an e-mail is available.
   * Returning Apple users without a relay e-mail on this login get a direct JWT
   * (Apple already proved the identity; e-mail is only sent once by Apple).
   */
  async loginWithApple(
    identityToken: string,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
    nameHint?: AppleNameHint,
  ): Promise<GoogleOtpChallengeResult | StaffChallengeResult | ReturnType<AuthService['buildAuthResponse']>> {
    const requestedRole = this.resolveRequestedAuthRole(role, portal, intendedRole);
    const identity = await this.appleTokens.verify(identityToken, nameHint);
    let user = await this.resolveAppleLoginUser(identity, requestedRole);

    if (!user) {
      this.assertAppleCanAutoRegister(requestedRole, identity.email);
      await this.assertNotBlacklisted({ email: identity.email });
    } else {
      this.assertRoleAccess(user, requestedRole, 'apple');
      await this.assertNotBlacklisted({ userId: user.id, phone: user.phone, email: user.email ?? identity.email });
      if (user.status === UserStatus.SUSPENDED) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Compte suspendu. Contactez le support SENGA.',
        );
      }
    }

    const channel: GoogleOtpChannel = 'email';
    const destination = (identity.email ?? user?.email ?? '').trim().toLowerCase();
    const hasEmail = destination.includes('@');

    if (!this.requiresGoogleEmailOtp(requestedRole, user) || !hasEmail) {
      return this.finalizeAppleSession(identity, user, requestedRole);
    }

    const issued = await this.issueOtpToDestination(destination, channel, requestedRole);
    const challengeId = await this.storeAppleChallenge({
      appleId: identity.appleId,
      email: identity.email,
      givenName: identity.givenName,
      familyName: identity.familyName,
      userId: user?.id ?? null,
      isNew: !user,
      role: requestedRole,
      destination,
      channel,
    });
    return {
      success: true,
      otpRequired: true,
      challengeId,
      otpChannel: channel,
      destinationMasked: maskEmail(destination),
      message: 'Code envoyé par e-mail. Vérifiez votre boîte de réception.',
      ...(issued.mock && !isProductionRuntime() ? { mockCode: TEST_OTP_CODE } : {}),
    };
  }

  async verifyAppleOtp(
    challengeId: string,
    code: string,
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
  ) {
    const challenge = await this.loadAppleChallenge(challengeId);
    const requestedRole = this.resolveRequestedAuthRole(role ?? challenge.role, portal, intendedRole);
    await this.consumeValidOtp(challenge.destination, code, { email: challenge.channel === 'email' });

    const existing = challenge.userId
      ? await this.prisma.user.findUnique({ where: { id: challenge.userId } })
      : null;

    const destinationEmail = challenge.destination.includes('@')
      ? challenge.destination.trim().toLowerCase()
      : null;
    const identity: AppleIdentity = {
      appleId: challenge.appleId,
      email: challenge.email?.trim().toLowerCase() || destinationEmail,
      emailVerified: true,
      givenName: challenge.givenName,
      familyName: challenge.familyName,
      audience: '',
    };

    const result = await this.finalizeAppleSession(identity, existing, requestedRole);
    await this.clearAppleChallenge(challengeId);
    return result;
  }

  async linkApple(
    userId: string,
    identityToken: string,
    otpCode?: string,
    nameHint?: AppleNameHint,
  ) {
    const identity = await this.appleTokens.verify(identityToken, nameHint);
    const user = await this.requireActiveUser(userId);
    if (user.phone && otpCode) {
      await this.consumeValidOtp(user.phone, otpCode);
    }
    const linked = await this.attachAppleIdentity(user, identity);
    return this.buildLinkResponse(linked);
  }

  async unlinkApple(userId: string) {
    const user = await this.requireActiveUser(userId);
    if (!user.appleId) {
      return this.buildLinkResponse(user, 'Apple n\'est pas lié à ce compte.');
    }
    if (!user.phone && !user.googleId) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.CONFLICT,
        'Impossible de délier Apple : ajoutez d\'abord un numéro +243 ou Google.',
      );
    }
    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { appleId: null },
    });
    return this.buildLinkResponse(updated, 'Compte Apple délié.');
  }

  async unlinkPhone(userId: string) {
    const user = await this.requireActiveUser(userId);
    if (!user.phone) {
      return this.buildLinkResponse(user, 'Aucun numéro lié à ce compte.');
    }
    if (user.phone === OWNER_SUPER_ADMIN_PHONE) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Le numéro du compte propriétaire SENGA ne peut pas être détaché.',
      );
    }
    if (!userHasSocialLogin(user)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.CONFLICT,
        'Impossible de délier le numéro : liez d\'abord Google ou Apple.',
      );
    }
    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { phone: null, localPinHash: null, localPinSetAt: null },
    });
    return this.buildLinkResponse(updated, 'Numéro délié. Connectez-vous avec Google ou Apple.');
  }

  async validateUser(userId: string) {
    return this.prisma.user.findUnique({ where: { id: userId } });
  }

  private resolveRequestedAuthRole(
    role?: UserRole,
    portal?: string,
    intendedRole?: string,
  ): UserRole | undefined {
    if (isStaffAuthRole(role)) return role;
    const fromIntended = sanitizeIntendedAuthRole(intendedRole);
    const fromPortal = roleFromPartnerPortal(portal);
    if (portal && !fromPortal) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Portail inconnu. Utilisez restaurant ou rental.',
      );
    }
    if (fromPortal && role && role !== fromPortal) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Le rôle ne correspond pas à ce portail partenaire.',
      );
    }
    if (fromIntended && fromPortal && fromIntended !== fromPortal) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Le rôle demandé ne correspond pas à ce portail partenaire.',
      );
    }
    return (fromIntended as UserRole | undefined) ?? role ?? (fromPortal as UserRole | undefined);
  }

  /**
   * Google email OTP then PIN de connexion — same path as resto/location.
   * Staff do not take this path: their second code is asked in openSession.
   */
  private requiresGoogleEmailOtp(requestedRole: UserRole | undefined, user: User | null): boolean {
    if (user && isStaffAuthRole(user.role)) return false;
    if (isStaffAuthRole(requestedRole)) return false;
    if (isPartnerPortalRole(requestedRole)) {
      if (user && !isPartnerPortalRole(user.role)) return false;
      return true;
    }
    return requestedRole === UserRole.PASSENGER || requestedRole === UserRole.DRIVER;
  }

  private accessMailPortal(role?: UserRole | null): SengaAccessMailPortal | undefined {
    if (role === UserRole.RESTAURANT) return 'restaurant';
    if (role === UserRole.RENTAL_PARTNER) return 'rental';
    return undefined;
  }

  private async resolveGoogleLoginUser(
    identity: GoogleIdentity,
    requestedRole?: UserRole,
  ): Promise<User | null> {
    let user = await this.prisma.user.findUnique({ where: { googleId: identity.googleId } });
    if (isStaffAuthRole(requestedRole)) {
      const owner = await this.resolveAllowlistedSuperAdmin(identity.email);
      if (owner) return owner;
      if (user && isStaffAuthRole(user.role)) return user;
      if (!user && identity.email) {
        user = await this.prisma.user.findFirst({
          where: { email: { equals: identity.email, mode: 'insensitive' } },
        });
        if (user && isStaffAuthRole(user.role)) return user;
      }
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Aucun compte autorisé pour cet e-mail Google. Le compte staff doit déjà exister.',
      );
    }
    if (!user && identity.email) {
      user = await this.prisma.user.findFirst({
        where: { email: { equals: identity.email, mode: 'insensitive' } },
      });
    }
    if (!user && isPartnerPortalRole(requestedRole)) {
      const owner = await this.resolveAllowlistedSuperAdmin(identity.email);
      if (owner) return owner;
    }
    return user;
  }

  private async resolveAppleLoginUser(
    identity: AppleIdentity,
    requestedRole?: UserRole,
  ): Promise<User | null> {
    let user = await this.prisma.user.findUnique({ where: { appleId: identity.appleId } });
    if (isStaffAuthRole(requestedRole)) {
      const owner = await this.resolveAllowlistedSuperAdmin(identity.email);
      if (owner) return owner;
      if (user && isStaffAuthRole(user.role)) return user;
      if (!user && identity.email) {
        user = await this.prisma.user.findFirst({
          where: { email: { equals: identity.email, mode: 'insensitive' } },
        });
        if (user && isStaffAuthRole(user.role)) return user;
      }
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Aucun compte autorisé pour cet e-mail Apple. Le compte staff doit déjà exister.',
      );
    }
    if (!user && identity.email) {
      user = await this.prisma.user.findFirst({
        where: { email: { equals: identity.email, mode: 'insensitive' } },
      });
    }
    if (!user && isPartnerPortalRole(requestedRole)) {
      const owner = await this.resolveAllowlistedSuperAdmin(identity.email);
      if (owner) return owner;
    }
    return user;
  }

  private async resolveAllowlistedSuperAdmin(email?: string | null): Promise<User | null> {
    if (!isOwnerSuperAdminEmail(email)) return null;
    const owner = await this.prisma.user.findUnique({ where: { phone: OWNER_SUPER_ADMIN_PHONE } });
    if (owner && owner.role === UserRole.SUPER_ADMIN) return owner;
    return null;
  }

  private async finalizeGoogleSession(
    identity: GoogleIdentity,
    existing: User | null,
    requestedRole?: UserRole,
  ) {
    let user = existing;
    let isNew = false;
    if (!user) {
      this.assertGoogleCanAutoRegister(requestedRole, identity.email);
      user = await this.prisma.user.create({
        data: this.googleAutoRegisterCreateData(identity, requestedRole),
      });
      isNew = true;
      await this.provisionUser(user.id, user.role);
      try {
        const payload: UserCreatedPayload = { userId: user.id, phone: user.phone ?? undefined, role: user.role };
        await this.redis.publish(MOVA_EVENTS.USER_CREATED, payload);
      } catch (e) {
        this.logger.warn(`USER_CREATED publish failed: ${(e as Error).message}`);
      }
    } else {
      user = await this.attachGoogleIdentity(user, identity);
    }
    this.assertRoleAccess(user, requestedRole, 'google');
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte suspendu. Contactez le support SENGA.',
      );
    }
    if (user.phone && !isStaffAuthRole(user.role)) {
      try {
        await this.clearPinFailures(user.phone);
      } catch (e) {
        this.logger.warn(`clearPinFailures failed: ${(e as Error).message}`);
      }
    }
    return this.openSession(user, { isNew, requestedRole, first: 'google' });
  }

  private async finalizeAppleSession(
    identity: AppleIdentity,
    existing: User | null,
    requestedRole?: UserRole,
  ) {
    let user = existing;
    let isNew = false;
    if (!user) {
      this.assertAppleCanAutoRegister(requestedRole, identity.email);
      user = await this.prisma.user.create({
        data: this.appleAutoRegisterCreateData(identity, requestedRole),
      });
      isNew = true;
      await this.provisionUser(user.id, user.role);
      try {
        const payload: UserCreatedPayload = { userId: user.id, phone: user.phone ?? undefined, role: user.role };
        await this.redis.publish(MOVA_EVENTS.USER_CREATED, payload);
      } catch (e) {
        this.logger.warn(`USER_CREATED publish failed: ${(e as Error).message}`);
      }
    } else {
      user = await this.attachAppleIdentity(user, identity);
    }
    this.assertRoleAccess(user, requestedRole, 'apple');
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte suspendu. Contactez le support SENGA.',
      );
    }
    if (user.phone && !isStaffAuthRole(user.role)) {
      try {
        await this.clearPinFailures(user.phone);
      } catch (e) {
        this.logger.warn(`clearPinFailures failed: ${(e as Error).message}`);
      }
    }
    return this.openSession(user, { isNew, requestedRole, first: 'apple' });
  }

  private assertGoogleCanAutoRegister(role?: UserRole, email?: string | null) {
    if (isPlayPrelaunchAccount({ email, phone: null })) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte de test Google Play / Test Lab refusé. Utilisez un numéro +243 ou un compte Google personnel.',
      );
    }
    if (isPartnerPortalRole(role) && isOwnerSuperAdminEmail(email)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        STAFF_ON_PARTNER_PORTAL_MESSAGE,
      );
    }
    if (role === UserRole.DRIVER) {
      return;
    }
    if (isStaffAuthRole(role)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Aucun compte autorisé pour cet e-mail Google. Le compte staff doit déjà exister.',
      );
    }
    if (isAllowedPartnerSelfRegisterRole(role)) {
      return;
    }
    if (isPartnerPortalRole(role) || shouldRefusePassengerAutoRegister('', role)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        missingInviteOnlyAccountMessage('', role),
      );
    }
  }

  private assertAppleCanAutoRegister(role?: UserRole, email?: string | null) {
    if (isPlayPrelaunchAccount({ email, phone: null })) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte de test refusé. Utilisez un numéro +243 ou un compte Apple personnel.',
      );
    }
    if (isPartnerPortalRole(role) && isOwnerSuperAdminEmail(email)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        STAFF_ON_PARTNER_PORTAL_MESSAGE,
      );
    }
    if (role === UserRole.DRIVER) {
      return;
    }
    if (isStaffAuthRole(role)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Aucun compte autorisé pour cet e-mail Apple. Le compte staff doit déjà exister.',
      );
    }
    if (isAllowedPartnerSelfRegisterRole(role)) {
      return;
    }
    if (isPartnerPortalRole(role) || shouldRefusePassengerAutoRegister('', role)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        missingInviteOnlyAccountMessage('', role),
      );
    }
  }

  /**
   * Restaurant / rental Continuer with e-mail: same access-mail template as the PIN
   * that reached Gmail. A linked Google account must not block this path.
   */
  private async requestEmailOtp(email: string, requestedRole?: UserRole) {
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
    if (!user) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        missingInviteOnlyAccountMessage(email, requestedRole),
      );
    }
    this.assertRoleAccess(user, requestedRole);
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte suspendu. Contactez le support SENGA.',
      );
    }
    await this.issueOtpToDestination(email, 'email', requestedRole);
    return {
      success: true,
      message: 'Code envoyé par e-mail. Vérifiez votre boîte de réception.',
      phone: email,
    };
  }

  private async verifyEmailOtp(email: string, code: string, requestedRole?: UserRole) {
    const normalized = await this.consumeValidOtp(email, code, { email: true });
    let user = await this.prisma.user.findFirst({
      where: { email: { equals: normalized, mode: 'insensitive' } },
    });
    let isNew = false;
    if (!user) {
      if (!isAllowedPartnerSelfRegisterRole(requestedRole)) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          missingInviteOnlyAccountMessage(normalized, requestedRole),
        );
      }
      const createdRole = requestedRole!;
      user = await this.prisma.user.create({
        data: {
          email: normalized,
          role: createdRole,
          status: UserStatus.ACTIVE,
        },
      });
      isNew = true;
      await this.provisionUser(user.id, user.role);
      try {
        const payload: UserCreatedPayload = { userId: user.id, phone: user.phone ?? undefined, role: user.role };
        await this.redis.publish(MOVA_EVENTS.USER_CREATED, payload);
      } catch (e) {
        this.logger.warn(`USER_CREATED publish failed: ${(e as Error).message}`);
      }
    }
    this.assertRoleAccess(user, requestedRole);
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte suspendu. Contactez le support SENGA.',
      );
    }
    // Staff: the PIN can be their second proof, one SMS must not give new tries.
    if (!isStaffAuthRole(user.role)) try {
      await this.clearPinFailures(normalized);
    } catch (e) {
      this.logger.warn(`clearPinFailures failed: ${(e as Error).message}`);
    }
    return this.openSession(user, { isNew, requestedRole, first: 'email' });
  }

  private async issueOtpToDestination(
    destination: string,
    channel: GoogleOtpChannel,
    requestedRole?: UserRole,
  ) {
    const useTestOtp = channel === 'sms' ? isTestOtpAllowedForPhone(destination) : isMockOtpAllowed();
    const liveCode = useTestOtp ? TEST_OTP_CODE : crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    try {
      await this.retireOlderOtpCodes(destination);
      for (const code of otpCodesToIssue(destination, liveCode)) {
        await this.prisma.otpCode.create({
          data: { phone: destination, code: hashOtpCode(code), expiresAt },
        });
      }
    } catch (e) {
      this.logger.error(`Google OTP persist failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        channel === 'sms' ? SMS_UNAVAILABLE_USER_MESSAGE : EMAIL_UNAVAILABLE_USER_MESSAGE,
      );
    }

    if (useTestOtp) {
      const label = channel === 'sms' ? maskPhoneRdc(destination) : maskEmail(destination);
      this.logger.warn(`TEST OTP ${TEST_OTP_CODE} for Google ${channel} ${label}`);
      return { mock: true as const };
    }

    if (channel === 'sms') {
      let smsResult: { success: boolean; message?: string };
      try {
        smsResult = await this.sms.sendOtp(destination, liveCode);
      } catch (e) {
        this.logger.error(`OTP SMS threw for ${maskPhoneRdc(destination)}: ${(e as Error).message}`);
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.SERVICE_UNAVAILABLE,
          mapSmsDeliveryFailureToUserMessage((e as Error).message),
        );
      }
      if (!smsResult.success) {
        this.logger.error(`OTP SMS failed for ${maskPhoneRdc(destination)}: ${smsResult.message}`);
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.SERVICE_UNAVAILABLE,
          mapSmsDeliveryFailureToUserMessage(smsResult.message),
        );
      }
      return { mock: false as const };
    }

    let emailResult: { success: boolean; message: string };
    try {
      emailResult = await this.emailOtp.sendOtp(destination, liveCode, {
        portal: this.accessMailPortal(requestedRole),
      });
    } catch (e) {
      this.logger.error(`OTP email threw for ${maskEmail(destination)}: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        mapSmtpFailureToAdminMessage((e as Error).message),
      );
    }
    if (!emailResult.success) {
      this.logger.error(`OTP email failed for ${maskEmail(destination)}: ${emailResult.message}`);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        emailOtpFailureMessage(emailResult.message),
      );
    }
    return { mock: false as const };
  }

  private async storeGoogleChallenge(challenge: GoogleChallenge): Promise<string> {
    const challengeId = crypto.randomUUID();
    try {
      await this.redis.client.set(
        `${GOOGLE_CHALLENGE_PREFIX}${challengeId}`,
        JSON.stringify(challenge),
        'EX',
        GOOGLE_CHALLENGE_TTL_SEC,
      );
    } catch (e) {
      this.logger.error(`Google challenge store failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Connexion Google temporairement indisponible. Réessayez.',
      );
    }
    return challengeId;
  }

  private async loadGoogleChallenge(challengeId: string): Promise<GoogleChallenge> {
    const trimmed = String(challengeId ?? '').trim();
    if (!trimmed) {
      throw new MovaHttpException(MovaErrorCode.AUTH_EXPIRED_OTP, HttpStatus.BAD_REQUEST, 'Session Google expirée. Recommencez.');
    }
    let raw: string | null = null;
    try {
      raw = await this.redis.client.get(`${GOOGLE_CHALLENGE_PREFIX}${trimmed}`);
    } catch (e) {
      this.logger.error(`Google challenge load failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Connexion Google temporairement indisponible. Réessayez.',
      );
    }
    if (!raw) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_EXPIRED_OTP,
        HttpStatus.BAD_REQUEST,
        'Session Google expirée. Recommencez avec Google.',
      );
    }
    try {
      return JSON.parse(raw) as GoogleChallenge;
    } catch {
      throw new MovaHttpException(MovaErrorCode.AUTH_EXPIRED_OTP, HttpStatus.BAD_REQUEST, 'Session Google invalide. Recommencez.');
    }
  }

  private async clearGoogleChallenge(challengeId: string) {
    try {
      await this.redis.client.del(`${GOOGLE_CHALLENGE_PREFIX}${challengeId}`);
    } catch (e) {
      this.logger.warn(`Google challenge clear failed: ${(e as Error).message}`);
    }
  }

  private async storeAppleChallenge(challenge: AppleChallenge): Promise<string> {
    const challengeId = crypto.randomUUID();
    try {
      await this.redis.client.set(
        `${APPLE_CHALLENGE_PREFIX}${challengeId}`,
        JSON.stringify(challenge),
        'EX',
        APPLE_CHALLENGE_TTL_SEC,
      );
    } catch (e) {
      this.logger.error(`Apple challenge store failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Connexion Apple temporairement indisponible. Réessayez.',
      );
    }
    return challengeId;
  }

  private async loadAppleChallenge(challengeId: string): Promise<AppleChallenge> {
    const trimmed = String(challengeId ?? '').trim();
    if (!trimmed) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_EXPIRED_OTP,
        HttpStatus.BAD_REQUEST,
        'Session Apple expirée. Recommencez.',
      );
    }
    let raw: string | null = null;
    try {
      raw = await this.redis.client.get(`${APPLE_CHALLENGE_PREFIX}${trimmed}`);
    } catch (e) {
      this.logger.error(`Apple challenge load failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Connexion Apple temporairement indisponible. Réessayez.',
      );
    }
    if (!raw) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_EXPIRED_OTP,
        HttpStatus.BAD_REQUEST,
        'Session Apple expirée. Recommencez avec Apple.',
      );
    }
    try {
      return JSON.parse(raw) as AppleChallenge;
    } catch {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_EXPIRED_OTP,
        HttpStatus.BAD_REQUEST,
        'Session Apple invalide. Recommencez.',
      );
    }
  }

  private async clearAppleChallenge(challengeId: string) {
    try {
      await this.redis.client.del(`${APPLE_CHALLENGE_PREFIX}${challengeId}`);
    } catch (e) {
      this.logger.warn(`Apple challenge clear failed: ${(e as Error).message}`);
    }
  }

  private async consumeValidOtp(
    destination: string,
    code: string,
    options?: { email?: boolean },
  ): Promise<string> {
    const normalized = options?.email
      ? String(destination ?? '').trim().toLowerCase()
      : normalizePhoneRdc(destination);
    if (!options?.email && !validatePhoneRdc(normalized)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
    }
    if (options?.email && !normalized.includes('@')) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_OTP);
    }
    const trimmedCode = String(code ?? '').replace(/\s/g, '');
    await this.assertOtpNotLocked(normalized);
    const hashedCode = hashOtpCode(trimmedCode);
    const otp = await this.prisma.otpCode.findFirst({
      where: { phone: normalized, code: hashedCode, used: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp && !matchesSeedTestOtp(normalized, trimmedCode)) {
      await this.registerOtpFailure(normalized);
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_OTP);
    }
    if (otp) {
      // The code reached the person: feeds the SMS delivery monitoring.
      await this.prisma.otpCode.update({ where: { id: otp.id }, data: { used: true, verifiedAt: new Date() } });
      // Signed in: no code sent to this number may be used again.
      await this.prisma.otpCode.updateMany({ where: { phone: normalized, used: false }, data: { used: true } });
    }
    await this.clearOtpFailures(normalized);
    return normalized;
  }

  private async attachGoogleIdentity(user: User, identity: GoogleIdentity): Promise<User> {
    if (user.googleId && user.googleId !== identity.googleId) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.CONFLICT,
        'Ce compte est déjà lié à un autre compte Google.',
      );
    }
    const taken = await this.prisma.user.findUnique({ where: { googleId: identity.googleId } });
    if (taken && taken.id !== user.id) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_IDENTITY_TAKEN,
        HttpStatus.CONFLICT,
        'Cet e-mail Google est déjà lié à un autre compte SENGA.',
      );
    }
    return this.prisma.user.update({
      where: { id: user.id },
      data: {
        googleId: identity.googleId,
        email: user.email?.trim() || identity.email,
        firstName: user.firstName?.trim() || identity.givenName,
        lastName: user.lastName?.trim() || identity.familyName,
        avatarUrl: user.avatarUrl?.trim() || identity.picture,
      },
    });
  }

  private async attachAppleIdentity(user: User, identity: AppleIdentity): Promise<User> {
    if (user.appleId && user.appleId !== identity.appleId) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.CONFLICT,
        'Ce compte est déjà lié à un autre compte Apple.',
      );
    }
    const taken = await this.prisma.user.findUnique({ where: { appleId: identity.appleId } });
    if (taken && taken.id !== user.id) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_IDENTITY_TAKEN,
        HttpStatus.CONFLICT,
        'Ce compte Apple est déjà lié à un autre compte SENGA.',
      );
    }
    return this.prisma.user.update({
      where: { id: user.id },
      data: {
        appleId: identity.appleId,
        email: user.email?.trim() || identity.email,
        firstName: user.firstName?.trim() || identity.givenName,
        lastName: user.lastName?.trim() || identity.familyName,
      },
    });
  }

  /** Rebind a Google-only account whose e-mail was wiped (onboarding PATCH null). */
  private async restoreGoogleUserEmail(email: string): Promise<User | null> {
    const normalized = email.trim().toLowerCase();
    if (!normalized.includes('@')) return null;
    const missing = await this.prisma.user.findMany({
      where: {
        googleId: { not: null },
        OR: [{ email: null }, { email: '' }],
      },
    });
    if (!missing.length) return null;
    const otps = await this.prisma.otpCode.findMany({
      where: { phone: { equals: normalized, mode: 'insensitive' } },
      orderBy: { createdAt: 'desc' },
      take: 8,
    });
    const pick = (candidates: User[]): User | null => {
      if (!candidates.length) return null;
      if (candidates.length === 1) return candidates[0];
      if (!otps.length) return null;
      const otpAt = otps[0].createdAt.getTime();
      return candidates
        .slice()
        .sort((a, b) => Math.abs(a.createdAt.getTime() - otpAt) - Math.abs(b.createdAt.getTime() - otpAt))[0];
    };
    const matched = pick(missing);
    if (!matched) return null;
    return this.prisma.user.update({
      where: { id: matched.id },
      data: { email: normalized },
    });
  }

  private async requireActiveUser(userId: string): Promise<User> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte suspendu. Contactez le support SENGA.',
      );
    }
    return user;
  }

  private normalizePhoneOrThrow(phone: string) {
    const normalized = normalizePhoneRdc(phone);
    if (!validatePhoneRdc(normalized)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
    }
    return normalized;
  }

  private async findUserByLoginHandle(
    handle?: string,
    userId?: string,
  ): Promise<{
    user: User | null;
    normalized: string;
    lockKey: string;
  }> {
    const parsed = parseLoginHandle(handle, userId);
    if (!parsed) {
      throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PHONE, HttpStatus.BAD_REQUEST);
    }
    if (parsed.kind === 'userId') {
      const user = await this.prisma.user.findUnique({ where: { id: parsed.value } });
      return {
        user,
        normalized: user?.phone ?? user?.email ?? parsed.value,
        lockKey: user?.phone ?? user?.email ?? parsed.value,
      };
    }
    if (parsed.kind === 'email') {
      let user = await this.prisma.user.findFirst({
        where: { email: { equals: parsed.value, mode: 'insensitive' } },
      });
      if (!user) {
        user = await this.restoreGoogleUserEmail(parsed.value);
      }
      return { user, normalized: parsed.value, lockKey: user?.phone ?? parsed.value };
    }
    const user = await this.prisma.user.findUnique({ where: { phone: parsed.value } });
    return { user, normalized: parsed.value, lockKey: parsed.value };
  }

  private async assertInviteOnlyAccountExists(phone: string, role?: UserRole) {
    if (role === UserRole.DRIVER) {
      const user = await this.prisma.user.findUnique({ where: { phone } });
      if (user) this.assertRoleAccess(user, role);
      return;
    }
    if (!isStaffAuthRole(role)) return;
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        missingInviteOnlyAccountMessage(phone, role),
      );
    }
    this.assertRoleAccess(user, role);
  }

  private googleAutoRegisterCreateData(identity: GoogleIdentity, requestedRole?: UserRole) {
    const isDriverApplicant = requestedRole === UserRole.DRIVER;
    const createdRole = isDriverApplicant
      ? UserRole.DRIVER
      : isAllowedPartnerSelfRegisterRole(requestedRole)
        ? requestedRole!
        : UserRole.PASSENGER;
    return {
      googleId: identity.googleId,
      email: identity.email?.trim().toLowerCase() || null,
      firstName: identity.givenName?.trim() || null,
      lastName: identity.familyName?.trim() || null,
      avatarUrl: identity.picture?.trim() || null,
      role: createdRole,
      status: isDriverApplicant ? UserStatus.PENDING_KYC : UserStatus.ACTIVE,
    };
  }

  private appleAutoRegisterCreateData(identity: AppleIdentity, requestedRole?: UserRole) {
    const isDriverApplicant = requestedRole === UserRole.DRIVER;
    const createdRole = isDriverApplicant
      ? UserRole.DRIVER
      : isAllowedPartnerSelfRegisterRole(requestedRole)
        ? requestedRole!
        : UserRole.PASSENGER;
    return {
      appleId: identity.appleId,
      email: identity.email?.trim().toLowerCase() || null,
      firstName: identity.givenName?.trim() || null,
      lastName: identity.familyName?.trim() || null,
      role: createdRole,
      status: isDriverApplicant ? UserStatus.PENDING_KYC : UserStatus.ACTIVE,
    };
  }

  /**
   * Security audit 2026-11-24: in production, +2439000000xx numbers sign in with the fixed
   * code 123456 (App Review / Play demos). That code must never open a staff or partner
   * account, even if one was given such a number by mistake.
   */
  private assertDemoPhoneRoleAllowed(user: User) {
    if (!isProductionRuntime() || !user.phone || !isSeedDemoPhone(user.phone)) return;
    if (demoCodeAllowedForRole(user.role)) return;
    this.logger.warn(`Demo-number sign-in refused for role ${user.role} (${maskPhoneRdc(user.phone)})`);
    throw new MovaHttpException(
      MovaErrorCode.AUTH_FORBIDDEN,
      HttpStatus.FORBIDDEN,
      'Ce numéro de démonstration ne peut pas ouvrir ce compte.',
    );
  }

  private assertRoleAccess(
    user: User,
    role?: UserRole,
    via: 'phone' | 'google' | 'apple' = 'phone',
  ) {
    const staffRoles: UserRole[] = [
      UserRole.SUPER_ADMIN,
      UserRole.ADMIN,
      UserRole.SUPPORT,
      UserRole.FINANCE,
      UserRole.CONTENT,
      UserRole.CITY_ADMIN,
    ];
    if (role && isStaffAuthRole(role)) {
      if (!staffRoles.includes(user.role)) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Ce compte n\'a pas un rôle staff autorisé. Connexion réservée à la console admin.',
        );
      }
      return;
    }
    if (role === UserRole.PASSENGER && user.role === UserRole.DRIVER) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Ce numéro est un compte chauffeur. Utilisez l\'application SENGA Driver.',
      );
    }
    if (role === UserRole.DRIVER && user.role === UserRole.PASSENGER) {
      const passengerMsg =
        via === 'google'
          ? PASSENGER_GOOGLE_ON_DRIVER_APP_MESSAGE
          : via === 'apple'
            ? PASSENGER_APPLE_ON_DRIVER_APP_MESSAGE
            : PASSENGER_ON_DRIVER_APP_MESSAGE;
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        passengerMsg,
      );
    }
    if (role === UserRole.DRIVER && staffRoles.includes(user.role)) {
      const staffMsg =
        via === 'google'
          ? STAFF_GOOGLE_ON_DRIVER_APP_MESSAGE
          : via === 'apple'
            ? STAFF_APPLE_ON_DRIVER_APP_MESSAGE
            : STAFF_ON_DRIVER_APP_MESSAGE;
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        staffMsg,
      );
    }
    if (role === UserRole.PASSENGER && staffRoles.includes(user.role)) {
      // Owner SUPER_ADMIN may still use the passenger app (same phone, PIN/OTP unchanged).
      if (user.role === UserRole.SUPER_ADMIN) {
        return;
      }
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        STAFF_ON_DRIVER_APP_MESSAGE,
      );
    }
    if ((role === UserRole.PASSENGER || role === UserRole.DRIVER) && user.role === UserRole.RENTAL_PARTNER) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte partenaire location — utilisez le portail SENGA Location.',
      );
    }
    if ((role === UserRole.PASSENGER || role === UserRole.DRIVER) && user.role === UserRole.RESTAURANT) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Compte partenaire — utilisez le portail SENGA Partenaire.',
      );
    }
    if (
      user.role === UserRole.SUPER_ADMIN &&
      (role === UserRole.RESTAURANT || role === UserRole.RENTAL_PARTNER)
    ) {
      // Same Gmail / phone as the owner console — do not mint a second partner user.
      return;
    }
    if (role === UserRole.RESTAURANT && user.role !== UserRole.RESTAURANT) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        mismatchedPartnerRoleMessage(role, user.role),
      );
    }
    if (role === UserRole.RENTAL_PARTNER && user.role !== UserRole.RENTAL_PARTNER) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        mismatchedPartnerRoleMessage(role, user.role),
      );
    }
  }

  async logout(jti?: string) {
    if (!jti?.trim()) {
      return { success: true, revoked: false };
    }
    try {
      await denyJwtJti(this.redis, jti);
    } catch (e) {
      this.logger.warn(`logout denylist failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Déconnexion temporairement indisponible. Réessayez.',
      );
    }
    return { success: true, revoked: true };
  }

  /**
   * End of every sign-in. A staff account that opens the admin console must prove a second
   * thing, different from the first (PIN then code, SMS then e-mail, Google then SMS…).
   * Outside the console (passenger app, partner portals) a staff account signs in as before,
   * but its token carries no `mfa` mark and the admin API refuses it.
   */
  private async openSession(
    user: User,
    opts: { isNew: boolean; requestedRole?: UserRole; first: FirstFactor },
  ): Promise<StaffChallengeResult | ReturnType<AuthService['buildAuthResponse']>> {
    if (!isStaffAuthRole(user.role) || !isStaffAuthRole(opts.requestedRole)) {
      return this.buildAuthResponse(user, { isNew: opts.isNew });
    }
    if (!(await isStaffSecondFactorOn())) {
      this.logger.warn('second factor switched off: admin sign-in without second code');
      return this.buildAuthResponse(user, { isNew: opts.isNew, mfa: true });
    }
    const phone = validatePhoneRdc(normalizePhoneRdc(user.phone ?? '')) ? normalizePhoneRdc(user.phone!) : undefined;
    const email = (await this.resolveContactEmail(user.id, user.email)) || undefined;
    const pin = Boolean(user.localPinHash);
    const ways =
      opts.first === 'pin'
        ? { phone, email }
        : opts.first === 'sms'
          ? { email, pin }
          : { phone, pin };
    if (!('phone' in ways && ways.phone) && !('email' in ways && ways.email) && !('pin' in ways && ways.pin)) {
      // Brand-new staff account with a single way in: the app makes them create a PIN right away,
      // and from then on two proofs are asked.
      return this.buildAuthResponse(user, { isNew: opts.isNew, mfa: true });
    }
    const view = await this.secondFactor.start({ userId: user.id, purpose: 'login' }, ways);
    return this.staffChallenge(view);
  }

  // ---------------- Compte AfriSoft (afrisoft-account.service.ts) ----------------

  /** Same rules as the usual sign-in, except that a central account never opens a staff account. */
  async assertAfrisoftAccess(user: User, role: UserRole) {
    if (isStaffAuthRole(user.role)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Les comptes de gestion se connectent avec leur PIN ou par code SMS.',
      );
    }
    this.assertRoleAccess(user, role);
    await this.assertNotBlacklisted({ userId: user.id, phone: user.phone, email: user.email });
    if (user.status === UserStatus.SUSPENDED) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN, 'Compte suspendu. Contactez le support SENGA.');
    }
  }

  async registerFromAfrisoft(data: Prisma.UserCreateInput & { phone: string; role: UserRole }): Promise<User> {
    await this.assertNotBlacklisted({ phone: data.phone });
    const status = data.role === UserRole.DRIVER ? UserStatus.PENDING_KYC : UserStatus.ACTIVE;
    const user = await this.prisma.user.create({ data: { ...data, status } });
    await this.provisionUser(user.id, user.role);
    try {
      const payload: UserCreatedPayload = { userId: user.id, phone: data.phone, role: user.role };
      await this.redis.publish(MOVA_EVENTS.USER_CREATED, payload);
    } catch (e) {
      this.logger.warn(`USER_CREATED publish failed: ${(e as Error).message}`);
    }
    return user;
  }

  openAfrisoftSession(user: User, isNew: boolean, afs: string) {
    return this.buildAuthResponse(user, { isNew, afs });
  }

  private staffChallenge(view: ChallengeView): StaffChallengeResult {
    return {
      success: true,
      otpRequired: true,
      secondFactor: true,
      isNew: false,
      ...view,
      message:
        view.otpChannel === 'pin'
          ? 'Saisissez votre code PIN pour terminer la connexion.'
          : `Code envoyé ${view.otpChannel === 'sms' ? 'par SMS' : 'par e-mail'}.`,
    };
  }

  async verifyStaffLogin(challengeId: string, code: string) {
    const challenge = await this.secondFactor.load(challengeId, 'login');
    const user = await this.requireActiveUser(challenge.userId);
    await this.assertNotBlacklisted({ userId: user.id, phone: user.phone, email: user.email });
    if (!isStaffAuthRole(user.role)) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN);
    }
    if (challenge.channel === 'pin') {
      const lockKey = user.phone ?? user.email ?? user.id;
      await this.assertPinNotLocked(lockKey);
      if (!user.localPinHash || !verifyLocalPin(code, user.localPinHash)) {
        await this.registerPinFailure(lockKey);
        throw new MovaHttpException(MovaErrorCode.AUTH_INVALID_PIN, HttpStatus.UNAUTHORIZED);
      }
      await this.clearPinFailures(lockKey);
    } else {
      await this.secondFactor.assertCode(challenge, code);
      await this.clearPinFailures(user.phone ?? user.email ?? user.id);
    }
    await this.secondFactor.consume(challengeId, user.id);
    return this.buildAuthResponse(user, { isNew: false, mfa: true });
  }

  async resendStaffLogin(challengeId: string) {
    const challenge = await this.secondFactor.load(challengeId, 'login');
    return this.staffChallenge(await this.secondFactor.resendByEmail(challengeId, challenge));
  }

  /**
   * Second code for one precise action of the admin (money move, change of a staff account).
   * Without `confirm`: sends a code. With it: checks the code was issued for this very request,
   * takes the amount off the ceiling of the day, and warns the super administrators.
   */
  async confirmStaffAction(input: {
    userId: string;
    binding: string;
    label: string;
    amount?: number;
    currency?: ActionCurrency;
    confirm?: { id: string; code: string };
    force?: boolean;
  }): Promise<{ ok: true } | { ok: false; challenge: ChallengeView; error?: string }> {
    const user = await this.requireActiveUser(input.userId);
    if (!isStaffAuthRole(user.role) || !input.binding || !input.label) {
      throw new MovaHttpException(MovaErrorCode.AUTH_FORBIDDEN, HttpStatus.FORBIDDEN);
    }
    const currency: ActionCurrency = input.currency === 'USD' ? 'USD' : 'CDF';
    const amount = input.amount;
    if (amount !== undefined) {
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Montant invalide.');
      }
      try {
        this.secondFactor.assertWithinActionLimit(amount, currency);
      } catch (e) {
        void this.warnSuperAdmins(user, `REFUSÉ (plafond) : ${input.label}`, 'WARNING');
        throw e;
      }
    }
    // Moving the switch itself always takes a code: a stolen session cannot turn the protection
    // off, and nobody turns it on without being able to receive codes.
    const needsCode = input.force ? !isStaffSecondFactorOff() : await isStaffSecondFactorOn();
    if (!needsCode) {
      this.logger.warn('second factor switched off: admin action without code');
    } else if (!input.confirm) {
      const phone = validatePhoneRdc(normalizePhoneRdc(user.phone ?? '')) ? normalizePhoneRdc(user.phone!) : undefined;
      const email = (await this.resolveContactEmail(user.id, user.email)) || undefined;
      const challenge = await this.secondFactor.start(
        { userId: user.id, purpose: 'action', binding: input.binding, label: input.label, amount, currency },
        { phone, email },
      );
      return { ok: false, challenge };
    } else {
      const { id, code } = input.confirm;
      const challenge = await this.secondFactor.load(id, 'action');
      if (challenge.userId !== user.id || challenge.binding !== input.binding) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.FORBIDDEN,
          'Ce code a été envoyé pour une autre opération. Recommencez.',
        );
      }
      if (code === 'email') return { ok: false, challenge: await this.secondFactor.resendByEmail(id, challenge) };
      try {
        await this.secondFactor.assertCode(challenge, code);
      } catch (e) {
        // A typing mistake: the same code can still be entered (tries are counted).
        if (e instanceof MovaHttpException && e.code === MovaErrorCode.AUTH_INVALID_OTP) {
          return { ok: false, challenge: this.secondFactor.view(id, challenge), error: 'Code incorrect. Réessayez.' };
        }
        throw e;
      }
      await this.secondFactor.consume(id, user.id);
    }
    if (amount !== undefined) await this.secondFactor.reserveDaily(user.id, amount, currency);
    void this.warnSuperAdmins(user, input.label, amount !== undefined ? 'INFO' : 'WARNING');
    return { ok: true };
  }

  /** Bell in the admin + e-mail to every active super administrator. Never blocks the action. */
  private async warnSuperAdmins(actor: User, label: string, severity: 'INFO' | 'WARNING') {
    try {
      const name = [actor.firstName, actor.lastName].filter(Boolean).join(' ') || maskPhoneRdc(actor.phone) || actor.id;
      await postStaffAlert({ severity, title: 'Opération sensible dans l’admin', body: `${name} : ${label}`, href: '/audit' });
      const admins = await this.prisma.user.findMany({
        where: { role: UserRole.SUPER_ADMIN, status: UserStatus.ACTIVE },
      });
      for (const admin of admins) {
        const email = await this.resolveContactEmail(admin.id, admin.email);
        if (!email) continue;
        await this.emailOtp.sendNotice(
          email,
          'SENGA Admin : opération sensible',
          `${name} (${actor.role}) : ${label}.\n\nSi cette opération n'est pas normale, suspendez ce compte dans SENGA Admin et vérifiez l'historique « Audit ».`,
        );
      }
    } catch (e) {
      this.logger.warn(`super admin alert failed: ${(e as Error).message}`);
    }
  }

  private buildAuthResponse(user: User, options: { isNew: boolean; mfa?: boolean; afs?: string }) {
    const needsPinSetup = userNeedsPinSetup(user.phone, user.localPinHash);
    const managedCity =
      user.role === UserRole.CITY_ADMIN && user.managedCity?.trim()
        ? user.managedCity.trim()
        : undefined;
    const storedPerms = sanitizeAdminPermissions(
      (user as User & { adminPermissions?: string[] }).adminPermissions,
    );
    const permissions =
      isAdminPanelRole(user.role) && storedPerms.length > 0
        ? resolveAdminPermissions(user.role, storedPerms)
        : undefined;
    const token = this.jwt.sign(
      {
        sub: user.id,
        phone: user.phone ?? undefined,
        email: user.email ?? undefined,
        role: user.role,
        status: user.status,
        needsPinSetup,
        ...(options.mfa ? { mfa: true } : {}),
        ...(options.afs ? { afs: options.afs } : {}),
        ...(managedCity ? { managedCity } : {}),
        ...(permissions?.length ? { permissions } : {}),
      },
      { jwtid: crypto.randomUUID() },
    );
    return {
      success: true,
      accessToken: token,
      isNew: options.isNew,
      pinConfigured: Boolean(user.localPinHash),
      needsPinSetup,
      needsPhone: !user.phone,
      user: {
        id: user.id,
        phone: user.phone ?? '',
        phoneMasked: maskPhoneRdc(user.phone),
        email: user.email ?? '',
        emailMasked: maskEmail(user.email),
        googleLinked: Boolean(user.googleId),
        appleLinked: Boolean(user.appleId),
        hasPhone: Boolean(user.phone),
        canUnlinkGoogle: Boolean(user.googleId && (user.phone || user.appleId)),
        canUnlinkApple: Boolean(user.appleId && (user.phone || user.googleId)),
        canUnlinkPhone: Boolean(
          userHasSocialLogin(user) && user.phone && user.phone !== OWNER_SUPER_ADMIN_PHONE,
        ),
        publicId: formatMovaPublicId(user.id, user.role),
        role: user.role,
        status: user.status,
        firstName: user.firstName,
        lastName: user.lastName,
        ...(managedCity ? { managedCity } : {}),
        ...(permissions?.length
          ? { adminPermissions: storedPerms, effectivePermissions: permissions, permissionsCustomized: true }
          : {
              adminPermissions: [] as string[],
              effectivePermissions: isAdminPanelRole(user.role)
                ? resolveAdminPermissions(user.role, null)
                : [],
              permissionsCustomized: false,
            }),
      },
    };
  }

  /** Staff reach the link routes only after StaffFreshLoginGuard, hence the `mfa` mark kept. */
  private buildLinkResponse(user: User, message?: string) {
    return {
      ...this.buildAuthResponse(user, { isNew: false, mfa: isStaffAuthRole(user.role) }),
      message:
        message ??
        'Compte lié. Vous pouvez vous connecter avec le téléphone ou Google.',
    };
  }

  private async assertPinNotLocked(phone: string) {
    try {
      const key = `${PIN_FAIL_PREFIX}${phone}`;
      const raw = await this.redis.client.get(key);
      const fails = raw ? Number.parseInt(raw, 10) : 0;
      if (fails >= PIN_FAIL_MAX) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_PIN_LOCKED,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de tentatives PIN. Réessayez dans 15 minutes ou connectez-vous par SMS.',
        );
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      // Redis down: fall back to this instance's own count (never unlimited guesses).
      this.logger.warn(`assertPinNotLocked failed: ${(e as Error).message}`);
      if (localAttempts.count(`${PIN_FAIL_PREFIX}${phone}`) >= PIN_FAIL_MAX) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_PIN_LOCKED,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de tentatives PIN. Réessayez dans 15 minutes ou connectez-vous par SMS.',
        );
      }
    }
  }

  private async registerPinFailure(phone: string) {
    localAttempts.hit(`${PIN_FAIL_PREFIX}${phone}`, PIN_FAIL_TTL_SEC);
    try {
      const key = `${PIN_FAIL_PREFIX}${phone}`;
      const raw = await this.redis.client.get(key);
      const fails = (raw ? Number.parseInt(raw, 10) : 0) + 1;
      await this.redis.client.set(key, String(fails), 'EX', PIN_FAIL_TTL_SEC);
      if (fails >= PIN_FAIL_MAX) {
        this.logger.warn(`PIN locked for ${maskPhoneRdc(phone)} after ${fails} failures`);
      }
    } catch (e) {
      this.logger.warn(`registerPinFailure failed: ${(e as Error).message}`);
    }
  }

  private async clearPinFailures(phone: string) {
    localAttempts.clear(`${PIN_FAIL_PREFIX}${phone}`);
    try {
      await this.redis.client.del(`${PIN_FAIL_PREFIX}${phone}`);
    } catch (e) {
      // Redis down / IP allowlist / free-tier sleep: do not block successful login.
      this.logger.warn(`clearPinFailures failed: ${(e as Error).message}`);
    }
  }

  private async assertOtpNotLocked(phone: string) {
    try {
      const key = `${OTP_FAIL_PREFIX}${phone}`;
      const raw = await this.redis.client.get(key);
      const fails = raw ? Number.parseInt(raw, 10) : 0;
      if (fails >= OTP_FAIL_MAX) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de tentatives OTP. Réessayez dans 15 minutes.',
        );
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      // Redis down: fall back to this instance's own count (never unlimited guesses).
      this.logger.warn(`assertOtpNotLocked failed: ${(e as Error).message}`);
      if (localAttempts.count(`${OTP_FAIL_PREFIX}${phone}`) >= OTP_FAIL_MAX) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de tentatives OTP. Réessayez dans 15 minutes.',
        );
      }
    }
  }

  /**
   * SMS can arrive minutes late (SerdiPay / operator). People then ask again, and the late SMS
   * carried a code that the new request had already cancelled (« Code OTP invalide »). Keep the
   * last OTP_LIVE_CODES codes valid until they expire (10 min) or one of them is used; older
   * ones are cancelled. Guessing stays bounded by OTP_FAIL_MAX failures per number.
   */
  /** SMS code delivery monitoring (admin « Codes SMS »). */
  async otpDeliveryStats(days = 7) {
    const span = Math.min(Math.max(Math.floor(days) || 7, 1), 31);
    const to = new Date();
    const from = new Date(to.getTime() - span * 24 * 3600 * 1000);
    const first = await this.prisma.otpCode.findFirst({
      where: { verifiedAt: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    const rows = first
      ? await this.prisma.otpCode.findMany({
          where: { createdAt: { gte: from > first.createdAt ? from : first.createdAt, lte: to } },
          select: { phone: true, createdAt: true, verifiedAt: true },
          take: 50_000,
        })
      : [];
    return computeOtpDeliveryStats(rows, from, to, first?.createdAt ?? null);
  }

  private async retireOlderOtpCodes(destination: string) {
    const live = await this.prisma.otpCode.findMany({
      where: { phone: destination, used: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    const keep = live.slice(0, OTP_LIVE_CODES - 1).map((c) => c.id);
    await this.prisma.otpCode.updateMany({
      where: { phone: destination, used: false, ...(keep.length ? { id: { notIn: keep } } : {}) },
      data: { used: true },
    });
  }

  private async consumeOtpSendQuota(phone: string) {
    try {
      const key = `${OTP_SEND_PREFIX}${phone}`;
      const raw = await this.redis.client.get(key);
      const sent = raw ? Number.parseInt(raw, 10) : 0;
      if (sent >= OTP_SEND_MAX) {
        this.logger.warn(`OTP send quota reached for ${maskPhoneRdc(phone)}`);
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de codes demandés pour ce numéro. Réessayez dans 15 minutes.',
        );
      }
      // Window starts at the first send and is not extended by later ones.
      if (sent === 0) {
        await this.redis.client.set(key, '1', 'EX', OTP_SEND_TTL_SEC);
      } else {
        await this.redis.client.set(key, String(sent + 1), 'KEEPTTL');
      }
    } catch (e) {
      if (e instanceof MovaHttpException) throw e;
      // Redis down: fall back to this instance's own count (SMS cost protection).
      this.logger.warn(`consumeOtpSendQuota failed: ${(e as Error).message}`);
      if (localAttempts.hit(`${OTP_SEND_PREFIX}${phone}`, OTP_SEND_TTL_SEC) > OTP_SEND_MAX) {
        throw new MovaHttpException(
          MovaErrorCode.AUTH_FORBIDDEN,
          HttpStatus.TOO_MANY_REQUESTS,
          'Trop de codes demandés pour ce numéro. Réessayez dans 15 minutes.',
        );
      }
    }
  }

  private async registerOtpFailure(phone: string) {
    localAttempts.hit(`${OTP_FAIL_PREFIX}${phone}`, OTP_FAIL_TTL_SEC);
    try {
      const key = `${OTP_FAIL_PREFIX}${phone}`;
      const raw = await this.redis.client.get(key);
      const fails = (raw ? Number.parseInt(raw, 10) : 0) + 1;
      await this.redis.client.set(key, String(fails), 'EX', OTP_FAIL_TTL_SEC);
      if (fails >= OTP_FAIL_MAX) {
        this.logger.warn(`OTP locked for ${maskPhoneRdc(phone)} after ${fails} failures`);
      }
    } catch (e) {
      this.logger.warn(`registerOtpFailure failed: ${(e as Error).message}`);
    }
  }

  private async clearOtpFailures(phone: string) {
    localAttempts.clear(`${OTP_FAIL_PREFIX}${phone}`);
    try {
      await this.redis.client.del(`${OTP_FAIL_PREFIX}${phone}`);
    } catch (e) {
      this.logger.warn(`clearOtpFailures failed: ${(e as Error).message}`);
    }
  }

  /**
   * Looks up User.phone / User.email (not a KYC row) and sends SMS and/or e-mail.
   * SMS only for a valid +243. If both exist, both are sent. Never logs the body.
   */
  async notifyUser(
    userId: string,
    payload: {
      smsText: string;
      emailSubject: string;
      emailText: string;
      emailHtml?: string;
      purpose?: string;
    },
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    const phone = normalizePhoneRdc(user.phone?.trim() ?? '');
    const email = await this.resolveContactEmail(userId, user.email);
    const hasPhone = validatePhoneRdc(phone);
    const hasEmail = Boolean(email);
    let smsSent = false;
    let emailSent = false;
    let smsError: string | undefined;
    let emailError: string | undefined;
    if (hasPhone && payload.smsText) {
      try {
        const sms = await this.sms.sendSms(phone, payload.smsText, payload.purpose ?? 'notify');
        smsSent = sms.success === true;
        if (!smsSent) smsError = sms.message;
      } catch (e) {
        smsError = (e as Error).message;
      }
    }
    if (hasEmail && payload.emailText) {
      try {
        const mailed = await this.emailOtp.sendNotice(
          email,
          payload.emailSubject,
          payload.emailText,
          payload.emailHtml,
        );
        emailSent = mailed.success === true;
        if (!emailSent) emailError = mailed.message;
      } catch (e) {
        emailError = (e as Error).message;
      }
    }
    return {
      smsSent,
      emailSent,
      hasPhone,
      hasEmail,
      smsError,
      emailError,
      emailMasked: email ? maskEmail(email) : undefined,
    };
  }

  /**
   * Issues a 6-digit login PIN (or reuses `opts.pin`) and optionally notifies SMS/e-mail.
   * Never logs the PIN.
   */
  async issueLoginPin(userId: string, opts?: { pin?: string; notify?: boolean }) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new MovaHttpException(MovaErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (isStaffAuthRole(user.role)) {
      // The PIN is returned to the caller: never let a KYC agent obtain an administrator's PIN.
      throw new MovaHttpException(
        MovaErrorCode.AUTH_FORBIDDEN,
        HttpStatus.FORBIDDEN,
        'Le PIN d’un compte d’administration ne peut pas être créé depuis ce dossier.',
      );
    }
    const requested = opts?.pin?.trim() ?? '';
    const pin = /^\d{6}$/.test(requested) ? requested : generateSecureLocalPin();
    await this.prisma.user.update({
      where: { id: userId },
      data: { localPinHash: hashLocalPin(pin), localPinSetAt: new Date() },
    });
    const phone = normalizePhoneRdc(user.phone?.trim() ?? '');
    const email = await this.resolveContactEmail(userId, user.email);
    const hasPhone = validatePhoneRdc(phone);
    const hasEmail = Boolean(email);
    const shouldNotify = opts?.notify !== false;
    let smsSent = false;
    let emailSent = false;
    let smsError: string | undefined;
    let emailError: string | undefined;
    if (shouldNotify && hasPhone) {
      // SerdiPay rejects long / punctuated copy (« An error occor… »). Same short
      // OTP-style line as phone login — email still carries the fuller notice.
      const text = `Votre code SENGA ${pin}`;
      try {
        const sms = await this.sms.sendSms(phone, text, 'login_pin');
        smsSent = sms.success === true;
        if (!smsSent) {
          smsError = mapSmsDeliveryFailureToUserMessage(sms.message);
        }
      } catch (e) {
        smsError = mapSmsDeliveryFailureToUserMessage((e as Error).message);
      }
    }
    if (shouldNotify && hasEmail) {
      try {
        const mailed = await this.emailOtp.sendLoginPin(email, pin, {
          portal: this.accessMailPortal(user.role),
        });
        emailSent = mailed.success === true;
        if (!emailSent) emailError = mailed.message;
      } catch (e) {
        emailError = (e as Error).message;
      }
    }
    return {
      success: true,
      loginPin: pin,
      smsSent,
      emailSent,
      hasPhone,
      hasEmail,
      smsError,
      emailError,
      emailMasked: email ? maskEmail(email) : undefined,
    };
  }
}
