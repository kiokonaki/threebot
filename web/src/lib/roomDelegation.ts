import { chainReply, isPass, recordedRoomReply, type DelegatedChild } from "../../../server/room-lines.mts";
import type { MemberView, RoomTurn } from "./rooms";
import type { Run, Subagent, TurnItem } from "./types";

type ThreadSlice = {
  items: Record<string, TurnItem>;
  runs: Record<string, Run>;
  subagents?: Record<string, Subagent>;
};

export type RoomLine = {
  id: string;
  at: string;
  member: MemberView;
  text: string;
  runId: string;
  pass: boolean;
  late: boolean;
};

export type DelegatedTask = DelegatedChild & { driver: string | null; model: string | null };
export type DelegatedRow = {
  id: string;
  at: string;
  member: MemberView;
  threadId: string;
  turnId: string;
  runId: string;
  chain: ReturnType<typeof chainReply>["chain"];
  tasks: DelegatedTask[];
  late: boolean;
};

const tasksOf = (data: ThreadSlice, chain: DelegatedRow["chain"]): DelegatedTask[] => chain.children.map((child) => {
  const agent = child.subagentId ? data.subagents?.[child.subagentId] : undefined;
  return {
    ...child,
    title: agent?.title ?? child.title,
    status: agent?.status ?? child.status,
    driver: agent?.driver ?? null,
    model: agent?.model ?? null,
  };
});

export function roomLines(members: MemberView[], turns: RoomTurn[], threadData: Record<string, ThreadSlice>): RoomLine[] {
  const out: RoomLine[] = [];
  for (const turn of turns) {
    for (const run of turn.runs ?? []) {
      if (!run.runId) continue;
      const member = members.find((candidate) => candidate.slug === run.slug);
      if (!member?.threadId) continue;
      const data = threadData[member.threadId];
      if (!data) continue;
      const items = Object.values(data.items);
      const runs = Object.values(data.runs ?? {});
      const line = recordedRoomReply(items, runs, run, turn.status, Object.values(data.subagents ?? {}));
      if (!line) continue;
      const text = line.text.trim();
      if (text === "") continue;
      out.push({
        id: `${run.runId}:${line.id}`,
        at: line.at ?? run.at ?? turn.at,
        member,
        text,
        runId: run.runId,
        pass: isPass(text),
        late: run.late === true,
      });
    }
  }
  return out;
}

export function delegatedRows(members: MemberView[], turns: RoomTurn[], threadData: Record<string, ThreadSlice>): DelegatedRow[] {
  const rows: DelegatedRow[] = [];
  for (const turn of turns) {
    for (const run of turn.runs ?? []) {
      if (!run.runId) continue;
      const member = members.find((candidate) => candidate.slug === run.slug);
      if (!member?.threadId) continue;
      const data = threadData[member.threadId];
      if (!data) continue;
      const items = Object.values(data.items);
      const runs = Object.values(data.runs ?? {});
      const { chain } = chainReply(items, runs, run.runId, undefined, Object.values(data.subagents ?? {}));
      if (chain.children.length === 0) continue;
      const tasks = tasksOf(data, chain);
      const lastDone = tasks.reduce((newest, task) => Math.max(newest, Date.parse(task.completedAt ?? "") || 0), 0);
      const lineAt = recordedRoomReply(items, runs, run, turn.status, Object.values(data.subagents ?? {}))?.at;
      rows.push({
        id: `delegated:${run.runId}`,
        at: lineAt ?? new Date(lastDone || Date.parse(turn.at) || 0).toISOString(),
        member,
        threadId: member.threadId,
        turnId: turn.id,
        runId: run.runId,
        chain,
        tasks,
        late: run.late === true,
      });
    }
  }
  return rows;
}
