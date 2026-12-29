import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { incidentNotifiesReporter,
  MOVA_EVENTS,
  type ElectricityAgentAlertPayload,
  CashDisputedPayload,
  PaymentReminderPayload,
  ChatMessagePayload,
  DeliveryCreatedPayload,
  DeliveryStatusUpdatedPayload,
  DriverJobAlertPayload,
  DriverJobStopPayload,
  ErrandCreatedPayload,
  IncidentCreatedPayload,
  IncidentUpdatePayload,
  PaymentCompletedPayload,
  RentalBookingPayload,
  RideCreatedPayload,
  RideStatusSmsPayload,
  ScheduledReminderPayload,
  ServiceAssignedPayload,
  ServiceStatusUpdatedPayload,
  VoiceCallPayload,
  VOICE_CALL_CHAT_DECLINED,
  VOICE_CALL_CHAT_ENDED,
  VOICE_CALL_CHAT_START,
} from '@mova/shared';
import { RedisService, translateServerText } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { SmsService } from '../sms/sms.service';
import { FcmPushService } from '../push/fcm-push.service';
import { PushTokensService } from '../push/push-tokens.service';
import { WebPushService } from '../push/web-push.service';
import {
  fetchAuthUserBrief,
  fetchOpsStaffForAlerts,
  fetchSosSmsConfig,
  fetchTrustedContacts,
  canHandleElectricity,
} from '../common/user-lookup.util';
import { ENKA_AGENT_FLAVOR } from '../push/push-internal.controller';

@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private sms: SmsService,
    private fcm: FcmPushService,
    private webPush: WebPushService,
    private pushTokens: PushTokensService,
  ) {}

  onModuleInit() {
    const channels = [
      MOVA_EVENTS.RIDE_CREATED,
      MOVA_EVENTS.PAYMENT_COMPLETED,
      MOVA_EVENTS.CASH_DISPUTED,
      MOVA_EVENTS.PAYMENT_REMINDER,
      MOVA_EVENTS.DELIVERY_CREATED,
      MOVA_EVENTS.DELIVERY_STATUS_UPDATED,
      MOVA_EVENTS.SERVICE_ASSIGNED,
      MOVA_EVENTS.SERVICE_STATUS_UPDATED,
      MOVA_EVENTS.RENTAL_BOOKING,
      MOVA_EVENTS.INCIDENT_CREATED,
      MOVA_EVENTS.RIDE_STATUS_SMS,
      MOVA_EVENTS.DRIVER_JOB_ALERT,
      MOVA_EVENTS.DRIVER_JOB_STOP,
      MOVA_EVENTS.SCHEDULED_REMINDER,
      MOVA_EVENTS.ERRAND_CREATED,
      MOVA_EVENTS.CHAT_MESSAGE,
      MOVA_EVENTS.VOICE_CALL,
      MOVA_EVENTS.INCIDENT_ACKNOWLEDGED,
      MOVA_EVENTS.INCIDENT_ESCALATED,
      MOVA_EVENTS.INCIDENT_RESOLVED,
      MOVA_EVENTS.ELECTRICITY_AGENT_ALERT,
    ];
    this.redis.sub.subscribe(...channels, (err) => {
      if (err) {
        this.logger.warn(`Redis subscribe unavailable: ${err.message}`);
        return;
      }
      this.logger.log(`Subscribed to ${channels.length} SENGA event channels`);
    });
    this.redis.sub.on('message', async (channel, message) => {
      try {
        const data = JSON.parse(message);
        if (channel === MOVA_EVENTS.RIDE_CREATED) await this.onRideCreated(data as RideCreatedPayload);
        if (channel === MOVA_EVENTS.PAYMENT_COMPLETED) await this.onPaymentCompleted(data as PaymentCompletedPayload);
        if (channel === MOVA_EVENTS.CASH_DISPUTED) await this.onCashDisputed(data as CashDisputedPayload);
        if (channel === MOVA_EVENTS.PAYMENT_REMINDER) await this.onPaymentReminder(data as PaymentReminderPayload);
        if (channel === MOVA_EVENTS.DELIVERY_CREATED) await this.onDeliveryCreated(data as DeliveryCreatedPayload);
        if (channel === MOVA_EVENTS.DELIVERY_STATUS_UPDATED) await this.onDeliveryStatusUpdated(data as DeliveryStatusUpdatedPayload);
        if (channel === MOVA_EVENTS.SERVICE_ASSIGNED) await this.onServiceAssigned(data as ServiceAssignedPayload);
        if (channel === MOVA_EVENTS.SERVICE_STATUS_UPDATED) await this.onServiceStatusUpdated(data as ServiceStatusUpdatedPayload);
        if (channel === MOVA_EVENTS.RENTAL_BOOKING) await this.onRentalBooking(data as RentalBookingPayload);
        if (channel === MOVA_EVENTS.INCIDENT_CREATED) await this.onIncidentCreated(data as IncidentCreatedPayload);
        if (channel === MOVA_EVENTS.RIDE_STATUS_SMS) await this.onRideStatusSms(data as RideStatusSmsPayload);
        if (channel === MOVA_EVENTS.DRIVER_JOB_ALERT) await this.onDriverJobAlert(data as DriverJobAlertPayload);
        if (channel === MOVA_EVENTS.DRIVER_JOB_STOP) await this.onDriverJobStop(data as DriverJobStopPayload);
        if (channel === MOVA_EVENTS.SCHEDULED_REMINDER) await this.onScheduledReminder(data as ScheduledReminderPayload);
        if (channel === MOVA_EVENTS.ERRAND_CREATED) await this.onErrandCreated(data as ErrandCreatedPayload);
        if (channel === MOVA_EVENTS.CHAT_MESSAGE) await this.onChatMessage(data as ChatMessagePayload);
        if (channel === MOVA_EVENTS.VOICE_CALL) await this.onVoiceCall(data as VoiceCallPayload);
        if (channel === MOVA_EVENTS.INCIDENT_ACKNOWLEDGED) await this.onIncidentAcknowledged(data as IncidentUpdatePayload);
        if (channel === MOVA_EVENTS.INCIDENT_ESCALATED) await this.onIncidentEscalated(data as IncidentUpdatePayload);
        if (channel === MOVA_EVENTS.INCIDENT_RESOLVED) await this.onIncidentResolved(data as IncidentUpdatePayload);
        if (channel === MOVA_EVENTS.ELECTRICITY_AGENT_ALERT) await this.onElectricityAgentAlert(data as ElectricityAgentAlertPayload);
      } catch (e) {
        this.logger.error('Event handler error', e);
      }
    });
  }

  private async pushToDrivers(userIds: string[], title: string, body: string, data?: Record<string, string>) {
    if (!this.fcm.isConfigured() || userIds.length === 0) return;
    const tokens = await this.pushTokens.tokensForUsers(userIds);
    if (tokens.length === 0) return;
    await this.fcm.sendToTokens(tokens, { title, body, data });
  }

  /** Push FCM tous flavors (passenger + driver) — chat / SOS / audiences. */
  private async pushToUsersAnyFlavor(
    userIds: string[],
    title: string,
    body: string,
    data?: Record<string, string>,
    opts?: { profile?: 'job' | 'chat' },
  ) {
    if (!this.fcm.isConfigured() || userIds.length === 0) return 0;
    const tokens = await this.pushTokens.tokensForUsersAnyFlavor(userIds);
    if (tokens.length === 0) {
      this.logger.warn(`FCM: 0 token pour ${userIds.length} destinataire(s)`);
      return 0;
    }
    await this.fcm.sendToTokens(tokens, { title, body, data }, { profile: opts?.profile ?? 'job' });
    return tokens.length;
  }

  /**
   * Enka agents who turned the alerts on, page closed included. The right is checked again
   * at each alert, so an agent whose access was removed is no longer told. No client data
   * (name, phone, meter) in the text: it shows on a locked phone.
   */
  async onElectricityAgentAlert(p: ElectricityAgentAlertPayload) {
    if (!this.webPush.isConfigured()) return;
    const excluded = new Set(p.excludeUserIds ?? []);
    const candidates = (await this.pushTokens.userIdsOfFlavor(ENKA_AGENT_FLAVOR)).filter((id) =>
      p.agentUserId ? id === p.agentUserId : !excluded.has(id),
    );
    const allowed = await Promise.all(candidates.map((id) => canHandleElectricity(id)));
    const targets = candidates.filter((_, i) => allowed[i]);
    if (targets.length === 0) return;
    const where = p.cityName ? ` (${p.cityName})` : '';
    // Same tags as the open page: one notice, not two.
    const message = {
      PAID: { title: 'Nouvelle commande de courant', body: `${p.amountLabel}${where} : à traiter.`, tag: 'senga-courant-order' },
      TRANSFER: {
        title: 'Commande de courant transférée',
        body: `${p.amountLabel}${where} : elle est dans « Mes commandes ».`,
        tag: 'senga-courant-transfer',
      },
      CHAT: {
        title: 'Nouveau message d’un client',
        body: `Commande de ${p.amountLabel}${where} : ouvrez « Messages clients ».`,
        tag: 'senga-courant-chat',
      },
    }[p.kind];
    if (!message) return;
    const sent = await this.webPush.sendToUsers(targets, ENKA_AGENT_FLAVOR, { ...message, url: '/courant-enka' });
    this.logger.log(`enka agent push ${p.kind} ${p.orderId}: ${sent} device(s)`);
  }

  /** Web Push + SMS optionnel pour portails restaurant / location. */
  private async alertPartner(options: {
    ownerUserId: string;
    appFlavor: 'restaurant' | 'rental_partner';
    title: string;
    body: string;
    tag: string;
    portalPath?: string;
    smsBody?: string;
  }) {
    const sent = await this.webPush.sendToUsers([options.ownerUserId], options.appFlavor, {
      title: options.title,
      body: options.body,
      tag: options.tag,
      url: options.portalPath ?? '/',
    });
    if (sent > 0) {
      this.logger.log(`partner web push ${options.appFlavor} → ${options.ownerUserId} (${sent})`);
    } else if (!this.webPush.isConfigured()) {
      this.logger.debug(`partner web push skipped (VAPID non configuré) ${options.appFlavor}`);
    }

    if (process.env.PARTNER_SMS_ALERTS !== 'true') return;
    const owner = await fetchAuthUserBrief(options.ownerUserId);
    if (!owner?.phone) return;
    const smsText = options.smsBody ?? `SENGA — ${options.title}. ${options.body}`;
    await this.sms.sendMessage(owner.phone, smsText, owner.language);
  }

  async create(userId: string, title: string, body: string, type: string, data?: object) {
    return this.prisma.notification.create({ data: { userId, title, body, type, data: data ?? {} } });
  }

  async onRideCreated(payload: RideCreatedPayload) {
    await this.create(payload.passengerId, 'Course créée', 'Recherche de chauffeur en cours dans votre zone SENGA', 'RIDE_CREATED', payload);
    this.logger.log(`ride.created notification for ${payload.rideId}`);
  }

  async onPaymentCompleted(payload: PaymentCompletedPayload) {
    const method = (payload.method ?? '').toUpperCase();
    const isCash = method === 'CASH';
    const title = isCash ? 'Paiement espèces confirmé' : 'Paiement confirmé';
    const body = isCash
      ? `Le chauffeur a confirmé votre paiement de ${payload.amountCdf} FC. Vous pouvez noter la course.`
      : `Paiement de ${payload.amountCdf} FC effectué. Merci d'utiliser SENGA.`;
    await this.create(payload.userId, title, body, 'PAYMENT_COMPLETED', payload);
    await this.pushToUsersAnyFlavor([payload.userId], title, body, {
      type: 'PAYMENT_COMPLETED',
      method,
      rideId: payload.rideId ?? '',
      referenceType: payload.referenceType ?? '',
      referenceId: payload.referenceId ?? '',
    });
    this.logger.log(`payment.completed notification for ${payload.rideId ?? payload.referenceId} (${method || 'n/a'})`);
  }

  /** Unpaid ride follow-up (in-app + push, and SMS for the second reminder). */
  async onPaymentReminder(payload: PaymentReminderPayload) {
    if (!payload?.userId) return;
    await this.create(payload.userId, payload.title, payload.body, payload.kind, payload);
    await this.pushToUsersAnyFlavor([payload.userId], payload.title, payload.body, {
      type: payload.kind,
      rideId: payload.rideId ?? '',
      referenceType: payload.referenceType ?? 'RIDE',
      referenceId: payload.referenceId ?? payload.rideId ?? '',
    });
    if (payload.sms) {
      const user = await fetchAuthUserBrief(payload.userId).catch(() => null);
      if (user?.phone) await this.sms.sendMessage(user.phone, `SENGA — ${payload.body}`.slice(0, 160), user.language).catch(() => undefined);
    }
  }

  async onCashDisputed(payload: CashDisputedPayload) {
    const amount = payload.amountCdf ?? 0;
    const title = 'Litige espèces non reçues';
    const body =
      `Litige espèces non reçues (pas une alerte SOS) : le chauffeur/livreur signale ne pas avoir reçu ${amount} FC. ` +
      `Ouvrez SENGA pour déclarer « J’ai payé », payer autrement, ou contacter le support. ` +
      `De nouvelles courses sont bloquées tant que ce litige n’est pas résolu.`;
    await this.create(payload.userId, title, body, 'CASH_DISPUTED', payload);
    await this.pushToUsersAnyFlavor([payload.userId], title, body, {
      type: 'CASH_DISPUTED',
      rideId: payload.rideId ?? '',
      referenceType: payload.referenceType ?? '',
      referenceId: payload.referenceId ?? '',
      amountCdf: String(amount),
    });
    this.logger.log(
      `cash.disputed notification for user=${payload.userId} ${payload.referenceType ?? 'RIDE'}/${payload.referenceId ?? payload.rideId}`,
    );
  }

  private chatSenderLabel(role: string): string {
    switch (role) {
      case 'driver':
        return 'chauffeur';
      case 'passenger':
        return 'passager';
      case 'partner':
        return 'restaurant';
      case 'courier':
        return 'livreur';
      default:
        return 'contact';
    }
  }

  async onChatMessage(payload: ChatMessagePayload) {
    const recipients = (payload.recipientIds ?? []).filter((id) => id && id !== payload.senderId);
    if (recipients.length === 0) return;

    const raw = (payload.text ?? '').trim();
    // Un reçu partagé est un message chat avec un marqueur machine `[mova-receipt:…]`.
    const isReceipt = raw.startsWith('📄') || /\[mova-receipt:/i.test(raw);
    const title = isReceipt
      ? 'Reçu de paiement'
      : `Message du ${this.chatSenderLabel(payload.senderRole)}`;
    const clean = raw.replace(/\[mova-receipt:[^\]]+\]/gi, '').trim();
    const preview = isReceipt
      ? clean.split('\n')[0] || 'Un reçu de paiement a été partagé dans le chat.'
      : clean.length > 140
        ? `${clean.slice(0, 137)}…`
        : clean;

    const data = {
      kind: payload.kind,
      threadId: payload.threadId,
      messageId: payload.messageId,
      senderId: payload.senderId,
      senderRole: payload.senderRole,
      isReceipt,
    };

    for (const recipientId of recipients) {
      await this.create(recipientId, title, preview, 'CHAT_MESSAGE', data);
    }
    // Voice call lines: apps that ring by themselves get the call push instead (onVoiceCall).
    if ([VOICE_CALL_CHAT_START, VOICE_CALL_CHAT_ENDED, VOICE_CALL_CHAT_DECLINED].includes(raw)) {
      if (!this.fcm.isConfigured()) return;
      const older = await this.pushTokens.tokensWithoutCallRing(recipients);
      if (older.length === 0) return;
      await this.fcm.sendToTokens(
        older,
        {
          title,
          body: preview,
          data: {
            type: 'CHAT_MESSAGE',
            kind: payload.kind,
            threadId: payload.threadId,
            senderId: payload.senderId ?? '',
          },
        },
        { profile: raw === VOICE_CALL_CHAT_START ? 'callAlert' : 'chat' },
      );
      return;
    }
    // Push FCM tous flavors (passager + chauffeur) — pushToDrivers ne cible que
    // appFlavor=driver, donc le destinataire passager ne recevait jamais le push.
    const pushed = await this.pushToUsersAnyFlavor(recipients, title, preview, {
      type: 'CHAT_MESSAGE',
      kind: payload.kind,
      threadId: payload.threadId,
      senderId: payload.senderId ?? '',
    }, { profile: 'chat' });
    this.logger.log(
      `chat.message notification → ${recipients.length} destinataire(s), FCM tokens=${pushed} (${payload.kind}:${payload.threadId})`,
    );
  }

  /** Rings the other phone for a SENGA voice call, or stops the ringing. */
  async onVoiceCall(payload: VoiceCallPayload) {
    if (!payload?.threadId || !this.fcm.isConfigured()) return;
    const start = payload.action === 'start';
    const targets = [
      { userId: payload.driverId, flavor: 'driver' },
      { userId: payload.passengerId, flavor: 'passenger' },
    ].filter((t): t is { userId: string; flavor: string } => !!t.userId && t.userId !== payload.senderId);

    const counts = await Promise.all(
      targets.map(async ({ userId, flavor }) => {
        const devices = await this.pushTokens.callRingTokens(userId, flavor);
        const ios = devices.filter((d) => d.platform?.toLowerCase() === 'ios').map((d) => d.token);
        const android = devices.filter((d) => d.platform?.toLowerCase() !== 'ios').map((d) => d.token);
        const data = {
          type: start ? 'CALL' : 'CALL_STOP',
          kind: payload.scope,
          threadId: payload.threadId,
          senderId: payload.senderId,
          senderRole: payload.senderRole,
          callTs: String(payload.ts),
        };
        const title = 'Appel vocal SENGA';
        const ring = this.callerSentence(payload);
        const profile = start ? ('call' as const) : ('callStop' as const);
        await Promise.all([
          // Android shows the « stop » text only when the phone was still ringing.
          this.fcm.sendToTokens(android, { title, body: start ? ring : 'Appel manqué.', data }, { profile, platform: 'android' }),
          this.fcm.sendToTokens(ios, { title, body: start ? ring : VOICE_CALL_CHAT_ENDED, data }, { profile, platform: 'ios' }),
        ]);
        return devices.length;
      }),
    );
    this.logger.log(
      `voice.call ${payload.action} ${payload.scope}:${payload.threadId} → ${counts.reduce((a, b) => a + b, 0)} appareil(s)`,
    );
  }

  private callerSentence(payload: VoiceCallPayload): string {
    const ride = payload.scope === 'ride';
    const who =
      payload.senderRole === 'driver' || payload.senderRole === 'courier'
        ? ride
          ? 'Votre chauffeur'
          : 'Votre livreur'
        : payload.senderRole === 'passenger'
          ? ride
            ? 'Votre passager'
            : 'Votre client'
          : payload.senderRole === 'partner' || payload.senderRole === 'restaurant'
            ? 'Le restaurant'
            : 'Votre contact SENGA';
    return `${who} vous appelle — touchez pour répondre.`;
  }

  async onIncidentCreated(payload: IncidentCreatedPayload) {
    const isSos = payload.isEmergency || payload.type === 'SOS';
    const title = isSos ? 'Alerte SOS' : 'Nouvel incident';
    // The reporter is told; a suspect named in an anti-fraud alert never is.
    if (incidentNotifiesReporter(payload)) {
      await this.create(
        payload.userId,
        title,
        'Votre signalement a été transmis à l\'équipe SENGA.',
        'INCIDENT_CREATED',
        payload,
      );
    }

    // Ops always; the extra audiences (passengers / drivers / partners chosen in Alertes SOS)
    // only for a real SOS — never for an ordinary dispute or a fraud alert.
    const staff = await fetchOpsStaffForAlerts();
    const recipients = staff.filter((s) => s.id !== payload.userId && (isSos || !s.audienceOnly));
    const maps =
      payload.lat != null && payload.lng != null
        ? ` https://maps.google.com/?q=${payload.lat},${payload.lng}`
        : '';
    const staffBody = isSos
      ? `SOS urgent — ouvrez Litiges dans l'admin.${maps}`
      : `Nouvel incident ${payload.type} — Litiges admin.`;
    const audienceBody = isSos
      ? `Alerte SOS SENGA — une urgence a été signalée. L'équipe support intervient.${maps}`
      : `Incident SENGA (${payload.type}).`;

    // SMS cost money: the super admin decides which alerts also go by SMS.
    const smsCfg = await fetchSosSmsConfig();
    const smsToStaff = isSos ? smsCfg.toStaffForSos : smsCfg.toStaffForIncidents;
    const opsIds: string[] = [];
    const audienceDriverIds: string[] = [];
    const audiencePassengerIds: string[] = [];
    const partnerRestaurantIds: string[] = [];
    const partnerRentalIds: string[] = [];
    let smsSent = 0;

    for (const s of recipients) {
      const forOps = !s.audienceOnly;
      await this.create(s.id, title, forOps ? staffBody : audienceBody, 'INCIDENT_CREATED', {
        ...payload,
        forOps,
      });
      if (forOps) {
        opsIds.push(s.id);
        // SMS réservé aux agents ops (jamais de SMS de masse audiences).
        if (smsToStaff && s.phone) {
          const smsText = isSos
            ? `SENGA SOS — ${payload.type}${payload.rideId ? ` course ${payload.rideId.slice(0, 8)}` : ''}.${maps}`
            : `SENGA incident ${payload.type}${payload.rideId ? ` course ${payload.rideId.slice(0, 8)}` : ''} — Litiges admin.`;
          const smsResult = await this.sms.sendMessage(s.phone, smsText.slice(0, 160), undefined, { sos: isSos });
          if (smsResult?.success) smsSent += 1;
        }
      } else {
        const role = String(s.role ?? '').toUpperCase();
        if (role === 'DRIVER') audienceDriverIds.push(s.id);
        else if (role === 'PASSENGER') audiencePassengerIds.push(s.id);
        else if (role === 'RESTAURANT') partnerRestaurantIds.push(s.id);
        else if (role === 'RENTAL_PARTNER') partnerRentalIds.push(s.id);
      }
    }

    const pushBase = {
      type: 'INCIDENT_CREATED',
      incidentId: payload.incidentId,
      emergency: isSos ? '1' : '0',
      lat: payload.lat != null ? String(payload.lat) : '',
      lng: payload.lng != null ? String(payload.lng) : '',
      rideId: payload.rideId ?? '',
      referenceType: payload.referenceType ?? '',
      referenceId: payload.referenceId ?? '',
      title,
    };
    // FCM tous flavors — les ops n'ont souvent pas de token « driver ».
    const fcmOps = await this.pushToUsersAnyFlavor(opsIds, title, staffBody, {
      ...pushBase,
      body: staffBody,
      forOps: '1',
    });
    const fcmDrivers = await this.pushToUsersAnyFlavor(
      audienceDriverIds,
      title,
      audienceBody,
      { ...pushBase, body: audienceBody, forOps: '0' },
    );
    const fcmPassengers = await this.pushToUsersAnyFlavor(
      audiencePassengerIds,
      title,
      audienceBody,
      { ...pushBase, body: audienceBody, forOps: '0' },
    );

    for (const ownerId of partnerRestaurantIds) {
      await this.alertPartner({
        ownerUserId: ownerId,
        appFlavor: 'restaurant',
        title,
        body: audienceBody,
        tag: `sos-${payload.incidentId}`,
        portalPath: '/',
      });
    }
    for (const ownerId of partnerRentalIds) {
      await this.alertPartner({
        ownerUserId: ownerId,
        appFlavor: 'rental_partner',
        title,
        body: audienceBody,
        tag: `sos-${payload.incidentId}`,
        portalPath: '/',
      });
    }

    // The user's emergency contacts (set in the app) get an SMS for a SOS.
    let contactsSms = 0;
    if (isSos && smsCfg.toTrustedContacts) {
      contactsSms = await this.smsTrustedContacts(payload, maps);
    }

    this.logger.warn(
      `incident.created ${payload.incidentId} type=${payload.type} emergency=${isSos} contactsSms=${contactsSms} ` +
        `ops=${opsIds.length} sms=${smsSent} fcmOps=${fcmOps} ` +
        `audDrv=${audienceDriverIds.length}/${fcmDrivers} audPax=${audiencePassengerIds.length}/${fcmPassengers} ` +
        `partners=${partnerRestaurantIds.length + partnerRentalIds.length}`,
    );
  }

  private async smsTrustedContacts(payload: IncidentCreatedPayload, maps: string): Promise<number> {
    const contacts = await fetchTrustedContacts(payload.userId);
    if (contacts.length === 0) return 0;
    const user = await fetchAuthUserBrief(payload.userId);
    const who = user?.name || user?.phone || 'Un proche';
    let sent = 0;
    for (const c of contacts) {
      const text =
        `SENGA SOS : ${who} a déclenché une alerte et vous a désigné comme contact d'urgence.${maps ? ` Position :${maps}.` : ''}` +
        ` L'équipe SENGA est prévenue. En cas de danger, appelez le 112.`;
      const res = await this.sms.sendMessage(c.phone, text, undefined, { sos: true });
      if (res?.success) sent++;
    }
    return sent;
  }

  /** The user is told that someone is handling their SOS / report. */
  async onIncidentAcknowledged(payload: IncidentUpdatePayload) {
    if (!incidentNotifiesReporter(payload)) return;
    const title = payload.isEmergency ? 'Alerte SOS prise en charge' : 'Signalement pris en charge';
    const body = payload.isEmergency
      ? `L'équipe SENGA (${payload.byName ?? 'support'}) s'occupe de votre alerte. Restez joignable.`
      : `L'équipe SENGA (${payload.byName ?? 'support'}) traite votre signalement.`;
    await this.create(payload.userId, title, body, 'INCIDENT_ACKNOWLEDGED', payload);
    await this.pushToUsersAnyFlavor([payload.userId], title, body, {
      type: 'INCIDENT_ACKNOWLEDGED',
      incidentId: payload.incidentId,
      title,
      body,
    }, { profile: 'chat' });
  }

  async onIncidentResolved(payload: IncidentUpdatePayload) {
    if (!incidentNotifiesReporter(payload)) return;
    const title = 'Signalement clôturé';
    const body = payload.outcome
      ? `Votre signalement a été traité par l’équipe SENGA : ${payload.outcome}. Merci de nous avoir prévenus.`
      : 'Votre signalement a été traité par l’équipe SENGA. Merci de nous avoir prévenus.';
    await this.create(payload.userId, title, body, 'INCIDENT_RESOLVED', payload);
    await this.pushToUsersAnyFlavor([payload.userId], title, body, {
      type: 'INCIDENT_RESOLVED',
      incidentId: payload.incidentId,
      title,
      body,
    }, { profile: 'chat' });
  }

  /** SOS nobody took within 2 minutes: alert the ops team again (push, SMS if allowed). */
  async onIncidentEscalated(payload: IncidentUpdatePayload) {
    const staff = (await fetchOpsStaffForAlerts()).filter((s) => !s.audienceOnly && s.id !== payload.userId);
    if (staff.length === 0) return;
    const maps =
      payload.lat != null && payload.lng != null ? ` https://maps.google.com/?q=${payload.lat},${payload.lng}` : '';
    const title = 'SOS non pris en charge';
    const body = `Une alerte SOS attend depuis plus de 2 minutes — ouvrez Litiges et cliquez « Je prends en charge ».${maps}`;
    for (const s of staff) {
      await this.create(s.id, title, body, 'INCIDENT_ESCALATED', { ...payload, forOps: true });
    }
    await this.pushToUsersAnyFlavor(staff.map((s) => s.id), title, body, {
      type: 'INCIDENT_CREATED',
      incidentId: payload.incidentId,
      emergency: '1',
      forOps: '1',
      lat: payload.lat != null ? String(payload.lat) : '',
      lng: payload.lng != null ? String(payload.lng) : '',
      title,
      body,
    });
    const smsCfg = await fetchSosSmsConfig();
    let sms = 0;
    if (smsCfg.escalationSms) {
      for (const s of staff) {
        if (!s.phone) continue;
        const res = await this.sms.sendMessage(
          s.phone,
          `SENGA SOS NON PRIS EN CHARGE depuis 2 min — Litiges admin.${maps}`.slice(0, 160),
          undefined,
          { sos: true },
        );
        if (res?.success) sms++;
      }
    }
    this.logger.warn(`incident.escalated ${payload.incidentId} ops=${staff.length} sms=${sms}`);
  }

  async onRideStatusSms(payload: RideStatusSmsPayload) {
    const title = 'Course SENGA';
    await this.create(payload.userId, title, payload.message, 'RIDE_STATUS', payload);
    await this.pushToUsersAnyFlavor([payload.userId], title, payload.message, {
      type: 'RIDE_STATUS',
      rideId: payload.rideId,
      status: payload.status,
    });
    this.logger.log(`ride.status FCM (sans SMS) ${payload.rideId} ${payload.status}`);
  }

  async onDeliveryCreated(payload: DeliveryCreatedPayload) {
    const label = payload.restaurantName ? ` chez ${payload.restaurantName}` : '';
    await this.create(
      payload.userId,
      'Commande confirmée',
      `Votre commande${label} est enregistrée. Le restaurant va la confirmer.`,
      'DELIVERY_CREATED',
      payload,
    );
    if (payload.restaurantOwnerUserId) {
      const title = 'Nouvelle commande';
      const body = `Commande reçue${label}. Ouvrez SENGA Partenaire pour confirmer.`;
      await this.create(
        payload.restaurantOwnerUserId,
        title,
        body,
        'RESTAURANT_ORDER',
        payload,
      );
      await this.alertPartner({
        ownerUserId: payload.restaurantOwnerUserId,
        appFlavor: 'restaurant',
        title,
        body,
        tag: `order-${payload.deliveryId}`,
        portalPath: '/',
        smsBody: `SENGA Partenaire — Nouvelle commande${label}. Connectez-vous au portail pour confirmer.`,
      });
      this.logger.log(`restaurant order notification for ${payload.deliveryId}`);
    }
  }

  async onDeliveryStatusUpdated(payload: DeliveryStatusUpdatedPayload) {
    const body = this.deliveryStatusMessage(payload);
    if (!body) return;
    await this.create(payload.userId, 'Mise à jour commande', body, 'DELIVERY_STATUS', payload);
  }

  async onServiceAssigned(payload: ServiceAssignedPayload) {
    const label =
      payload.serviceType === 'RENTAL'
        ? 'Mission logistique location'
        : payload.serviceType === 'MOVING'
          ? 'Nouveau déménagement'
          : payload.serviceType === 'ERRAND'
            ? 'Nouvelle course & commissions'
            : 'Nouvelle course planifiée';
    const when = payload.scheduledAt ? ` · ${new Date(payload.scheduledAt).toLocaleString('fr-FR')}` : '';
    await this.create(
      payload.driverId,
      label,
      `${payload.summary}${when}`,
      'SERVICE_ASSIGNED',
      payload,
    );
    await this.pushToDrivers(
      [payload.driverId],
      label,
      `${payload.summary}${when}`,
      { type: 'SERVICE_ASSIGNED', referenceId: payload.referenceId, jobKind: 'MISSION' },
    );
    const passengerTitle =
      payload.serviceType === 'RENTAL' ? 'Chauffeur logistique assigné' : 'Livreur assigné';
    const passengerBody =
      payload.serviceType === 'RENTAL'
        ? `Un chauffeur SENGA a été assigné pour la livraison/récupération : ${payload.summary}`
        : `Un livreur a été assigné : ${payload.summary}`;
    await this.create(payload.passengerId, passengerTitle, passengerBody, 'SERVICE_ASSIGNED_PASSENGER', payload);
    this.logger.log(`service.assigned notification for driver ${payload.driverId} (${payload.serviceType})`);
  }

  async onDriverJobAlert(payload: DriverJobAlertPayload) {
    const userIds = [...new Set(payload.driverUserIds ?? [])];
    if (userIds.length === 0) return;
    for (const userId of userIds) {
      await this.create(userId, payload.title, payload.body, payload.jobKind, {
        referenceId: payload.referenceId,
        jobKind: payload.jobKind,
        pickupAddress: payload.pickupAddress,
        pickupLat: payload.pickupLat,
        pickupLng: payload.pickupLng,
        ...(payload.data ?? {}),
      });
    }
    const fcmReady = this.fcm.isConfigured();
    const tokens = fcmReady ? await this.pushTokens.tokensForUsers(userIds) : [];
    if (fcmReady && tokens.length > 0) {
      const pushBody = {
        title: payload.title,
        body: payload.body,
        data: {
          type: payload.jobKind,
          referenceId: payload.referenceId,
          jobKind: payload.jobKind,
          title: payload.title,
          body: payload.body,
        },
      };
      const androidTokens = await this.pushTokens.tokensForUsers(userIds, 'driver', 'android');
      const iosTokens = await this.pushTokens.tokensForUsers(userIds, 'driver', 'ios');
      const known = new Set([...androidTokens, ...iosTokens]);
      const unknownTokens = tokens.filter((t) => !known.has(t));

      if (androidTokens.length > 0) {
        await this.fcm.sendToTokens(androidTokens, pushBody, {
          profile: 'job',
          platform: 'android',
        });
      }
      if (iosTokens.length > 0) {
        // Un seul push iOS : JobRingIOS enchaîne les notifs locales pour la boucle.
        await this.fcm.sendToTokens(iosTokens, pushBody, {
          profile: 'job',
          platform: 'ios',
          iosSound: 'senga_job.caf',
        });
      }
      if (unknownTokens.length > 0) {
        await this.fcm.sendToTokens(unknownTokens, pushBody, {
          profile: 'job',
          platform: 'all',
          iosSound: 'senga_job.caf',
        });
      }
      this.logger.log(
        `driver.job.alert FCM ${payload.jobKind} → users=${userIds.length} android=${androidTokens.length} ios=${iosTokens.length} unknown=${unknownTokens.length}`,
      );
    } else if (fcmReady) {
      this.logger.warn(
        `driver.job.alert ${payload.jobKind} → ${userIds.length} chauffeur(s) (0 token FCM — SMS secours si activé)`,
      );
    } else {
      this.logger.warn(
        `driver.job.alert ${payload.jobKind} → ${userIds.length} chauffeur(s) (FCM non configuré — SMS secours si activé)`,
      );
    }

    // App fermée / sans token FCM : SMS si le super admin a allumé « SMS de notification »
    // (sinon SmsService ne l'envoie pas).
    const withToken = fcmReady && tokens.length > 0
      ? new Set(await this.pushTokens.userIdsWithTokens(userIds))
      : new Set<string>();
    // Cap SMS blast (nearby matching can be large).
    const smsCap = userIds.filter((id) => !withToken.has(id)).slice(0, 12);
    let smsSent = 0;
    for (const userId of smsCap) {
      const brief = await fetchAuthUserBrief(userId);
      const phone = brief?.phone?.trim();
      if (!phone) continue;
      const lang = brief?.language ?? 'fr';
      const t = (v: string) => translateServerText(v, lang);
      const smsBody = `SENGA Driver: ${t(payload.title)}. ${t(payload.body)}`.slice(0, 160);
      const result = await this.sms.sendMessage(phone, smsBody);
      if (result.success) smsSent++;
    }
    if (smsSent > 0) {
      this.logger.log(`driver.job.alert SMS ${payload.jobKind} → ${smsSent} chauffeur(s)`);
    }
  }

  /** Coupe la sonnerie native (app fermée) — acceptation concurrente / annulation. */
  async onDriverJobStop(payload: DriverJobStopPayload) {
    const userIds = [...new Set(payload.driverUserIds ?? [])];
    if (userIds.length === 0) return;
    if (!this.fcm.isConfigured()) return;

    const reasonLabel =
      payload.reason === 'taken' ? 'Offre déjà prise' : 'Offre annulée';
    const pushBody = {
      title: 'SENGA Driver',
      body: reasonLabel,
      data: {
        type: 'JOB_STOP',
        jobKind: 'JOB_STOP',
        stopRing: '1',
        reason: payload.reason,
        referenceId: payload.referenceId,
        offerJobKind: payload.jobKind,
        title: 'SENGA Driver',
        body: reasonLabel,
      },
    };

    const androidTokens = await this.pushTokens.tokensForUsers(userIds, 'driver', 'android');
    const iosTokens = await this.pushTokens.tokensForUsers(userIds, 'driver', 'ios');
    const allTokens = await this.pushTokens.tokensForUsers(userIds, 'driver');
    const known = new Set([...androidTokens, ...iosTokens]);
    const unknownTokens = allTokens.filter((t) => !known.has(t));

    if (androidTokens.length > 0) {
      await this.fcm.sendToTokens(androidTokens, pushBody, {
        profile: 'jobStop',
        platform: 'android',
      });
    }
    if (iosTokens.length > 0) {
      await this.fcm.sendToTokens(iosTokens, pushBody, {
        profile: 'jobStop',
        platform: 'ios',
      });
    }
    if (unknownTokens.length > 0) {
      await this.fcm.sendToTokens(unknownTokens, pushBody, {
        profile: 'jobStop',
        platform: 'all',
      });
    }
    this.logger.log(
      `driver.job.stop ${payload.reason} ${payload.jobKind}/${payload.referenceId} → users=${userIds.length} android=${androidTokens.length} ios=${iosTokens.length}`,
    );
  }

  async onScheduledReminder(payload: ScheduledReminderPayload) {
    const when = payload.reminderKind === 'DAY_BEFORE' ? 'demain' : 'dans 1 heure';
    const title = `Rappel course planifiée`;
    const body = `Votre course ${when} : ${payload.summary}`;
    await this.create(payload.passengerId, title, body, 'SCHEDULED_REMINDER', payload);
    await this.pushToUsersAnyFlavor([payload.passengerId], title, body, {
      type: 'SCHEDULED_REMINDER',
      referenceId: payload.scheduledRideId,
    });
    if (payload.driverId) {
      await this.create(payload.driverId, title, body, 'SCHEDULED_REMINDER_DRIVER', payload);
      await this.pushToUsersAnyFlavor([payload.driverId], title, body, {
        type: 'SCHEDULED_REMINDER',
        referenceId: payload.scheduledRideId,
      });
    }
    this.logger.log(`scheduled.reminder ${payload.reminderKind} for ${payload.scheduledRideId}`);
  }

  async onErrandCreated(payload: ErrandCreatedPayload) {
    await this.create(
      payload.userId,
      'Course enregistrée',
      `Votre commande courses & commissions est en attente d'un livreur (${payload.pickupAddress}).`,
      'ERRAND_CREATED',
      payload,
    );
  }

  async onRentalBooking(payload: RentalBookingPayload) {
    const period = `${new Date(payload.startDate).toLocaleDateString('fr-FR')} → ${new Date(payload.endDate).toLocaleDateString('fr-FR')}`;
    const route =
      payload.pickupCity != null
        ? ` · ${payload.pickupCity}${payload.returnCity && payload.returnCity !== payload.pickupCity ? ` → ${payload.returnCity}` : ''}`
        : '';
    const passenger = payload.passengerName ?? payload.passengerPhone ?? 'Un passager';
    let title: string;
    let body: string;
    switch (payload.kind) {
      case 'NEW_BOOKING':
        title = 'Nouvelle réservation location';
        body = `${passenger} souhaite louer ${payload.vehicleName} (${period})${route}. Ouvrez le portail partenaire pour confirmer.`;
        break;
      case 'CONFIRMED':
        title = 'Réservation confirmée';
        body = `La location ${payload.vehicleName} (${period})${route} est confirmée.`;
        break;
      case 'CANCELLED':
        title = 'Réservation annulée';
        body = `La demande pour ${payload.vehicleName} (${period})${route} a été annulée.`;
        break;
      case 'LOGISTICS_ASSIGNED':
        title = 'Chauffeur logistique SENGA';
        body =
          payload.logisticsSummary ??
          `Un chauffeur SENGA a été assigné pour la livraison/récupération de ${payload.vehicleName}.`;
        break;
    }
    await this.create(payload.ownerUserId, title, body, 'RENTAL_BOOKING', payload);
    if (payload.kind === 'NEW_BOOKING') {
      await this.alertPartner({
        ownerUserId: payload.ownerUserId,
        appFlavor: 'rental_partner',
        title,
        body,
        tag: `rental-${payload.inquiryId}`,
        portalPath: '/reservations',
        smsBody: `SENGA Location — ${passenger} demande ${payload.vehicleName}. Ouvrez le portail partenaire.`,
      });
    }
    this.logger.log(`rental.booking ${payload.kind} for owner ${payload.ownerUserId}`);
  }

  async onServiceStatusUpdated(payload: ServiceStatusUpdatedPayload) {
    const body = payload.message?.trim() || this.serviceStatusMessage(payload);
    if (!body) return;
    const title =
      payload.serviceType === 'ELECTRICITY'
        ? 'Sombela nga Courant'
        : payload.serviceType === 'RENTAL'
        ? 'Mise à jour location'
        : payload.serviceType === 'MOVING'
          ? 'Mise à jour déménagement'
          : payload.serviceType === 'ERRAND'
            ? 'Mise à jour courses & commissions'
            : 'Mise à jour course planifiée';
    await this.create(payload.userId, title, body, 'SERVICE_STATUS', payload);
    if (payload.serviceType === 'ELECTRICITY') {
      // Code de recharge / remboursement : le client doit le voir tout de suite sur son téléphone.
      await this.pushToUsersAnyFlavor([payload.userId], title, body, {
        type: 'SERVICE_STATUS',
        serviceType: 'ELECTRICITY',
        referenceId: payload.referenceId,
        status: payload.status,
        ...(payload.chat ? { chat: '1' } : {}),
      });
    }
  }

  private serviceStatusMessage(payload: ServiceStatusUpdatedPayload): string | null {
    if (payload.serviceType === 'ERRAND') {
      return (
        {
          PENDING: 'Votre liste de courses est en attente d\'un livreur.',
          ASSIGNED: 'Un livreur a été assigné à vos achats.',
          IN_PROGRESS: 'Vos achats sont en cours.',
          COMPLETED: 'Courses & commissions livrées.',
          CANCELLED: 'Commande annulée.',
        }[payload.status] ?? null
      );
    }
    if (payload.serviceType === 'RENTAL') {
      return (
        {
          PENDING: 'Votre demande de location est en attente.',
          CONTACTED: 'SENGA vous a contacté pour votre location.',
          CONFIRMED: 'Votre location est confirmée.',
          IN_PROGRESS: 'Votre location est en cours.',
          RETURNED: 'Le véhicule a été retourné.',
          CLOSED: 'Votre réservation de location a été annulée.',
        }[payload.status] ?? null
      );
    }
    if (payload.serviceType === 'MOVING') {
      return (
        {
          PENDING: 'Demande de déménagement en attente.',
          ASSIGNED: 'Un chauffeur a été assigné à votre déménagement.',
          IN_PROGRESS: 'Votre déménagement est en cours.',
          COMPLETED: 'Déménagement terminé.',
          CANCELLED: 'Déménagement annulé.',
        }[payload.status] ?? null
      );
    }
    if (payload.serviceType === 'SCHEDULED') {
      return (
        {
          SCHEDULED: 'Course planifiée enregistrée.',
          CONFIRMED: 'Votre course planifiée est confirmée.',
          IN_PROGRESS: 'Votre course planifiée est en cours.',
          COMPLETED: 'Course planifiée terminée.',
          CANCELLED: 'Course planifiée annulée.',
        }[payload.status] ?? null
      );
    }
    return null;
  }

  private deliveryStatusMessage(payload: DeliveryStatusUpdatedPayload): string | null {
    if (payload.type !== 'FOOD') return null;
    return (
      {
        PENDING: 'Commande envoyée au restaurant.',
        RESTAURANT_CONFIRMED: 'Le restaurant a accepté votre commande. Payez maintenant pour lancer la préparation.',
        READY_FOR_PICKUP: payload.courierAssigned
          ? 'Un livreur va chercher votre commande.'
          : 'Votre commande est prête — le livreur arrive.',
        PICKED_UP: 'Le livreur a récupéré votre commande.',
        IN_TRANSIT: 'Le livreur est en route vers vous.',
        DELIVERED: 'Commande livrée. Bon appétit !',
        CANCELLED: payload.reason?.trim()
          ? `Votre commande a été refusée${payload.restaurantName ? ` par ${payload.restaurantName}` : ''}. Motif : ${payload.reason.trim().slice(0, 200)}`
          : 'Votre commande a été annulée.',
      }[payload.status] ?? null
    );
  }

  list(userId: string) { return this.prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 }); }
  markRead(id: string) { return this.prisma.notification.update({ where: { id }, data: { read: true } }); }
  markAllRead(userId: string) {
    return this.prisma.notification.updateMany({ where: { userId, read: false }, data: { read: true } });
  }

  async purgeUserData(userId: string) {
    await this.prisma.notification.deleteMany({ where: { userId } });
    await this.prisma.pushDevice.deleteMany({ where: { userId } });
    return { deleted: true, userId };
  }
}
