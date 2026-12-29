
import type { Bot, Run, RuntimeRequest, Settings, Subagent, ThreadShell, TurnItem } from "./types";
import type { RoomSummary, RoomView } from "./rooms";

export type CachedView = {
  v: 1;
  key: string;
  savedAt: number;
  thread: ThreadShell | null;
  items: TurnItem[];
  runs: Run[];
  requests: RuntimeRequest[];
  subagents: Subagent[];
  historyCursor: string | null;
  hasMoreHistory: boolean;
};

export type CachedBoot = {
  v: 1;
  savedAt: number;
  botsRoot: string;
  executorUrl: string | null;
  settings: Settings | null;
  bots: Bot[];
  historical: Bot[];
};

export type CachedRooms = { v: 1; savedAt: number; rooms: RoomSummary[] };
export type CachedRoom = { v: 1; id: string; savedAt: number; room: RoomView };

const BASE = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
const DB_NAME = BASE === "/" ? "threebot.view" : `threebot.view:${BASE}`;
const DB_VERSION = 1;
const STORE = "views";
const INDEX = "index";
const MB = 1024 * 1024;
export const VIEW_BYTES = 2 * MB;
export const ROOM_VIEW_BYTES = 1 * MB;
const EXPIRES_MS = 30 * 24 * 60 * 60 * 1000;
const fresh = (savedAt: unknown) => typeof savedAt === "number" && Date.now() - savedAt <= EXPIRES_MS;

const RULES: Record<string, { keep: number; bytes: number }> = {
  view: { keep: 8, bytes: 30 * MB },
  room: { keep: 12, bytes: 4 * MB },
  rooms: { keep: 1, bytes: 1 * MB },
  boot: { keep: 1, bytes: 1 * MB },
  asset: { keep: 80, bytes: 40 * MB },
  gone: { keep: 500, bytes: 1 * MB },
};

type Entry = { savedAt: number; bytes: number; owner?: string };
type Index = Record<string, Entry>;

type Store = {
  get(id: string): Promise<unknown>;
  put(id: string, value: unknown): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
};
type Backend = { transact<T>(mode: IDBTransactionMode, work: (store: Store) => Promise<T>): Promise<T> };

function memoryBackend(): Backend {
  const rows = new Map<string, unknown>();
  const store: Store = {
    get: async (id) => rows.get(id),
    put: async (id, value) => void rows.set(id, value),
    remove: async (id) => void rows.delete(id),
    clear: async () => rows.clear(),
  };
  return { transact: (_mode, work) => work(store) };
}

function indexedBackend(): Backend {
  let opening: Promise<IDBDatabase> | null = null;
  const open = () => (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Another tab holds an older cache"));
  }));
  return {
    async transact(mode, work) {
      const db = await open();
      const transaction = db.transaction(STORE, mode);
      const objects = transaction.objectStore(STORE);
      const done = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error ?? new Error("Cache write aborted"));
      });
      done.catch(() => {});
      const ask = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const store: Store = {
        get: (id) => ask(objects.get(id)),
        put: async (id, value) => void (await ask(objects.put(value, id))),
        remove: async (id) => void (await ask(objects.delete(id))),
        clear: async () => void (await ask(objects.clear())),
      };
      try {
        const result = await work(store);
        await done;
        return result;
      } catch (error) {
        try { transaction.abort(); } catch { }
        throw error;
      }
    },
  };
}

let backend: Backend | null = null;

let writes: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = writes.then(work, work);
  writes = run.catch(() => {});
  return run;
}

const GENERATION = "generation";
let generation: Promise<string> | null = null;
const newGeneration = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
function tabGeneration(): Promise<string> {
  return (generation ??= storage().transact("readwrite", async (store) => {
    const stored = await store.get(GENERATION);
    if (typeof stored === "string") return stored;
    const fresh = newGeneration();
    await store.put(GENERATION, fresh);
    return fresh;
  }));
}

let stopped = false;
export function stopCacheWrites() { stopped = true; }
function storage(): Backend {
  if (backend) return backend;
  try {
    backend = typeof indexedDB === "undefined" ? memoryBackend() : indexedBackend();
  } catch {
    backend = memoryBackend();
  }
  return backend;
}

export function resetCacheForTest() {
  backend = null;
  generation = null;
  stopped = false;
  writes = Promise.resolve();
}

export const FORGET_CHANNEL = `${DB_NAME}.forget`;

export async function clearCache(): Promise<void> {
  await serial(() => storage().transact("readwrite", async (store) => {
    await store.clear();
    await store.put(GENERATION, newGeneration());
  })).catch(() => {});
  backend = null;
  generation = null;
}

const bytesOf = (value: unknown) => {
  try { return JSON.stringify(value)?.length ?? 0; } catch { return Number.MAX_SAFE_INTEGER; }
};

const kindOf = (id: string) => id.split(":")[0] ?? id;

async function readIndex(store: Store): Promise<Index> {
  const value = await store.get(INDEX);
  if (!value || typeof value !== "object") return {};
  const out: Index = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const { savedAt, bytes, owner } = entry as Entry;
    if (typeof savedAt === "number" && typeof bytes === "number") out[id] = { savedAt, bytes, ...(typeof owner === "string" ? { owner } : {}) };
  }
  return out;
}

async function writeRecord(id: string, value: unknown, knownBytes?: number, owner?: string): Promise<boolean> {
  const mine = await tabGeneration();
  const bytes = knownBytes ?? bytesOf(value);
  let dropped: string[] = [];
  const written = await storage().transact("readwrite", async (store) => {
    if (await store.get(GENERATION) !== mine || await store.get(`gone:${id}`) !== undefined) return false;
    if (owner && await store.get(`gone:${owner}`) !== undefined) return false;
    const index = await readIndex(store);
    const now = Date.now();
    const plan = (incoming: boolean) => {
      const rows0: Index = { ...index, ...(incoming ? { [id]: { savedAt: now, bytes, ...(owner ? { owner } : {}) } } : {}) };
      const dropping: string[] = [];
      const kept: Index = {};
      for (const kind of new Set(Object.keys(rows0).map(kindOf))) {
        const rule = RULES[kind] ?? { keep: 4, bytes: 4 * MB };
        const rows = Object.entries(rows0)
          .filter(([key]) => kindOf(key) === kind)
          .sort((a, b) => (incoming ? Number(b[0] === id) - Number(a[0] === id) : 0) || (b[1].savedAt - a[1].savedAt) || (a[0] < b[0] ? -1 : 1));
        let count = 0;
        let total = 0;
        for (const [key, entry] of rows) {
          const overAge = now - entry.savedAt > EXPIRES_MS;
          const overCount = count >= rule.keep;
          const overBytes = count > 0 && total + entry.bytes > rule.bytes;
          if (!(incoming && key === id) && (overAge || overCount || overBytes)) { dropping.push(key); continue; }
          kept[key] = entry;
          count++;
          total += entry.bytes;
        }
      }
      const going = new Set(dropping);
      for (let grew = true; grew;) {
        grew = false;
        for (const [key, entry] of Object.entries(kept)) {
          if (!(incoming && key === id) && entry.owner && going.has(entry.owner)) { going.add(key); delete kept[key]; grew = true; }
        }
      }
      return { kept, going };
    };
    let { kept, going } = plan(true);
    const orphan = !!owner && going.has(owner);
    if (orphan) ({ kept, going } = plan(false));
    await store.put(INDEX, kept);
    for (const key of going) await store.remove(key);
    if (!orphan) await store.put(id, value);
    if ([...going].some((key) => kindOf(key) === "gone")) await store.put(GENERATION, newGeneration());
    dropped = [...going];
    if (orphan) return false;
    dropped = [...going];
    return true;
  });
  announceDropped(dropped);
  return written;
}

const droppedListeners = new Set<(ids: string[]) => void>();
let dropChannel: BroadcastChannel | null = null;
function dropBroadcast(): BroadcastChannel | null {
  if (dropChannel || typeof BroadcastChannel === "undefined") return dropChannel;
  try {
    dropChannel = new BroadcastChannel(`${DB_NAME}.dropped`);
    dropChannel.onmessage = (event) => { if (Array.isArray(event.data)) for (const listener of droppedListeners) listener(event.data); };
    (dropChannel as BroadcastChannel & { unref?: () => void }).unref?.();
  } catch { dropChannel = null; }
  return dropChannel;
}
function announceDropped(ids: string[]) {
  if (!ids.length) return;
  for (const listener of droppedListeners) listener(ids);
  try { dropBroadcast()?.postMessage(ids); } catch { }
}
export function onRecordsDropped(listener: (ids: string[]) => void) {
  droppedListeners.add(listener);
  dropBroadcast();
}

export async function readRecord<T>(id: string, usable: (value: unknown) => value is T): Promise<T | null> {
  if (stopped) return null;
  const mine = await tabGeneration().catch(() => null);
  if (!mine) return null;
  const value = await storage().transact("readonly", async (store) => {
    if (await store.get(GENERATION) !== mine) return null;
    const entry = (await readIndex(store))[id];
    return entry && fresh(entry.savedAt) ? store.get(id) : null;
  }).catch(() => null);
  return !stopped && usable(value) ? value : null;
}

export async function forgetRecords(ids: string[], { deleted = false }: { deleted?: boolean } = {}): Promise<string[]> {
  if (!ids.length) return [];
  return serial(() => storage().transact("readwrite", async (store) => {
    const index = await readIndex(store);
    const now = Date.now();
    const going = new Set(ids);
    if (deleted) {
      for (let grew = true; grew;) {
        grew = false;
        for (const [key, entry] of Object.entries(index)) {
          if (entry.owner && going.has(entry.owner) && !going.has(key)) { going.add(key); grew = true; }
        }
      }
    }
    for (const id of going) delete index[id];
    if (deleted) {
      for (const id of going) {
        if (id.startsWith("asset:")) continue;
        index[`gone:${id}`] = { savedAt: now, bytes: 0 };
        await store.put(`gone:${id}`, now);
      }
    }
    await store.put(INDEX, index);
    for (const id of going) await store.remove(id);
    return [...going];
  })).then((gone) => { announceDropped(gone); return gone; }, () => [] as string[]);
}

export async function deletedRecords(ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (!ids.length) return found;
  await storage().transact("readonly", async (store) => {
    for (const id of ids) if (await store.get(`gone:${id}`) !== undefined) found.add(id);
  }).catch(() => {});
  return found;
}

export const cacheStopped = () => stopped;

async function writeQuietly(id: string, value: unknown, knownBytes?: number, owner?: string): Promise<boolean> {
  if (stopped) return false;
  return serial(() => writeRecord(id, value, knownBytes, owner)).catch(() => false);
}

const isView = (key: string) => (value: unknown): value is CachedView => {
  if (!value || typeof value !== "object") return false;
  const view = value as Partial<CachedView>;
  return view.v === 1 && view.key === key && fresh(view.savedAt) && Array.isArray(view.items) && Array.isArray(view.runs);
};

export async function readView(key: string): Promise<CachedView | null> {
  return readRecord(`view:${key}`, isView(key));
}

export async function writeView(view: CachedView, limit = VIEW_BYTES, owner?: string): Promise<void> {
  const trimmed: CachedView = { ...view, requests: view.requests.slice(0, 40), subagents: view.subagents.slice(0, 200) };
  while (bytesOf(trimmed) > limit && trimmed.items.length > 20) trimmed.items = trimmed.items.slice(Math.ceil(trimmed.items.length / 4));
  if (bytesOf(trimmed) > limit) trimmed.runs = trimmed.runs.slice(-40);
  if (bytesOf(trimmed) > limit) return;
  await writeQuietly(`view:${view.key}`, trimmed, undefined, owner);
}

export async function readBoot(): Promise<CachedBoot | null> {
  return readRecord("boot", (value): value is CachedBoot => {
    if (!value || typeof value !== "object") return false;
    const boot = value as Partial<CachedBoot>;
    return boot.v === 1 && fresh(boot.savedAt) && Array.isArray(boot.bots) && typeof boot.botsRoot === "string";
  });
}

export async function writeBoot(boot: Omit<CachedBoot, "v" | "savedAt">): Promise<void> {
  await writeQuietly("boot", { ...boot, v: 1, savedAt: Date.now() });
}

export async function readRooms(): Promise<RoomSummary[] | null> {
  const cached = await readRecord("rooms", (value): value is CachedRooms => !!value && typeof value === "object" && (value as CachedRooms).v === 1 && Array.isArray((value as CachedRooms).rooms));
  return cached?.rooms ?? null;
}

export async function writeRooms(rooms: RoomSummary[]): Promise<void> {
  const record = { v: 1, savedAt: Date.now(), rooms };
  if (bytesOf(record) > RULES.rooms.bytes) return;
  await writeQuietly("rooms", record);
}

export async function readRoom(id: string): Promise<RoomView | null> {
  const cached = await readRecord(`room:${id}`, (value): value is CachedRoom => {
    if (!value || typeof value !== "object") return false;
    const room = value as Partial<CachedRoom>;
    return room.v === 1 && room.id === id && !!room.room && Array.isArray(room.room.turns);
  });
  return cached?.room ?? null;
}

export async function writeRoom(room: RoomView): Promise<void> {
  const turns = Array.isArray(room.turns) ? room.turns : [];
  const trimmed = { ...room, turns: turns.slice(-400) };
  while (bytesOf(trimmed) > ROOM_VIEW_BYTES && trimmed.turns.length > 20) {
    trimmed.turns = trimmed.turns.slice(Math.ceil(trimmed.turns.length / 4));
  }
  if (bytesOf(trimmed) > ROOM_VIEW_BYTES) return;
  await writeQuietly(`room:${room.id}`, { v: 1, id: room.id, savedAt: Date.now(), room: trimmed });
}

export const forgetRoom = (id: string) => forgetRecords([`room:${id}`], { deleted: true });

export async function readAsset<T>(key: string, usable: (value: unknown) => value is T): Promise<T | null> {
  return readRecord(`asset:${key}`, usable);
}

export async function writeAsset(key: string, value: unknown, owner?: string): Promise<boolean> {
  const size = (value as { bytes?: unknown })?.bytes;
  return writeQuietly(`asset:${key}`, value, typeof size === "number" ? size : undefined, owner);
}
