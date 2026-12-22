import { RideStatus } from '@prisma/client';

/** The driver sent a position less than this ago: his phone answers, he ends the ride himself. */
export const DRIVER_SILENT_MINUTES = 3;
/** Well past the expected end, the passenger can finish even if the driver is reachable (forgot to tap). */
const OVERDUE_MINUTES = 30;
const DEFAULT_TRIP_MINUTES = 15;

type FinishRide = {
  status: RideStatus;
  driverId: string | null;
  isShared?: boolean | null;
  acceptedAt?: Date | null;
  startedAt?: Date | null;
  durationMin?: number | null;
};

export type PassengerFinish = { allowed: boolean; reason?: string };

/**
 * Can the passenger declare « course terminée »? For a driver whose phone has no network any
 * more: his taps never arrive and the passenger stays blocked. The minimum time and the silent
 * phone keep it from being used to end a ride that has not taken place.
 */
export function passengerFinishState(ride: FinishRide, lastDriverPointAt: Date | null, now = new Date()): PassengerFinish {
  const started = ride.status === RideStatus.IN_PROGRESS;
  const open = started || ride.status === RideStatus.DRIVER_ARRIVED || ride.status === RideStatus.ACCEPTED;
  const since = (started ? ride.startedAt : null) ?? ride.acceptedAt;
  if (!open || !ride.driverId || ride.isShared || !since) {
    return { allowed: false, reason: 'Cette course ne peut pas être terminée depuis votre application.' };
  }
  const minutes = (now.getTime() - since.getTime()) / 60_000;
  const trip = Math.max(1, Math.ceil(ride.durationMin ?? DEFAULT_TRIP_MINUTES));
  // Not started on the server: the driver still had to come, so ask for the whole trip time.
  const minimum = started ? Math.max(5, Math.ceil(trip / 2)) : Math.max(15, trip);
  if (minutes < minimum) {
    return { allowed: false, reason: `Vous pourrez terminer la course vous-même dans ${Math.ceil(minimum - minutes)} min.` };
  }
  const silent =
    !lastDriverPointAt || now.getTime() - lastDriverPointAt.getTime() >= DRIVER_SILENT_MINUTES * 60_000;
  if (!silent && minutes < trip + OVERDUE_MINUTES) {
    return {
      allowed: false,
      reason: 'Votre chauffeur est connecté : demandez-lui de terminer la course sur son téléphone.',
    };
  }
  return { allowed: true };
}
