
type PrecacheEntry = { url: string; sha256: string; markers?: string[]; optional?: boolean };
type Build = { revision: string; base: string; entries: PrecacheEntry[] };

declare const self: ServiceWorkerGlobalScope;
declare const BOT_BUILD_PRECACHE: Build | null;

const BUILD = BOT_BUILD_PRECACHE;
if (!BUILD) throw new Error("Build the PWA before registering its service worker.");
const SCOPE = new URL(BUILD.base, self.location.origin);
const scopeKey = encodeURIComponent(SCOPE.pathname) + "-";
const LEGACY_PREFIX = "bot-shell-" + scopeKey;
const CACHE_PREFIX = "bot-shell2-" + scopeKey;
const SHELL = CACHE_PREFIX + BUILD.revision;
const SHELL_STATE = "bot-shell-state-" + scopeKey;
const INDEX = new URL("index.html", SCOPE).href;
const STATIC = new Map(BUILD.entries.map((entry) => [new URL(entry.url, self.location.origin).href, entry]));
const CORE = BUILD.entries.filter((entry) => !entry.optional);
const MATCH = { ignoreVary: true };
const isShell = (key: string) => key.startsWith(CACHE_PREFIX) || key.startsWith(LEGACY_PREFIX);

async function retrying(entry: PrecacheEntry, attempts = 3): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try { return await verifiedResponse(entry); }
    catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 400));
    }
  }
}

async function matches(entry: PrecacheEntry, response: Response): Promise<boolean> {
  if (response.status !== 200) return false;
  if (entry.markers) {
    const html = await response.clone().text();
    return entry.markers.length > 0 && entry.markers.every((marker) => html.includes(marker));
  }
  const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") === entry.sha256;
}

async function verifiedResponse(entry: PrecacheEntry, cache: RequestCache = "reload"): Promise<Response> {
  const request = new Request(new URL(entry.url, self.location.origin), {
    credentials: "same-origin", cache, redirect: "error", ...(cache === "only-if-cached" ? { mode: "same-origin" as const } : {}),
  });
  const response = await fetch(request);
  if (!response.ok || response.redirected || response.type !== "basic" || response.url !== request.url) {
    throw new Error("PWA static asset unavailable.");
  }
  if (!(await matches(entry, response))) throw new Error(entry.markers ? "PWA page is not this build." : "PWA static asset revision changed.");
  return response;
}

async function reused(entry: PrecacheEntry, url: URL, previous: readonly Cache[]): Promise<Response | null> {
  for (const cache of previous) {
    const hit = await cache.match(url.href, MATCH);
    if (!hit) continue;
    try {
      if (await matches(entry, hit)) return hit;
    } catch {  }
  }
  return null;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    try {
      const previous = await Promise.all((await caches.keys())
        .filter((key) => key !== SHELL && isShell(key))
        .map((key) => caches.open(key)));
      let next = 0;
      const results = await Promise.allSettled(Array.from({ length: Math.min(6, CORE.length) }, async () => {
        while (next < CORE.length) {
          const entry = CORE[next++];
          const url = new URL(entry.url, self.location.origin);
          const kept = await reused(entry, url, [cache, ...previous]);
          await cache.put(url.href, kept ?? await retrying(entry));
        }
      }));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } catch (error) {
      await caches.delete(SHELL);
      throw error;
    }
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const previous = keys.filter((key) => key !== SHELL && key.startsWith(CACHE_PREFIX));
    const legacy = keys.filter((key) => key.startsWith(LEGACY_PREFIX));
    const state = await caches.open(SHELL_STATE);
    const lastActive = await (await state.match(SCOPE.href))?.text();
    const predecessor = lastActive && previous.includes(lastActive) ? lastActive : previous.at(-1);
    await state.put(SCOPE.href, new Response(SHELL));
    const obsolete = SCOPE.pathname === "/" ? keys.filter((key) => /^bot-shell-v\d+$/.test(key)) : [];
    const replaced = previous.filter((key) => key !== predecessor);
    await Promise.all([...replaced, ...legacy.slice(0, -1), ...obsolete].map((key) => caches.delete(key)));
    await self.clients.claim();
    if (!predecessor && !legacy.length && !obsolete.length) return;
    const windows = await self.clients.matchAll({ type: "window" });
    for (const client of windows) void client.navigate(client.url).catch(() => {});
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const route = url.pathname.slice(SCOPE.pathname.length);
  if (/^(api|t3|cdn-cgi|login|logout|auth|welcome)(\/|$)/i.test(route)) return;
  if (request.mode === "navigate") {
    event.respondWith(caches.open(SHELL).then(async (cache) => (await cache.match(INDEX, MATCH)) || fetch(request)));
    return;
  }
  const key = url.href;
  const entry = STATIC.get(key);
  if (!entry) return;
  event.respondWith(caches.open(SHELL).then(async (cache) => {
    const cached = await cache.match(key, MATCH);
    if (cached) return cached;
    const previous = await Promise.all((await caches.keys())
      .filter((k) => k !== SHELL && isShell(k))
      .map((k) => caches.open(k)));
    const response = await reused(entry, url, previous)
      ?? await verifiedResponse(entry, "only-if-cached").catch(() => verifiedResponse(entry));
    try {
      await cache.put(key, response.clone());
    } catch {  }
    return response;
  }));
});

const ICONS = "bot-icons-" + scopeKey;
async function imageData(url: unknown, embedded: unknown): Promise<string | undefined> {
  const fallback = typeof embedded === "string" && embedded.startsWith("data:image/") ? embedded : undefined;
  if (typeof url !== "string" || !url.startsWith("/")) return fallback;
  try {
    const key = new URL(url, SCOPE).href;
    const cache = await caches.open(ICONS).catch(() => undefined);
    let response = await cache?.match(key).catch(() => undefined);
    if (!response) {
      const fresh = await fetch(key, { credentials: "same-origin", signal: AbortSignal.timeout(4_000) }).catch(() => null);
      if (fresh?.ok && fresh.headers.get("content-type")?.startsWith("image/")) {
        if (cache && !fresh.headers.has("x-threebot-fallback")) {
          try {
            await cache.put(key, fresh.clone());
            const path = new URL(key).pathname;
            for (const old of await cache.keys()) if (old.url !== key && new URL(old.url).pathname === path) await cache.delete(old);
          } catch {  }
        }
        response = fresh;
      }
    }
    if (!response) return fallback;
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return `data:${response.headers.get("content-type") ?? "image/png"};base64,${btoa(binary)}`;
  } catch {
    return fallback;
  }
}

const noticeTurns = new Map<string, Promise<unknown>>();
function inTurn(tag: string, operation: () => Promise<unknown>): Promise<unknown> {
  const run = (noticeTurns.get(tag) ?? Promise.resolve()).then(operation, operation);
  noticeTurns.set(tag, run);
  void run.finally(() => { if (noticeTurns.get(tag) === run) noticeTurns.delete(tag); }).catch(() => {});
  return run;
}

self.addEventListener("push", (event) => {
  let payload: {
    title?: unknown; body?: unknown; tag?: unknown; url?: unknown;
    icon?: unknown; badge?: unknown; timestamp?: unknown; kind?: unknown; show?: unknown;
    iconData?: unknown; badgeData?: unknown;
  } = {};
  try { payload = event.data?.json() ?? {}; } catch {  }
  const tag = typeof payload.tag === "string" && payload.tag ? payload.tag : "threebot";
  const title = typeof payload.title === "string" && payload.title ? payload.title : "Threebot";
  const data = { url: typeof payload.url === "string" ? payload.url : "./" };
  const images = async () => {
    const [icon, badge] = await Promise.all([imageData(payload.icon, payload.iconData), imageData(payload.badge, payload.badgeData)]);
    return { icon: icon ?? "/icon-192.png", ...(badge ? { badge } : {}) };
  };
  if (payload.kind === "resolved") {
    event.waitUntil(inTurn(tag, () => inTurn("\u0000resolutions", async () => {
      for (const notification of await self.registration.getNotifications({ tag })) notification.close();
      if (payload.show !== true) {
        if ((await self.registration.getNotifications()).length) return;
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        if (windows.some((client) => client.visibilityState === "visible")) return;
      }
      await self.registration.showNotification(title, { body: typeof payload.body === "string" ? payload.body : "Answered", tag, silent: true, data, ...await images() });
    })));
    return;
  }
  const options: NotificationOptions & { timestamp?: number } = {
    body: typeof payload.body === "string" ? payload.body : "Finished",
    tag,
    data,
  };
  if (typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)) options.timestamp = payload.timestamp;
  event.waitUntil(inTurn(tag, async () => self.registration.showNotification(title, { ...options, ...await images() })));
});


self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    const subscription = event.newSubscription;
    const replaces = event.oldSubscription?.endpoint;
    if (!subscription || !replaces) return;
    await fetch("/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON(), replaces }),
    }).catch(() => {});
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL(event.notification.data?.url ?? "./", SCOPE).href;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find((client) => client.url.startsWith(SCOPE.href));
    if (!open) return self.clients.openWindow(target);
    await open.focus();
    try {
      await open.navigate(target);
    } catch {
      return self.clients.openWindow(target);
    }
  })());
});
