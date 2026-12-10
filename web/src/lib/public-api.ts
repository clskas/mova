/** Adresse de l'API SENGA (figée au build du site statique). */
export function apiBase(): string {
  const raw = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3000").trim();
  return raw.replace(/\/+$/, "").replace(/\/api$/i, "");
}

export type PublishedDoc = { title?: string; version?: string; body?: string; format?: string };

export type Contact = {
  id: string;
  name?: string | null;
  title?: string | null;
  department?: string | null;
  phone?: string | null;
  email?: string | null;
};

/** Document légal publié depuis l'admin (privacy | cgu) ; null si absent ou injoignable. */
export async function loadPublishedDoc(kind: "privacy" | "cgu"): Promise<PublishedDoc | null> {
  try {
    const res = await fetch(`${apiBase()}/api/public/${kind}`, { cache: "force-cache" });
    if (!res.ok) return null;
    return (await res.json()) as PublishedDoc;
  } catch {
    return null;
  }
}

/** Contacts du support (Admin → Contacts société), les mêmes que dans les apps. */
export async function loadContacts(): Promise<Contact[]> {
  try {
    const res = await fetch(`${apiBase()}/api/company-contacts`, { cache: "force-cache" });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Contact[] } | Contact[];
    return Array.isArray(body) ? body : body.data ?? [];
  } catch {
    return [];
  }
}
