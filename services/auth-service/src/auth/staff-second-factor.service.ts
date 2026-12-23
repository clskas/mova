import { HttpStatus, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import {
  MovaErrorCode,
  MovaHttpException,
  RedisService,
  TEST_OTP_CODE,
  isMockOtpAllowed,
  kinshasaClock,
  resolveInternalApiKey,
  serviceUrl,
  maskEmail,
  maskPhoneRdc,
} from '@mova/shared';
import type { EmailOtpMailer } from './email-otp.mailer';
import type { SmsService } from './sms.providers';
import { hashOtpCode } from './otp-code.util';

export type SecondFactorChannel = 'sms' | 'email' | 'pin';
export type ActionCurrency = 'CDF' | 'USD';

export type SecondFactorChallenge = {
  userId: string;
  purpose: 'login' | 'action';
  channel: SecondFactorChannel;
  codeHash?: string;
  /** Masked address, safe to show. */
  masked?: string;
  /** Address used when the person asks for the code by e-mail instead of SMS. */
  fallbackEmail?: string;
  /** Fingerprint of the exact request the code was issued for (route + amount + number…). */
  binding?: string;
  label?: string;
  amount?: number;
  currency?: ActionCurrency;
};

export type ChallengeView = {
  challengeId: string;
  otpChannel: SecondFactorChannel;
  destinationMasked: string;
  canEmail: boolean;
  label?: string;
  mockCode?: string;
};

const PREFIX = 'auth:staff2fa:';
const CHALLENGE_TTL_SEC = 10 * 60;
const WINDOW_SEC = 15 * 60;
/** Wrong codes per person (all challenges together) before a 15-minute lock. */
const MAX_TRIES = 6;
const MAX_SENDS = 20;
/** A stolen session must not be able to change the login means of a staff account. */
export const STAFF_FRESH_LOGIN_SEC = 15 * 60;

/**
 * Emergency switch, set by hand on the auth service only (Render), when neither SMS nor e-mail
 * can be delivered: ADMIN_SECOND_FACTOR=off. Any other value keeps the protection on.
 */
export function isStaffSecondFactorOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.ADMIN_SECOND_FACTOR ?? '').trim().toLowerCase() === 'off';
}

const SWITCH_TTL_MS = 15_000;
let switchCache: { on: boolean; at: number } | null = null;

/**
 * Switch of the super admin (Admin › Sécurité), stored with the client-apps config. When it
 * cannot be read: last known position, else the code is asked.
 */
export async function isStaffSecondFactorOn(now = Date.now()): Promise<boolean> {
  if (isStaffSecondFactorOff()) return false;
  if (switchCache && now - switchCache.at < SWITCH_TTL_MS) return switchCache.on;
  try {
    const res = await fetch(serviceUrl('ride', '/internal/client-apps-config'), {
      headers: { 'x-internal-api-key': resolveInternalApiKey() },
      signal: AbortSignal.timeout(3_000),
    });
    const on = res.ok ? ((await res.json()) as { adminSecurity?: { secondFactor?: unknown } })?.adminSecurity?.secondFactor : undefined;
    if (typeof on === 'boolean') {
      switchCache = { on, at: now };
      return on;
    }
  } catch {
    // Same as an unreadable answer.
  }
  return switchCache?.on ?? true;
}

/** Tests only. */
export function resetStaffSecondFactorSwitch() {
  switchCache = null;
}

function limit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function moneyLimits(currency: ActionCurrency): { perAction: number; perDay: number } {
  return currency === 'USD'
    ? { perAction: limit('ADMIN_MONEY_MAX_USD', 5_000), perDay: limit('ADMIN_MONEY_DAY_USD', 5_000) }
    : { perAction: limit('ADMIN_MONEY_MAX_CDF', 5_000_000), perDay: limit('ADMIN_MONEY_DAY_CDF', 10_000_000) };
}

export function formatAmount(amount: number, currency: ActionCurrency): string {
  return `${amount} ${currency === 'USD' ? 'USD' : 'FC'}`;
}

function expired(): MovaHttpException {
  return new MovaHttpException(
    MovaErrorCode.AUTH_EXPIRED_OTP,
    HttpStatus.BAD_REQUEST,
    'Ce code a expiré. Recommencez pour en recevoir un nouveau.',
  );
}

/** Second code for staff: at sign-in, and again for each money move. Redis down = refused. */
export class StaffSecondFactor {
  private readonly logger = new Logger(StaffSecondFactor.name);

  constructor(
    private readonly redis: RedisService,
    private readonly sms: SmsService,
    private readonly mailer: EmailOtpMailer,
  ) {}

  private async store<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      this.logger.error(`second factor store failed: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Vérification momentanément indisponible. Réessayez dans quelques minutes.',
      );
    }
  }

  private async bump(key: string, ttlSec: number, by = 1): Promise<number> {
    return this.store(async () => {
      // Atomic with its expiry: a counter can never stay without an end date.
      const res = await this.redis.client.multi().incrby(key, by).expire(key, ttlSec).exec();
      const [err, value] = res?.[0] ?? [new Error('no reply'), null];
      if (err) throw err;
      return Number(value);
    });
  }

  private newCode(): string {
    return isMockOtpAllowed() ? TEST_OTP_CODE : crypto.randomInt(100000, 1000000).toString();
  }

  private async countSend(userId: string) {
    if ((await this.bump(`${PREFIX}send:${userId}`, WINDOW_SEC)) > MAX_SENDS) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.TOO_MANY_REQUESTS,
        'Trop de codes demandés. Réessayez dans 15 minutes.',
      );
    }
  }

  private async deliver(channel: 'sms' | 'email', to: string, code: string, label?: string): Promise<boolean> {
    if (isMockOtpAllowed()) return true;
    try {
      if (channel === 'sms') {
        // Short and without punctuation: the SMS provider rejects longer copy.
        const res = label
          ? await this.sms.sendSms(to, `Code SENGA ${code} pour ${label}`, 'admin_action')
          : await this.sms.sendOtp(to, code);
        if (!res.success) this.logger.warn(`staff code SMS failed: ${res.message}`);
        return res.success === true;
      }
      const res = label
        ? await this.mailer.sendNotice(
            to,
            'Votre confirmation SENGA Admin',
            `Opération demandée : ${label}.\n\nPour la confirmer, saisissez ${code} dans SENGA Admin (valable 10 minutes).\n\nSi vous n'avez rien demandé, ne donnez ce code à personne et changez votre PIN.`,
          )
        : await this.mailer.sendOtp(to, code);
      if (!res.success) this.logger.warn(`staff code e-mail failed: ${res.message}`);
      return res.success === true;
    } catch (e) {
      this.logger.warn(`staff code ${channel} failed: ${(e as Error).message}`);
      return false;
    }
  }

  view(id: string, c: SecondFactorChallenge): ChallengeView {
    return {
      challengeId: id,
      otpChannel: c.channel,
      destinationMasked: c.masked ?? '',
      canEmail: c.channel === 'sms' && Boolean(c.fallbackEmail),
      ...(c.label ? { label: c.label } : {}),
      ...(c.channel !== 'pin' && isMockOtpAllowed() ? { mockCode: TEST_OTP_CODE } : {}),
    };
  }

  private async save(id: string, challenge: SecondFactorChallenge) {
    await this.store(() =>
      this.redis.client.set(`${PREFIX}ch:${id}`, JSON.stringify(challenge), 'EX', CHALLENGE_TTL_SEC),
    );
  }

  /** Tries each way in order; the first one that works is used. */
  async start(
    base: Omit<SecondFactorChallenge, 'channel' | 'codeHash' | 'fallbackEmail' | 'masked'>,
    ways: { phone?: string; email?: string; pin?: boolean },
  ): Promise<ChallengeView> {
    await this.assertNotLocked(base.userId);
    await this.countSend(base.userId);
    const id = crypto.randomUUID();
    const code = this.newCode();
    for (const channel of ['sms', 'email'] as const) {
      const to = channel === 'sms' ? ways.phone : ways.email;
      if (!to || !(await this.deliver(channel, to, code, base.label))) continue;
      const challenge: SecondFactorChallenge = {
        ...base,
        channel,
        codeHash: hashOtpCode(code),
        masked: channel === 'sms' ? maskPhoneRdc(to) : maskEmail(to),
        ...(channel === 'sms' && ways.email ? { fallbackEmail: ways.email } : {}),
      };
      await this.save(id, challenge);
      return this.view(id, challenge);
    }
    if (ways.pin) {
      const challenge: SecondFactorChallenge = { ...base, channel: 'pin' };
      await this.save(id, challenge);
      return this.view(id, challenge);
    }
    throw new MovaHttpException(
      MovaErrorCode.VALIDATION_ERROR,
      HttpStatus.SERVICE_UNAVAILABLE,
      'Impossible d’envoyer le code de vérification. Réessayez dans quelques minutes.',
    );
  }

  async load(id: string, purpose: SecondFactorChallenge['purpose']): Promise<SecondFactorChallenge> {
    if (!/^[0-9a-f-]{36}$/i.test(String(id ?? ''))) throw expired();
    const raw = await this.store(() => this.redis.client.get(`${PREFIX}ch:${id}`));
    if (!raw) throw expired();
    const challenge = JSON.parse(raw) as SecondFactorChallenge;
    if (challenge.purpose !== purpose) throw expired();
    return challenge;
  }

  /** « Je n'ai pas reçu le SMS » : a new code by e-mail replaces the first one. */
  async resendByEmail(id: string, challenge: SecondFactorChallenge): Promise<ChallengeView> {
    if (challenge.channel !== 'sms' || !challenge.fallbackEmail) throw expired();
    await this.countSend(challenge.userId);
    const code = this.newCode();
    const { fallbackEmail, ...rest } = challenge;
    if (!(await this.deliver('email', fallbackEmail, code, challenge.label))) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'L’e-mail n’a pas pu partir. Réessayez dans quelques minutes.',
      );
    }
    const next: SecondFactorChallenge = { ...rest, channel: 'email', codeHash: hashOtpCode(code), masked: maskEmail(fallbackEmail) };
    await this.save(id, next);
    return this.view(id, next);
  }

  private async assertNotLocked(userId: string) {
    const tries = Number((await this.store(() => this.redis.client.get(`${PREFIX}try:${userId}`))) ?? 0);
    if (tries >= MAX_TRIES) this.throwLocked();
  }

  private throwLocked(): never {
    throw new MovaHttpException(
      MovaErrorCode.AUTH_PIN_LOCKED,
      HttpStatus.TOO_MANY_REQUESTS,
      'Trop de codes incorrects. Réessayez dans 15 minutes.',
    );
  }

  /** Every try is counted before the comparison, so parallel guesses gain nothing. */
  async assertCode(challenge: SecondFactorChallenge, code: string): Promise<void> {
    if ((await this.bump(`${PREFIX}try:${challenge.userId}`, WINDOW_SEC)) > MAX_TRIES) this.throwLocked();
    const given = Buffer.from(hashOtpCode(code));
    const wanted = Buffer.from(challenge.codeHash ?? '');
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
      throw new MovaHttpException(
        MovaErrorCode.AUTH_INVALID_OTP,
        HttpStatus.UNAUTHORIZED,
        'Code incorrect. Vérifiez les 6 chiffres reçus.',
      );
    }
  }

  /** One use only: of two simultaneous requests with the right code, one goes through. */
  async consume(id: string, userId: string): Promise<void> {
    const removed = await this.store(() => this.redis.client.del(`${PREFIX}ch:${id}`));
    if (removed !== 1) throw expired();
    await this.store(() => this.redis.client.del(`${PREFIX}try:${userId}`));
  }

  assertWithinActionLimit(amount: number, currency: ActionCurrency) {
    const { perAction } = moneyLimits(currency);
    if (amount > perAction) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.FORBIDDEN,
        `Montant refusé : le plafond est de ${formatAmount(perAction, currency)} par opération.`,
      );
    }
  }

  /** Adds the amount to the person's total of the day (Kinshasa), or refuses it. */
  async reserveDaily(userId: string, amount: number, currency: ActionCurrency): Promise<void> {
    const key = `${PREFIX}day:${userId}:${currency}:${kinshasaClock().day}`;
    // Whole units, rounded up: cents never escape the ceiling.
    const units = Math.ceil(amount);
    const { perDay } = moneyLimits(currency);
    if ((await this.bump(key, 26 * 3600, units)) > perDay) {
      await this.bump(key, 26 * 3600, -units);
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.FORBIDDEN,
        `Montant refusé : votre plafond est de ${formatAmount(perDay, currency)} par jour.`,
      );
    }
  }
}
