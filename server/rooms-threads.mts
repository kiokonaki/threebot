import { randomUUID } from "node:crypto";
import type { Room, RoomSettings } from "./rooms.mts";

export type RoomRpc = { call(tag: string, payload: object): Promise<unknown> };
export type RoomBot = {
  slug: string;
  name: string;
  projectId: string | null;
  mainThreadId: string | null;
  model?: unknown;
};
export type LaunchDefaults = { runtimeMode?: string; model?: unknown };

type Projection = { thread?: { runtimeMode?: unknown; modelSelection?: unknown } | null } | null;

export async function resolveMemberLaunch({ rpc, bot, settings, defaults }: {
  rpc: RoomRpc;
  bot: RoomBot;
  settings: RoomSettings;
  defaults: LaunchDefaults;
}): Promise<{ runtimeMode: string; modelSelection: unknown }> {
  let projection: Projection = null;
  if (bot.mainThreadId) {
    projection = (await rpc.call("orchestration.getThreadProjection", { threadId: bot.mainThreadId }).catch(() => null)) as Projection;
  }
  const runtimeMode = (typeof projection?.thread?.runtimeMode === "string" && projection.thread.runtimeMode)
    || defaults.runtimeMode
    || "auto";
  const modelSelection = settings.model !== "inherit" && settings.model !== undefined && settings.model !== null
    ? settings.model
    : (projection?.thread?.modelSelection ?? bot.model ?? defaults.model ?? null);
  return { runtimeMode, modelSelection };
}

export async function launchRoomThread({ rpc, room, slug, bot, settings, defaults }: {
  rpc: RoomRpc;
  room: Room;
  slug: string;
  bot: RoomBot;
  settings: RoomSettings;
  defaults: LaunchDefaults;
}): Promise<{ threadId: string; runtimeMode: string; modelSelection: unknown }> {
  const member = room.members.find((candidate) => candidate.slug === slug);
  if (member?.threadId) {
    return { threadId: member.threadId, runtimeMode: member.runtimeMode, modelSelection: member.model };
  }
  if (!bot.projectId) throw new Error(`${bot.name} has no T3 project yet`);
  const { runtimeMode, modelSelection } = await resolveMemberLaunch({ rpc, bot, settings, defaults });
  const threadId = randomUUID();
  await rpc.call("orchestration.launchThread", {
    commandId: randomUUID(),
    threadId,
    projectId: bot.projectId,
    title: `#${room.name}`,
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
  });
  return { threadId, runtimeMode, modelSelection };
}
