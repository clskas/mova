"use client";

import { useEffect, useState } from "react";

type ModalProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  wide?: boolean;
};

export function Modal({
  open,
  onClose,
  title,
  children,
  wide,
  footer,
}: ModalProps & { footer?: React.ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/40 overflow-y-auto overscroll-contain" onClick={onClose}>
      <div
        className={`bg-white rounded-t-2xl sm:rounded-2xl shadow-xl w-full ${wide ? "max-w-2xl" : "max-w-lg"} max-h-[min(92dvh,92vh)] min-h-0 flex flex-col my-0 sm:my-auto`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b shrink-0">
          <h2 className="text-lg font-semibold text-[#1A1A2E]">{title}</h2>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none" aria-label="Fermer">×</button>
        </div>
        <div className="p-6 overflow-y-auto flex-1 min-h-0 overscroll-contain">
          {children}
        </div>
        {footer ? (
          <div className="shrink-0 border-t bg-white px-6 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

type ConfirmProps = {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  loading?: boolean;
  requireMatch?: string[];
  typedLabel?: string;
};

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = "Confirmer",
  danger,
  loading,
  requireMatch,
  typedLabel,
}: ConfirmProps) {
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (!open) setTyped("");
  }, [open]);
  const matches =
    !requireMatch?.length ||
    requireMatch.some((value) => value.trim().toLowerCase() === typed.trim().toLowerCase());
  return (
    <Modal open={open} onClose={onClose} title={title}>
      <p className="text-gray-600 mb-4">{message}</p>
      {requireMatch && requireMatch.length > 0 && (
        <label className="block mb-6">
          <span className="text-sm font-medium text-gray-700">{typedLabel ?? "Saisissez le téléphone ou le nom pour confirmer"}</span>
          <input
            className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2 text-sm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
          />
        </label>
      )}
      <div className="flex gap-3 justify-end">
        <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl text-sm text-gray-600 hover:bg-gray-100">Annuler</button>
        <button
          type="button"
          disabled={loading || !matches}
          onClick={onConfirm}
          className={`px-4 py-2 rounded-xl text-sm text-white disabled:opacity-60 ${danger ? "bg-[#FF6B35]" : "bg-[#6C63FF]"}`}
        >
          {loading ? "En cours…" : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

export function EmptyState({ message }: { message: string }) {
  return <p className="text-center text-gray-400 py-12">{message}</p>;
}

export function LoadingState({ message, label }: { message?: string; label?: string }) {
  return <p className="text-center text-gray-400 py-12">{message ?? label ?? "Chargement…"}</p>;
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="bg-red-50 border border-red-200/80 text-red-800 rounded-2xl p-3.5 sm:p-4 flex items-start sm:items-center justify-between gap-3 mb-4 shadow-[var(--mova-shadow-sm)]">
      <span className="text-sm leading-snug">{message}</span>
      {onRetry && (
        <button type="button" onClick={onRetry} className="text-sm font-semibold underline shrink-0 min-h-10 px-1">
          Réessayer
        </button>
      )}
    </div>
  );
}

const STATUS_COLORS: Record<string, string> = {
  ACTIVE: "bg-green-100 text-green-700",
  SUSPENDED: "bg-red-100 text-red-700",
  PENDING_KYC: "bg-yellow-100 text-yellow-700",
  OPEN: "bg-orange-100 text-orange-700",
  RESOLVED: "bg-green-100 text-green-700",
  PENDING: "bg-yellow-100 text-yellow-700",
  APPROVED: "bg-green-100 text-green-700",
  REJECTED: "bg-red-100 text-red-700",
  PAID: "bg-emerald-100 text-emerald-800",
  COMPLETED: "bg-green-100 text-green-700",
  CANCELLED: "bg-gray-100 text-gray-600",
  IN_PROGRESS: "bg-violet-100 text-violet-700",
  SEARCHING: "bg-blue-100 text-blue-700",
  SCHEDULED: "bg-blue-100 text-blue-700",
  DELIVERED: "bg-green-100 text-green-700",
  IN_TRANSIT: "bg-violet-100 text-violet-700",
  PICKED_UP: "bg-violet-100 text-violet-700",
  RESTAURANT_CONFIRMED: "bg-amber-100 text-amber-800",
  READY_FOR_PICKUP: "bg-blue-100 text-blue-700",
  Manquant: "bg-amber-100 text-amber-800",
  MISSING: "bg-amber-100 text-amber-800",
};

const STATUS_LABELS: Record<string, string> = {
  ACTIVE: "Actif",
  SUSPENDED: "Suspendu",
  PENDING_KYC: "KYC en attente",
  OPEN: "Ouvert",
  RESOLVED: "Résolu",
  PENDING: "En attente",
  APPROVED: "Approuvé",
  REJECTED: "Refusé",
  PAID: "Payé",
  COMPLETED: "Terminé",
  CANCELLED: "Annulé",
  IN_PROGRESS: "En cours",
  SEARCHING: "Recherche",
  SCHEDULED: "Planifié",
  DELIVERED: "Livré",
  IN_TRANSIT: "En transit",
  PICKED_UP: "Pris en charge",
  RESTAURANT_CONFIRMED: "Restaurant OK",
  READY_FOR_PICKUP: "Prêt",
  ASSIGNED: "Assigné",
  SOS: "SOS",
  Manquant: "Manquant",
  MISSING: "Manquant",
  PASSENGER: "Passager",
  DRIVER: "Chauffeur",
  RESTAURANT: "Restaurant",
  SUPERMARKET: "Supermarché",
  PHARMACY: "Pharmacie",
  BOUTIQUE: "Boutique",
  RENTAL_PARTNER: "Partenaire location",
  ADMIN: "Administrateur",
  SUPER_ADMIN: "Super admin",
  SUPPORT: "Support",
  FINANCE: "Finance",
  CONTENT: "Contenu",
  CITY_ADMIN: "Admin ville",
};

export function StatusBadge({ status, label }: { status?: string; label?: string }) {
  if (!status && !label) return <span className="text-gray-400">—</span>;
  const key = status ?? "";
  const cls = STATUS_COLORS[key] ?? "bg-gray-100 text-gray-600";
  const text = label ?? STATUS_LABELS[key] ?? key.replace(/_/g, " ").toLowerCase();
  return <span className={`text-xs px-2 py-0.5 rounded-full font-medium capitalize ${cls}`}>{text}</span>;
}

export function PageHeader({ title, subtitle, action }: { title: string; subtitle?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-start sm:justify-between gap-3 sm:gap-4 mb-5 sm:mb-6">
      <div className="min-w-0">
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#0f1222]">{title}</h1>
        {subtitle && <p className="text-sm text-[var(--mova-muted)] mt-1 leading-relaxed max-w-2xl">{subtitle}</p>}
      </div>
      {action ? <div className="flex flex-wrap gap-2 shrink-0">{action}</div> : null}
    </div>
  );
}

export function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={`bg-white rounded-2xl border border-[var(--mova-border)] shadow-[var(--mova-shadow-sm)] ${className}`}
    >
      {children}
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder, className = "" }: { value: string; onChange: (v: string) => void; placeholder?: string; className?: string }) {
  return (
    <input
      className={`w-full rounded-xl border border-[var(--mova-border)] bg-white p-3 shadow-[var(--mova-shadow-sm)] text-sm focus:outline-none focus:ring-2 focus:ring-violet-200 focus:border-violet-300 ${className || "max-w-sm"}`}
      placeholder={placeholder ?? "Rechercher…"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function BtnPrimary({ children, onClick, disabled, className = "" }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center justify-center min-h-11 px-4 py-2.5 rounded-xl bg-[#5b54e6] text-white text-sm font-semibold disabled:opacity-60 shadow-sm shadow-violet-500/20 hover:bg-[#4f49d4] transition-colors active:scale-[0.98] ${className}`}
    >
      {children}
    </button>
  );
}

export function BtnSuccess({ children, onClick, disabled }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="px-3 py-1.5 rounded-lg bg-[#00D4A1] text-white text-sm disabled:opacity-60">
      {children}
    </button>
  );
}

export function BtnDanger({ children, onClick, disabled }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="px-3 py-1.5 rounded-lg bg-[#FF6B35] text-white text-sm disabled:opacity-60">
      {children}
    </button>
  );
}

/**
 * Under a list: « Charger plus » while the page is full, and a hint once the 200-row
 * maximum is reached (narrow the dates to see older rows).
 */
export function ListMoreFooter({
  shown,
  limit,
  onMore,
  max = 200,
}: {
  shown: number;
  limit: number;
  onMore: () => void;
  max?: number;
}) {
  if (shown < limit) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t p-3 text-xs text-gray-500">
      <span>{shown} lignes affichées (les plus récentes).</span>
      {limit < max ? (
        <button type="button" onClick={onMore} className="px-3 py-1.5 rounded-lg text-sm text-[#6C63FF] hover:bg-violet-50">
          Charger plus
        </button>
      ) : (
        <span>Maximum atteint : réduisez la période pour voir les plus anciennes.</span>
      )}
    </div>
  );
}

export function BtnGhost({ children, onClick, disabled }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="px-3 py-1.5 rounded-lg text-sm text-[#6C63FF] hover:bg-violet-50 disabled:opacity-60">
      {children}
    </button>
  );
}

export function FieldLabel({ children }: { children: React.ReactNode }) {
  return <span className="block text-sm text-gray-600 mb-1">{children}</span>;
}

export function TextInput({
  value,
  onChange,
  type = "text",
  placeholder,
  className = "",
  disabled,
  inputMode,
  maxLength,
  autoComplete,
  step,
  min,
  max,
}: {
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
  maxLength?: number;
  autoComplete?: string;
  step?: string | number;
  min?: string | number;
  max?: string | number;
}) {
  return (
    <input
      type={type}
      className={`w-full rounded-xl border border-gray-200 p-3 text-sm disabled:bg-gray-50 disabled:text-gray-500 ${className}`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onFocus={(e) => {
        if (type === "number") {
          requestAnimationFrame(() => e.currentTarget.select());
        }
      }}
      placeholder={placeholder}
      disabled={disabled}
      inputMode={inputMode ?? (type === "number" ? "decimal" : undefined)}
      maxLength={maxLength}
      autoComplete={autoComplete}
      step={step}
      min={min}
      max={max}
    />
  );
}

export function SelectInput({ value, onChange, options, disabled }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; disabled?: boolean }) {
  return (
    <select className="w-full rounded-xl border border-gray-200 p-3 text-sm bg-white disabled:bg-gray-50 disabled:text-gray-500" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  );
}


export function DemoBadge({ show }: { show: boolean }) {
  if (!show) return null;
  return <span className="text-xs bg-[#FF6B35] text-white px-2 py-1 rounded-full">Hors ligne</span>;
}
