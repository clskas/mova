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
  amountCdf: number;
  feeCdf: number;
  totalCdf: number;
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

export type ElectricityFilter = "open" | "mine" | "done" | "unpaid" | "all" | "messages";

export type ElectricitySummary = {
  day: string;
  completedCount: number;
  refundedCount: number;
  openCount: number;
  boughtCdf: number;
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
  feeMode: "FIXED" | "PERCENT" | "FREE";
  feeFixedCdf: number;
  feePercent: number;
  minAmountCdf: number;
  maxAmountCdf: number;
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

export function fetchElectricityOrders(filter: ElectricityFilter, day?: string) {
  const q = new URLSearchParams({ filter, ...(day ? { day } : {}) });
  return apiFetch<{
    agentsMode: "MULTIPLE" | "SINGLE";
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

/** Frais SENGA affichés en aperçu (même calcul que le serveur). */
export function previewFeeCdf(s: Pick<ElectricitySettings, "feeMode" | "feeFixedCdf" | "feePercent">, amountCdf: number) {
  if (s.feeMode === "FREE") return 0;
  if (s.feeMode === "PERCENT") return Math.ceil((amountCdf * s.feePercent) / 100);
  return Math.max(0, Math.round(s.feeFixedCdf));
}
