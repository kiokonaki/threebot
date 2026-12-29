
export type SettleThread = { id: string; archivedAt?: string | null; autoSettleDisabledAt?: string | null };
export type SettleDeps = {
  threads: () => Promise<SettleThread[]>;
  dispatch: (command: object) => Promise<unknown>;
  log?: (message: string) => void;
};

export async function keepThreadsActive(owned: Iterable<string | null | undefined>, { threads, dispatch, log = console.error }: SettleDeps): Promise<string[]> {
  const ids = new Set([...owned].filter((id): id is string => typeof id === "string" && id.length > 0));
  if (!ids.size) return [];
  const switched: string[] = [];
  for (const thread of await threads()) {
    if (!ids.has(thread.id) || thread.archivedAt || !("autoSettleDisabledAt" in thread) || thread.autoSettleDisabledAt) continue;
    try {
      await dispatch({ type: "thread.auto-settle.set", threadId: thread.id, enabled: false });
      switched.push(thread.id);
    } catch (error) {
      log(`[auto-settle] couldn't keep ${thread.id} active: ${(error as Error).message ?? error}`);
    }
  }
  return switched;
}

export type QuietThread = SettleThread & {
  projectId?: string | null;
  status?: string | null;
  activityRunStatus?: string | null;
  pendingRuntimeRequest?: unknown;
  pendingBackgroundTasks?: unknown[] | null;
  settledOverride?: string | null;
  settledAt?: string | null;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  waitingForMergeAt?: string | null;
  limitRecovery?: unknown;
  usageLimitResetAt?: string | null;
  pullRequests?: { watch?: unknown }[] | null;
  latestRunCompletedAt?: string | null;
  latestUserMessageAt?: string | null;
  lineage?: { rootThreadId?: string | null; parentThreadId?: string | null } | null;
};
export type BotOwnership = { threadIds: Iterable<string | null | undefined>; projectIds: Iterable<string | null | undefined>; rootIds: Iterable<string | null | undefined> };

export const QUIET_MS = 2 * 60_000;
const BUSY = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const set = (ids: Iterable<string | null | undefined>) => new Set([...ids].filter((id): id is string => typeof id === "string" && id.length > 0));

export async function settleQuietThreads(owned: BotOwnership, { threads, dispatch, log = console.error, now = Date.now() }: Omit<SettleDeps, "threads"> & { threads: () => Promise<QuietThread[]>; now?: number }): Promise<string[]> {
  const ids = set(owned.threadIds), projects = set(owned.projectIds), roots = set(owned.rootIds);
  if (!ids.size && !projects.size && !roots.size) return [];
  const later = (at: string | null | undefined, ms = 0) => !!at && Date.parse(at) + ms > now;
  const settled: string[] = [];
  for (const thread of await threads()) {
    const mine = ids.has(thread.id) || projects.has(thread.projectId ?? "") || roots.has(thread.lineage?.rootThreadId ?? "") || roots.has(thread.lineage?.parentThreadId ?? "");
    const isAlreadySettled = thread.settledOverride === "settled" || (thread.settledOverride !== "active" && Boolean(thread.settledAt));
    if (!mine || thread.archivedAt || isAlreadySettled || thread.pinnedAt) continue;
    if (thread.pendingRuntimeRequest || BUSY.has(thread.activityRunStatus ?? thread.status ?? "") || thread.pendingBackgroundTasks?.length) continue;
    if (thread.waitingForMergeAt || thread.limitRecovery || later(thread.usageLimitResetAt) || later(thread.snoozedUntil)) continue;
    if (thread.pullRequests?.some((link) => link.watch)) continue;
    if (later(thread.latestRunCompletedAt, QUIET_MS) || later(thread.latestUserMessageAt, QUIET_MS)) continue;
    try {
      await dispatch({ type: "thread.settle", threadId: thread.id });
      settled.push(thread.id);
    } catch (error) {
      log(`[settle] couldn't settle ${thread.id}: ${(error as Error).message ?? error}`);
    }
  }
  return settled;
}
