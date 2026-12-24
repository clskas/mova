import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { normalizeAppLanguage, translateServerText } from '@mova/shared';
import { PushTokensService } from './push-tokens.service';
import { GoogleAuth, JWT } from 'google-auth-library';

export interface FcmPushMessage {
  title: string;
  body: string;
  data?: Record<string, string>;
}

/**
 * `call` / `callStop`: voice call, for apps that ring by themselves.
 * `callAlert`: voice call for older apps (one notification with the SENGA ringtone).
 */
export type FcmPushProfile = 'job' | 'chat' | 'jobStop' | 'call' | 'callStop' | 'callAlert';

/** A call push must not ring once the caller gave up (the caller stops after 35 s). */
export const CALL_PUSH_TTL_SECONDS = 40;

/** Canal + son SENGA (doit matcher JobRing / DriverJobAlertService — v7). */
export const SENGA_DRIVER_JOB_CHANNEL = 'mova_driver_jobs_v7';
/** Android raw `senga_job`. */
export const SENGA_DRIVER_JOB_SOUND_ANDROID = 'senga_job';
/** Son custom SENGA (bundle iOS `senga_job.caf`). */
export const SENGA_DRIVER_JOB_SOUND_IOS = 'senga_job.caf';
export const SENGA_DRIVER_JOB_SOUND_IOS_CUSTOM = 'senga_job.caf';

export type FcmPushPlatform = 'android' | 'ios' | 'all';

/** Canal chat (ChatAlertService sur passager + chauffeur). Son système. */
export const SENGA_CHAT_CHANNEL = 'mova_chat';

type ServiceAccount = {
  type?: string;
  project_id?: string;
  private_key?: string;
  client_email?: string;
  [key: string]: unknown;
};

/**
 * Voice call. Android: data only, so SENGA rings by itself even in the background.
 * iOS: visible alert with the SENGA ringtone; the « stop » alert replaces it (same collapse id).
 */
export function buildCallMessage(
  token: string,
  message: FcmPushMessage,
  data: Record<string, string>,
  action: 'start' | 'stop',
  platform: FcmPushPlatform,
  nowMs = Date.now(),
) {
  const start = action === 'start';
  return {
    token,
    data: { ...data, title: message.title, body: message.body },
    ...(platform === 'ios'
      ? {
          apns: {
            headers: {
              'apns-priority': '10',
              'apns-push-type': 'alert',
              'apns-collapse-id': `call-${data.threadId}`.slice(0, 64),
              ...(start ? { 'apns-expiration': String(Math.floor(nowMs / 1000) + CALL_PUSH_TTL_SECONDS) } : {}),
            },
            payload: {
              aps: {
                alert: { title: message.title, body: message.body },
                ...(start ? { sound: SENGA_DRIVER_JOB_SOUND_IOS } : {}),
                'content-available': 1,
              },
            },
          },
        }
      : {
          android: {
            priority: 'high' as const,
            ttl: `${CALL_PUSH_TTL_SECONDS}s`,
          },
        }),
  };
}

@Injectable()
export class FcmPushService {
  private readonly logger = new Logger(FcmPushService.name);
  private cachedAuth: GoogleAuth | null = null;
  private cachedProjectId: string | null = null;
  private configLogged = false;

  constructor(
    private config: ConfigService,
    @Optional() private pushTokens?: PushTokensService,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.loadServiceAccount() || this.config.get<string>('FCM_SERVER_KEY')?.trim());
  }

  async sendToTokens(
    tokens: string[],
    message: FcmPushMessage,
    opts?: { profile?: FcmPushProfile; platform?: FcmPushPlatform; iosSound?: string },
  ): Promise<void> {
    if (tokens.length === 0) return;

    // Each device gets the text in its app language; French devices keep the original.
    if (this.pushTokens && !(opts as { _lang?: string } | undefined)?._lang) {
      let langs = new Map<string, string>();
      try {
        langs = await this.pushTokens.nonFrenchTokens([...new Set(tokens.filter(Boolean))]);
      } catch {
        /* keep French */
      }
      if (langs.size > 0) {
        const groups = new Map<string, string[]>();
        for (const t of tokens) {
          const lang = langs.get(t) ?? 'fr';
          groups.set(lang, [...(groups.get(lang) ?? []), t]);
        }
        await Promise.all(
          [...groups.entries()].map(([lang, group]) => {
            if (lang === 'fr') return this.sendToTokens(group, message, { ...opts, _lang: 'fr' } as typeof opts);
            const code = normalizeAppLanguage(lang);
            const tr = (v: string) => translateServerText(v, code);
            const data = Object.fromEntries(
              Object.entries(message.data ?? {}).map(([k, v]) => [k, k === 'title' || k === 'body' ? tr(String(v)) : v]),
            );
            return this.sendToTokens(group, { title: tr(message.title), body: tr(message.body), data }, { ...opts, _lang: code } as typeof opts);
          }),
        );
        return;
      }
    }

    const unique = [...new Set(tokens.filter(Boolean))];
    const data = Object.fromEntries(
      Object.entries(message.data ?? {}).map(([k, v]) => [k, String(v)]),
    );
    const profile = opts?.profile ?? 'job';
    const isChat = profile === 'chat' || profile === 'callAlert';
    const isJobStop = profile === 'jobStop';
    const platform = opts?.platform ?? 'all';
    const channelId = profile === 'chat' ? SENGA_CHAT_CHANNEL : SENGA_DRIVER_JOB_CHANNEL;
    const soundAndroid = profile === 'chat' || isJobStop ? 'default' : SENGA_DRIVER_JOB_SOUND_ANDROID;
    const soundIos = profile === 'chat' || isJobStop
      ? 'default'
      : (opts?.iosSound?.trim() || SENGA_DRIVER_JOB_SOUND_IOS);

    const sa = this.loadServiceAccount();
    if (sa) {
      await this.sendViaHttpV1(unique, message, data, {
        isChat,
        isJobStop,
        call: profile === 'call' ? 'start' : profile === 'callStop' ? 'stop' : undefined,
        platform,
        channelId,
        soundAndroid,
        soundIos,
      });
      return;
    }

    const serverKey = this.config.get<string>('FCM_SERVER_KEY')?.trim();
    if (!serverKey) return;

    if (!this.configLogged) {
      this.configLogged = true;
      this.logger.warn(
        'FCM_SERVER_KEY (legacy) is set but new Firebase projects cannot use the legacy send API. Prefer FCM_SERVICE_ACCOUNT_JSON.',
      );
    }

    await this.sendViaLegacy(unique, message, data, serverKey, {
      isChat,
      isJobStop,
      channelId,
      soundAndroid,
      soundIos,
    });
  }

  private loadServiceAccount(): ServiceAccount | null {
    const raw =
      this.config.get<string>('FCM_SERVICE_ACCOUNT_JSON')?.trim() ||
      this.decodeBase64(this.config.get<string>('FCM_SERVICE_ACCOUNT_JSON_BASE64')?.trim());
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ServiceAccount;
      if (!parsed.client_email || !parsed.private_key) {
        this.logger.warn('FCM service account JSON missing client_email/private_key');
        return null;
      }
      return parsed;
    } catch (e) {
      this.logger.warn('Invalid FCM_SERVICE_ACCOUNT_JSON', e);
      return null;
    }
  }

  private decodeBase64(value?: string | null): string | null {
    if (!value) return null;
    try {
      return Buffer.from(value, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }

  private getAuth(sa: ServiceAccount): { auth: GoogleAuth; projectId: string } {
    if (this.cachedAuth && this.cachedProjectId) {
      return { auth: this.cachedAuth, projectId: this.cachedProjectId };
    }
    const projectId =
      this.config.get<string>('FCM_PROJECT_ID')?.trim() ||
      sa.project_id ||
      'senga-6ffda';
    this.cachedAuth = new GoogleAuth({
      credentials: sa,
      scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
      projectId,
    });
    this.cachedProjectId = projectId;
    if (!this.configLogged) {
      this.configLogged = true;
      this.logger.log(`FCM HTTP v1 ready project=${projectId}`);
    }
    return { auth: this.cachedAuth, projectId };
  }

  private async sendViaHttpV1(
    tokens: string[],
    message: FcmPushMessage,
    data: Record<string, string>,
    opts: {
      isChat: boolean;
      isJobStop?: boolean;
      call?: 'start' | 'stop';
      platform: FcmPushPlatform;
      channelId: string;
      soundAndroid: string;
      soundIos: string;
    },
  ): Promise<void> {
    const sa = this.loadServiceAccount();
    if (!sa) return;
    const { auth, projectId } = this.getAuth(sa);
    const client = (await auth.getClient()) as JWT;
    const accessToken = (await client.getAccessToken()).token;
    if (!accessToken) {
      this.logger.warn('FCM v1: failed to obtain access token');
      return;
    }

    const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
    await Promise.all(
      tokens.map(async (token) => {
        try {
          const messageBody = opts.call
            ? buildCallMessage(token, message, data, opts.call, opts.platform)
            : opts.isChat
            ? this.buildChatMessage(token, message, data, opts)
            : opts.isJobStop
              ? this.buildJobStopMessage(token, message, data, opts)
              : this.buildJobMessage(token, message, data, opts);
          const res = await fetch(url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ message: messageBody }),
          });
          if (!res.ok) {
            const text = await res.text();
            const apnsBroken =
              text.includes('Invalid APNs credential') ||
              text.includes('BadEnvironmentKeyInToken') ||
              text.includes('THIRD_PARTY_AUTH_ERROR');
            if (apnsBroken) {
              this.logger.error(
                `FCM iOS APNs cassé (${res.status}) token=${token.slice(0, 12)}… ` +
                  `Uploader la clé APNs (.p8) dans Firebase Console → Cloud Messaging → apps Apple. ${text}`,
              );
            } else {
              this.logger.warn(`FCM v1 push failed (${res.status}) token=${token.slice(0, 12)}… ${text}`);
            }
          }
        } catch (e) {
          this.logger.warn(`FCM v1 push error token=${token.slice(0, 12)}…`, e);
        }
      }),
    );
  }

  private buildChatMessage(
    token: string,
    message: FcmPushMessage,
    data: Record<string, string>,
    opts: { channelId: string; soundAndroid: string; soundIos: string },
  ) {
    return {
      token,
      notification: {
        title: message.title,
        body: message.body,
      },
      data: {
        ...data,
        title: message.title,
        body: message.body,
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
        android_channel_id: opts.channelId,
      },
      android: {
        priority: 'high' as const,
        notification: {
          channel_id: opts.channelId,
          sound: opts.soundAndroid,
        },
      },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: {
          aps: {
            alert: { title: message.title, body: message.body },
            sound: opts.soundIos,
          },
        },
      },
    };
  }

  private buildJobMessage(
    token: string,
    message: FcmPushMessage,
    data: Record<string, string>,
    opts: {
      platform: FcmPushPlatform;
      channelId: string;
      soundAndroid: string;
      soundIos: string;
    },
  ) {
    const baseData = {
      ...data,
      title: message.title,
      body: message.body,
      click_action: 'FLUTTER_NOTIFICATION_CLICK',
      android_channel_id: opts.channelId,
    };

    // Android only: data-only → SengaJobMessagingService (sonnerie native).
    if (opts.platform === 'android') {
      return {
        token,
        data: baseData,
        android: {
          priority: 'high' as const,
          direct_boot_ok: true,
        },
      };
    }

    // iOS only: notification visible + son système (garanti). Pas de
    // interruption-level (sans entitlement → peut livrer en silence).
    if (opts.platform === 'ios') {
      return {
        token,
        notification: {
          title: message.title,
          body: message.body,
        },
        data: baseData,
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert',
          },
          payload: {
            aps: {
              alert: { title: message.title, body: message.body },
              sound: opts.soundIos,
              // Pas de badge ici : iOS garde le chiffre même après retrait
              // des notifs du centre (ghost badge). Le badge est géré in-app (chat).
              'content-available': 1,
            },
          },
        },
      };
    }

    // Unknown platform: data + apns (Android native + iOS alert).
    return {
      token,
      data: baseData,
      android: {
        priority: 'high' as const,
        direct_boot_ok: true,
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: { title: message.title, body: message.body },
            sound: opts.soundIos,
            'content-available': 1,
          },
        },
      },
    };
  }

  /**
   * Arrêt sonnerie : data-only Android (JobRing.stop) + iOS content-available
   * (JobRingIOS.stop / cancel pending locals) sans nouveau bip.
   */
  private buildJobStopMessage(
    token: string,
    message: FcmPushMessage,
    data: Record<string, string>,
    opts: {
      platform: FcmPushPlatform;
      channelId: string;
    },
  ) {
    const baseData = {
      ...data,
      type: data.type || 'JOB_STOP',
      jobKind: data.jobKind || 'JOB_STOP',
      stopRing: '1',
      title: message.title,
      body: message.body,
      click_action: 'FLUTTER_NOTIFICATION_CLICK',
      android_channel_id: opts.channelId,
    };

    if (opts.platform === 'android') {
      return {
        token,
        data: baseData,
        android: {
          priority: 'high' as const,
          direct_boot_ok: true,
        },
      };
    }

    // iOS : alert silencieuse + content-available pour réveiller JobRingIOS.stop
    // même app tuée (les silent-only sont trop souvent droppés).
    if (opts.platform === 'ios') {
      return {
        token,
        data: baseData,
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert',
          },
          payload: {
            aps: {
              alert: { title: message.title, body: message.body },
              'content-available': 1,
              'mutable-content': 1,
            },
          },
        },
      };
    }

    return {
      token,
      data: baseData,
      android: {
        priority: 'high' as const,
        direct_boot_ok: true,
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: { title: message.title, body: message.body },
            'content-available': 1,
          },
        },
      },
    };
  }

  private async sendViaLegacy(
    tokens: string[],
    message: FcmPushMessage,
    data: Record<string, string>,
    serverKey: string,
    opts: {
      isChat: boolean;
      isJobStop?: boolean;
      channelId: string;
      soundAndroid: string;
      soundIos: string;
    },
  ): Promise<void> {
    await Promise.all(
      tokens.map(async (token) => {
        try {
          const payload = opts.isChat
            ? {
                to: token,
                priority: 'high',
                content_available: true,
                notification: {
                  title: message.title,
                  body: message.body,
                  sound: opts.soundIos,
                  android_channel_id: opts.channelId,
                },
                data: {
                  ...data,
                  title: message.title,
                  body: message.body,
                  click_action: 'FLUTTER_NOTIFICATION_CLICK',
                  android_channel_id: opts.channelId,
                },
              }
            : opts.isJobStop
              ? {
                  to: token,
                  priority: 'high',
                  content_available: true,
                  data: {
                    ...data,
                    type: data.type || 'JOB_STOP',
                    jobKind: data.jobKind || 'JOB_STOP',
                    stopRing: '1',
                    title: message.title,
                    body: message.body,
                    click_action: 'FLUTTER_NOTIFICATION_CLICK',
                    android_channel_id: opts.channelId,
                  },
                }
              : {
                  to: token,
                  priority: 'high',
                  content_available: true,
                  data: {
                    ...data,
                    title: message.title,
                    body: message.body,
                    click_action: 'FLUTTER_NOTIFICATION_CLICK',
                    android_channel_id: opts.channelId,
                  },
                  notification: {
                    title: message.title,
                    body: message.body,
                    sound: opts.soundIos,
                    android_channel_id: opts.channelId,
                  },
                };
          const res = await fetch('https://fcm.googleapis.com/fcm/send', {
            method: 'POST',
            headers: {
              Authorization: `key=${serverKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          });
          if (!res.ok) {
            const text = await res.text();
            this.logger.warn(`FCM push failed (${res.status}) token=${token.slice(0, 12)}… ${text}`);
          }
        } catch (e) {
          this.logger.warn(`FCM push error token=${token.slice(0, 12)}…`, e);
        }
      }),
    );
  }
}
