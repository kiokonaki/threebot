import type { ThreadShell } from "./types";

export function mainThreadChoices(threads: ThreadShell[], projectId: string, workspaceRoot?: string) {
  const strip = (p: string) => p.replace(/\/+$/, "");
  return threads
    .filter((thread) => thread.projectId === projectId && !thread.archivedAt && (!thread.worktreePath || (workspaceRoot !== undefined && strip(thread.worktreePath) === strip(workspaceRoot))) && !thread.lineage?.parentThreadId && !thread.lineage?.sideChat)
    .sort((a, b) => (b.latestUserMessageAt ?? b.updatedAt ?? "").localeCompare(a.latestUserMessageAt ?? a.updatedAt ?? ""));
}
