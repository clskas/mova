"use client";

import { useState } from "react";
import { clearToken, setPinPending } from "@/lib/auth";

/** Second code asked to staff after the first proof (PIN, SMS or Google). */
export type SecondFactorChallenge = {
  challengeId: string;
  otpChannel: "sms" | "email" | "pin";
  destinationMasked: string;
  canEmail: boolean;
  mockCode?: string;
};

export function secondFactorOf(data: unknown): SecondFactorChallenge | null {
  const d = data as (Partial<SecondFactorChallenge> & { secondFactor?: boolean }) | null;
  return d?.secondFactor === true && d.challengeId ? (d as SecondFactorChallenge) : null;
}

export type AuthPayload = {
  accessToken?: string;
  pinConfigured?: boolean;
  needsPinSetup?: boolean;
  phone?: string;
  email?: string;
  hasPhone?: boolean;
  user?: { phone?: string; email?: string; hasPhone?: boolean; role?: string };
};

const SEED_DEMO_PHONE_RE = /^\+2439000000\d{2}$/;
const RDC_PHONE_RE = /^\+243\d{9}$/;

export function isEmailIdentity(value: string): boolean {
  const n = value.trim();
  const at = n.indexOf("@");
  return at > 0 && at < n.length - 1;
}

/** Valid +243, else Google e-mail. Never store leftover "+243" or other garbage. */
export function accountPhone(data: AuthPayload, fallbackPhone?: string): string {
  const phone = String(data.user?.phone || data.phone || "").trim();
  if (RDC_PHONE_RE.test(phone)) return phone;
  const email = String(data.user?.email || data.email || "").trim();
  if (isEmailIdentity(email)) return email;
  const fallback = String(fallbackPhone || "").trim();
  if (RDC_PHONE_RE.test(fallback) || isEmailIdentity(fallback)) return fallback;
  return "";
}

export function jwtNeedsPinSetup(token: string | null | undefined): boolean {
  if (!token) return false;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = typeof atob !== "undefined" ? atob(base64) : Buffer.from(base64, "base64").toString("utf8");
    const payload = JSON.parse(json) as { needsPinSetup?: unknown; phone?: unknown };
    if (payload.needsPinSetup !== true) return false;
    const phone = typeof payload.phone === "string" ? payload.phone : "";
    return !SEED_DEMO_PHONE_RE.test(phone);
  } catch {
    return false;
  }
}

/** PIN obligatoire après OTP ou Google, même sans téléphone. Seed démo : pas de PIN. */
export function shouldRequirePinSetup(
  data: AuthPayload,
  fallbackPhone?: string,
  token?: string | null,
): boolean {
  if (data.pinConfigured === true) return false;
  const phone = accountPhone(data, fallbackPhone);
  if (SEED_DEMO_PHONE_RE.test(phone)) return false;
  void token;
  return true;
}

/** First login (phone OTP or Google): always create PIN except seed demo phones. */
export function mustSetupPinAfterPhoneLogin(
  data: AuthPayload,
  typedPhone: string,
  _fromPhoneOtp = false,
): boolean {
  void _fromPhoneOtp;
  if (data.pinConfigured === true) return false;
  const phone = accountPhone(data, typedPhone);
  if (SEED_DEMO_PHONE_RE.test(phone) || (typedPhone && SEED_DEMO_PHONE_RE.test(typedPhone))) return false;
  return true;
}

export function PinForgotLink({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" data-testid="pin-forgot" className="w-full text-sm text-gray-500 underline" disabled={disabled} onClick={onClick}>
      PIN oublié
    </button>
  );
}

export function maskPhoneDisplay(phone: string): string {
  const n = phone.replace(/\s/g, "");
  if (n.includes("@")) {
    const at = n.indexOf("@");
    const local = n.slice(0, at);
    const domain = n.slice(at + 1);
    const keep = local.length <= 2 ? 1 : 2;
    return `${local.slice(0, keep)}***@${domain}`;
  }
  if (n.length < 7) return "votre numéro";
  return `${n.slice(0, 4)} ••• ${n.slice(-3)}`;
}

export function PinDigitPad({
  value,
  onChange,
  disabled,
  accentClass = "bg-[#6C63FF]",
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  accentClass?: string;
}) {
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "back"] as const;
  function press(key: string) {
    if (disabled || !key) return;
    if (key === "back") {
      onChange(value.slice(0, -1));
      return;
    }
    if (value.length < 6) onChange(`${value}${key}`);
  }
  return (
    <div data-testid="pin-pad" className="space-y-4">
      <div className="flex justify-center gap-2" aria-hidden>
        {Array.from({ length: 6 }).map((_, i) => (
          <span
            key={i}
            className={`h-3.5 w-3.5 rounded-full ${i < value.length ? accentClass : "bg-gray-200"}`}
          />
        ))}
      </div>
      <div className="grid grid-cols-3 gap-2 max-w-[260px] mx-auto">
        {keys.map((key, i) => (
          <button
            key={`${key}-${i}`}
            type="button"
            disabled={disabled || key === ""}
            onClick={() => press(key)}
            aria-label={key === "back" ? "Effacer" : undefined}
            className="h-14 min-w-0 overflow-visible rounded-xl bg-white border border-gray-100 shadow-sm text-xl font-semibold text-[#1A1A2E] disabled:opacity-0 flex items-center justify-center px-2"
          >
            {key === "back" ? (
              <svg
                viewBox="0 0 24 24"
                className="h-7 w-7 shrink-0"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z" />
                <path d="M18 9l-6 6M12 9l6 6" />
              </svg>
            ) : (
              key
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

export async function fetchPinEnabled(
  apiBase: string,
  phone: string,
  extra: Record<string, string>,
): Promise<boolean> {
  try {
    const res = await fetch(`${apiBase}/api/auth/login/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone, ...extra }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { pinEnabled?: boolean };
    return data.pinEnabled === true;
  } catch {
    return false;
  }
}

export async function loginWithPinRequest(
  apiBase: string,
  phone: string,
  pin: string,
  extra: Record<string, string>,
): Promise<{ ok: boolean; status: number; data: AuthPayload & { error?: { message?: string } } }> {
  const res = await fetch(`${apiBase}/api/auth/pin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone, pin, ...extra }),
  });
  const data = (await res.json().catch(() => ({}))) as AuthPayload & { error?: { message?: string } };
  return { ok: res.ok && Boolean(data.accessToken), status: res.status, data };
}

type PinSetupProps = {
  apiBase: string;
  token: string;
  onDone: () => void;
  reset?: boolean;
};

export function PinSetupForm({ apiBase, token, onDone, reset }: PinSetupProps) {
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (pin.length !== 6 || confirm.length !== 6) {
      setError("Le code PIN doit contenir 6 chiffres.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${apiBase}/api/auth/pin/setup`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pin, confirmPin: confirm }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 403) {
        // Sign-in too old to change the PIN: start again from the login page.
        setPinPending(false);
        clearToken();
        window.location.replace("/login");
        return;
      }
      if (!res.ok) {
        throw new Error(data.error?.message ?? "Impossible d'enregistrer le PIN. Réessayez.");
      }
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Impossible d'enregistrer le PIN. Réessayez.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold text-center text-mova-midnight">
        {reset ? "Définir un nouveau code PIN" : "Créer votre code PIN"}
      </h2>
      <p className="text-sm text-gray-600 text-center">
        Obligatoire pour les prochaines connexions. 6 chiffres — évitez 123456 ou des chiffres identiques. Pas d&apos;étape suivante sans enregistrement.
      </p>
      <label className="block text-sm">
        <span className="font-medium text-gray-700">Nouveau PIN</span>
        <input
          className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-4 py-3 outline-none focus:border-mova-violet focus:ring-2 focus:ring-mova-violet/20 tracking-widest"
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={6}
        />
      </label>
      <label className="block text-sm">
        <span className="font-medium text-gray-700">Confirmer le PIN</span>
        <input
          className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-4 py-3 outline-none focus:border-mova-violet focus:ring-2 focus:ring-mova-violet/20 tracking-widest"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={6}
        />
      </label>
      <button
        type="button"
        disabled={loading || pin.length !== 6 || confirm.length !== 6}
        onClick={() => void submit()}
        className="mova-btn-primary w-full"
      >
        {loading ? "Enregistrement…" : "Enregistrer le PIN"}
      </button>
      {error && <p className="text-sm text-red-600 text-center">{error}</p>}
    </div>
  );
}
