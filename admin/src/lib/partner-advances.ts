import { apiFetch } from "@/lib/api";

/** Avances SENGA chez les partenaires : argent déposé pour acheter les produits des commandes. */

export type PartnerAdvanceAccount = {
  restaurantId: string;
  restaurantName: string;
  enabled: boolean;
  balanceCdf: number;
  lowThresholdCdf: number;
  negativeLimitCdf: number;
  low: boolean;
  owedToPartnerCdf: number;
  updatedAt: string;
  /** Dépôts pas encore confirmés par le partenaire. */
  unconfirmedDeposits?: number;
  /** Dépôts contestés par le partenaire. */
  disputedDeposits?: number;
};

export type PartnerAdvanceEntryKind = "DEPOSIT" | "PURCHASE" | "ADJUSTMENT" | "WITHDRAWAL";

export type PartnerAdvanceEntry = {
  id: string;
  kind: PartnerAdvanceEntryKind;
  amountCdf: number;
  balanceAfterCdf: number;
  deliveryId: string | null;
  method: string | null;
  note: string | null;
  receiptUrl: string | null;
  createdByName: string | null;
  /** Dépôt : réponse du partenaire dans son portail. */
  partnerStatus?: "PENDING" | "CONFIRMED" | "DISPUTED" | null;
  partnerRespondedAt?: string | null;
  partnerResponseNote?: string | null;
  createdAt: string;
};

export type PartnerAdvanceMonth = { key: string; inCdf: number; outCdf: number; openingCdf: number; closingCdf: number };

export const ENTRY_LABEL: Record<PartnerAdvanceEntryKind, string> = {
  DEPOSIT: "Dépôt",
  PURCHASE: "Commande payée par l’avance",
  ADJUSTMENT: "Correction",
  WITHDRAWAL: "Argent repris",
};

export const DEPOSIT_METHODS = [
  { value: "CASH", label: "Espèces" },
  { value: "MOBILE_MONEY", label: "Mobile Money" },
  { value: "BANK", label: "Virement bancaire" },
  { value: "OTHER", label: "Autre" },
];

const BASE = "/api/admin/partner-advances";

export function fetchPartnerAdvances() {
  return apiFetch<{
    accounts: PartnerAdvanceAccount[];
    totals: { balanceCdf: number; owedToPartnersCdf: number; lowCount: number };
  }>(BASE);
}

export function fetchPartnerAdvance(restaurantId: string, month?: string) {
  const q = month ? `?month=${encodeURIComponent(month)}` : "";
  return apiFetch<{ account: PartnerAdvanceAccount | null; month: PartnerAdvanceMonth | null; entries: PartnerAdvanceEntry[] }>(
    `${BASE}/${encodeURIComponent(restaurantId)}${q}`,
  );
}

export function fetchAdvancePartners() {
  return apiFetch<{ id: string; name: string; commerceType: string | null }[]>(`${BASE}/partners`);
}

export function savePartnerAdvanceSettings(
  restaurantId: string,
  patch: Partial<Pick<PartnerAdvanceAccount, "restaurantName" | "enabled" | "lowThresholdCdf" | "negativeLimitCdf">>,
) {
  return apiFetch<PartnerAdvanceAccount>(`${BASE}/${encodeURIComponent(restaurantId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

function post(path: string, body: Record<string, unknown>) {
  return apiFetch<{ account: PartnerAdvanceAccount; duplicate?: boolean }>(`${BASE}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Clé unique d'un formulaire : un double clic n'enregistre qu'une fois. */
export function newRequestId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export const depositAdvance = (id: string, body: { amountCdf: number; method: string; note?: string; receiptUrl?: string; requestId: string }) =>
  post(`/${encodeURIComponent(id)}/deposit`, body);

export const withdrawAdvance = (id: string, body: { amountCdf: number; note?: string; receiptUrl?: string; requestId: string }) =>
  post(`/${encodeURIComponent(id)}/withdraw`, body);

export const adjustAdvance = (id: string, body: { amountCdf: number; note: string; deliveryId?: string; requestId: string }) =>
  post(`/${encodeURIComponent(id)}/adjust`, body);

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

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

/** Photo du reçu signé par le partenaire (stockage privé). */
export async function uploadAdvanceReceipt(file: File): Promise<string> {
  const blob = await shrinkImage(file);
  const result = await apiFetch<{ photoUrl?: string }>("/api/uploads/advance-receipt", {
    method: "POST",
    body: JSON.stringify({ imageBase64: toBase64(await blob.arrayBuffer()), mimeType: blob.type || "image/jpeg" }),
  });
  if (!result.photoUrl) throw new Error("Photo non enregistrée — réessayez.");
  return result.photoUrl;
}

/** Mois en cours à Kinshasa (UTC+1), « AAAA-MM ». */
export function currentKinshasaMonth() {
  const d = new Date(Date.now() + 3_600_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
