export const MOVA_EVENTS = {
  USER_CREATED: 'user.created',
  RIDE_CREATED: 'ride.created',
  RIDE_COMPLETED: 'ride.completed',
  RIDE_STATUS_SMS: 'ride.status.sms',
  PAYMENT_COMPLETED: 'payment.completed',
  RIDE_CASH_PENDING: 'ride.cash.pending',
  SERVICE_CASH_PENDING: 'service.cash.pending',
  /** Chauffeur a signalé espèces non reçues — notifier le passager. */
  CASH_DISPUTED: 'payment.cash.disputed',
  /** Unpaid ride follow-up: reminder to the passenger or question to the driver. */
  PAYMENT_REMINDER: 'payment.reminder',
  DRIVER_RATING_UPDATED: 'driver.rating.updated',
  DELIVERY_CREATED: 'delivery.created',
  DELIVERY_STATUS_UPDATED: 'delivery.status.updated',
  SERVICE_ASSIGNED: 'service.assigned',
  SERVICE_STATUS_UPDATED: 'service.status.updated',
  RENTAL_BOOKING: 'rental.booking',
  RENTAL_PARTNER_VEHICLE: 'rental.partner.vehicle',
  INCIDENT_CREATED: 'incident.created',
  DRIVER_JOB_ALERT: 'driver.job.alert',
  /** Coupe la sonnerie offre (app fermée) quand un autre chauffeur accepte ou le passager annule. */
  DRIVER_JOB_STOP: 'driver.job.stop',
  SCHEDULED_REMINDER: 'scheduled.reminder',
  ERRAND_CREATED: 'errand.created',
  CHAT_MESSAGE: 'chat.message',
  /** A SENGA voice call starts ringing, or stops (hang-up / refusal). */
  VOICE_CALL: 'voice.call',
  /** An ops agent took a SOS / incident in charge (the user is told). */
  INCIDENT_ACKNOWLEDGED: 'incident.acknowledged',
  /** A SOS nobody took within 2 minutes: alert the ops team again. */
  INCIDENT_ESCALATED: 'incident.escalated',
  /** A SOS / incident was closed. */
  INCIDENT_RESOLVED: 'incident.resolved',
  /** Prepaid electricity: something waits for an Enka agent (push, page closed). */
  ELECTRICITY_AGENT_ALERT: 'electricity.agent.alert',
} as const;

export type MovaEventName = (typeof MOVA_EVENTS)[keyof typeof MOVA_EVENTS];

export interface UserCreatedPayload {
  userId: string;
  phone?: string;
  role: string;
}

export interface RideCreatedPayload {
  rideId: string;
  passengerId: string;
  vehicleType: string;
  estimatedFareCdf?: number;
}

export interface RideStatusSmsPayload {
  rideId: string;
  userId: string;
  phone: string;
  status: string;
  message: string;
}

export interface PaymentCompletedPayload {
  rideId?: string;
  referenceType?: string;
  referenceId?: string;
  userId: string;
  amountCdf: number;
  method: string;
}

export interface RideCashPendingPayload {
  rideId: string;
  driverId?: string;
  passengerId?: string;
  amountCdf: number;
}

export interface ServiceCashPendingPayload {
  referenceType: string;
  referenceId: string;
  driverId?: string;
  userId?: string;
  amountCdf: number;
  /** Course parente pour RIDE_SHARE (room socket ride:). */
  rideId?: string;
}

export interface CashDisputedPayload {
  userId: string;
  amountCdf: number;
  reason?: string;
  rideId?: string;
  referenceType?: string;
  referenceId?: string;
}

export interface IncidentCreatedPayload {
  incidentId: string;
  userId: string;
  type: string;
  rideId?: string;
  referenceType?: string;
  referenceId?: string;
  lat?: number;
  lng?: number;
  isEmergency?: boolean;
}

export interface IncidentUpdatePayload {
  incidentId: string;
  userId: string;
  type: string;
  isEmergency?: boolean;
  /** Ops agent display name (acknowledged / resolved). */
  byName?: string;
  lat?: number;
  lng?: number;
  /** FRAUD_AUTO = opened by the team about a suspect: the user is not told. */
  referenceType?: string;
  /** Closing outcome text (« Le client a payé… »), shown to the reporter. */
  outcome?: string;
}

export interface DeliveryCreatedPayload {
  deliveryId: string;
  userId: string;
  type: string;
  restaurantId?: string;
  restaurantName?: string;
  restaurantOwnerUserId?: string;
  estimatedPriceCdf?: number;
}

export interface DeliveryStatusUpdatedPayload {
  deliveryId: string;
  userId: string;
  type: string;
  status: string;
  restaurantName?: string;
  restaurantOwnerUserId?: string;
  /** Why the order was cancelled (partner's refusal reason), shown to the customer. */
  reason?: string;
  /** READY_FOR_PICKUP sent again because a courier just accepted: he is on his way to the partner. */
  courierAssigned?: boolean;
}

export interface ServiceAssignedPayload {
  serviceType: 'RENTAL' | 'MOVING' | 'SCHEDULED' | 'ERRAND';
  referenceId: string;
  driverId: string;
  passengerId: string;
  summary: string;
  pickupAddress?: string;
  dropoffAddress?: string;
  pickupCity?: string;
  returnCity?: string;
  scheduledAt?: string;
}

export interface ServiceStatusUpdatedPayload {
  serviceType: 'RENTAL' | 'MOVING' | 'SCHEDULED' | 'ERRAND' | 'ELECTRICITY';
  referenceId: string;
  userId: string;
  status: string;
  /** Texte prêt à afficher (ex. code de recharge Enka) — prioritaire sur le message par défaut. */
  message?: string;
  /** Message de l'agent dans le chat de la commande (courant) : le toucher ouvre le chat. */
  chat?: boolean;
}

export interface ElectricityAgentAlertPayload {
  /** PAID: new order in the queue; TRANSFER: given to [agentUserId]; CHAT: message from the client. */
  kind: 'PAID' | 'TRANSFER' | 'CHAT';
  orderId: string;
  amountLabel: string;
  cityName: string | null;
  /** Only this agent is told (transfer, or order already taken). */
  agentUserId?: string | null;
  /** Agents attached to another city: they do not see this order. */
  excludeUserIds?: string[];
}

export type RentalBookingEventKind = 'NEW_BOOKING' | 'CONFIRMED' | 'CANCELLED' | 'LOGISTICS_ASSIGNED';

export type DriverJobKind = 'RIDE_OFFER' | 'DELIVERY_OFFER' | 'MISSION';

export interface DriverJobAlertPayload {
  jobKind: DriverJobKind;
  referenceId: string;
  driverUserIds: string[];
  title: string;
  body: string;
  pickupAddress?: string;
  pickupLat?: number;
  pickupLng?: number;
  data?: Record<string, unknown>;
}

export type DriverJobStopReason = 'taken' | 'cancelled';

/** Push data-only pour arrêter JobRing / notifs locales iOS sans bip. */
export interface DriverJobStopPayload {
  jobKind: DriverJobKind;
  referenceId: string;
  reason: DriverJobStopReason;
  driverUserIds: string[];
}

export interface RentalBookingPayload {
  kind: RentalBookingEventKind;
  inquiryId: string;
  ownerUserId: string;
  passengerId: string;
  passengerName?: string;
  passengerPhone?: string;
  vehicleName: string;
  pickupCity?: string | null;
  returnCity?: string | null;
  pickupAddress?: string | null;
  startDate: string;
  endDate: string;
  priceCdf?: number | null;
  status: string;
  logisticsSummary?: string;
}

export interface ScheduledReminderPayload {
  scheduledRideId: string;
  passengerId: string;
  driverId?: string;
  passengerPhone?: string;
  driverPhone?: string;
  reminderKind: 'DAY_BEFORE' | 'HOUR_BEFORE';
  scheduledAt: string;
  summary: string;
}

export interface ErrandCreatedPayload {
  errandId: string;
  userId: string;
  pickupAddress: string;
  pickupLat: number;
  pickupLng: number;
  estimatedPriceCdf: number;
}

export type ChatThreadKind = 'ride' | 'delivery' | 'errand' | 'rental';

export interface ChatMessagePayload {
  kind: ChatThreadKind;
  threadId: string;
  messageId: string;
  senderId: string;
  senderRole: string;
  recipientIds: string[];
  text: string;
}

export interface VoiceCallPayload {
  action: 'start' | 'stop';
  scope: 'ride' | 'delivery';
  /** Ride or delivery id. */
  threadId: string;
  /** Who started (start) or ended (stop) the call. */
  senderId: string;
  senderRole: string;
  passengerId?: string | null;
  driverId?: string | null;
  /** Same value as `ts` of the socket event: the phone rings only once per call. */
  ts: number;
}

/** Chat lines written by the voice calls (the apps look for these exact texts). */
export const VOICE_CALL_CHAT_START = 'Appel vocal SENGA — ouvrez « Appel SENGA » pour rejoindre.';
export const VOICE_CALL_CHAT_DECLINED = 'Appel vocal SENGA refusé.';
export const VOICE_CALL_CHAT_ENDED = 'Appel vocal SENGA terminé.';

export interface RentalPartnerVehiclePayload {
  vehicleId: string;
  ownerUserId: string;
  action: 'created' | 'updated' | 'deleted' | 'reviewed';
  approvalStatus?: string;
  isActive?: boolean;
}

export interface PaymentReminderPayload {
  userId: string;
  title: string;
  body: string;
  /** PASSENGER_REMINDER | DRIVER_CHECK */
  kind: string;
  rideId?: string;
  referenceType?: string;
  referenceId?: string;
  /** Also by SMS (second reminder). */
  sms?: boolean;
}
