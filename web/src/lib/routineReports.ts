import { threadClient } from "./t3";
import { findTidyTask } from "./memoryTidy";
import { ROUTINE_THREAD_PREFIX } from "./routines";
import type { Bot, ScheduledTask, ThreadShell, TurnItem } from "./types";

export type RoutineReport = { id: string; at: string; title: string; summary: string; threadId: string; failed: boolean };
type Threads = Record<string, ThreadShell | undefined>;
type ProjectionMessage = { id: string; runId?: string | null; scheduledTaskId?: string | null };


const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const firstParagraph = (text: string) => {
  const first = text.trim().split(/\n{2,}/u)[0].replace(/\s+/gu, " ").trim();
  if (first.length <= 180) return first;
  const cut = first.slice(0, 179);
  const space = cut.lastIndexOf(" ");
  return `${(space > 120 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

function ownConversation(task: ScheduledTask, thread: ThreadShell | undefined, tidyId: string | undefined) {
  if (!thread || thread.archivedAt || !thread.latestRunId) return false;
  return reportsToChat(task, tidyId);
}

export function reportsToChat(task: Pick<ScheduledTask, "id" | "threadId">, tidyId: string | undefined) {
  return !!task.threadId && (task.id === tidyId || task.threadId.startsWith(ROUTINE_THREAD_PREFIX));
}

export function ownConversationRoutines(bot: Bot, tasks: ScheduledTask[], threads: Threads, limit = 5): ScheduledTask[] {
  if (!bot.projectId) return [];
  const tidyId = findTidyTask(bot, tasks)?.id;
  return tasks
    .filter((task) => task.projectId === bot.projectId && task.threadId && task.threadId !== bot.mainThreadId && (task.runCount ?? 0) > 0 && ownConversation(task, threads[task.threadId], tidyId))
    .sort((left, right) => (right.lastRunAt ?? "").localeCompare(left.lastRunAt ?? ""))
    .slice(0, Math.max(1, limit));
}

export function reportKey(task: ScheduledTask, thread: ThreadShell | undefined) {
  return [task.id, task.threadId, task.lastRunAt, task.runCount ?? 0, task.lastRunStatus, task.lastRunError ?? "", thread?.latestRunId ?? "", thread?.activityRunStatus ?? thread?.status ?? "", thread?.latestRunCompletedAt ?? "", thread?.pendingRuntimeRequest?.id ?? ""].join(":");
}
const reports = new Map<string, RoutineReport | null>();
const remember = (key: string, report: RoutineReport) => {
  reports.set(key, report);
  if (reports.size > 50) {
    const oldest = reports.keys().next().value;
    if (oldest !== undefined) reports.delete(oldest);
  }
  return report;
};

export async function readRoutineReport(task: ScheduledTask, thread?: ThreadShell): Promise<RoutineReport | null> {
  if (!task.threadId) return null;
  const key = reportKey(task, thread);
  const cached = reports.get(key);
  if (cached !== undefined) return cached;
  const base = { id: task.id, title: task.title, threadId: task.threadId };
  const at = task.lastRunAt ?? new Date().toISOString();
  if (thread?.pendingRuntimeRequest) return remember(key, { ...base, at, summary: "Waiting for you in its own conversation.", failed: false });
  if (task.lastRunStatus === "running" || ACTIVE.has(thread?.activityRunStatus ?? thread?.status ?? "")) return remember(key, { ...base, at, summary: "Running now, in its own conversation.", failed: false });
  if (task.lastRunStatus === "failed") {
    const reason = task.lastRunError?.trim();
    return remember(key, { ...base, at, summary: reason ? `The run failed: ${firstParagraph(reason)}` : "The run failed. Open it for details.", failed: true });
  }
  if (!task.lastRunAt) return null;
  try {
    const projection = await threadClient(task.threadId).call<{ messages?: ProjectionMessage[]; turnItems?: TurnItem[] }>("orchestration.getThreadProjection", { threadId: task.threadId });
    const runId = [...(projection?.messages ?? [])].reverse().find((item) => item.scheduledTaskId === task.id && item.runId)?.runId;
    const message = [...(projection?.turnItems ?? [])].reverse().find((item) => item.type === "assistant_message" && (runId === undefined || item.runId === runId) && typeof item.text === "string" && item.text.trim());
    const text = typeof message?.text === "string" ? message.text.trim() : "";
    return remember(key, { ...base, at: task.lastRunAt, summary: text ? firstParagraph(text) : "Ran in its own conversation.", failed: false });
  } catch {
    return { ...base, at: task.lastRunAt, summary: "Ran in its own conversation.", failed: false };
  }
}

export async function readRoutineReports(bot: Bot, tasks: ScheduledTask[], threads: Threads, limit = 5): Promise<RoutineReport[]> {
  const settled = await Promise.allSettled(ownConversationRoutines(bot, tasks, threads, limit).map((task) => readRoutineReport(task, task.threadId ? threads[task.threadId] : undefined)));
  return settled.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
}
