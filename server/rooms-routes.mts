import type { IncomingHttpHeaders } from "node:http";
import {
  MAX_MESSAGE, RoomsError, validateAttachments, validateMembers, type BotIdentity, type Room, type RoomMember, type RoomsStore,
} from "./rooms.mts";
import { launchRoomThread, resolveMemberLaunch, type LaunchDefaults, type RoomBot, type RoomRpc } from "./rooms-threads.mts";
import type { RoomEngine, RoomMessage } from "./room-turn.mts";

export type RoomBotView = BotIdentity & {
  label?: string;
  color?: string;
  shape?: string;
  avatarImage?: string | null;
  projectId?: string | null;
  mainThreadId?: string | null;
  model?: unknown;
};

export type RoomsRequest = { method?: string; headers: IncomingHttpHeaders; url?: string };
export type MemberView = RoomBotView & {
  threadId: string | null;
  status: RoomMember["status"];
  model: unknown;
  runtimeMode: string;
  lastTurnAt: string | null;
  removed?: boolean;
};
export type RoomView = Omit<Room, "members" | "formerMembers"> & { members: MemberView[]; formerMembers: MemberView[] };

export function createRoomRoutes<Req extends RoomsRequest, Res>({ rooms, engine, rpc, bots, launch, freshContext = async () => true, send, readBody, requireJson, checkOrigin, log = () => {} }: {
  rooms: RoomsStore;
  engine: RoomEngine;
  rpc: RoomRpc & { dispatch(command: object): Promise<unknown> };
  bots: () => Promise<RoomBotView[]>;
  launch: () => Promise<LaunchDefaults>;
  freshContext?: () => Promise<boolean>;
  send: (res: Res, status: number, body: unknown, headers?: Record<string, string>) => void;
  readBody: (req: Req, limit?: number) => Promise<any>;
  requireJson: (req: Req) => void;
  checkOrigin: (req: Req) => boolean;
  log?: (line: string) => void;
}) {
  const bySlug = async (): Promise<Map<string, RoomBotView>> => new Map((await bots()).map((bot) => [bot.slug, bot]));

  function memberView(member: RoomMember, roster: Map<string, RoomBotView>, removed = false): MemberView {
    const bot = roster.get(member.slug);
    return {
      slug: member.slug,
      name: bot?.name ?? member.name ?? member.slug,
      label: bot?.label ?? "",
      color: bot?.color ?? "gray",
      shape: bot?.shape ?? "sphere",
      avatarImage: bot?.avatarImage ?? null,
      threadId: member.threadId,
      status: roster.has(member.slug) ? member.status : "unavailable",
      model: member.model,
      runtimeMode: member.runtimeMode,
      lastTurnAt: member.lastTurnAt,
      ...(removed ? { removed: true } : {}),
    };
  }

  async function view(room: Room, roster?: Map<string, RoomBotView>): Promise<RoomView> {
    const known = roster ?? await bySlug();
    return {
      ...room,
      members: room.members.map((member) => memberView(member, known)),
      formerMembers: room.formerMembers.map((member) => memberView(member, known, true)),
    };
  }

  async function summary(room: Room, roster?: Map<string, RoomBotView>) {
    const full = await view(room, roster);
    const activity = [room.turns.at(-1)?.at ?? null, ...room.members.map((member) => member.lastTurnAt)]
      .filter((at): at is string => !!at)
      .sort()
      .at(-1) ?? null;
    return {
      id: room.id,
      name: room.name,
      description: room.description,
      section: room.section,
      pinned: room.pinned,
      mode: room.settings.mode,
      members: full.members.map(({ slug, name, label, color, shape, avatarImage }) => ({ slug, name, label, color, shape, avatarImage })),
      lastTurnAt: room.turns.at(-1)?.at ?? null,
      lastActivityAt: activity,
      lastText: room.turns.at(-1)?.text.slice(0, 80) ?? room.description,
      queued: room.turns.filter((turn) => turn.status === "queued").length,
      running: room.turns.some((turn) => turn.status === "running") || engine.isBusy(room.id),
    };
  }

  async function launchMembers(room: Room, slugs: string[], roster?: Map<string, RoomBotView>): Promise<Room> {
    const known = roster ?? await bySlug();
    const defaults = await launch();
    const results = await Promise.all(slugs.map(async (slug) => {
      const bot = known.get(slug);
      if (!bot) return null;
      try {
        const launched = await launchRoomThread({ rpc, room, slug, bot: bot as RoomBot, settings: room.settings, defaults });
        return { slug, patch: { threadId: launched.threadId, status: "ready" as const, model: launched.modelSelection, runtimeMode: launched.runtimeMode } };
      } catch (err) {
        log(`[rooms] could not launch ${slug}: ${(err as Error).message}`);
        return { slug, patch: { status: "pending" as const } };
      }
    }));
    let latest = room;
    for (const result of results) {
      if (result) latest = await rooms.setMember(room.id, result.slug, result.patch);
    }
    return latest;
  }

  async function deleteThreads(room: Room): Promise<{ deleted: number; failed: { threadId: string; error: string }[] }> {
    const threadIds = [...new Set([...room.members, ...room.formerMembers].flatMap((member) => (member.threadId ? [member.threadId] : [])))];
    const failed: { threadId: string; error: string }[] = [];
    let deleted = 0;
    await Promise.all(threadIds.map(async (threadId) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await rpc.dispatch({ type: "thread.delete", threadId });
          deleted += 1;
          return;
        } catch (err) {
          if (attempt === 1) failed.push({ threadId, error: (err as Error).message });
          else await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
    }));
    return { deleted, failed };
  }

  return {
    async handle(req: Req, res: Res, url: URL): Promise<boolean> {
      const path = url.pathname;
      if (!path.startsWith("/api/rooms")) return false;
      const rest = path.slice("/api/rooms".length);
      const [, id, action] = rest.split("/");
      const method = req.method ?? "GET";
      const write = method !== "GET" && method !== "HEAD";

      try {
        if (write) {
          requireJson(req);
          if (!checkOrigin(req)) return send(res, 403, { error: "forbidden origin" }), true;
        }

        if (rest === "" || rest === "/") {
          if (method === "GET") {
            const roster = await bySlug();
            const list = await rooms.list();
            return send(res, 200, { rooms: await Promise.all(list.map((candidate) => summary(candidate, roster))) }, { "cache-control": "no-store" }), true;
          }
          if (method === "POST") {
            const body = (await readBody(req)) ?? {};
            const roster = await bySlug();
            const members = validateMembers(body.members, [...roster.values()]);
            const created = await rooms.create({ ...body, members });
            const launched = await launchMembers(created, members.map((bot) => bot.slug), roster);
            return send(res, 201, { room: await view(launched, roster) }, { "cache-control": "no-store" }), true;
          }
          return send(res, 405, { error: "method not allowed" }), true;
        }

        if (!id) return send(res, 404, { error: "no such room" }), true;
        const room = await rooms.get(id);
        if (!room) return send(res, 404, { error: "no such room" }), true;
        const roster = await bySlug();

        if (!action) {
          if (method === "GET") return send(res, 200, { room: await view(room, roster) }, { "cache-control": "no-store" }), true;
          if (method === "PATCH") {
            const body = (await readBody(req)) ?? {};
            const members = Array.isArray(body.members) ? validateMembers(body.members, [...roster.values()]) : null;
            const updated = await rooms.update(id, { ...body, ...(members ? { members } : {}) });
            const pending = updated.members.filter((member) => !member.threadId).map((member) => member.slug);
            const launched = pending.length > 0 ? await launchMembers(updated, pending, roster) : updated;
            return send(res, 200, { room: await view(launched, roster) }, { "cache-control": "no-store" }), true;
          }
          if (method === "DELETE") {
            await engine.stop(id).catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 300));
            const threads = await deleteThreads((await rooms.get(id)) ?? room);
            await rooms.remove(id);
            return send(res, 200, { ok: true, threads }), true;
          }
          return send(res, 405, { error: "method not allowed" }), true;
        }

        if (action === "messages" && method === "POST") {
          const body = ((await readBody(req)) ?? {}) as RoomMessage;
          const text = typeof body.text === "string" ? body.text : "";
          const attachments = validateAttachments((body as { attachments?: unknown }).attachments);
          if (!text.trim() && !attachments.length && !body.mentions?.length) return send(res, 400, { error: "a message needs text or a file" }), true;
          if (text.length > MAX_MESSAGE) return send(res, 400, { error: `the message is longer than ${MAX_MESSAGE} characters` }), true;
          const result = await engine.send(id, { text, mentions: Array.isArray(body.mentions) ? body.mentions : undefined, replyTo: body.replyTo ?? null, attachments });
          return send(res, 202, result, { "cache-control": "no-store" }), true;
        }

        if (action === "stop" && method === "POST") {
          const stopped = await engine.stop(id);
          return send(res, 200, { ok: stopped }), true;
        }

        if (action === "reset" && method === "POST") {
          await engine.stop(id).catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (!(await freshContext().catch(() => false))) {
            const current = (await rooms.get(id)) ?? room;
            await deleteThreads({ ...current, formerMembers: [] });
            let relaunched = current;
            for (const member of current.members) relaunched = await rooms.setMember(id, member.slug, { threadId: null, status: "pending" });
            await launchMembers(relaunched, current.members.map((member) => member.slug), roster);
            return send(res, 200, { room: await view(await rooms.clearTurns(id), roster) }, { "cache-control": "no-store" }), true;
          }
          let latest = await rooms.clearTurns(id);
          const missing: string[] = [];
          for (const member of latest.members) {
            if (!member.threadId) { missing.push(member.slug); continue; }
            const projection = await rpc.call("orchestration.getThreadProjection", { threadId: member.threadId }).catch(() => null) as { thread?: unknown } | null;
            if (!projection?.thread) missing.push(member.slug);
          }
          for (const slug of missing) latest = await rooms.setMember(id, slug, { threadId: null, status: "pending" });
          if (missing.length > 0) latest = await launchMembers(latest, missing, roster);
          const defaults = await launch();
          for (const member of latest.members) {
            const bot = roster.get(member.slug);
            let patch: Partial<RoomMember> = { fresh: true };
            if (member.threadId && bot) {
              try {
                const resolved = await resolveMemberLaunch({ rpc, bot: bot as RoomBot, settings: latest.settings, defaults });
                if (resolved.runtimeMode !== member.runtimeMode) {
                  await rpc.dispatch({ type: "thread.runtime-mode.set", threadId: member.threadId, runtimeMode: resolved.runtimeMode });
                }
                if (JSON.stringify(resolved.modelSelection ?? null) !== JSON.stringify(member.model ?? null) && resolved.modelSelection) {
                  await rpc.dispatch({ type: "thread.model-selection.set", threadId: member.threadId, modelSelection: resolved.modelSelection });
                }
                patch = { ...patch, runtimeMode: resolved.runtimeMode, model: resolved.modelSelection };
              } catch (err) {
                log(`[rooms] could not refresh ${member.slug}: ${(err as Error).message}`);
              }
            }
            latest = await rooms.setMember(id, member.slug, patch);
          }
          return send(res, 200, { room: await view(latest, roster) }, { "cache-control": "no-store" }), true;
        }

        return send(res, 404, { error: "no such route" }), true;
      } catch (err) {
        const status = typeof (err as { status?: unknown }).status === "number"
          ? (err as { status: number }).status
          : err instanceof RoomsError ? err.status : 500;
        if (status >= 500) log(`[rooms] ${method} ${path}: ${(err as Error).message}`);
        return send(res, status, { error: (err as Error).message ?? "rooms failed" }), true;
      }
    },
  };
}

export type RoomRoutes = ReturnType<typeof createRoomRoutes>;
