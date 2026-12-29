import { HttpStatus } from '@nestjs/common';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';

export const PIN_TIMEOUT_MS = {
  PARCEL: 24 * 60 * 60 * 1000,
  EXPRESS: 24 * 60 * 60 * 1000,
  FOOD: 2 * 60 * 60 * 1000,
  ERRAND: 24 * 60 * 60 * 1000,
} as const;

/** Restaurant must accept a food order within this window (unpaid PENDING). */
export const FOOD_ACCEPT_TIMEOUT_MS = 30 * 60 * 1000;

/** Client must pay after restaurant accept within this window (RESTAURANT_CONFIRMED unpaid). */
export const FOOD_PAYMENT_TIMEOUT_MS = 15 * 60 * 1000;

export const UNREACHABLE_ATTEMPTS_BEFORE_RETURN = 3;
export const UNREACHABLE_DELAY_MS = 30 * 60 * 1000;

/** « Injoignable » only from the drop-off (GPS within this distance). */
export const UNREACHABLE_MAX_DISTANCE_KM = 0.5;

export type GuaranteePhase = 'BEFORE_PICKUP' | 'AFTER_PICKUP' | 'RETURN_TO_SENDER' | 'PIN_TIMEOUT';

export type EscrowSettlement = {
  action: 'REFUND' | 'PARTIAL' | 'FREEZE';
  courierFeeCdf: number;
  refundCdf: number;
  reason: string;
};

const BEFORE_PICKUP = new Set(['PENDING', 'RESTAURANT_CONFIRMED', 'READY_FOR_PICKUP', 'ASSIGNED']);

export function pinTimeoutMs(type: string): number {
  const key = type.toUpperCase() as keyof typeof PIN_TIMEOUT_MS;
  return PIN_TIMEOUT_MS[key] ?? PIN_TIMEOUT_MS.PARCEL;
}

export function cancelPhase(status: string): Exclude<GuaranteePhase, 'PIN_TIMEOUT' | 'RETURN_TO_SENDER'> {
  if (BEFORE_PICKUP.has(status) || status === 'PENDING') return 'BEFORE_PICKUP';
  return 'AFTER_PICKUP';
}

/** A courier accepted the order and the partner still has it: the handover code was not typed yet. */
export function awaitingPickupCode(d: {
  status: string;
  driverId?: string | null;
  pickupCode?: string | null;
}): boolean {
  return d.status === 'READY_FOR_PICKUP' && Boolean(d.driverId) && Boolean(d.pickupCode);
}

/** The partner may type the code: before the handover, or after the courier alone declared it. */
export function partnerCanConfirmPickup(d: {
  status: string;
  driverId?: string | null;
  pickupCode?: string | null;
  pickupConfirmedBy?: string | null;
}): boolean {
  return awaitingPickupCode(d) || (Boolean(d.pickupCode) && d.status === 'IN_TRANSIT' && d.pickupConfirmedBy === 'COURIER');
}

/**
 * Money rule of a cancel. With a courier already on his way to the partner it stays the one
 * applied since the start (the meal is cooked, the courier is moving), code typed or not.
 */
export function deliveryCancelPhase(d: { status: string; driverId?: string | null; pickupCode?: string | null }) {
  return awaitingPickupCode(d) ? ('AFTER_PICKUP' as const) : cancelPhase(d.status);
}

export const PICKUP_CODE_LOCKED_MESSAGE =
  'Trop de codes de retrait incorrects. Contactez SENGA pour confirmer la remise au livreur.';

export function isDeliveryPrepaidRequired(): boolean {
  return process.env.DELIVERY_PREPAID_REQUIRED !== 'false';
}

/**
 * Food: escrow only after restaurant accept (RESTAURANT_CONFIRMED).
 * Parcel / express: escrow as soon as the order is placed (non-cancelled).
 */
export function isDeliveryEscrowCollectible(params: {
  type: string;
  status: string;
  guaranteed?: boolean | null;
  escrowReady?: boolean | null;
  fundsFrozen?: boolean | null;
  payoutReleased?: boolean | null;
}): boolean {
  if (!params.guaranteed) return false;
  if (params.escrowReady || params.fundsFrozen || params.payoutReleased) return false;
  if (params.status === 'CANCELLED' || params.status === 'DELIVERED') return false;
  if (params.type === 'FOOD') {
    return params.status === 'RESTAURANT_CONFIRMED';
  }
  return true;
}

export function isFoodAcceptTimeoutDue(params: {
  createdAt: Date;
  now?: Date;
  timeoutMs?: number;
}): boolean {
  const now = params.now ?? new Date();
  const timeout = params.timeoutMs ?? FOOD_ACCEPT_TIMEOUT_MS;
  return now.getTime() - params.createdAt.getTime() >= timeout;
}

export function isFoodPaymentTimeoutDue(params: {
  acceptedAt: Date;
  now?: Date;
  timeoutMs?: number;
}): boolean {
  const now = params.now ?? new Date();
  const timeout = params.timeoutMs ?? FOOD_PAYMENT_TIMEOUT_MS;
  return now.getTime() - params.acceptedAt.getTime() >= timeout;
}

export type CourierSource = 'PLATFORM' | 'RESTAURANT';
export type RestaurantCourierMode = 'PLATFORM' | 'OWN' | 'HYBRID';

/** Livreur plateforme vs flotte resto : les frais de course ne vont pas dans le pool SENGA. */
export function resolveCourierSource(params: {
  restaurantCourierMode?: string | null;
  driverIsRestaurantFleet?: boolean;
}): CourierSource {
  if (params.driverIsRestaurantFleet) return 'RESTAURANT';
  if (params.restaurantCourierMode === 'OWN') return 'RESTAURANT';
  return 'PLATFORM';
}

export function driverEligibleForFoodOffer(params: {
  courierMode?: string | null;
  driverIsRestaurantFleet: boolean;
}): boolean {
  const mode = (params.courierMode ?? 'PLATFORM').toUpperCase();
  if (mode === 'OWN') return params.driverIsRestaurantFleet;
  if (mode === 'PLATFORM') return true;
  return true;
}

/**
 * Après enlèvement repas : la part resto est déjà créditée (irrévocable).
 * Le reliquat (frais + commission) paie un éventuel frais livreur ; le reste revient au client.
 */
export function settleMealCancelAfterPickup(params: {
  escrowAmountCdf: number;
  restaurantAlreadyCreditedCdf: number;
  deliveryFeeCdf: number;
}): EscrowSettlement {
  const escrow = Math.max(0, Math.round(params.escrowAmountCdf));
  const restaurantKept = Math.max(0, Math.min(escrow, Math.round(params.restaurantAlreadyCreditedCdf)));
  const remaining = Math.max(0, escrow - restaurantKept);
  const courierFeeCdf = Math.max(0, Math.min(remaining, Math.round(params.deliveryFeeCdf)));
  const refundCdf = Math.max(0, remaining - courierFeeCdf);
  return {
    action: remaining === 0 ? 'FREEZE' : 'PARTIAL',
    courierFeeCdf,
    refundCdf,
    reason:
      'Annulation après enlèvement repas : le restaurant conserve sa part (plat déjà sorti). Le livreur peut recevoir les frais ; le reliquat revient au client.',
  };
}

export function settleGuaranteedCancel(params: {
  phase: GuaranteePhase;
  escrowAmountCdf: number;
  deliveryFeeCdf: number;
  restaurantAlreadyCreditedCdf?: number;
}): EscrowSettlement {
  if (
    (params.phase === 'AFTER_PICKUP' || params.phase === 'RETURN_TO_SENDER') &&
    (params.restaurantAlreadyCreditedCdf ?? 0) > 0
  ) {
    return settleMealCancelAfterPickup({
      escrowAmountCdf: params.escrowAmountCdf,
      restaurantAlreadyCreditedCdf: params.restaurantAlreadyCreditedCdf ?? 0,
      deliveryFeeCdf: params.deliveryFeeCdf,
    });
  }
  const escrow = Math.max(0, Math.round(params.escrowAmountCdf));
  const deliveryFee = Math.max(0, Math.min(escrow, Math.round(params.deliveryFeeCdf)));

  if (params.phase === 'PIN_TIMEOUT') {
    return {
      action: 'FREEZE',
      courierFeeCdf: 0,
      refundCdf: 0,
      reason:
        'Délai PIN dépassé : fonds gelés pour le support. Aucun versement automatique au livreur.',
    };
  }

  if (params.phase === 'BEFORE_PICKUP') {
    return {
      action: 'REFUND',
      courierFeeCdf: 0,
      refundCdf: escrow,
      reason: 'Annulation avant enlèvement : remboursement intégral du séquestre (wallet interne).',
    };
  }

  const courierFeeCdf = deliveryFee;
  const refundCdf = Math.max(0, escrow - courierFeeCdf);
  const reason =
    params.phase === 'RETURN_TO_SENDER'
      ? 'Destinataire injoignable (3 tentatives + 30 min) : retour expéditeur. Le livreur reçoit les frais de course ; le reliquat (marchandises) revient au client.'
      : 'Annulation après enlèvement : le livreur reçoit les frais de livraison ; les marchandises / le reliquat reviennent au client.';
  return { action: 'PARTIAL', courierFeeCdf, refundCdf, reason };
}

export function assertEscrowAllowsDispatch(params: {
  guaranteed?: boolean | null;
  escrowReady?: boolean | null;
  fundsFrozenAt?: Date | null;
  escrowAmountCdf?: number | null;
  estimatedPriceCdf?: number | null;
}): void {
  if (!params.guaranteed) return;
  if (params.fundsFrozenAt) {
    throw new MovaHttpException(MovaErrorCode.DELIVERY_FUNDS_FROZEN);
  }
  const due = params.escrowAmountCdf ?? params.estimatedPriceCdf ?? 0;
  if (!params.escrowReady || due <= 0) {
    throw new MovaHttpException(MovaErrorCode.DELIVERY_ESCROW_REQUIRED, HttpStatus.CONFLICT);
  }
}

export function assertPinMatches(expected: string | null | undefined, provided: string | null | undefined): boolean {
  const want = String(expected ?? '').trim();
  const got = String(provided ?? '').trim();
  return Boolean(want) && want === got;
}

export function isPinTimeoutDue(params: {
  type: string;
  status: string;
  fundsFrozenAt?: Date | null;
  payoutReleasedAt?: Date | null;
  inTransitSince?: Date | null;
  now?: Date;
}): boolean {
  if (params.fundsFrozenAt || params.payoutReleasedAt) return false;
  const active = params.status === 'IN_TRANSIT' || params.status === 'COMPLETED';
  if (!active || !params.inTransitSince) return false;
  const now = params.now ?? new Date();
  return now.getTime() - params.inTransitSince.getTime() >= pinTimeoutMs(params.type);
}

export function shouldReturnToSender(params: {
  unreachableAttempts: number;
  firstUnreachableAt?: Date | null;
  now?: Date;
}): boolean {
  if (params.unreachableAttempts < UNREACHABLE_ATTEMPTS_BEFORE_RETURN) return false;
  if (!params.firstUnreachableAt) return false;
  const now = params.now ?? new Date();
  return now.getTime() - params.firstUnreachableAt.getTime() >= UNREACHABLE_DELAY_MS;
}

/**
 * Wrong receipt codes allowed before the courier is locked out. The code has 4 digits:
 * without a limit a courier could try them all and get paid without delivering.
 */
export const MAX_RECEIPT_PIN_ATTEMPTS = 5;

export function receiptPinLocked(attempts: number | null | undefined): boolean {
  return (attempts ?? 0) >= MAX_RECEIPT_PIN_ATTEMPTS;
}

export const RECEIPT_PIN_LOCKED_MESSAGE =
  'Trop de codes incorrects. Demandez au client de confirmer la réception dans son application, ou contactez SENGA.';

/** Same object without the customer's receipt code (for the courier, offers, partners). */
export function withoutReceiptPin<T extends object>(value: T): T {
  const copy = { ...(value as Record<string, unknown>) };
  if ('deliveryPin' in copy) copy.deliveryPin = null;
  if ('completionPin' in copy) copy.completionPin = null;
  return copy as T;
}
