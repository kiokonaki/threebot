import { existsSync, promises as fs } from "node:fs";
import path from "node:path";

export const PENDING_MS = 30 * 60 * 1000;
export const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
const BUSY = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export interface BotThread {
  id: string;
  projectId?: string | null;
  status: string;
  activityRunStatus?: string | null;
  pendingRuntimeRequest?: unknown;
  archivedAt?: string | null;
  lineage?: { rootThreadId?: string | null; parentThreadId?: string | null } | null;
}
export interface BotRef {
  projectId?: string | null;
  mainThreadId?: string | null;
  adopted?: boolean;
  ownedThreadIds?: Iterable<string>;
}

export interface AutoUpdateNotice { kind: "updated" | "rolledBack" | "failed" | "waited"; version: string; from: string; url: string; at: string }
export interface AutoUpdateState {
  auto: boolean;
  pending?: { from: string; to: string; url: string; at: string } | null;
  waiting?: { version: string; since: number } | null;
  skip?: string[];
  gaveUp?: string | null;
  notice?: AutoUpdateNotice | null;
}
export type AutoUpdateStore = ReturnType<typeof createAutoUpdateStore>;
type CheckResult = { checkedAt?: string | null; error?: string | null; updateAvailable?: boolean; latest?: { version: string; url: string } | null };

export function busyBotThreads<T extends BotThread>(threads: T[], bots: BotRef[]): T[] {
  return botThreads(threads, bots.map(({ projectId, mainThreadId }) => ({ projectId, mainThreadId }))).filter((thread) => !thread.archivedAt
    && (Boolean(thread.pendingRuntimeRequest) || BUSY.has(thread.activityRunStatus ?? thread.status)));
}

export function botThreadOwner<T extends BotRef>(bots: T[]) {
  const projects = new Map<string, T>();
  const roots = new Map<string, T>();
  for (const bot of bots) {
    if (bot.projectId && !bot.adopted) projects.set(bot.projectId, bot);
    if (bot.mainThreadId) roots.set(bot.mainThreadId, bot);
    for (const id of bot.ownedThreadIds ?? []) roots.set(id, bot);
  }
  return (thread: Pick<BotThread, "id" | "projectId" | "lineage">): T | undefined =>
    roots.get(thread.id) ?? roots.get(thread.lineage?.rootThreadId ?? "")
    ?? roots.get(thread.lineage?.parentThreadId ?? "") ?? projects.get(thread.projectId ?? "");
}

export function botThreads<T extends Pick<BotThread, "id" | "projectId" | "lineage">>(threads: T[], bots: BotRef[]): T[] {
  return threads.filter(botThreadOwner(bots));
}

export function createAutoUpdateStore(file: string) {
  let state: AutoUpdateState | null = null;
  const read = async (): Promise<AutoUpdateState> => state ??= { auto: false, ...(JSON.parse(await fs.readFile(file, "utf8").catch(() => "{}")) || {}) };
  let chain: Promise<unknown> = Promise.resolve();
  return {
    read,
    update(change: (state: AutoUpdateState) => Partial<AutoUpdateState>): Promise<AutoUpdateState> {
      const next = chain.then(async () => {
        const s = await read();
        state = { ...s, ...change(s) };
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n");
        await fs.rename(`${file}.tmp`, file);
        return state;
      });
      chain = next.catch(() => {});
      return next;
    },
  };
}

export function createAutoUpdater({ store, version, isBusy, install, installed = () => false, now = Date.now, maxWaitMs = MAX_WAIT_MS, log = () => {} }: {
  store: AutoUpdateStore;
  version: string;
  isBusy: () => Promise<unknown[]>;
  install: (version: string) => Promise<unknown>;
  installed?: (version: string) => boolean;
  now?: () => number;
  maxWaitMs?: number;
  log?: (line: string) => void;
}) {
  let lastCheckedAt: string | null = null, running = false;

  async function settle() {
    const s = await store.read();
    if (!s.pending) return s;
    const { from, to, url } = s.pending;
    const at = new Date(now()).toISOString();
    if (version === to) {
      log(`auto-update: now running ${to} (was ${from})`);
      return store.update(() => ({ pending: null, waiting: null, notice: { kind: "updated", version: to, from, url, at } }));
    }
    const kind = installed(to) ? "rolledBack" : "failed";
    log(`auto-update: ${to} ${kind === "rolledBack" ? "didn't start, rolled back" : "failed"}; staying on ${version}`);
    return store.update((cur) => ({ pending: null, waiting: null, skip: [...new Set([...(cur.skip ?? []), to])], notice: { kind, version: to, from: version, url, at } }));
  }

  async function consider(result: CheckResult | null | undefined) {
    if (!result?.checkedAt || result.checkedAt === lastCheckedAt) return;
    lastCheckedAt = result.checkedAt;
    let s = await store.read();
    if (s.pending && now() - Date.parse(s.pending.at) >= PENDING_MS) { await failed(s.pending.to, new Error("it didn't finish")); s = await store.read(); }
    if (!s.auto || running || s.pending) return;
    if (result.error || !result.updateAvailable || !result.latest) return;
    const target = result.latest.version, url = result.latest.url;
    if (s.skip?.includes(target) || s.gaveUp === target) return;
    const since = s.waiting?.version === target ? s.waiting.since : now();
    let busy;
    try { busy = await isBusy(); } catch (error) { busy = [{ id: `unknown (${error instanceof Error ? error.message : error})` }]; }
    if (busy.length) {
      if (now() - since >= maxWaitMs) {
        log(`auto-update: Bots stayed busy for ${Math.round((now() - since) / 3600000)}h; not waiting for ${target} any longer`);
        await store.update(() => ({ waiting: null, gaveUp: target, notice: { kind: "waited", version: target, from: version, url, at: new Date(now()).toISOString() } }));
      } else {
        log(`auto-update: ${target} is ready, waiting for ${busy.length} busy Bot thread${busy.length === 1 ? "" : "s"}`);
        await store.update(() => ({ waiting: { version: target, since } }));
      }
      return;
    }
    running = true;
    try {
      await store.update(() => ({ waiting: null, pending: { from: version, to: target, url, at: new Date(now()).toISOString() } }));
      log(`auto-update: nothing is busy, updating ${version} → ${target}`);
      await install(target);
    } catch (error) {
      await failed(target, error);
    }
  }

  async function failed(target: string, error: unknown) {
    running = false;
    const s = await store.read();
    if (s.pending?.to !== target) return;
    log(`auto-update: ${target} failed: ${error instanceof Error ? error.message : error}`);
    await store.update((cur) => ({ pending: null, skip: [...new Set([...(cur.skip ?? []), target])], notice: { kind: "failed", version: target, from: version, url: cur.pending!.url, at: new Date(now()).toISOString() } }));
  }

  return {
    settle, consider, failed,
    async status() { const s = await store.read(); return { auto: Boolean(s.auto), waiting: s.waiting ?? null, notice: s.notice ?? null }; },
    setAuto: (auto: unknown) => store.update(() => ({ auto: Boolean(auto), waiting: null, gaveUp: null })),
    dismiss: (at?: string | null) => store.update((cur) => (cur.notice && (!at || cur.notice.at === at) ? { notice: null } : {})),
  };
}

export const versionInstalled = (versionsDir: string) => (v: string) => existsSync(path.join(versionsDir, v, ".install-complete"));
