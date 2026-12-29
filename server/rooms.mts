import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 8;
export const MAX_TURNS = 200;
export const MAX_NAME = 60;
export const MAX_DESCRIPTION = 200;
export const MAX_GUIDANCE = 2_000;
export const MAX_MESSAGE = 20_000;
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENTS_BYTES = 25 * 1024 * 1024;

export const ROOM_MODES = ["panel", "roundtable"] as const;
export const RESPONDERS = ["lead", "everyone", "mentions"] as const;
export const MENTION_POLICIES = ["anywhere", "leading"] as const;

export type RoomMode = (typeof ROOM_MODES)[number];
export type DefaultResponder = (typeof RESPONDERS)[number];
export type MentionPolicy = (typeof MENTION_POLICIES)[number];

export type RoomSettings = {
  mode: RoomMode;
  defaultResponder: DefaultResponder;
  lead: string;
  model: unknown;
  mentionPolicy: MentionPolicy;
  allowCrossMentions: boolean;
  maxWaves: number;
  maxReplies: number;
  memberTimeoutMin: number;
  turnDeadlineMin: number;
  notifications: boolean;
};

export const DEFAULT_SETTINGS: Omit<RoomSettings, "lead"> = {
  mode: "panel",
  defaultResponder: "lead",
  model: "inherit",
  mentionPolicy: "anywhere",
  allowCrossMentions: true,
  maxWaves: 3,
  maxReplies: 10,
  memberTimeoutMin: 10,
  turnDeadlineMin: 20,
  notifications: true,
};

export type RoomMemberStatus = "pending" | "ready" | "unavailable";
export type RoomMember = {
  slug: string;
  name?: string;
  threadId: string | null;
  status: RoomMemberStatus;
  model: unknown;
  runtimeMode: string;
  lastTurnAt: string | null;
  fresh?: boolean;
  addedAt: string;
};

export type FormerMember = RoomMember & { removedAt: string };

export type RoomAttachment = { type: "image" | "file"; id: string; name: string; mimeType: string; sizeBytes: number };

export type RoomTurnStatus = "queued" | "running" | "done" | "stopped" | "interrupted" | "failed";
export type RoomRun = {
  slug: string;
  runId: string | null;
  replyRunId?: string;
  replyItemId?: string;
  delegationTimedOut?: boolean;
  late?: boolean;
  status?: "replied" | "passed" | "no-reply" | "failed" | "timeout" | "stopped";
  error?: string;
  at?: string;
};
export type RoomTurn = {
  id: string;
  at: string;
  text: string;
  mentions: string[];
  replyTo: string | null;
  status: RoomTurnStatus;
  runs: RoomRun[];
  attachments?: RoomAttachment[];
};

export type Room = {
  id: string;
  name: string;
  description: string;
  guidance: string;
  section: string | null;
  pinned: boolean;
  createdAt: string;
  settings: RoomSettings;
  members: RoomMember[];
  formerMembers: FormerMember[];
  turns: RoomTurn[];
};

export type BotIdentity = { slug: string; name: string };

export class RoomsError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "RoomsError";
    this.status = status;
  }
}

type RoomsFile = { version: 1; rooms: Room[] };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const int = (value: unknown, min: number, max: number): number => {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RoomsError(`must be a whole number between ${min} and ${max}`);
  }
  return parsed;
};

export function normalizeName(value: unknown): string {
  const name = text(value).replace(/\s+/g, " ");
  if (!name) throw new RoomsError("a room needs a name");
  if (name.length > MAX_NAME) throw new RoomsError(`the name is longer than ${MAX_NAME} characters`);
  return name;
}

export function normalizeText(value: unknown, max: number, field: string): string {
  const body = typeof value === "string" ? value.trim() : "";
  if (body.length > max) throw new RoomsError(`${field} is longer than ${max} characters`);
  return body;
}

export function normalizeSettings(patch: unknown, members: string[], current?: RoomSettings): RoomSettings {
  const base: RoomSettings = current ?? { ...DEFAULT_SETTINGS, lead: members[0] ?? "" };
  const input = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
  const pick = <T,>(key: keyof RoomSettings, allowed: readonly T[], fallback: T): T => {
    const value = input[key];
    if (value === undefined) return current ? (current[key] as T) ?? fallback : fallback;
    if (!allowed.includes(value as T)) throw new RoomsError(`settings.${String(key)} must be one of ${allowed.join(", ")}`);
    return value as T;
  };
  const settings: RoomSettings = {
    mode: pick("mode", ROOM_MODES, base.mode),
    defaultResponder: pick("defaultResponder", RESPONDERS, base.defaultResponder),
    lead: current && input.lead === undefined ? current.lead : String(input.lead ?? base.lead),
    model: input.model === undefined ? base.model : input.model,
    mentionPolicy: pick("mentionPolicy", MENTION_POLICIES, base.mentionPolicy),
    allowCrossMentions: input.allowCrossMentions === undefined ? base.allowCrossMentions : input.allowCrossMentions === true,
    maxWaves: input.maxWaves === undefined ? base.maxWaves : int(input.maxWaves, 1, 5),
    maxReplies: input.maxReplies === undefined ? base.maxReplies : int(input.maxReplies, 1, 20),
    memberTimeoutMin: input.memberTimeoutMin === undefined ? base.memberTimeoutMin : int(input.memberTimeoutMin, 1, 60),
    turnDeadlineMin: input.turnDeadlineMin === undefined ? base.turnDeadlineMin : int(input.turnDeadlineMin, 1, 120),
    notifications: input.notifications === undefined ? base.notifications : input.notifications === true,
  };
  if (members.length > 0 && !members.includes(settings.lead)) settings.lead = members[0];
  if (members.length === 0) settings.lead = "";
  return settings;
}

export function validateMembers(slugs: unknown, bots: BotIdentity[]): BotIdentity[] {
  if (!Array.isArray(slugs)) throw new RoomsError("members must be a list of Bot slugs");
  const unique = [...new Set(slugs.map((slug) => text(slug)).filter(Boolean))];
  if (unique.length < MIN_MEMBERS) throw new RoomsError(`a room needs at least ${MIN_MEMBERS} members`);
  if (unique.length > MAX_MEMBERS) throw new RoomsError(`a room holds at most ${MAX_MEMBERS} members`);
  const bySlug = new Map(bots.map((bot) => [bot.slug, bot]));
  const resolved: BotIdentity[] = [];
  for (const slug of unique) {
    const bot = bySlug.get(slug);
    if (!bot) throw new RoomsError(`unknown Bot: ${slug}`);
    resolved.push(bot);
  }
  const seen = new Map<string, string>();
  for (const bot of resolved) {
    const key = bot.name.trim().toLowerCase();
    const other = seen.get(key);
    if (other) throw new RoomsError(`two members are called ${bot.name}; a room needs unique names`);
    seen.set(key, bot.slug);
  }
  return resolved;
}

export function validateAttachments(value: unknown): RoomAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new RoomsError("attachments must be a list");
  if (value.length > MAX_ATTACHMENTS) throw new RoomsError(`a message holds at most ${MAX_ATTACHMENTS} files`);
  const attachments = value.map((item): RoomAttachment => {
    if (!item || typeof item !== "object") throw new RoomsError("an attachment is malformed");
    const { type, id, name, mimeType, sizeBytes } = item as Record<string, unknown>;
    if (type !== "image" && type !== "file") throw new RoomsError("an attachment is neither an image nor a file");
    if (typeof id !== "string" || !id.trim() || id.length > 256) throw new RoomsError("an attachment needs an id");
    if (typeof name !== "string" || !name.trim() || name.length > 255) throw new RoomsError("an attachment needs a name");
    if (typeof mimeType !== "string" || !mimeType.trim() || mimeType.length > 100) throw new RoomsError("an attachment needs a mime type");
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_ATTACHMENT_BYTES) {
      throw new RoomsError("an attachment has a size the room cannot relay");
    }
    if (type === "image" && !/^image\//i.test(mimeType)) throw new RoomsError("an image attachment needs an image mime type");
    return { type, id: id.trim(), name: name.trim(), mimeType: mimeType.trim(), sizeBytes };
  });
  if (attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0) > MAX_ATTACHMENTS_BYTES) {
    throw new RoomsError("the files are larger than a room message allows");
  }
  return attachments;
}

export function pendingMember(slug: string, name: string, at: string): RoomMember {
  return { slug, name, threadId: null, status: "pending", model: null, runtimeMode: "inherit", lastTurnAt: null, addedAt: at };
}

export type CreateRoomInput = {
  name: unknown;
  description?: unknown;
  guidance?: unknown;
  section?: unknown;
  pinned?: unknown;
  members: BotIdentity[];
  settings?: unknown;
};

export function createRooms({ file, now = () => new Date().toISOString(), newId = () => randomBytes(4).toString("hex") }: {
  file: string;
  now?: () => string;
  newId?: () => string;
}) {
  let cache: RoomsFile | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  async function load(): Promise<RoomsFile> {
    if (cache) return cache;
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as Partial<RoomsFile>;
      const rooms = Array.isArray(raw.rooms) ? raw.rooms.filter((room): room is Room => !!room && typeof room.id === "string") : [];
      cache = {
        version: 1,
        rooms: rooms.map((room) => ({
          ...room,
          members: Array.isArray(room.members) ? room.members : [],
          formerMembers: Array.isArray(room.formerMembers) ? room.formerMembers : [],
          turns: Array.isArray(room.turns) ? room.turns : [],
        })),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      cache = { version: 1, rooms: [] };
    }
    return cache;
  }

  async function save(next: RoomsFile): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, file);
    cache = next;
  }

  function serialize<T>(work: (state: RoomsFile) => Promise<T> | T): Promise<T> {
    const run = queue.then(async () => {
      const state = await load();
      return work(state);
    });
    queue = run.catch(() => {});
    return run;
  }

  const clone = (room: Room): Room => JSON.parse(JSON.stringify(room)) as Room;

  return {
    file,
    async list(): Promise<Room[]> {
      const state = await load();
      return state.rooms.map(clone);
    },
    async get(id: string): Promise<Room | null> {
      const state = await load();
      const room = state.rooms.find((candidate) => candidate.id === id);
      return room ? clone(room) : null;
    },
    async find(predicate: (room: Room) => boolean): Promise<Room | null> {
      const state = await load();
      const room = state.rooms.find(predicate);
      return room ? clone(room) : null;
    },
    async create(input: CreateRoomInput): Promise<Room> {
      return serialize((state) => {
        const members = input.members.map((bot) => pendingMember(bot.slug, bot.name, now()));
        const settings = normalizeSettings(input.settings, members.map((member) => member.slug));
        const room: Room = {
          id: newId(),
          name: normalizeName(input.name),
          description: normalizeText(input.description, MAX_DESCRIPTION, "the description"),
          guidance: normalizeText(input.guidance, MAX_GUIDANCE, "the guidance"),
          section: typeof input.section === "string" && input.section.trim() ? input.section.trim().slice(0, 60) : null,
          pinned: input.pinned === true,
          createdAt: now(),
          settings,
          members,
          formerMembers: [],
          turns: [],
        };
        if (state.rooms.some((candidate) => candidate.name.toLowerCase() === room.name.toLowerCase())) {
          throw new RoomsError("a room with that name already exists", 409);
        }
        state.rooms.push(room);
        return save(state).then(() => clone(room));
      });
    },
    async update(id: string, patch: Record<string, unknown>): Promise<Room> {
      return serialize(async (state) => {
        const current = state.rooms.find((candidate) => candidate.id === id);
        if (!current) throw new RoomsError("no such room", 404);
        const room = clone(current);
        if (patch.name !== undefined) {
          const name = normalizeName(patch.name);
          if (state.rooms.some((candidate) => candidate.id !== id && candidate.name.toLowerCase() === name.toLowerCase())) {
            throw new RoomsError("a room with that name already exists", 409);
          }
          room.name = name;
        }
        if (patch.description !== undefined) room.description = normalizeText(patch.description, MAX_DESCRIPTION, "the description");
        if (patch.guidance !== undefined) room.guidance = normalizeText(patch.guidance, MAX_GUIDANCE, "the guidance");
        if (patch.section !== undefined) room.section = typeof patch.section === "string" && patch.section.trim() ? patch.section.trim().slice(0, 60) : null;
        if (patch.pinned !== undefined) room.pinned = patch.pinned === true;
        if (Array.isArray(patch.members)) {
          const identities: BotIdentity[] = [];
          const seen = new Set<string>();
          for (const item of patch.members) {
            const candidate = item && typeof item === "object" ? item as { slug?: unknown; name?: unknown } : null;
            const slug = text(candidate ? candidate.slug : item);
            if (!slug || seen.has(slug)) continue;
            seen.add(slug);
            identities.push({ slug, name: text(candidate?.name) || slug });
          }
          const currentBySlug = new Map(room.members.map((member) => [member.slug, member]));
          const formerBySlug = new Map(room.formerMembers.map((member) => [member.slug, member]));
          const next: RoomMember[] = [];
          for (const bot of identities) {
            const current = currentBySlug.get(bot.slug);
            if (current) {
              next.push({ ...current, name: bot.name });
              continue;
            }
            const former = formerBySlug.get(bot.slug);
            if (former) {
              const { removedAt: _removedAt, ...member } = former;
              next.push({ ...member, name: bot.name, status: member.threadId ? "ready" : "pending" });
              continue;
            }
            next.push(pendingMember(bot.slug, bot.name, now()));
          }
          const kept = new Set(identities.map((bot) => bot.slug));
          const removed = room.members
            .filter((member) => !kept.has(member.slug))
            .map((member) => ({ ...member, name: member.name ?? member.slug, removedAt: now() }));
          room.formerMembers = [...room.formerMembers.filter((member) => !kept.has(member.slug)), ...removed];
          room.members = next;
        }
        room.settings = normalizeSettings(patch.settings, room.members.map((member) => member.slug), room.settings);
        await save({ ...state, rooms: state.rooms.map((candidate) => (candidate.id === id ? room : candidate)) });
        return clone(room);
      });
    },
    async remove(id: string): Promise<void> {
      return serialize(async (state) => {
        const index = state.rooms.findIndex((room) => room.id === id);
        if (index < 0) throw new RoomsError("no such room", 404);
        state.rooms.splice(index, 1);
        await save(state);
      });
    },
    async setMember(id: string, slug: string, patch: Partial<RoomMember>): Promise<Room> {
      return serialize(async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) throw new RoomsError("no such room", 404);
        const member = room.members.find((candidate) => candidate.slug === slug);
        if (!member) throw new RoomsError("no such member", 404);
        Object.assign(member, patch);
        await save(state);
        return clone(room);
      });
    },
    async appendTurn(id: string, turn: RoomTurn): Promise<Room> {
      return serialize(async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) throw new RoomsError("no such room", 404);
        room.turns.push(JSON.parse(JSON.stringify(turn)) as RoomTurn);
        if (room.turns.length > MAX_TURNS) room.turns.splice(0, room.turns.length - MAX_TURNS);
        await save(state);
        return clone(room);
      });
    },
    async clearTurns(id: string): Promise<Room> {
      return serialize(async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) throw new RoomsError("no such room", 404);
        room.turns = [];
        for (const member of room.members) member.lastTurnAt = null;
        await save(state);
        return clone(room);
      });
    },
    async setTurnRun(id: string, turnId: string, part: RoomRun): Promise<void> {
      return serialize(async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        const turn = room?.turns.find((candidate) => candidate.id === turnId);
        if (!turn) return;
        const entry = turn.runs.find((candidate) => candidate.slug === part.slug && candidate.runId === part.runId);
        if (entry) Object.assign(entry, part);
        else turn.runs.push({ ...part });
        await save(state);
      });
    },
    async patchTurn(id: string, turnId: string, patch: Partial<RoomTurn>): Promise<Room | null> {
      return serialize(async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) return null;
        const turn = room.turns.find((candidate) => candidate.id === turnId);
        if (!turn) return null;
        Object.assign(turn, patch);
        await save(state);
        return clone(room);
      });
    },
    async stopQueued(id: string): Promise<Room | null> {
      return serialize(async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) return null;
        let changed = false;
        for (const turn of room.turns) {
          if (turn.status !== "queued") continue;
          turn.status = "stopped";
          changed = true;
        }
        if (changed) await save(state);
        return changed ? clone(room) : null;
      });
    },
    async interruptRunning(): Promise<string[]> {
      return serialize(async (state) => {
        const interrupted: string[] = [];
        for (const room of state.rooms) {
          for (const turn of room.turns) {
            if (turn.status === "running" || turn.status === "queued") {
              turn.status = "interrupted";
              interrupted.push(`${room.id}/${turn.id}`);
            }
          }
        }
        if (interrupted.length > 0) await save(state);
        return interrupted;
      });
    },
  };
}

export type RoomsStore = ReturnType<typeof createRooms>;
