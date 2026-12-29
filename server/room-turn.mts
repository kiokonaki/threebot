import { randomUUID } from "node:crypto";
import { addressedMembers, chainReply, clip, formatRoomLine, isPass, recordedRoomReply, ROOM_RUN_OVER, type ChainRun, type ChainTask, type ReplyItem, type RoomLine } from "./room-lines.mts";
import { launchRoomThread, type LaunchDefaults, type RoomBot, type RoomRpc } from "./rooms-threads.mts";
import { validateAttachments, type Room, type RoomAttachment, type RoomMember, type RoomRun, type RoomTurn, type RoomsStore } from "./rooms.mts";

export type RoomMessage = { text: string; mentions?: string[]; replyTo?: string | null; attachments?: RoomAttachment[] };

export type RoomNotification = { title: string; body: string; url: string; room: string; kind: "waiting" | "finished"; speaker?: string };

export type EngineRpc = RoomRpc & { dispatch(command: object): Promise<unknown> };

export type EngineDeps = {
  rooms: RoomsStore;
  rpc: EngineRpc;
  bots: () => Promise<Map<string, RoomBot>>;
  defaults: () => Promise<LaunchDefaults>;
  notify?: (payload: RoomNotification) => Promise<void> | void;
  log?: (line: string) => void;
  pollMs?: number;
  nowMs?: () => number;
};

type Projection = {
  runs?: (ChainRun & { status: string; userMessageId?: string })[] | null;
  turnItems?: ReplyItem[] | null;
  subagents?: ChainTask[] | null;
} | null;

type QueuedMessage = { turnId: string; message: RoomMessage };
type ActiveTurn = { turnId: string; abort: boolean; threads: Map<string, string | null> };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nameOfSlug = (slug: string) => slug;
class StoppedError extends Error {}

export function speakersFor(room: Room, message: RoomMessage, nameOf: (slug: string) => string = nameOfSlug): RoomMember[] {
  const available = room.members.filter((member) => member.status !== "unavailable");
  const bySlug = new Map(available.map((member) => [member.slug, member]));
  const named = (message.mentions ?? []).map((slug) => slug.toLowerCase());
  if (named.some((slug) => slug === "all" || slug === "everyone")) return available;
  const explicit = (message.mentions ?? []).flatMap((slug) => (bySlug.has(slug) ? [bySlug.get(slug)!] : []));
  if (explicit.length > 0) return explicit;
  if (!message.mentions?.length && message.text.trim() !== "") {
    const parsed = addressedMembers(message.text, available.map((member) => ({ slug: member.slug, name: nameOf(member.slug) })), room.settings.mentionPolicy);
    const matched = parsed.slugs.flatMap((slug) => (bySlug.has(slug) ? [bySlug.get(slug)!] : []));
    if (matched.length > 0) return matched;
  }
  if (room.settings.defaultResponder === "everyone") return available;
  if (room.settings.defaultResponder === "mentions") return [];
  const lead = bySlug.get(room.settings.lead);
  return lead ? [lead] : available.slice(0, 1);
}

export function linesFor(room: Room, member: RoomMember, history: RoomLine[] = []): string[] {
  const since = Date.parse(member.lastTurnAt ?? "");
  return history
    .filter((line) => !Number.isFinite(since) || (Date.parse(line.at) || 0) > since)
    .slice(-24)
    .map(formatRoomLine);
}

export function rotateSpeakers(members: RoomMember[], by: number): RoomMember[] {
  if (members.length < 2 || by <= 0) return members;
  const offset = by % members.length;
  return [...members.slice(offset), ...members.slice(0, offset)];
}

export function promptFor({ room, member, message, lines, nameOf = nameOfSlug }: {
  room: Room;
  member: RoomMember;
  message: RoomMessage;
  lines: string[];
  nameOf?: (slug: string) => string;
}): string {
  const others = room.members.filter((candidate) => candidate.slug !== member.slug).map((candidate) => nameOf(candidate.slug));
  const header = `[Room "#${room.name}" · with ${others.join(", ") || "the user"}]`;
  const intro = `You are ${nameOf(member.slug)}, in a room with the user${others.length ? ` and ${others.join(", ")}` : ""}. `
    + "This is a shared conversation, not your private chat: keep private details from your one-to-one chats out of it. "
    + "Your final reply of this turn is the one message the room sees; keep it short. "
    + "If the user addresses you directly, answer briefly even if it is a single line; reply exactly \"(pass)\" only when the message is for the room in general and you have nothing to add.";
  const about = [room.description, room.guidance].filter((part) => part && part.trim() !== "").join("\n");
  const mode = room.settings.mode === "roundtable"
    ? "Members speak in order and you see what they said before you in this turn. @mention a teammate only when you need their answer: it brings them back in."
    : "Teammates in this room answer independently; they do not see your reply, and mentioning a teammate here does not wake it.";
  const body = lines.length > 0 ? `Recent room:\n${lines.join("\n")}` : "";
  const quote = message.replyTo ? "[replying to a message from the room]" : "";
  const files = message.attachments ?? [];
  const attached = files.length > 0 ? `The user attached: ${files.map((file) => `${file.name} (${file.type === "image" ? "image" : "file"})`).join(", ")}.` : "";
  const asked = message.text.trim()
    ? `The user's message:\n${message.text.trim()}`
    : files.length > 0 ? "The user sent these files without a message." : "";
  return [header, intro, about, mode, body, quote, attached, asked, `It's your turn, ${nameOf(member.slug)}.`]
    .filter((part) => part !== "")
    .join("\n\n");
}

export function crossMentions(replies: { slug: string; text: string }[], room: Room, nameOf: (slug: string) => string = nameOfSlug): RoomMember[] {
  const available = room.members.filter((member) => member.status !== "unavailable");
  const roster = available.map((member) => ({ slug: member.slug, name: nameOf(member.slug) }));
  const next = new Map<string, RoomMember>();
  for (const reply of replies) {
    const { slugs, all } = addressedMembers(reply.text, roster, "anywhere");
    if (all) {
      for (const member of available) if (member.slug !== reply.slug) next.set(member.slug, member);
      continue;
    }
    for (const slug of slugs) {
      const member = available.find((candidate) => candidate.slug === slug);
      if (member && member.slug !== reply.slug) next.set(member.slug, member);
    }
  }
  return [...next.values()];
}

function claimedAttachments(value: unknown): RoomAttachment[] {
  try {
    return validateAttachments(value);
  } catch {
    return [];
  }
}

export function createRoomEngine({ rooms, rpc, bots, defaults, notify, log = () => {}, pollMs = 1_000, nowMs = () => Date.now() }: EngineDeps) {
  const active = new Map<string, ActiveTurn>();
  const queues = new Map<string, QueuedMessage[]>();
  const names = new Map<string, string>();
  const nameOf = (slug: string) => names.get(slug) ?? slug;

  async function readHistory(room: Room): Promise<RoomLine[]> {
    const history: RoomLine[] = room.turns
      .filter((turn) => turn.text.trim() !== "" || (turn.attachments?.length ?? 0) > 0)
      .map((turn) => {
        const files = turn.attachments?.map((attachment) => attachment.name) ?? [];
        const marker = files.length > 0 ? `[attached: ${files.join(", ")}]` : "";
        return { at: turn.at, author: { kind: "user" as const }, text: [marker, clip(turn.text.trim(), 1_200)].filter(Boolean).join(" ") };
      });
    const people = [...room.members, ...room.formerMembers];
    const seenThreads = new Set<string>();
    await Promise.all(people.map(async (member) => {
      const threadId = member.threadId;
      if (!threadId || seenThreads.has(threadId)) return;
      seenThreads.add(threadId);
      const projection = (await rpc.call("orchestration.getThreadProjection", { threadId }).catch(() => null)) as Projection;
      const items = projection?.turnItems ?? [];
      const runs = projection?.runs ?? [];
      const registered = room.turns.flatMap((turn) => turn.runs.filter((run) => run.slug === member.slug).map((run) => ({ run, status: turn.status })));
      for (const { run, status } of registered) {
        const reply = recordedRoomReply(items, runs, run, status, projection?.subagents ?? []);
        if (!reply) continue;
        const text = reply.text.trim();
        if (text === "" || isPass(text)) continue;
        history.push({
          at: reply.at ?? "",
          author: { kind: "bot", slug: member.slug, name: nameOf(member.slug) },
          text: clip(text, 1_200),
        });
      }
    }));
    return history
      .filter((line) => (Date.parse(line.at) || 0) > 0)
      .sort((left, right) => (Date.parse(left.at) || 0) - (Date.parse(right.at) || 0));
  }

  async function ensureThread(room: Room, member: RoomMember, roster: Map<string, RoomBot>, launchDefaults: LaunchDefaults): Promise<RoomMember> {
    if (member.threadId) return member;
    const bot = roster.get(member.slug);
    if (!bot) throw new Error(`unknown Bot: ${member.slug}`);
    const launched = await launchRoomThread({ rpc, room, slug: member.slug, bot, settings: room.settings, defaults: launchDefaults });
    const updated = await rooms.setMember(room.id, member.slug, {
      threadId: launched.threadId,
      status: "ready",
      model: launched.modelSelection,
      runtimeMode: launched.runtimeMode,
    });
    return updated.members.find((candidate) => candidate.slug === member.slug) ?? member;
  }

  async function waitForRun(
    threadId: string,
    messageId: string,
    deadline: number,
    aborted: () => boolean,
    hooks: { onRun?: (runId: string) => void; onWaiting?: () => void; onSent?: (attachments: unknown[]) => void } = {},
  ): Promise<{ status: string; runId: string | null; reply: { id: string; runId: string; text: string; at: string | null } | null; delegated: number }> {
    let runId: string | null = null;
    let waiting = false;
    let sentSeen = false;
    let delegated = 0;
    for (;;) {
      if (aborted()) return { status: "stopped", runId, reply: null, delegated };
      const projection = (await rpc.call("orchestration.getThreadProjection", { threadId }).catch(() => null)) as Projection;
      if (aborted()) return { status: "stopped", runId, reply: null, delegated };
      const now = nowMs();
      const runs = projection?.runs ?? [];
      const items = projection?.turnItems ?? [];
      const run = runs.find((candidate) => candidate.userMessageId === messageId) ?? null;
      if (run && run.id !== runId) {
        runId = run.id;
        hooks.onRun?.(run.id);
      }
      const resolved = run && ROOM_RUN_OVER.has(run.status) ? chainReply(items, runs, run.id, now, projection?.subagents ?? []) : null;
      const activeRuns = resolved?.chain.runIds ?? (run ? [run.id] : []);
      if (!waiting && runs.some((candidate) => candidate.status === "waiting" && activeRuns.includes(candidate.id))) {
        waiting = true;
        hooks.onWaiting?.();
      }
      const sent = items.find((item) => item.type === "user_message" && item.messageId === messageId);
      if (!sentSeen && sent) { sentSeen = true; hooks.onSent?.(sent.attachments ?? []); }
      if (run && resolved) {
        const { chain, reply, answerStatus, completedAt } = resolved;
        delegated = chain.children.length;
        if (chain.settled && (completedAt || Date.parse(reply?.at ?? "") || now) <= deadline) {
          return { status: answerStatus ?? run.status, runId: run.id, reply: reply ? { ...reply, text: reply.text.trim() } : null, delegated };
        }
        if (chain.stalled) break;
      }
      if (now >= deadline || pollMs <= 0) break;
      await sleep(Math.min(pollMs, deadline - now));
    }
    return { status: "timeout", runId, reply: null, delegated };
  }

  async function runTurn(roomId: string, turn: RoomTurn, message: RoomMessage): Promise<void> {
    const state = active.get(roomId);
    const room = await rooms.get(roomId);
    if (!state || state.turnId !== turn.id) return;
    if (!room) {
      if (active.get(roomId)?.turnId === turn.id) active.delete(roomId);
      void drain(roomId);
      return;
    }

    const roster = await bots();
    for (const [slug, bot] of roster) names.set(slug, bot.name);
    room.members = room.members.map((member) => (roster.has(member.slug) ? member : { ...member, status: "unavailable" as const }));
    for (const former of room.formerMembers) if (!names.has(former.slug) && former.name) names.set(former.slug, former.name);
    const launchDefaults = await defaults();
    const history = await readHistory(room);
    const started = nowMs();
    const turnDeadline = started + room.settings.turnDeadlineMin * 60_000;
    const memberTimeoutMs = room.settings.memberTimeoutMin * 60_000;
    const roundtable = room.settings.mode === "roundtable";
    const maxWaves = roundtable ? room.settings.maxWaves : 1;
    const budget = Math.max(1, room.settings.maxReplies);
    const parts: RoomRun[] = [];
    const spoken: { slug: string; text: string }[] = [];
    const claimed = new Map<string, RoomAttachment[]>();
    let claimedByRoom = false;
    let said = 0;
    let wave = 0;

    const speakOne = async (candidate: RoomMember): Promise<void> => {
      const at = () => new Date(nowMs()).toISOString();
      const part: RoomRun = { slug: candidate.slug, runId: null };
      parts.push(part);
      try {
        const member = await ensureThread(room, candidate, roster, launchDefaults);
        if (!member.threadId) throw new Error("the member has no thread");
        const messageId = randomUUID();
        state.threads.set(member.slug, member.threadId);
        const floor = roundtable ? spoken.filter((line) => line.slug !== member.slug).map((line) => `${nameOf(line.slug)}: ${line.text}`) : [];
        const before = history.filter((line) => line.author.kind !== "user" || line.at < turn.at);
        if (state.abort) throw new StoppedError();
        const files = claimed.get(member.slug) ?? message.attachments ?? [];
        await rpc.dispatch({
          type: "message.dispatch",
          threadId: member.threadId,
          messageId,
          text: promptFor({ room, member, message, lines: [...linesFor(room, member, before), ...floor], nameOf }),
          attachments: files,
          ...(member.fresh === true ? { freshContext: true } : {}),
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
        });
        if (member.fresh === true) {
          member.fresh = false;
          void rooms.setMember(room.id, member.slug, { fresh: false }).catch(() => {});
        }
        if (state.abort) {
          await rpc.dispatch({ type: "thread.stop", threadId: member.threadId, stopDelegatedTasks: true }).catch(() => {});
          throw new StoppedError();
        }
        const memberDeadline = Math.min(turnDeadline, nowMs() + memberTimeoutMs);
        const result = await waitForRun(member.threadId, messageId, memberDeadline, () => state.abort || active.get(roomId)?.turnId !== turn.id, {
          onRun: (runId) => {
            part.runId = runId;
            void rooms.setTurnRun(roomId, turn.id, { slug: member.slug, runId }).catch(() => {});
          },
          onSent: (attachments) => {
            const received = claimedAttachments(attachments);
            if (received.length === 0) return;
            claimed.set(member.slug, received);
            if (claimedByRoom) return;
            claimedByRoom = true;
            void rooms.patchTurn(roomId, turn.id, { attachments: received }).catch(() => {});
          },
          onWaiting: () => {
            if (!room.settings.notifications) return;
            void Promise.resolve(notify?.({
              title: `#${room.name}`,
              body: `${nameOf(member.slug)} is waiting for you`,
              url: `/?room=${room.id}`,
              room: room.id,
              kind: "waiting",
              speaker: member.slug,
            })).catch(() => {});
          },
        });
        part.runId = result.runId;
        if (result.reply) {
          if (result.reply.runId !== result.runId) part.replyRunId = result.reply.runId;
          if (result.reply.id) part.replyItemId = result.reply.id;
        }
        if (result.status === "timeout" && result.delegated > 0) part.delegationTimedOut = true;
        if (result.status === "timeout" && result.runId) part.late = true;
        const replied = result.reply && !isPass(result.reply.text) ? result.reply.text : null;
        if (replied) {
          said += 1;
          spoken.push({ slug: member.slug, text: clip(replied, 1_200) });
        }
        Object.assign(part, { at: at(), status: result.status === "completed"
          ? (replied ? "replied" : result.reply ? "passed" : "no-reply")
          : result.status === "timeout"
            ? "timeout"
            : result.status === "stopped"
              ? "stopped"
              : "failed" });
        await rooms.setMember(roomId, member.slug, { lastTurnAt: (replied ? result.reply?.at : null) ?? at() });
        log(`[rooms] ${room.name}: ${member.slug} ${result.status === "timeout" ? "late" : result.status}${replied ? "" : " (no reply)"}${result.delegated > 0 ? ` (${result.delegated} delegated)` : ""}`);
      } catch (err) {
        if (err instanceof StoppedError) {
          Object.assign(part, { status: "stopped", at: at() });
          return;
        }
        log(`[rooms] ${room.name}: ${candidate.slug} failed: ${(err as Error).message}`);
        Object.assign(part, { status: "failed", error: clip((err as Error).message, 200), at: at() });
      } finally {
        await rooms.setTurnRun(roomId, turn.id, part);
      }
    };

    const runList = (): RoomRun[] => parts.map((part) => ({ ...part }));
    const statusAfter = (): RoomTurn["status"] => {
      if (state.abort) return "stopped";
      const list = parts.filter((part) => part.status !== undefined);
      const everyFailed = list.length > 0 && list.every((outcome) => outcome.status === "failed" || outcome.status === "timeout" || outcome.status === "stopped");
      return everyFailed ? "failed" : "done";
    };

    try {
      let speakers = speakersFor(room, message, nameOf);
      if (roundtable) {
        const turnIndex = Math.max(0, room.turns.findIndex((candidate) => candidate.id === turn.id));
        speakers = rotateSpeakers(speakers, turnIndex);
      }
      while (!state.abort && speakers.length > 0 && wave < maxWaves && said < budget && nowMs() < turnDeadline) {
        wave += 1;
        const batch = speakers.slice(0, Math.max(1, budget - said));
        const heard = spoken.length;
        if (roundtable) {
          for (const member of batch) {
            if (state.abort || said >= budget || nowMs() >= turnDeadline) break;
            await speakOne(member);
          }
        } else {
          await Promise.all(batch.map((member) => speakOne(member)));
        }
        if (!roundtable || !room.settings.allowCrossMentions || state.abort) break;
        speakers = crossMentions(spoken.slice(heard), room, nameOf);
      }

      const finalStatus = statusAfter();
      await rooms.patchTurn(roomId, turn.id, { runs: runList(), status: finalStatus });

      if (room.settings.notifications && finalStatus !== "stopped" && spoken.length > 0) {
        const last = spoken.at(-1)!;
        await Promise.resolve(notify?.({
          title: `#${room.name}`,
          body: clip(last.text.replace(/\s+/g, " "), 140),
          url: `/?room=${room.id}`,
          room: room.id,
          kind: "finished",
          speaker: last.slug,
        })).catch(() => {});
      }
    } catch (err) {
      log(`[rooms] turn failed: ${(err as Error).message}`);
      await rooms.patchTurn(roomId, turn.id, { runs: runList(), status: state.abort ? "stopped" : "failed" }).catch(() => {});
    } finally {
      if (active.get(roomId)?.turnId === turn.id) active.delete(roomId);
      void drain(roomId);
    }
  }

  async function begin(roomId: string, turn: RoomTurn, message: RoomMessage): Promise<void> {
    if (active.get(roomId)?.turnId !== turn.id) {
      await rooms.patchTurn(roomId, turn.id, { status: "stopped" }).catch(() => {});
      return;
    }
    await rooms.patchTurn(roomId, turn.id, { status: "running" });
    void runTurn(roomId, turn, message).catch((err) => {
      log(`[rooms] turn failed: ${(err as Error).message}`);
      void rooms.patchTurn(roomId, turn.id, { status: "failed" }).catch(() => {});
      if (active.get(roomId)?.turnId === turn.id) active.delete(roomId);
      void drain(roomId);
    });
  }

  async function drain(roomId: string): Promise<void> {
    if (active.has(roomId)) return;
    const queue = queues.get(roomId);
    const next = queue?.shift();
    if (!queue || queue.length === 0) queues.delete(roomId);
    if (!next) return;
    active.set(roomId, { turnId: next.turnId, abort: false, threads: new Map() });
    const room = await rooms.get(roomId);
    const turn = room?.turns.find((candidate) => candidate.id === next.turnId);
    if (!turn || turn.status !== "queued") {
      if (active.get(roomId)?.turnId === next.turnId) active.delete(roomId);
      void drain(roomId);
      return;
    }
    try {
      await begin(roomId, turn, next.message);
    } catch (err) {
      log(`[rooms] queued turn failed to start: ${(err as Error).message}`);
      if (active.get(roomId)?.turnId === turn.id) active.delete(roomId);
      await rooms.patchTurn(roomId, turn.id, { status: "failed" }).catch(() => {});
      void drain(roomId);
    }
  }

  return {
    isBusy: (roomId: string) => active.has(roomId),
    queued: (roomId: string) => queues.get(roomId)?.length ?? 0,

    async send(roomId: string, message: RoomMessage): Promise<{ turn: RoomTurn; queued: boolean }> {
      const room = await rooms.get(roomId);
      if (!room) throw new Error("no such room");
      const clean = { ...message, text: String(message.text ?? "").trim() };
      const files = message.attachments ?? [];
      if (!clean.text && !message.mentions?.length && files.length === 0) throw new Error("a room message needs text or a file");
      const turn: RoomTurn = {
        id: randomUUID(),
        at: new Date().toISOString(),
        text: clean.text,
        mentions: clean.mentions ?? [],
        replyTo: clean.replyTo ?? null,
        status: "queued",
        runs: [],
        ...(files.length > 0 ? { attachments: files } : {}),
      };
      const busy = active.has(roomId);
      if (!busy) active.set(roomId, { turnId: turn.id, abort: false, threads: new Map() });
      try {
        await rooms.appendTurn(roomId, turn);
      } catch (err) {
        if (active.get(roomId)?.turnId === turn.id) active.delete(roomId);
        void drain(roomId);
        throw err;
      }
      if (busy) {
        const queue = queues.get(roomId) ?? [];
        queue.push({ turnId: turn.id, message: clean });
        queues.set(roomId, queue);
        if (!active.has(roomId)) void drain(roomId);
        return { turn, queued: true };
      }
      try {
        await begin(roomId, turn, clean);
      } catch (err) {
        if (active.get(roomId)?.turnId === turn.id) active.delete(roomId);
        await rooms.patchTurn(roomId, turn.id, { status: "failed" }).catch(() => {});
        void drain(roomId);
        throw err;
      }
      return { turn, queued: false };
    },

    async stop(roomId: string): Promise<boolean> {
      const state = active.get(roomId);
      queues.delete(roomId);
      await rooms.stopQueued(roomId).catch(() => null);
      if (!state) return false;
      state.abort = true;
      await Promise.all([...state.threads.values()].map((threadId) =>
        threadId ? rpc.dispatch({ type: "thread.stop", threadId, stopDelegatedTasks: true }).catch(() => {}) : null
      ));
      const room = await rooms.get(roomId);
      const turn = room?.turns.find((candidate) => candidate.id === state.turnId);
      if (turn?.status === "running" || turn?.status === "queued") {
        await rooms.patchTurn(roomId, state.turnId, { status: "stopped" });
      }
      if (active.get(roomId)?.turnId === state.turnId) active.delete(roomId);
      return true;
    },

    async recover(): Promise<string[]> {
      const interrupted = await rooms.interruptRunning();
      if (interrupted.length > 0) log(`[rooms] marked ${interrupted.length} turn(s) interrupted`);
      return interrupted;
    },
  };
}

export type RoomEngine = ReturnType<typeof createRoomEngine>;
