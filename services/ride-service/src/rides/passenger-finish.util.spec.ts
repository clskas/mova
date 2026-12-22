import { RideStatus } from '@prisma/client';
import { passengerFinishState } from './passenger-finish.util';

describe('passengerFinishState', () => {
  const now = new Date('2026-12-22T14:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  const ride = { status: RideStatus.IN_PROGRESS, driverId: 'd1', acceptedAt: ago(60), startedAt: ago(20), durationMin: 20 };

  it('allows it when the driver phone is silent and enough time has passed', () => {
    expect(passengerFinishState(ride, ago(10), now)).toEqual({ allowed: true });
    expect(passengerFinishState(ride, null, now)).toEqual({ allowed: true });
  });

  it('covers a ride whose « arrivé » and « démarrer » never reached the server', () => {
    const accepted = { ...ride, status: RideStatus.ACCEPTED, startedAt: null };
    expect(passengerFinishState({ ...accepted, acceptedAt: ago(49) }, ago(45), now).allowed).toBe(true);
    expect(passengerFinishState({ ...accepted, acceptedAt: ago(10) }, null, now).allowed).toBe(false);
  });

  it('refuses too early, or while the driver is reachable', () => {
    expect(passengerFinishState({ ...ride, startedAt: ago(3) }, null, now).allowed).toBe(false);
    expect(passengerFinishState(ride, ago(1), now).allowed).toBe(false);
    // Long overdue: the driver forgot to tap « Terminer ».
    expect(passengerFinishState({ ...ride, startedAt: ago(55) }, ago(1), now).allowed).toBe(true);
  });

  it('refuses rides without a driver, Pool rides and closed rides', () => {
    expect(passengerFinishState({ ...ride, driverId: null }, null, now).allowed).toBe(false);
    expect(passengerFinishState({ ...ride, isShared: true }, null, now).allowed).toBe(false);
    for (const status of [RideStatus.COMPLETED, RideStatus.CANCELLED, RideStatus.SEARCHING]) {
      expect(passengerFinishState({ ...ride, status }, null, now).allowed).toBe(false);
    }
  });
});
