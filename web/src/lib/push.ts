function keyBytes(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0)).buffer;
}

export type PushResult = { ok: boolean; reason?: string };

export type PushDeviceStatus = {
  supported: boolean;
  secure: boolean;
  permission: NotificationPermission | "unsupported";
  subscribed: boolean;
  endpoint?: string;
  endpointHost?: string;
};

let pending: Promise<PushResult> | null = null;
let resendPresence = () => {};

const PUSH_OFF = "threebot.push.off";
export function pushTurnedOff(): boolean {
  try { return localStorage.getItem(PUSH_OFF) === "1"; } catch { return false; }
}
function setPushOff(off: boolean) {
  try { if (off) localStorage.setItem(PUSH_OFF, "1"); else localStorage.removeItem(PUSH_OFF); } catch {  }
}

function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
  return locks?.request ? locks.request("threebot.push", work) as Promise<T> : work();
}

function sameKey(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options?.applicationServerKey;
  if (!key) return true;
  const a = new Uint8Array(key);
  const b = new Uint8Array(keyBytes(publicKey));
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function reason(error: unknown): string {
  if (error instanceof Error) return error.name && error.message ? `${error.name}: ${error.message}` : error.message;
  return String(error);
}

export function ensurePushSubscription(): Promise<PushResult> {
  if (pushTurnedOff()) return Promise.resolve({ ok: false, reason: "Push is off on this device." });
  if (pending) return pending;
  pending = exclusive(async (): Promise<PushResult> => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) {
      return { ok: false, reason: "This browser cannot receive push notifications." };
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      return { ok: false, reason: "Notification permission is not granted." };
    }
    try {
      const registration = await navigator.serviceWorker.ready;
      const response = await fetch("/api/push/key", { cache: "no-store" });
      if (!response.ok) return { ok: false, reason: `The gateway did not provide a push key (HTTP ${response.status}).` };
      const { publicKey } = await response.json() as { publicKey?: unknown };
      if (typeof publicKey !== "string" || !publicKey) return { ok: false, reason: "The gateway returned an empty push key." };
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && !sameKey(subscription, publicKey)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(publicKey),
      });
      if (pushTurnedOff()) return { ok: false, reason: "Push is off on this device." };
      const saved = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      if (!saved.ok) {
        const body = await saved.json().catch(() => null) as { error?: unknown } | null;
        return { ok: false, reason: typeof body?.error === "string" ? body.error : `The gateway refused the subscription (HTTP ${saved.status}).` };
      }
      resendPresence();
      return { ok: true };
    } catch (error) {
      console.error("[push] subscription failed", error);
      return { ok: false, reason: reason(error) };
    }
  }).finally(() => { pending = null; });
  return pending;
}

export async function pushDeviceStatus(): Promise<PushDeviceStatus> {
  const supported = typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && typeof Notification !== "undefined";
  const permission: PushDeviceStatus["permission"] = typeof Notification === "undefined" ? "unsupported" : Notification.permission;
  let subscribed = false;
  let endpoint: string | undefined;
  let endpointHost: string | undefined;
  if (supported) {
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      subscribed = Boolean(subscription) && !pushTurnedOff();
      if (subscription) {
        endpoint = subscription.endpoint;
        try { endpointHost = new URL(subscription.endpoint).host; } catch {  }
      }
    } catch {  }
  }
  return { supported, secure: typeof isSecureContext === "boolean" ? isSecureContext : true, permission, subscribed, endpoint, endpointHost };
}

export async function disablePushNotifications(): Promise<PushResult> {
  setPushOff(true);
  await pending?.catch(() => undefined);
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return { ok: true };
  return exclusive(() => removeSubscription());
}

async function removeSubscription(): Promise<PushResult> {
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    for (let pass = 0, last = ""; pass < 2; pass += 1) {
      const subscription = await registration?.pushManager.getSubscription();
      if (!subscription || subscription.endpoint === last) break;
      last = subscription.endpoint;
      const response = await fetch("/api/push/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      });
      if (!response.ok) {
        setPushOff(false);
        return { ok: false, reason: `The gateway could not remove the subscription (HTTP ${response.status}).` };
      }
      await subscription.unsubscribe().catch(() => false);
    }
    return { ok: true };
  } catch (error) {
    setPushOff(false);
    return { ok: false, reason: reason(error) };
  }
}

const PRESENCE_MS = 12_000;

export type PushView = { bot: string | null; room: string | null };

export function startPushPresence(watching: () => PushView, onChange: (listener: () => void) => void): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) return;
  let reported: string | undefined;
  let reportedAt = 0;
  const sync = () => {
    const { bot, room } = watching();
    const key = room ? `room:${room}` : bot ? `bot:${bot}` : "";
    if (key === reported && (!key || Date.now() - reportedAt < PRESENCE_MS)) return;
    if (!key && reported === undefined) return;
    reported = key;
    reportedAt = Date.now();
    void (async () => {
      const subscription = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
      if (!subscription) return;
      await fetch("/api/push/presence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint, bot, room }),
        keepalive: true,
      });
    })().catch(() => {});
  };
  resendPresence = () => {
    reported = undefined;
    sync();
  };
  onChange(sync);
  for (const type of ["focus", "blur", "pagehide", "pageshow"]) window.addEventListener(type, sync);
  document.addEventListener("visibilitychange", sync);
  setInterval(sync, PRESENCE_MS);
  sync();
}

export function enablePushNotifications(): Promise<PushResult> {
  if (typeof Notification === "undefined") return Promise.resolve({ ok: false, reason: "Notifications are not available in this app." });
  const subscribe = () => {
    setPushOff(false);
    return "PushManager" in window ? ensurePushSubscription() : Promise.resolve<PushResult>({ ok: true });
  };
  if (Notification.permission === "granted") return subscribe();
  if (Notification.permission === "denied") {
    return Promise.resolve({ ok: false, reason: "Notifications are blocked for this site. Allow them in the browser's site settings and try again." });
  }
  return Notification.requestPermission()
    .then((permission) => permission === "granted" ? subscribe() : { ok: false, reason: "Notification permission was not granted." })
    .catch(() => ({ ok: false, reason: "The browser could not ask for notification permission." }));
}
