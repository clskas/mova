import { apiFetch } from "@/lib/api";

/** « Sombela nga Courant » — courant prépayé acheté au guichet Enka par un agent SENGA. */

export type ElectricityStatus =
  | "AWAITING_PAYMENT"
  | "PAID"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "REFUND_PENDING"
  | "REFUNDED"
  | "CANCELLED";

export type ElectricityOrder = {
  id: string;
  provider: string;
  status: ElectricityStatus;
  statusLabel: string;
  meterNumber: string;
  holderName: string;
  phone: string;
  /** Ville du compteur (null = commande d'une ancienne version de l'app). */
  city?: string | null;
  cityName?: string | null;
  amountCdf: number;
  feeCdf: number;
  totalCdf: number;
  /** Enka vend en dollars : montants en $ (null = ancienne commande en FC). */
  amountUsd: number | null;
  feeUsd: number | null;
  totalUsd: number | null;
  /** Taux Enka figé à la commande (FC pour 1 $). */
  rateCdfPerUsd: number | null;
  /** Monnaie choisie par le client. */
  payCurrency: "CDF" | "USD";
  outsideHours: boolean;
  rechargeCode: string | null;
  receiptPhotoUrl: string | null;
  failureReason: string | null;
  agentUserId: string | null;
  agentName: string | null;
  takenAt: string | null;
  takenByMe: boolean;
  agentShareCdf: number | null;
  /** Origine du code : guichet, portail revendeur SENGA ou recharge automatique. */
  vendSource: "COUNTER" | "RESELLER" | "API" | null;
  /** false = le SMS du code n'est pas parti (crédit SMS épuisé…). */
  codeSmsSent: boolean | null;
  /** Dernier SMS du code accepté par le fournisseur (pas une preuve de réception). */
  codeSmsAt?: string | null;
  codeSmsCount?: number;
  /** Première ouverture du code par le client dans l'app : la preuve qu'il l'a. */
  codeViewedAt?: string | null;
  /** Message prêt à envoyer par WhatsApp. */
  codeMessage: string | null;
  /** Chat ouvert (du paiement à 48 h après la fin). */
  chatOpen: boolean;
  /** Messages du client pas encore lus par un agent. */
  unreadMessages?: number;
  paidAt: string | null;
  completedAt: string | null;
  refundedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ElectricityFilter = "open" | "mine" | "done" | "unpaid" | "all" | "messages" | "history";

export type ElectricitySummary = {
  day: string;
  completedCount: number;
  refundedCount: number;
  openCount: number;
  boughtCdf: number;
  /** Acheté au guichet, en dollars (Enka encaisse en $). */
  boughtUsd: number;
  feesCdf: number;
  agentSharesCdf: number;
  /** Codes payés sur le solde SENGA chez Enka (pas sur la caisse de l'agent). */
  resellerSoldCdf: number;
  resellerCount: number;
  cashFloatMode: "ADVANCE" | "REIMBURSE";
  dailyAdvanceCdf: number;
  advanceLeftCdf: number | null;
  owedToAgentCdf: number | null;
  perAgent: { agentUserId: string; agentName: string | null; count: number; boughtCdf: number }[];
};

export type ElectricitySettings = {
  enabled: boolean;
  /** Tuile dans « Livraisons » (défaut) ou directement sur l'accueil de l'app. */
  tilePlacement: "DELIVERY" | "HOME";
  providerName: string;
  /** Taux Enka : FC pour 1 $ (0 = pas encore réglé : le service reste fermé). */
  enkaRateCdfPerUsd: number;
  /** Date de la dernière modification du taux (posée par le serveur). */
  enkaRateUpdatedAt: string | null;
  feeMode: "FIXED" | "PERCENT" | "FREE";
  /** Frais fixes SENGA en dollars. */
  feeFixedUsd: number;
  feePercent: number;
  minAmountUsd: number;
  maxAmountUsd: number;
  hoursMode: "OPEN_WITH_NOTICE" | "BLOCK_OUTSIDE";
  openDays: number[];
  openHour: number;
  closeHour: number;
  agentsMode: "MULTIPLE" | "SINGLE";
  agentPayMode: "SALARY" | "FEE_SHARE";
  agentSharePercent: number;
  cashFloatMode: "ADVANCE" | "REIMBURSE";
  dailyAdvanceCdf: number;
  /** Recharge par SENGA depuis son solde chez Enka (après accord avec Enka). */
  resellerEnabled: boolean;
  resellerMode: "PORTAL" | "API";
  resellerLowThresholdCdf: number;
  /** Villes servies (ids des zones SENGA, ex. beni) : le client choisit celle de son compteur. */
  cities: string[];
  /** Ville de chaque agent (id utilisateur → ville) ; absent = l'agent voit toutes les villes. */
  agentCities: Record<string, string>;
};

/** État du compte revendeur affiché à l'agent. */
export type ResellerStatus =
  | { enabled: false }
  | {
      enabled: true;
      mode: "PORTAL" | "API";
      autoConnected: boolean;
      balanceCdf: number;
      lowThresholdCdf: number;
      low: boolean;
    };

export type VendorEntryKind = "TOPUP" | "SALE" | "REVERSAL" | "ADJUSTMENT";

export type VendorStatement = {
  provider: string;
  balanceCdf: number;
  lowThresholdCdf: number;
  low: boolean;
  resellerEnabled: boolean;
  resellerMode: "PORTAL" | "API";
  autoConnected: boolean;
  month: { key: string; inCdf: number; outCdf: number; salesCount: number; openingCdf: number; closingCdf: number } | null;
  entries: {
    id: string;
    kind: VendorEntryKind;
    amountCdf: number;
    balanceAfterCdf: number;
    orderId: string | null;
    note: string | null;
    receiptUrl: string | null;
    createdByName: string | null;
    createdAt: string;
  }[];
};

export const VENDOR_ENTRY_LABEL: Record<VendorEntryKind, string> = {
  TOPUP: "Achat de crédit",
  SALE: "Recharge client",
  REVERSAL: "Recharge annulée (rendue)",
  ADJUSTMENT: "Correction",
};

const BASE = "/api/admin/electricity";

export function fetchElectricityOrders(filter: ElectricityFilter, day?: string, to?: string) {
  const q = new URLSearchParams({ filter, ...(day ? { day } : {}), ...(to ? { to } : {}) });
  return apiFetch<{
    agentsMode: "MULTIPLE" | "SINGLE";
    /** Ville de l'agent connecté (null = toutes les villes). */
    agentCity?: string | null;
    agentCityName?: string | null;
    /** Taux Enka des nouvelles commandes (stale = plus de 7 jours ou jamais réglé). */
    enkaRate?: { cdfPerUsd: number; updatedAt: string | null; stale: boolean };
    reseller?: ResellerStatus;
    unreadChats?: number;
    orders: ElectricityOrder[];
  }>(
    `${BASE}/orders?${q}`,
  );
}

export function fetchElectricitySummary(day?: string) {
  return apiFetch<ElectricitySummary>(`${BASE}/summary${day ? `?day=${day}` : ""}`);
}

function post<T>(path: string, body: Record<string, unknown> = {}) {
  return apiFetch<T>(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
}

export const takeElectricityOrder = (id: string) => post<ElectricityOrder>(`/orders/${id}/take`);
export const releaseElectricityOrder = (id: string) => post<ElectricityOrder>(`/orders/${id}/release`);
/** Réglages : donner la commande à un agent précis, de n'importe quelle ville. */
export const transferElectricityOrder = (id: string, toAgentId: string, toAgentName: string) =>
  post<ElectricityOrder>(`/orders/${id}/transfer`, { toAgentId, toAgentName });

export type ElectricityCityRow = {
  city: string | null;
  cityName: string;
  completedCount: number;
  refundedCount: number;
  soldCdf: number;
  soldUsd: number;
  /** Frais SENGA payés par les clients. */
  feesCdf: number;
  /** Part versée aux agents sur ces frais. */
  agentSharesCdf: number;
  /** Ce que la ville rapporte à SENGA : frais − part des agents. */
  netCdf: number;
};

export type ElectricityCityStats = {
  from: string;
  to: string;
  cities: ElectricityCityRow[];
  totals: Omit<ElectricityCityRow, "city" | "cityName">;
};

export function fetchElectricityCityStats(from?: string, to?: string) {
  const q = new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) });
  return apiFetch<ElectricityCityStats>(`${BASE}/city-stats${q.toString() ? `?${q}` : ""}`);
}
export const completeElectricityOrder = (
  id: string,
  rechargeCode: string,
  receiptPhotoUrl?: string | null,
  source: "COUNTER" | "RESELLER" = "COUNTER",
) =>
  post<ElectricityOrder>(`/orders/${id}/complete`, {
    rechargeCode,
    receiptPhotoUrl: receiptPhotoUrl ?? undefined,
    source,
  });
export const setElectricityReceiptPhoto = (id: string, receiptPhotoUrl: string) =>
  post<ElectricityOrder>(`/orders/${id}/receipt-photo`, { receiptPhotoUrl });
export type ElectricityChatMessage = {
  id: string;
  fromAgent: boolean;
  mine: boolean;
  senderName: string | null;
  text: string;
  photoUrl: string | null;
  read: boolean;
  createdAt: string;
};
export type ElectricityChat = { open: boolean; messages: ElectricityChatMessage[] };

export const fetchElectricityChat = (id: string) => apiFetch<ElectricityChat>(`${BASE}/orders/${id}/messages`);
export const sendElectricityChat = (id: string, text: string, photoUrl?: string | null) =>
  post<ElectricityChat>(`/orders/${id}/messages`, { text, ...(photoUrl ? { photoUrl } : {}) });

export const readElectricityReceipt = (id: string, receiptPhotoUrl: string) =>
  post<{ available: boolean; rechargeCode: string | null; warnings: string[]; notes?: string | null }>(
    `/orders/${id}/read-receipt`,
    { receiptPhotoUrl },
  );
export const resendElectricityCodeSms = (id: string) => post<ElectricityOrder>(`/orders/${id}/resend-sms`);

/** Lien WhatsApp vers le client avec le message du code (numéro RDC +243…). */
export function whatsappLink(phone: string, message: string) {
  const digits = phone.replace(/\D/g, "");
  const intl = digits.startsWith("243") ? digits : digits.startsWith("0") ? `243${digits.slice(1)}` : digits;
  return `https://wa.me/${intl}?text=${encodeURIComponent(message)}`;
}

export const markElectricityImpossible = (id: string, reason: string) =>
  post<ElectricityOrder>(`/orders/${id}/impossible`, { reason });

type SettingsResponse = {
  settings: ElectricitySettings;
  hoursLabel: string;
  counterOpen: boolean;
  /** La connexion automatique Enka est-elle branchée ? */
  vendorConnected?: boolean;
  /** Taux Enka absent ou pas mis à jour depuis plus de 7 jours. */
  rateStale?: boolean;
};

export function fetchElectricitySettings() {
  return apiFetch<SettingsResponse>(`${BASE}/settings`);
}

export function fetchVendorStatement(month?: string) {
  return apiFetch<VendorStatement>(`${BASE}/vendor${month ? `?month=${month}` : ""}`);
}

export const recordVendorTopup = (body: { amountCdf: number; note?: string; receiptUrl?: string; requestId: string }) =>
  post<{ balanceCdf: number; duplicate: boolean }>("/vendor/topup", body);
export const recordVendorAdjust = (body: { amountCdf: number; note: string; requestId: string }) =>
  post<{ balanceCdf: number; duplicate: boolean }>("/vendor/adjust", body);

export function saveElectricitySettings(patch: Partial<ElectricitySettings>) {
  return apiFetch<SettingsResponse>(`${BASE}/settings`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** Réduit la photo du reçu (téléphone de l'agent) avant envoi : max 1600 px, JPEG. */
async function shrinkImage(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/") || typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    return blob ?? file;
  } catch {
    return file;
  }
}

export async function uploadElectricityReceipt(file: File): Promise<string> {
  const blob = await shrinkImage(file);
  const result = await apiFetch<{ photoUrl?: string }>("/api/uploads/electricity-receipt", {
    method: "POST",
    body: JSON.stringify({ imageBase64: toBase64(await blob.arrayBuffer()), mimeType: blob.type || "image/jpeg" }),
  });
  if (!result.photoUrl) throw new Error("Photo non enregistrée — réessayez.");
  return result.photoUrl;
}

export const DAY_OPTIONS = [
  { value: 1, label: "Lun" },
  { value: 2, label: "Mar" },
  { value: 3, label: "Mer" },
  { value: 4, label: "Jeu" },
  { value: 5, label: "Ven" },
  { value: 6, label: "Sam" },
  { value: 7, label: "Dim" },
];

/** Frais SENGA en aperçu, en centimes de $ (même calcul que le serveur). */
export function previewFeeUsdCents(
  s: Pick<ElectricitySettings, "feeMode" | "feeFixedUsd" | "feePercent">,
  amountUsdCents: number,
) {
  if (s.feeMode === "FREE") return 0;
  if (s.feeMode === "PERCENT") return Math.ceil((amountUsdCents * s.feePercent) / 100);
  return Math.max(0, Math.round(s.feeFixedUsd * 100));
}

/** « 20 $ », « 20,50 $ » */
export function formatUsd(amount: number): string {
  const cents = Math.round(Math.abs(amount) * 100);
  const whole = Math.floor(cents / 100);
  const rest = cents % 100;
  const sign = amount < 0 ? "-" : "";
  return rest === 0 ? `${sign}${whole} $` : `${sign}${whole},${String(rest).padStart(2, "0")} $`;
}

/** Id de zone SENGA d'une ville (« Mbuji-Mayi » → « mbuji-mayi »). */
export function cityIdOf(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-");
}
