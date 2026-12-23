/** Second code asked by the server (HTTP 428) before a sensitive action of the admin. */
export type ConfirmChallenge = {
  challengeId: string;
  otpChannel: "sms" | "email" | "pin";
  destinationMasked: string;
  canEmail: boolean;
  label?: string;
  mockCode?: string;
};

/** Resolves with the 6 digits, "email" (send it by e-mail instead), or null (cancelled). */
export type ConfirmAsker = (challenge: ConfirmChallenge, error: string | null) => Promise<string | null>;

let asker: ConfirmAsker | null = null;

export function registerConfirmAsker(fn: ConfirmAsker | null) {
  asker = fn;
}

export async function askConfirmCode(challenge: ConfirmChallenge, error: string | null): Promise<string | null> {
  return asker ? asker(challenge, error) : null;
}
