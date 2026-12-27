import { computeOtpDeliveryStats, lubumbashiDay, otpOperatorForPhone } from './otp-delivery-stats';

const at = (iso: string) => new Date(iso);
const FROM = at('2026-12-17T00:00:00Z');
const TO = at('2026-12-18T12:00:00Z');
const NOW = at('2026-12-18T12:00:00Z');
const TRACKING = at('2026-12-17T00:00:00Z');

describe('otp-delivery-stats', () => {
  it('maps RDC prefixes to operators', () => {
    expect(otpOperatorForPhone('+243812345678')).toBe('VODACOM');
    expect(otpOperatorForPhone('+243971234567')).toBe('AIRTEL');
    expect(otpOperatorForPhone('+243961234567')).toBe('AIRTEL');
    expect(otpOperatorForPhone('+243841234567')).toBe('ORANGE');
    expect(otpOperatorForPhone('0901234567')).toBe('AFRICELL');
    expect(otpOperatorForPhone('+33612345678')).toBe('AUTRE');
  });

  it('uses the Lubumbashi day', () => {
    expect(lubumbashiDay(at('2026-12-17T23:30:00Z'))).toBe('2026-12-18');
  });

  it('counts a received code, a lost one and resends within one attempt', () => {
    const rows = [
      // Vodacom: asks, asks again 3 min later, types the code 2 min after.
      { phone: '+243812345678', createdAt: at('2026-12-17T08:00:00Z'), verifiedAt: null },
      { phone: '+243812345678', createdAt: at('2026-12-17T08:03:00Z'), verifiedAt: at('2026-12-17T08:05:00Z') },
      // Airtel: asks twice, never types anything → one lost attempt with one resend.
      { phone: '+243971234567', createdAt: at('2026-12-17T09:00:00Z'), verifiedAt: null },
      { phone: '+243971234567', createdAt: at('2026-12-17T09:01:00Z'), verifiedAt: null },
      // Orange: two codes issued in the same second = one request.
      { phone: '+243841234567', createdAt: at('2026-12-17T10:00:00.100Z'), verifiedAt: at('2026-12-17T10:00:40Z') },
      { phone: '+243841234567', createdAt: at('2026-12-17T10:00:00.200Z'), verifiedAt: null },
      // E-mail codes are not SMS.
      { phone: 'client@example.com', createdAt: at('2026-12-17T10:00:00Z'), verifiedAt: null },
    ];
    const s = computeOtpDeliveryStats(rows, FROM, TO, TRACKING, NOW);
    expect(s.byOperator.VODACOM).toMatchObject({ attempts: 1, received: 1, lost: 0, resends: 1, medianMinutesToUse: 5, successPct: 100 });
    expect(s.byOperator.AIRTEL).toMatchObject({ attempts: 1, received: 0, lost: 1, resends: 1, successPct: 0 });
    expect(s.byOperator.ORANGE).toMatchObject({ attempts: 1, received: 1, resends: 0 });
    expect(s.total).toMatchObject({ attempts: 3, received: 2, lost: 1, successPct: 66.7 });
    expect(s.byDay).toHaveLength(1);
    expect(s.byDay[0].day).toBe('2026-12-17');
  });

  it('splits requests more than 15 minutes apart into two attempts', () => {
    const rows = [
      { phone: '+243812345678', createdAt: at('2026-12-17T08:00:00Z'), verifiedAt: null },
      { phone: '+243812345678', createdAt: at('2026-12-17T08:30:00Z'), verifiedAt: at('2026-12-17T08:31:00Z') },
    ];
    const s = computeOtpDeliveryStats(rows, FROM, TO, TRACKING, NOW);
    expect(s.byOperator.VODACOM).toMatchObject({ attempts: 2, received: 1, lost: 1, resends: 0 });
  });

  it('does not count a code still valid as lost', () => {
    const rows = [{ phone: '+243812345678', createdAt: at('2026-12-18T11:55:00Z'), verifiedAt: null }];
    const s = computeOtpDeliveryStats(rows, FROM, TO, TRACKING, NOW);
    expect(s.total.attempts).toBe(0);
  });

  it('ignores rows from before tracking started, and everything when tracking never started', () => {
    const rows = [{ phone: '+243812345678', createdAt: at('2026-12-17T08:00:00Z'), verifiedAt: null }];
    expect(computeOtpDeliveryStats(rows, FROM, TO, at('2026-12-17T09:00:00Z'), NOW).total.attempts).toBe(0);
    const none = computeOtpDeliveryStats(rows, FROM, TO, null, NOW);
    expect(none.total.attempts).toBe(0);
    expect(none.trackingSince).toBeNull();
  });
});
