/** Liens des stores SENGA (passager et chauffeur) et lecture d'un lien de parrainage. */
export const PLAY_PASSENGER = "cd.mova.mova.passenger";
export const PLAY_DRIVER = "cd.mova.mova.driver";
export const IOS_PASSENGER = "https://apps.apple.com/app/id6818768971";
export const IOS_DRIVER = "https://apps.apple.com/app/id6818769267";

/** « sg ab-12 cd » → « SGAB12CD » ; null quand ce ne peut pas être un code. */
export function normalizeReferralCode(raw: string | null | undefined): string | null {
  const c = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return c.length >= 4 && c.length <= 16 ? c : null;
}

/** Lien Google Play ; avec un code, l'app le reçoit après l'installation (install referrer). */
export function playStoreLink(driver: boolean, code?: string | null): string {
  const id = driver ? PLAY_DRIVER : PLAY_PASSENGER;
  const base = `https://play.google.com/store/apps/details?id=${id}`;
  return code ? `${base}&referrer=${encodeURIComponent(`ref=${code}&utm_source=invite`)}` : base;
}

export function appStoreLink(driver: boolean): string {
  return driver ? IOS_DRIVER : IOS_PASSENGER;
}
