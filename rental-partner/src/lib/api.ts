import { authHeaders } from "./auth";
import { PUBLIC_API_BASE } from "./public-api-base";
import { sanitizeUserMessage } from "./user-messages";

const API_BASE = PUBLIC_API_BASE;

export function getApiBase() {
  return API_BASE;
}

/** Dollar rate (FC for 1 $): the partner's own one, else the SENGA one. */
export type PartnerUsdRate = { own: number | null; senga: number; effective: number; enabled: boolean };

export type PartnerProfile = {
  usdRate?: PartnerUsdRate;
  userId: string;
  id?: string;
  name?: string;
  businessName?: string;
  city?: string;
  address?: string;
  lat?: number;
  lng?: number;
  phone?: string;
  vehicleCounts?: { pending?: number; approved?: number; rejected?: number };
  pendingBookings?: number;
  kycStatus?: string;
  partnerType?: "COMPANY" | "INDIVIDUAL";
  canOperate?: boolean;
  documentsReminder?: {
    active?: boolean;
    blocked?: boolean;
    message?: string;
    daysRemaining?: number | null;
    hoursRemaining?: number | null;
  };
  needsProfileSetup?: boolean;
};

export type PartnerBooking = {
  id: string;
  status: string;
  statusLabel?: string;
  vehicleName?: string;
  vehicleId?: string | null;
  passengerName?: string;
  passengerPhone?: string;
  pickupCity?: string | null;
  returnCity?: string | null;
  pickupAddress?: string | null;
  startDate?: string;
  endDate?: string;
  rentalPeriod?: string;
  priceCdf?: number | null;
  subtotalGrossCdf?: number | null;
  partnerDiscountCdf?: number | null;
  promoCode?: string | null;
  displayAmountCdf?: number | null;
  displayAmountLabel?: string;
  ownerNetCdf?: number | null;
  notes?: string | null;
  createdAt?: string;
  driverId?: string | null;
  movaDriverId?: string | null;
  logisticsMode?: string;
  logisticsModeLabel?: string;
  needsMovaLogistics?: boolean;
  passengerDriverName?: string | null;
  passengerDriverPhone?: string | null;
  ownerDriverName?: string | null;
  ownerDriverPhone?: string | null;
  nextStepHint?: string | null;
  remainingLabel?: string | null;
  paymentReady?: boolean;
  canConfirmCash?: boolean;
  isPaid?: boolean;
  checkInAt?: string | null;
  checkOutAt?: string | null;
  depositStatus?: string | null;
  depositHeldCdf?: number | null;
  movaDriverRequestedAt?: string | null;
};

export type PartnerVehicle = {
  id: string;
  name: string;
  make?: string;
  model?: string;
  category: string;
  categoryLabel?: string;
  city?: string;
  dailyRateCdf: number;
  /** Daily rate in dollars when the partner priced it in $. */
  dailyRateUsd?: number | null;
  hourlyRateCdf?: number | null;
  depositCdf?: number;
  seats?: number;
  transmission?: string;
  ownerName?: string;
  ownerContactPhone?: string;
  features?: string[];
  imageUrl?: string | null;
  photoUrls?: string[] | null;
  description?: string | null;
  isActive?: boolean;
  approvalStatus?: "PENDING" | "APPROVED" | "REJECTED";
  approvalStatusLabel?: string;
  createdAt?: string;
};

function extractErrorMessage(data: Record<string, unknown>, status: number): string {
  const err = data?.error;
  if (err && typeof err === "object" && err !== null && "message" in err) {
    const raw = (err as { message?: unknown }).message;
    if (Array.isArray(raw)) return sanitizeUserMessage(raw.join(", "));
    return sanitizeUserMessage(raw);
  }
  return sanitizeUserMessage(data?.message ?? `Erreur ${status}`);
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(),
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    throw new Error("Réseau indisponible. Vérifiez votre connexion.");
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(extractErrorMessage(data, res.status));
  }
  return data as T;
}

export function formatCdf(amount?: number) {
  if (amount == null) return "—";
  return `${amount.toLocaleString("fr-CD")} FC`;
}

export function mediaUrl(path?: string | null): string | null {
  if (!path?.trim()) return null;
  const trimmed = path.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  return `${API_BASE}${trimmed.startsWith("/") ? trimmed : `/${trimmed}`}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

export function fetchProfile() {
  return apiFetch<PartnerProfile>("/api/rental-partner/profile");
}

/** null = back to the SENGA rate. */
export function updateUsdRate(rateCdfPerUsd: number | null) {
  return apiFetch<PartnerUsdRate>("/api/rental-partner/usd-rate", {
    method: "PATCH",
    body: JSON.stringify({ rateCdfPerUsd }),
  });
}

export function updateRentalBusiness(data: {
  businessName?: string;
  city?: string;
  address?: string;
  lat?: number;
  lng?: number;
  completeSetup?: boolean;
}) {
  return apiFetch<{
    id: string;
    businessName: string;
    name?: string;
    city?: string;
    address?: string;
    lat?: number;
    lng?: number;
    needsProfileSetup?: boolean;
  }>("/api/rental-partner/profile", { method: "PATCH", body: JSON.stringify(data) });
}

export function completeRentalProfile(data: {
  businessName: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
}) {
  return updateRentalBusiness({ ...data, completeSetup: true });
}

export function fetchVehicles(params?: { q?: string; status?: string; city?: string }) {
  const sp = new URLSearchParams();
  if (params?.q) sp.set("q", params.q);
  if (params?.status) sp.set("status", params.status);
  if (params?.city) sp.set("city", params.city);
  const q = sp.toString() ? `?${sp.toString()}` : "";
  return apiFetch<PartnerVehicle[]>(`/api/rental-partner/vehicles${q}`);
}

export function fetchVehicle(id: string) {
  return apiFetch<PartnerVehicle>(`/api/rental-partner/vehicles/${id}`);
}

export function submitVehicle(data: Record<string, unknown>) {
  return apiFetch<PartnerVehicle>("/api/rental-partner/vehicles", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/** Claude drafts the listing text from the form and its photos; the partner edits it. */
export function describeVehicle(data: Record<string, unknown>) {
  return apiFetch<{
    available: boolean;
    description?: string;
    descriptionEn?: string;
    highlights?: string[];
    missing?: string[];
    photosMatchVehicle?: boolean;
    message?: string;
  }>("/api/rental-partner/vehicles/describe", { method: "POST", body: JSON.stringify(data) });
}

export function updateVehicle(id: string, data: Record<string, unknown>) {
  return apiFetch<PartnerVehicle>(`/api/rental-partner/vehicles/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export function deleteVehicle(id: string) {
  return apiFetch<{ id: string; isActive: boolean; message?: string }>(`/api/rental-partner/vehicles/${id}`, {
    method: "DELETE",
  });
}

export async function uploadVehiclePhoto(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(bytes);
  const mimeType = file.type || "image/jpeg";
  const result = await apiFetch<{ photoUrl?: string }>("/api/rental-partner/vehicle-photo", {
    method: "POST",
    body: JSON.stringify({ imageBase64: base64, mimeType }),
  });
  if (!result.photoUrl) throw new Error("Impossible d'enregistrer la photo.");
  return result.photoUrl;
}

export type KycChecklistItem = {
  type: string;
  label: string;
  required: boolean;
  uploaded: boolean;
  status?: string | null;
  notes?: string | null;
  url?: string | null;
  documentId?: string | null;
};

export type RentalKycDossier = {
  kycStatus?: string;
  kycNotes?: string | null;
  partnerType?: "COMPANY" | "INDIVIDUAL";
  nif?: string | null;
  rccm?: string | null;
  payoutProvider?: string | null;
  payoutPhone?: string | null;
  phone?: string | null;
  phoneVerified?: boolean;
  canOperate?: boolean;
  pinConfigured?: boolean;
  activationPinVerified?: boolean;
  needsActivationPin?: boolean;
  requiredComplete?: boolean;
  checklist?: KycChecklistItem[];
};

export function fetchKyc() {
  return apiFetch<RentalKycDossier>("/api/rental-partner/kyc");
}

export function updateKycProfile(data: {
  partnerType?: "COMPANY" | "INDIVIDUAL";
  nif?: string;
  rccm?: string;
  payoutProvider?: string;
  payoutPhone?: string;
}) {
  return apiFetch<RentalKycDossier>("/api/rental-partner/kyc", {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function uploadKycDocument(type: string, file: File) {
  const bytes = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(bytes);
  return apiFetch<RentalKycDossier>("/api/rental-partner/kyc/document", {
    method: "POST",
    body: JSON.stringify({ type, imageBase64: base64, mimeType: file.type || "image/jpeg" }),
  });
}

export function fetchBookings(params?: {
  status?: string;
  vehicleId?: string;
  from?: string;
  to?: string;
  q?: string;
  skip?: number;
  take?: number;
}) {
  const sp = new URLSearchParams();
  if (params?.status) sp.set("status", params.status);
  if (params?.vehicleId) sp.set("vehicleId", params.vehicleId);
  if (params?.from) sp.set("from", params.from);
  if (params?.to) sp.set("to", params.to);
  if (params?.q) sp.set("q", params.q);
  if (params?.skip != null) sp.set("skip", String(params.skip));
  if (params?.take != null) sp.set("take", String(params.take));
  const q = sp.toString() ? `?${sp.toString()}` : "";
  return apiFetch<{ data: PartnerBooking[]; pagination?: { skip: number; take: number; total: number } }>(
    `/api/rental-partner/bookings${q}`,
  );
}

export type PartnerEarnings = {
  balanceCdf: number;
  formattedBalance: string;
  walletAvailable?: boolean;
  walletMessage?: string;
  withdrawableCdf?: number;
  cashEarningsCdf?: number;
  recentCredits: { id: string; amountCdf: number; description?: string; reference?: string; createdAt: string }[];
};

export function fetchEarnings() {
  return apiFetch<PartnerEarnings>("/api/rental-partner/earnings");
}

export type WalletWithdrawResult = {
  success?: boolean;
  message?: string;
  balanceCdf?: number;
  formattedBalance?: string;
  skipOtp?: boolean;
  otpRequired?: boolean;
  /** Withdrawal to another number without SMS codes: the 6 digits are the account PIN. */
  pinRequired?: boolean;
};

export function requestWithdrawOtp(data: { amountCdf: number; provider: string; phone: string }) {
  return apiFetch<WalletWithdrawResult>("/api/wallet/withdraw/otp", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function withdrawPartnerWallet(data: {
  amountCdf: number;
  provider: string;
  phone: string;
  otp?: string;
}) {
  return apiFetch<WalletWithdrawResult>("/api/wallet/withdraw", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function topUpPartnerWallet(data: { amountCdf: number; provider: string; phone: string }) {
  return apiFetch<WalletWithdrawResult>("/api/wallet/top-up", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function fetchEarningsReport(params?: { from?: string; to?: string; q?: string; skip?: number; take?: number }) {
  const sp = new URLSearchParams();
  if (params?.from) sp.set("from", params.from);
  if (params?.to) sp.set("to", params.to);
  if (params?.q) sp.set("q", params.q);
  if (params?.skip != null) sp.set("skip", String(params.skip));
  if (params?.take != null) sp.set("take", String(params.take));
  const q = sp.toString() ? `?${sp.toString()}` : "";
  return apiFetch<import("./partner-reports").PartnerEarningsReport>(`/api/rental-partner/earnings/report${q}`);
}

export type RentalDashboard = {
  partnerName: string;
  kpis: {
    balanceCdf: number;
    formattedBalance: string;
    walletAvailable?: boolean;
    walletMessage?: string;
    revenueTodayCdf: number;
    revenueMonthCdf: number;
    pendingBookings: number;
    activeBookings: number;
    completedMonthCount: number;
    vehicleCounts: { pending?: number; approved?: number; rejected?: number };
  };
  recentBookings: PartnerBooking[];
};

export function fetchDashboard() {
  return apiFetch<RentalDashboard>("/api/rental-partner/dashboard");
}

export function fetchAnalytics(opts?: { days?: number; from?: string; to?: string }) {
  const params = new URLSearchParams();
  if (opts?.days) params.set("days", String(opts.days));
  if (opts?.from) params.set("from", opts.from);
  if (opts?.to) params.set("to", opts.to);
  const q = params.toString();
  return apiFetch<{
    period: { from: string; to: string; days: number };
    kpis: {
      bookings: number;
      pending: number;
      confirmed: number;
      completed: number;
      revenueCdf: number;
      avgTicketCdf: number;
      avgConfirmHours: number | null;
      confirmRate: number | null;
    };
    topVehicles: Array<{ name: string; bookings: number; revenueCdf: number }>;
    alerts: string[];
  }>(`/api/rental-partner/analytics${q ? `?${q}` : ""}`);
}

export function fetchPartnerInbox() {
  return apiFetch<{ counts: { total: number }; items: Array<{ id: string; kind: string; title: string; href: string; meta?: string }> }>(
    "/api/rental-partner/inbox",
  );
}

export function fetchCalendar(opts?: { from?: string; to?: string }) {
  const params = new URLSearchParams();
  if (opts?.from) params.set("from", opts.from);
  if (opts?.to) params.set("to", opts.to);
  const q = params.toString();
  return apiFetch<{
    period: { from: string; to: string };
    vehicles: Array<{ id: string; name: string; city?: string }>;
    bookings: Array<{ id: string; vehicleId?: string | null; status: string; startDate: string; endDate: string }>;
    blocks: Array<{ id: string; vehicleId: string; startDate: string; endDate: string; reason?: string | null }>;
  }>(`/api/rental-partner/calendar${q ? `?${q}` : ""}`);
}

export function createCalendarBlock(body: { vehicleId: string; startDate: string; endDate: string; reason?: string }) {
  return apiFetch("/api/rental-partner/calendar/blocks", { method: "POST", body: JSON.stringify(body) });
}

export function deleteCalendarBlock(id: string) {
  return apiFetch(`/api/rental-partner/calendar/blocks/${id}`, { method: "DELETE" });
}

export function fetchQuality(opts?: { days?: number; from?: string; to?: string }) {
  const params = new URLSearchParams();
  if (opts?.days) params.set("days", String(opts.days));
  if (opts?.from) params.set("from", opts.from);
  if (opts?.to) params.set("to", opts.to);
  const q = params.toString();
  return apiFetch<{
    kpis: Record<string, number | null>;
    sla: { avgConfirmHours: number | null; confirmRate: number | null; pending: number; noShows: number; alert: boolean };
    alerts: string[];
    period: { from: string; to: string; days: number };
  }>(`/api/rental-partner/quality${q ? `?${q}` : ""}`);
}

export function checkInBooking(id: string, body: { km?: number; photos?: string[]; signature?: string; holdDeposit?: boolean }) {
  return apiFetch(`/api/rental-partner/bookings/${id}/check-in`, { method: "POST", body: JSON.stringify(body) });
}

export function checkOutBooking(id: string, body: { km?: number; photos?: string[]; signature?: string; pin?: string }) {
  return apiFetch(`/api/rental-partner/bookings/${id}/check-out`, { method: "POST", body: JSON.stringify(body) });
}

export function updateDeposit(id: string, body: { status: string; note?: string; heldCdf?: number }) {
  return apiFetch(`/api/rental-partner/bookings/${id}/deposit`, { method: "PATCH", body: JSON.stringify(body) });
}

export function requestMovaDriver(id: string) {
  return apiFetch(`/api/rental-partner/bookings/${id}/request-mova-driver`, { method: "POST", body: "{}" });
}

export function fetchBooking(id: string) {
  return apiFetch<PartnerBooking>(`/api/rental-partner/bookings/${id}`);
}

export function updateBookingStatus(id: string, action: "acknowledge" | "confirm" | "decline" | "start" | "return") {
  return apiFetch<PartnerBooking>(`/api/rental-partner/bookings/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ action }),
  });
}

export function confirmBookingCash(id: string) {
  return apiFetch<PartnerBooking>(`/api/rental-partner/bookings/${id}/cash/confirm`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function updateBookingLogistics(
  id: string,
  data: { logisticsMode: "SELF_PASSENGER" | "OWNER_DRIVER"; ownerDriverName?: string; ownerDriverPhone?: string },
) {
  return apiFetch<PartnerBooking>(`/api/rental-partner/bookings/${id}/logistics`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export function formatDate(iso?: string) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "numeric" });
}

export function formatDateTime(iso?: string) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("fr-FR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export type PartnerPromo = {
  id: string;
  code: string;
  discountPercent?: number | null;
  discountCdf?: number | null;
  maxUses?: number | null;
  usedCount?: number;
  validUntil?: string | null;
  isActive?: boolean;
  scope?: string;
  absorbedBy?: string;
  partnerAbsorbPercent?: number | null;
};

export function fetchPromos() {
  return apiFetch<{ promos: PartnerPromo[] }>("/api/rental-partner/promos");
}

export function createPromo(data: {
  code: string;
  discountPercent?: number;
  discountCdf?: number;
  maxUses?: number;
  validUntil?: string;
  absorbedBy?: string;
  partnerAbsorbPercent?: number;
}) {
  return apiFetch<PartnerPromo>("/api/rental-partner/promos", { method: "POST", body: JSON.stringify(data) });
}

export function updatePromo(id: string, data: Partial<{ isActive: boolean; maxUses: number; validUntil: string }>) {
  return apiFetch<PartnerPromo>(`/api/rental-partner/promos/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export async function downloadBookingReceiptPdf(bookingId: string) {
  const res = await fetch(`${API_BASE}/api/rental-partner/bookings/${bookingId}/receipt/pdf`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(extractErrorMessage(data, res.status));
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `mova-booking-${bookingId.slice(0, 8)}.pdf`;
  a.click();
  URL.revokeObjectURL(url);
}

export type ChatMessagePayload = {
  id?: string;
  text?: string;
  senderRole?: string;
  ts?: number;
};

export function fetchRentalChat(inquiryId: string) {
  return apiFetch<{ inquiryId?: string; messages: ChatMessagePayload[] }>(`/api/rental/inquiries/${inquiryId}/chat`);
}

export function sendRentalChat(inquiryId: string, text: string) {
  return apiFetch<ChatMessagePayload>(`/api/rental/inquiries/${inquiryId}/chat`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export type Publicite = {
  id: string;
  titre: string;
  imageUrl: string;
  lien?: string | null;
  description?: string | null;
};

export type CompanyContact = {
  id?: string;
  name?: string;
  title?: string | null;
  department?: string | null;
  phone?: string | null;
  email?: string | null;
  notes?: string | null;
};

function parseCompanyContacts(raw: unknown): CompanyContact[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
      ? (raw as { data: unknown[] }).data
      : [];
  return list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item) => ({
      id: String(item.id ?? ""),
      name: String(item.name ?? "Contact"),
      title: item.title ? String(item.title) : null,
      department: item.department ? String(item.department) : null,
      phone: item.phone ? String(item.phone) : null,
      email: item.email ? String(item.email) : null,
      notes: item.notes ? String(item.notes) : null,
    }));
}

export async function fetchCompanyContacts(): Promise<CompanyContact[]> {
  try {
    const res = await fetch(`${API_BASE}/api/company-contacts`);
    if (!res.ok) return [];
    return parseCompanyContacts(await res.json());
  } catch {
    return [];
  }
}

export async function fetchActivePublicites(cible?: string): Promise<Publicite[]> {
  const q = cible ? `?cible=${encodeURIComponent(cible)}` : "";
  try {
    const res = await fetch(`${API_BASE}/api/publicites${q}`);
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Publicite[] };
    return Array.isArray(body.data) ? body.data : [];
  } catch {
    return [];
  }
}
