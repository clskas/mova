import { apiFetch } from "./api";

/** Notifications of the Enka agent on this device, page closed included (Web Push). */
export type AgentPushState =
  | "loading"
  | "off"
  | "on"
  /** iPhone / iPad: only once the page is added to the Home Screen. */
  | "ios-install"
  | "unsupported"
  /** Refused in the browser settings. */
  | "blocked"
  /** The server has no push key yet. */
  | "server-off";

function keyBytes(base64: string): Uint8Array {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function unavailable(): AgentPushState | null {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return Notification.permission === "denied" ? "blocked" : null;
  }
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios ? "ios-install" : "unsupported";
}

async function serverKey(): Promise<string | null> {
  const res = await apiFetch<{ publicKey?: string | null }>("/api/notifications/push/vapid-public-key");
  return res.publicKey ?? null;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

async function save(sub: PushSubscription): Promise<AgentPushState> {
  const res = await apiFetch<{ registered: boolean }>("/api/admin/electricity/push/register", {
    method: "POST",
    body: JSON.stringify({ token: JSON.stringify(sub.toJSON()) }),
  });
  return res.registered ? "on" : "server-off";
}

/** State at page load; an existing subscription is saved again (new account, cleaned device). */
export async function readAgentPush(): Promise<AgentPushState> {
  const no = unavailable();
  if (no) return no;
  if (!(await serverKey())) return "server-off";
  const sub = await currentSubscription();
  return sub && Notification.permission === "granted" ? save(sub) : "off";
}

/** From a tap only: the browser asks the agent for permission. */
export async function enableAgentPush(): Promise<AgentPushState> {
  const no = unavailable();
  if (no) return no;
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  const key = await serverKey();
  if (!key) return "server-off";
  const reg = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(key) as BufferSource };
  let sub: PushSubscription;
  try {
    sub = await reg.pushManager.subscribe(options);
  } catch {
    // Subscribed with an older server key: start again with the current one.
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    sub = await reg.pushManager.subscribe(options);
  }
  return save(sub);
}

/** Stops the alerts on this device (button, or sign-out). */
export async function disableAgentPush(): Promise<AgentPushState> {
  if (unavailable()) return "off";
  const sub = await currentSubscription();
  if (!sub) return "off";
  await apiFetch("/api/admin/electricity/push/unregister", {
    method: "POST",
    body: JSON.stringify({ token: JSON.stringify(sub.toJSON()) }),
  }).catch(() => undefined);
  await sub.unsubscribe().catch(() => false);
  return "off";
}

export async function testAgentPush(): Promise<number> {
  return (await apiFetch<{ sent: number }>("/api/admin/electricity/push/test", { method: "POST", body: "{}" })).sent;
}
