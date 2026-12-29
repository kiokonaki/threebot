import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { generateVAPIDKeys, sendNotification, WebPushError } from "web-push";
import type { Bot } from "./main-bot.mts";
import type { T3Client } from "./t3rpc.mts";
import { botIdentity } from "./bot-icons.mts";

const MAX_SUBSCRIPTIONS = 20;
const MAX_ENDPOINT = 2_048;
const WATCHING_MS = 30_000;
const FALLBACK_SUBJECT = "mailto:threebot@localhost";

export type PushSubscriptionRecord = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
};

type PushState = {
  vapid: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
  origin?: string;
};

export type PushPayload = {
  title: string;
  body: string;
  tag: string;
  url: string;
  bot?: string;
  room?: string;
  icon?: string;
  badge?: string;
  iconData?: string;
  badgeData?: string;
  timestamp?: number;
  kind?: "finished" | "waiting" | "resolved";
};

const BOT_VIEW = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const ROOM_VIEW = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function viewKey(bot: unknown, room: unknown): string | null | undefined {
  const absent = (value: unknown) => value === undefined || value === null || value === "";
  if (!absent(room) && !(typeof room === "string" && ROOM_VIEW.test(room))) return undefined;
  if (!absent(bot) && !(typeof bot === "string" && BOT_VIEW.test(bot))) return undefined;
  if (typeof room === "string" && room) return `room:${room}`;
  return typeof bot === "string" && bot ? `bot:${bot}` : null;
}

type VapidDetails = { subject: string; publicKey: string; privateKey: string };
type Sender = (subscription: PushSubscription, payload: string, options?: { TTL?: number; urgency?: string; vapidDetails?: VapidDetails; topic?: string }) => Promise<unknown>;

function record(value: unknown): PushSubscriptionRecord | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof candidate.endpoint !== "string" || candidate.endpoint.length > MAX_ENDPOINT) return null;
  let url: URL;
  try { url = new URL(candidate.endpoint); } catch { return null; }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) return null;
  if (typeof candidate.keys?.p256dh !== "string" || typeof candidate.keys?.auth !== "string") return null;
  if (candidate.keys.p256dh.length < 16 || candidate.keys.p256dh.length > 512 || candidate.keys.auth.length < 8 || candidate.keys.auth.length > 256) return null;
  return { endpoint: candidate.endpoint, keys: { p256dh: candidate.keys.p256dh, auth: candidate.keys.auth }, createdAt: "" };
}

export function usableSubject(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  let host: string;
  if (/^mailto:/iu.test(text)) {
    const address = text.slice("mailto:".length);
    if (/[\s<>]/u.test(address) || address.split("@").length !== 2) return null;
    host = address.split("@")[1]!.toLowerCase();
  } else {
    let url: URL;
    try { url = new URL(text); } catch { return null; }
    if (url.protocol !== "https:") return null;
    host = url.hostname.toLowerCase();
  }
  if (!host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".localhost") || /^[\d.]+$/u.test(host) || host.includes(":")) return null;
  return /^mailto:/iu.test(text) ? text : new URL(text).origin;
}

const MAX_PAYLOAD = 3_500;
const clipText = (text: string, length: number) => [...text].length > length ? [...text].slice(0, length - 1).join("") + "…" : text;
export function fitPayload(payload: PushPayload): PushPayload {
  const fits = (candidate: PushPayload) => Buffer.byteLength(JSON.stringify(candidate)) <= MAX_PAYLOAD;
  let fitted = fits(payload) ? payload : { ...payload, title: clipText(payload.title, 80), body: clipText(payload.body, 80) };
  for (const field of ["iconData", "badgeData"] as const) {
    if (fits(fitted)) return fitted;
    const { [field]: _dropped, ...rest } = fitted;
    fitted = rest;
  }
  return fits(fitted) ? fitted : { ...fitted, title: clipText(fitted.title, 24), body: clipText(fitted.body, 24) };
}

export function pushTopic(tag: string): string {
  return /^[A-Za-z0-9_-]{1,32}$/.test(tag) ? tag : createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

export function quietClose(endpoint: string): boolean {
  try { return !/(^|\.)push\.apple\.com$/u.test(new URL(endpoint).hostname); } catch { return false; }
}

function mustShow(endpoint: string): boolean {
  try { return /(^|\.)push\.services\.mozilla\.com$/u.test(new URL(endpoint).hostname); } catch { return false; }
}

export function createPushStore({
  file,
  subject = process.env.VAPID_SUBJECT,
  appUrl = process.env.APP_URL,
  sender = sendNotification as unknown as Sender,
  generateKeys = generateVAPIDKeys,
  now = () => new Date(),
}: {
  file: string;
  subject?: string;
  appUrl?: string;
  sender?: Sender;
  generateKeys?: () => { publicKey: string; privateKey: string };
  now?: () => Date;
}) {
  let state: PushState | null = null;
  let writes = Promise.resolve();
  const watching = new Map<string, { view: string; until: number }>();

  async function load(): Promise<PushState> {
    if (state) return state;
    let parsed: Partial<PushState> | null = null;
    try { parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<PushState>; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("push: couldn't read its store", error);
    }
    const keys = parsed?.vapid && typeof parsed.vapid.publicKey === "string" && typeof parsed.vapid.privateKey === "string"
      ? parsed.vapid : generateKeys();
    const subscriptions = Array.isArray(parsed?.subscriptions)
      ? parsed.subscriptions.map(record).filter((item): item is PushSubscriptionRecord => item !== null).map((item) => ({ ...item, createdAt: item.createdAt || now().toISOString() })).slice(0, MAX_SUBSCRIPTIONS)
      : [];
    const origin = usableSubject(parsed?.origin);
    state = { vapid: keys, subscriptions, ...(origin ? { origin } : {}) };
    await save();
    return state;
  }

  function save(): Promise<void> {
    writes = writes.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(`${file}.tmp`, file);
    });
    return writes;
  }

  return {
    async publicKey(): Promise<string> {
      return (await load()).vapid.publicKey;
    },

    async devices(): Promise<number> {
      return (await load()).subscriptions.length;
    },

    async has(endpoint: unknown): Promise<boolean> {
      return typeof endpoint === "string" && (await load()).subscriptions.some((subscription) => subscription.endpoint === endpoint);
    },

    async subscribe(value: unknown, origin?: unknown, replaces?: string): Promise<{ ok: true; subscriptions: number } | { ok: false; message: string; off?: true }> {
      const item = record(value);
      if (!item) return { ok: false, message: "The push subscription is invalid." };
      const current = await load();
      if (replaces !== undefined && !current.subscriptions.some((subscription) => subscription.endpoint === replaces)) {
        return { ok: false, message: "Push is off on this device.", off: true };
      }
      const from = usableSubject(origin);
      if (from) current.origin = from;
      const others = current.subscriptions.filter((subscription) => subscription.endpoint !== item.endpoint && subscription.endpoint !== replaces);
      if (others.length >= MAX_SUBSCRIPTIONS) {
        return { ok: false, message: "This install already has the maximum number of push devices." };
      }
      if (replaces !== undefined && replaces !== item.endpoint) watching.delete(replaces);
      current.subscriptions = [...others, { ...item, createdAt: now().toISOString() }];
      await save();
      return { ok: true, subscriptions: current.subscriptions.length };
    },

    async unsubscribe(endpoint: unknown): Promise<{ ok: true; subscriptions: number }> {
      const current = await load();
      if (typeof endpoint === "string") {
        current.subscriptions = current.subscriptions.filter((subscription) => subscription.endpoint !== endpoint);
        watching.delete(endpoint);
      }
      await save();
      return { ok: true, subscriptions: current.subscriptions.length };
    },

    async presence(endpoint: unknown, bot: unknown, room: unknown = null): Promise<{ ok: true; watching: boolean } | { ok: false; message: string }> {
      const view = viewKey(bot, room);
      if (view === undefined) return { ok: false, message: "bot and room must be a Bot reference, a room id or null." };
      const current = await load();
      if (typeof endpoint !== "string" || !current.subscriptions.some((subscription) => subscription.endpoint === endpoint)) return { ok: true, watching: false };
      if (!view) {
        watching.delete(endpoint);
        return { ok: true, watching: false };
      }
      watching.set(endpoint, { view, until: now().getTime() + WATCHING_MS });
      return { ok: true, watching: true };
    },

    async send(message: PushPayload, options?: { endpoint?: string }): Promise<{ sent: number; removed: number; watching: number }> {
      const payload = fitPayload(message);
      const current = await load();
      if (!current.subscriptions.length) return { sent: 0, removed: 0, watching: 0 };
      const vapidDetails = { subject: subject?.trim() || usableSubject(appUrl) || current.origin || FALLBACK_SUBJECT, publicKey: current.vapid.publicKey, privateKey: current.vapid.privateKey };
      let sent = 0;
      let skipped = 0;
      const gone = new Set<PushSubscriptionRecord>();
      const time = now().getTime();
      const target = payload.room ? `room:${payload.room}` : payload.bot ? `bot:${payload.bot}` : null;
      for (const { endpoint } of [...current.subscriptions]) {
        const subscription = current.subscriptions.find((record) => record.endpoint === endpoint);
        if (!subscription) continue;
        if (options?.endpoint && subscription.endpoint !== options.endpoint) continue;
        if (payload.kind === "resolved" && !quietClose(subscription.endpoint)) continue;
        const seen = watching.get(subscription.endpoint);
        if (seen && seen.until <= time) watching.delete(subscription.endpoint);
        else if (target && seen?.view === target && payload.kind !== "resolved") {
          skipped += 1;
          continue;
        }
        try {
          await sender(subscription as unknown as PushSubscription, JSON.stringify(payload.kind === "resolved" && mustShow(subscription.endpoint) ? { ...payload, show: true } : payload), { TTL: 3_600, urgency: payload.kind === "resolved" ? "normal" : "high", vapidDetails, topic: pushTopic(payload.tag) });
          sent += 1;
        } catch (error) {
          const status = error instanceof WebPushError ? error.statusCode : 0;
          if (status === 404 || status === 410) {
            gone.add(subscription);
          } else {
            console.error("push: send failed", status || (error as Error).message);
          }
        }
      }
      if (gone.size > 0) {
        current.subscriptions = current.subscriptions.filter((subscription) => !gone.has(subscription));
        for (const { endpoint } of gone) if (!current.subscriptions.some((record) => record.endpoint === endpoint)) watching.delete(endpoint);
        await save();
      }
      return { sent, removed: gone.size, watching: skipped };
    },
  };
}

type ShellThread = {
  id: string;
  projectId?: string | null;
  status: string;
  activityRunStatus?: string | null;
  pendingRuntimeRequest?: unknown;
  archivedAt?: string | null;
  snoozedUntil?: string | null;
  lineage?: { rootThreadId?: string | null; parentThreadId?: string | null; sideChat?: boolean } | null;
  latestRunStartedAt?: string | null;
  latestRunRequestedAt?: string | null;
  latestUserMessageAt?: string | null;
  updatedAt?: string | null;
};

export type PushPreview = { role: string; text: string; at: string | null };

type ShellEvent = {
  kind: string;
  resolvedRepositoryIdentityRoots?: unknown;
  snapshot?: { threads?: ShellThread[] };
  thread?: ShellThread;
  threadId?: string;
  location?: string;
};

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function waitingTag(slug: string, threadId: string): string {
  return `waiting:${slug}:${threadId}`;
}

export function createPushNotifier({
  connect,
  bots,
  send,
  preview,
  retryMs = 5_000,
  log = (line: string) => console.log(line),
  now = () => new Date(),
}: {
  connect: () => Promise<T3Client>;
  bots: () => Promise<Bot[]>;
  send: (payload: PushPayload) => Promise<unknown>;
  preview?: (threadId: string, stamp: string | null) => Promise<PushPreview | null>;
  retryMs?: number;
  log?: (line: string) => void;
  now?: () => Date;
}) {
  const previous = new Map<string, ShellThread>();
  let stopped = false;
  let stream: ReturnType<T3Client["stream"]> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let started: Promise<void> | null = null;

  const sideChat = (thread: ShellThread) => thread.lineage?.sideChat === true;

  async function ownerFor(thread: ShellThread, any = false): Promise<Bot | null> {
    const mainThreadId = sideChat(thread) ? thread.lineage?.parentThreadId : thread.id;
    if (!mainThreadId) return null;
    return (await bots()).find((bot) => (any || (!bot.hidden && bot.notifications !== false)) && bot.mainThreadId === mainThreadId) ?? null;
  }

  const queues = new Map<string, Promise<void>>();
  function inOrder(threadId: string, work: () => Promise<void>) {
    const run = (queues.get(threadId) ?? Promise.resolve()).then(work).catch((error) => log(`push: ${(error as Error).message}`));
    queues.set(threadId, run);
    void run.finally(() => { if (queues.get(threadId) === run) queues.delete(threadId); });
  }

  async function notify(thread: ShellThread, kind: "finished" | "waiting") {
    const owner = await ownerFor(thread);
    if (!owner) return;
    let body = kind === "finished" ? "Finished" : sideChat(thread) ? "A side chat is waiting for you" : "Waiting for you";
    if (kind === "finished" && preview) {
      const value = await preview(thread.id, thread.updatedAt ?? null).catch(() => null);
      const runStarted = thread.latestRunStartedAt ?? thread.latestRunRequestedAt ?? thread.latestUserMessageAt;
      if (value?.role === "assistant" && value.text.trim() && value.at && (!runStarted || value.at >= runStarted)) body = value.text.trim().slice(0, 140);
    }
    const waiting = kind === "waiting";
    await send({
      title: owner.name,
      body,
      tag: waiting ? waitingTag(owner.slug, thread.id) : owner.slug,
      url: waiting
        ? `/?bot=${encodeURIComponent(owner.slug)}&thread=${encodeURIComponent(thread.id)}`
        : `/?bot=${encodeURIComponent(owner.slug)}`,
      bot: owner.slug,
      ...await botIdentity(owner),
      timestamp: Date.parse(thread.updatedAt ?? "") || Date.now(),
      kind,
    });
    log(`push: ${kind} ${owner.slug}`);
  }

  async function resolve(thread: ShellThread) {
    const owner = await ownerFor(thread, true);
    if (!owner) return;
    await send({
      title: owner.name,
      body: "Answered",
      tag: waitingTag(owner.slug, thread.id),
      url: `/?bot=${encodeURIComponent(owner.slug)}&thread=${encodeURIComponent(thread.id)}`,
      bot: owner.slug,
      ...await botIdentity(owner),
      kind: "resolved",
    });
    log(`push: resolved ${owner.slug}`);
  }

  function handle(event: ShellEvent) {
    if (event.kind === "snapshot" && event.resolvedRepositoryIdentityRoots !== undefined && !event.snapshot?.threads?.length) return;
    if (event.kind === "snapshot") {
      for (const thread of event.snapshot?.threads ?? []) {
        const before = typeof thread?.id === "string" ? previous.get(thread.id) : undefined;
        if (before?.pendingRuntimeRequest && !before.archivedAt && (!thread.pendingRuntimeRequest || thread.archivedAt)) inOrder(thread.id, () => resolve(thread));
      }
      previous.clear();
      for (const thread of event.snapshot?.threads ?? []) if (typeof thread?.id === "string") previous.set(thread.id, thread);
      return;
    }
    if (event.kind === "thread.removed" && typeof event.threadId === "string") {
      const before = previous.get(event.threadId);
      previous.delete(event.threadId);
      if (before?.pendingRuntimeRequest && !before.archivedAt) inOrder(before.id, () => resolve(before));
      return;
    }
    if (event.kind !== "thread.updated" || !event.thread || typeof event.thread.id !== "string") return;
    const next = event.thread;
    const before = previous.get(next.id);
    previous.set(next.id, next);
    if (!before) return;
    const archived = event.location === "archive" || !!next.archivedAt;
    if (before.pendingRuntimeRequest && !before.archivedAt && (!next.pendingRuntimeRequest || archived)) {
      inOrder(next.id, () => resolve(next));
    }
    if (archived) return;
    if (next.snoozedUntil && Date.parse(next.snoozedUntil) > now().getTime()) return;
    const wasActive = ACTIVE.has(before.activityRunStatus ?? before.status);
    const nowStatus = next.activityRunStatus ?? next.status;
    if (!before.pendingRuntimeRequest && next.pendingRuntimeRequest) {
      inOrder(next.id, () => notify(next, "waiting"));
    } else if (!sideChat(next) && wasActive && nowStatus === "completed" && !next.pendingRuntimeRequest) {
      inOrder(next.id, () => notify(next, "finished"));
    }
  }

  async function run() {
    while (!stopped) {
      try {
        const client = await connect();
        await new Promise<void>((resolve, reject) => {
          stream = client.stream("orchestration.subscribeShell", { omitIdleSubagents: true }, (event) => handle(event as ShellEvent));
          stream.done.then(() => resolve(), (error) => reject(error));
        });
      } catch (error) {
        if (!stopped) log(`push: T3 shell stream ended: ${(error as Error).message}`);
      } finally {
        stream = null;
      }
      if (stopped) break;
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, retryMs);
        timer.unref?.();
      });
    }
  }

  return {
    start() {
      if (!started) started = run();
      return started;
    },
    stop() {
      stopped = true;
      try { stream?.cancel(); } catch {}
      if (timer) clearTimeout(timer);
    },
  };
}
