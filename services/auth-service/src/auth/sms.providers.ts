import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  africasTalkingSendSms,
  afrisoftSmsHubSendSms,
  isAfricasTalkingConfigured,
  isAfrisoftSmsHubClientConfigured,
  isMockOtpAllowed,
  isProductionRuntime,
  resolveInternalApiKey,
  serviceUrl,
  isSerdiPaySmsConfigured,
  isTestOtpAllowedForPhone,
  isTwilioSmsConfigured,
  maskPhoneRdc,
  resolveSmsBackend,
  serdiPaySendSms,
  mapSmsDeliveryFailureToUserMessage,
  SMS_UNAVAILABLE_USER_MESSAGE,
  currentRequestLanguage,
  normalizeAppLanguage,
  translateServerText,
  type AppLanguage,
} from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';

/**
 * SMS cost money: SENGA sends them only for access codes (sign-up / login codes, activation
 * PIN of drivers and partners, confirmation code of a money move in the admin, recharge code
 * of a prepaid electricity order the client paid for). Every other notification goes through the app (push + in-app).
 * SMS_NOTIFICATIONS_ENABLED=true sends every purpose again.
 */
export const ACCESS_CODE_SMS_PURPOSES = new Set(['login', 'login_pin', 'driver_activation', 'electricity_code', 'admin_action']);
export const NOTIFICATION_SMS_DISABLED_MESSAGE =
  "Les notifications ne sont pas envoyées par SMS (interrupteur « SMS de notification » coupé dans l'admin).";

export function isSmsPurposeAllowed(purpose: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SMS_NOTIFICATIONS_ENABLED === 'true') return true;
  return ACCESS_CODE_SMS_PURPOSES.has(String(purpose ?? '').trim());
}

const NOTIFICATION_SMS_SWITCH_TTL_MS = 60_000;
let notificationSmsSwitch: { on: boolean; at: number } | null = null;

/**
 * Super admin switch « SMS de notification » (admin › Alertes SOS › SMS payants), read from the
 * client-apps config (sosSms.notificationSms) and kept one minute. Off when unreachable.
 */
export async function isNotificationSmsSwitchOn(now = Date.now()): Promise<boolean> {
  if (notificationSmsSwitch && now - notificationSmsSwitch.at < NOTIFICATION_SMS_SWITCH_TTL_MS) {
    return notificationSmsSwitch.on;
  }
  let on = false;
  try {
    const res = await fetch(serviceUrl('ride', '/internal/client-apps-config'), {
      headers: { 'x-internal-api-key': resolveInternalApiKey() },
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { sosSms?: { notificationSms?: unknown } };
      on = data?.sosSms?.notificationSms === true;
    }
  } catch {
    on = notificationSmsSwitch?.on ?? false;
  }
  notificationSmsSwitch = { on, at: now };
  return on;
}

/** Tests only. */
export function resetNotificationSmsSwitchCache() {
  notificationSmsSwitch = null;
}

export interface SmsSendResult {
  success: boolean;
  message?: string;
}

export interface SmsProvider {
  readonly name: string;
  sendOtp(phone: string, code: string, androidAppHash?: string): Promise<SmsSendResult>;
  isConfigured(): boolean;
}

/** Android SMS Retriever hash (11 chars). Reject anything else. */
export function sanitizeAndroidSmsHash(raw?: string | null): string | undefined {
  const h = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9+/=]{8,15}$/.test(h)) return undefined;
  return h;
}

/**
 * Short French OTP body that delivers on CD.
 * Keep the word `code` for iOS Messages QuickType. No punctuation — SerdiPay
 * rejects `.` `:` etc. No Retriever `\n`+hash / `<#>` / `@domain #code`.
 * `androidAppHash` is accepted by the API but ignored in the SMS body.
 */
export function otpSmsText(brand: string, code: string, _androidAppHash?: string): string {
  // Language chosen in the app that asked for the code (x-app-language). No punctuation (SerdiPay).
  switch (currentRequestLanguage()) {
    case 'en':
      return `Your ${brand} code ${code}`;
    case 'sw':
      return `Nambari yako ya ${brand} ni ${code}`;
    case 'ln':
      return `Code na yo ya ${brand} ezali ${code}`;
    default:
      return `Votre code ${brand} ${code}`;
  }
}

@Injectable()
export class MockSmsProvider implements SmsProvider {
  readonly name = 'MOCK';
  private readonly logger = new Logger(MockSmsProvider.name);

  isConfigured(): boolean {
    return true;
  }

  async sendOtp(phone: string, code: string, _androidAppHash?: string): Promise<SmsSendResult> {
    if (isProductionRuntime() || !isMockOtpAllowed()) {
      this.logger.error('[MOCK SMS] refused outside non-prod MOCK_OTP mode');
      return {
        success: false,
        message: SMS_UNAVAILABLE_USER_MESSAGE,
      };
    }
    // Dev-only: code is intentional for local login; never enabled in production.
    this.logger.log(`[MOCK SMS] OTP ${code} → ${phone}`);
    return { success: true, message: 'Code OTP simulé (mode développement)' };
  }
}

@Injectable()
export class AfriSoftSmsHubProvider implements SmsProvider {
  readonly name = 'AFRISOFT_SMS_HUB';
  private readonly logger = new Logger(AfriSoftSmsHubProvider.name);

  constructor(private config: ConfigService) {}

  private get = (key: string) => this.config.get<string>(key);

  isConfigured(): boolean {
    return isAfrisoftSmsHubClientConfigured(this.get);
  }

  async sendOtp(phone: string, code: string, androidAppHash?: string): Promise<SmsSendResult> {
    const brand = this.config.get<string>('APP_BRAND_NAME')?.trim() || 'SENGA';
    const result = await afrisoftSmsHubSendSms(this.get, {
      phone,
      text: otpSmsText(brand, code, androidAppHash),
      purpose: 'login',
    });
    if (!result.success) this.logger.warn(`SMS hub: ${result.message}`);
    return { success: result.success, message: result.message };
  }
}

@Injectable()
export class SerdiPaySmsProvider implements SmsProvider {
  readonly name = 'SERDIPAY';
  private readonly logger = new Logger(SerdiPaySmsProvider.name);

  constructor(private config: ConfigService) {}

  private get = (key: string) => this.config.get<string>(key);

  isConfigured(): boolean {
    return isSerdiPaySmsConfigured(this.get);
  }

  async sendOtp(phone: string, code: string, androidAppHash?: string): Promise<SmsSendResult> {
    const result = await serdiPaySendSms(this.get, {
      to: phone,
      message: otpSmsText('MOVA', code, androidAppHash),
    });
    if (!result.success) this.logger.warn(`SerdiPay SMS: ${result.message}`);
    return result;
  }
}

@Injectable()
export class AfricasTalkingSmsProvider implements SmsProvider {
  readonly name = 'AFRICASTALKING';
  private readonly logger = new Logger(AfricasTalkingSmsProvider.name);

  constructor(private config: ConfigService) {}

  private get = (key: string) => this.config.get<string>(key);

  isConfigured(): boolean {
    return isAfricasTalkingConfigured(this.get);
  }

  async sendOtp(phone: string, code: string, androidAppHash?: string): Promise<SmsSendResult> {
    const result = await africasTalkingSendSms(this.get, {
      to: phone,
      message: otpSmsText('MOVA', code, androidAppHash),
    });
    if (!result.success) this.logger.warn(`Africa's Talking SMS: ${result.message}`);
    return result;
  }
}

@Injectable()
export class TwilioSmsProvider implements SmsProvider {
  readonly name = 'TWILIO';
  private readonly logger = new Logger(TwilioSmsProvider.name);

  constructor(private config: ConfigService) {}

  isConfigured(): boolean {
    return isTwilioSmsConfigured((key) => this.config.get<string>(key));
  }

  async sendOtp(phone: string, code: string, androidAppHash?: string): Promise<SmsSendResult> {
    if (!this.isConfigured()) {
      return {
        success: false,
        message: SMS_UNAVAILABLE_USER_MESSAGE,
      };
    }

    const sid = this.config.get<string>('TWILIO_ACCOUNT_SID')!;
    const token = this.config.get<string>('TWILIO_AUTH_TOKEN')!;
    const verifySid = this.config.get<string>('TWILIO_VERIFY_SERVICE_SID');
    const from = this.config.get<string>('TWILIO_PHONE_NUMBER');

    try {
      if (verifySid) {
        const res = await fetch(`https://verify.twilio.com/v2/Services/${verifySid}/Verifications`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ To: phone, Channel: 'sms' }),
        });
        if (!res.ok) {
          const body = await res.text();
          this.logger.warn(`Twilio Verify failed: ${res.status} ${body}`);
          return { success: false, message: 'Échec envoi SMS via Twilio Verify.' };
        }
        return { success: true, message: 'Code OTP envoyé par SMS' };
      }

      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          To: phone,
          From: from!,
          Body: otpSmsText('MOVA', code, androidAppHash),
        }),
      });
      if (!res.ok) {
        const body = await res.text();
        this.logger.warn(`Twilio SMS failed: ${res.status} ${body}`);
        return { success: false, message: 'Échec envoi SMS Twilio.' };
      }
      return { success: true, message: 'Code OTP envoyé par SMS' };
    } catch (e) {
      this.logger.error('Twilio SMS unreachable', e);
      return { success: false, message: 'Service SMS temporairement indisponible.' };
    }
  }
}

@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(
    private config: ConfigService,
    private mock: MockSmsProvider,
    private hub: AfriSoftSmsHubProvider,
    private serdiPay: SerdiPaySmsProvider,
    private africasTalking: AfricasTalkingSmsProvider,
    private twilio: TwilioSmsProvider,
    @Optional() private prisma?: PrismaService,
  ) {}

  /** Recipient's app language: their profile, else the language of the current request. */
  private async recipientLanguage(phone: string): Promise<AppLanguage> {
    try {
      const user = await this.prisma?.user.findFirst({ where: { phone }, select: { language: true } });
      if (user) return normalizeAppLanguage(user.language);
    } catch {
      /* French by default */
    }
    return currentRequestLanguage();
  }

  private get = (key: string) => this.config.get<string>(key);

  private resolveProvider(): SmsProvider | null {
    if (isAfrisoftSmsHubClientConfigured(this.get)) return this.hub;
    const backend = resolveSmsBackend(this.get, isMockOtpAllowed());
    if (backend === 'mock') return this.mock;
    if (backend === 'serdipay') return this.serdiPay;
    if (backend === 'africastalking') return this.africasTalking;
    if (backend === 'twilio') return this.twilio;
    return null;
  }

  async sendOtp(phone: string, code: string, androidAppHash?: string): Promise<SmsSendResult> {
    if (isTestOtpAllowedForPhone(phone)) {
      this.logger.warn(`Skip live SMS for seed/test phone ${maskPhoneRdc(phone)}`);
      return { success: true, message: 'Code OTP envoyé (mode test)' };
    }
    const provider = this.resolveProvider();
    if (!provider) {
      this.logger.error(
        `SMS OTP rejected locally (no provider) for ${maskPhoneRdc(phone)} — set AFRISOFT_HUB_API_KEY on mova-auth`,
      );
      return {
        success: false,
        message: SMS_UNAVAILABLE_USER_MESSAGE,
      };
    }
    this.logger.log(`SMS OTP attempting via ${provider.name} to ${maskPhoneRdc(phone)}`);
    // How long the hand-off takes: a slow SMS with a fast hand-off is delayed after us
    // (SerdiPay queue / operator), not by SENGA.
    const startedAt = Date.now();
    try {
      const result = await provider.sendOtp(phone, code, sanitizeAndroidSmsHash(androidAppHash));
      const ms = Date.now() - startedAt;
      if (!result.success) {
        this.logger.error(`SMS OTP failed (${provider.name}) after ${ms} ms: ${result.message}`);
        return { success: false, message: mapSmsDeliveryFailureToUserMessage(result.message) };
      }
      this.logger.log(
        `SMS OTP handed off via ${provider.name} to ${maskPhoneRdc(phone)} in ${ms} ms${result.message ? ` (${result.message})` : ''}`,
      );
      return result;
    } catch (e) {
      this.logger.error(
        `SMS OTP threw (${provider.name}) after ${Date.now() - startedAt} ms: ${(e as Error).message}`,
      );
      return { success: false, message: mapSmsDeliveryFailureToUserMessage((e as Error).message) };
    }
  }

  /** Transactional SMS (activation PIN, alerts) — same AfriSoft hub as OTP. */
  async sendSms(phone: string, text: string, purpose = 'notify'): Promise<SmsSendResult> {
    if (!isSmsPurposeAllowed(purpose) && !(await isNotificationSmsSwitchOn())) {
      this.logger.log(`SMS (${purpose}) not sent to ${maskPhoneRdc(phone)}: SMS are kept for access codes`);
      return { success: false, message: NOTIFICATION_SMS_DISABLED_MESSAGE };
    }
    text = translateServerText(text, await this.recipientLanguage(phone));
    if (isTestOtpAllowedForPhone(phone)) {
      this.logger.warn(`Skip live SMS for seed/test phone ${maskPhoneRdc(phone)}`);
      return { success: true, message: 'SMS simulé (mode test)' };
    }
    if (isAfrisoftSmsHubClientConfigured(this.get)) {
      const startedAt = Date.now();
      try {
        const result = await afrisoftSmsHubSendSms(this.get, { phone, text, purpose });
        const ms = Date.now() - startedAt;
        if (!result.success) this.logger.error(`SMS hub failed after ${ms} ms: ${result.message}`);
        else this.logger.log(`SMS (${purpose}) handed off to ${maskPhoneRdc(phone)} in ${ms} ms`);
        return { success: result.success, message: result.message };
      } catch (e) {
        this.logger.error(`SMS hub threw: ${(e as Error).message}`);
        return { success: false, message: SMS_UNAVAILABLE_USER_MESSAGE };
      }
    }
    this.logger.error('SMS failed: AfriSoft SMS hub not configured');
    return { success: false, message: SMS_UNAVAILABLE_USER_MESSAGE };
  }

  isProductionReady(): boolean {
    if (isMockOtpAllowed()) return false;
    const provider = this.resolveProvider();
    if (!provider || provider.name === 'MOCK') return false;
    return provider.isConfigured();
  }
}
