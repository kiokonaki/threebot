import type { AvatarDefinition } from "open-bot-avatar";
import { importDefinition } from "./objectAvatars";
import { AVATAR_DRAWING_TITLE, isAvatarDrawing, threadBusy } from "./sideChats";
import type { ModelSelection, Provider, ProviderOptionSelection, Run, ThreadShell, TurnItem } from "./types";


export { isAvatarDrawing };
export const DRAWING_OPTIONS = 3;
export const DRAWING_JOB_TITLE = "Avatar drawing job";
export const isDrawingJob = (thread?: Pick<ThreadShell, "title"> | null) => thread?.title === DRAWING_JOB_TITLE;

export const drawingTitle = (description: string) => `${AVATAR_DRAWING_TITLE}${description.trim().replace(/\s+/g, " ")}`;
export const drawingDescription = (thread: Pick<ThreadShell, "title">) => thread.title.slice(AVATAR_DRAWING_TITLE.length);

export const DRAWING_RULES = [
  'The JSON is {"version":1,"id":"<short-kebab-case-id>","name":"<Short Name>","body":{"path":"M... Z"},"eyes":{"x":50,"y":46,"spacing":15,"scale":1}} with no other fields.',
  "- `body.path` is one soft, chunky silhouette in a 0 0 100 100 box, kept within 8..92 and wound clockwise.",
  "- Use only the commands M L H V C S Q T A Z, and keep the path under 1500 characters.",
  "- Put the eyes on the biggest part, with about 36 by 25 units of solid fill around them.",
].join("\n");

export const drawingPrompt = (description: string, option = 1, options = 1) =>
  `Draw one object avatar: ${description.trim()}.\n\n` +
  "Reply with only the avatar as JSON in one ```json code block, and nothing else. Don't use any tools, and don't read or change any files.\n\n" +
  DRAWING_RULES +
  (options > 1 ? `\n\nThis is option ${option} of ${options}: make it look different from the others.` : "");

export const fixPrompt = (error: string) =>
  `That avatar didn't validate: ${error.replace(/^The drawing didn't validate: /, "")}\n\nFix it and reply with only the corrected JSON in one \`\`\`json code block.`;


const version = (slug: string) => (slug.match(/\d+(?:[.-]\d+)*/)?.[0] ?? "0").split(/[.-]/).map(Number);
const newer = (a: string, b: string) => {
  const x = version(a), y = version(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
};

function pick(providers: Provider[], driver: string, family: RegExp, options: (id: string, values: { id: string; label: string }[]) => string | undefined): ModelSelection | null {
  for (const provider of providers.filter((p) => p.driver === driver && p.enabled && p.status === "ready")) {
    const model = provider.models.filter((m) => family.test(m.slug)).sort((a, b) => newer(a.slug, b.slug))[0];
    if (!model) continue;
    const chosen: ProviderOptionSelection[] = [];
    for (const descriptor of model.capabilities?.optionDescriptors ?? []) {
      if (descriptor.type !== "select") continue;
      const value = options(descriptor.id, descriptor.options);
      if (value) chosen.push({ id: descriptor.id, value });
    }
    return { instanceId: provider.instanceId, model: model.slug, ...(chosen.length ? { options: chosen } : {}) };
  }
  return null;
}
const low = (values: { id: string }[]) => values.find((v) => v.id === "low")?.id;

export function fastDrawingModel(providers: Provider[]): ModelSelection | null {
  return pick(providers, "codex", /luna/i, (id, values) => id === "serviceTier" ? values.find((v) => /^fast$/i.test(v.label))?.id
    : id === "reasoningEffort" ? low(values) : undefined)
    ?? pick(providers, "claudeAgent", /haiku/i, (id, values) => id === "effort" ? low(values) : undefined);
}

export function drawingModel(providers: Provider[], setting: ModelSelection | null | undefined, own: ModelSelection | null): ModelSelection | null {
  const offered = (selection: ModelSelection) => providers.some((p) => p.instanceId === selection.instanceId && p.enabled && p.status === "ready" && p.models.some((m) => m.slug === selection.model));
  if (setting && offered(setting)) return setting;
  return fastDrawingModel(providers) ?? own;
}


type DrawingBot = { mainThreadId?: string | null; projectId?: string | null };
export const drawingsOf = (threads: Record<string, ThreadShell>, bot: DrawingBot) => Object.values(threads).filter((thread) => isAvatarDrawing(thread) && !thread.archivedAt
  && (thread.lineage.parentThreadId === bot.mainThreadId || (!!bot.projectId && thread.projectId === bot.projectId)) && !!thread.lineage.parentThreadId);

export function drawingOf(threads: Record<string, ThreadShell>, bot: DrawingBot): ThreadShell[] {
  const mine = drawingsOf(threads, bot);
  const newest = [...mine].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!newest) return [];
  return mine.filter((thread) => thread.lineage.parentThreadId === newest.lineage.parentThreadId && drawingDescription(thread) === drawingDescription(newest))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function parseDrawing(text: string): { ok: true; definition: AvatarDefinition } | { ok: false; error: string } {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1]);
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  const candidates = [...fenced, ...(start >= 0 && end > start ? [text.slice(start, end + 1)] : [])];
  if (!candidates.length) return { ok: false, error: "The reply had no avatar in it." };
  let first = "";
  for (const candidate of candidates) {
    let json = candidate.trim();
    try {
      const parsed = JSON.parse(json) as { avatarDefinition?: unknown };
      if (parsed && typeof parsed === "object" && parsed.avatarDefinition) json = JSON.stringify(parsed.avatarDefinition);
    } catch {  }
    const result = importDefinition(json);
    if (result.ok) return result;
    first ||= result.error;
  }
  return { ok: false, error: `The drawing didn't validate: ${first}` };
}

export type DrawingOption = { thread?: ThreadShell } & (
  | { status: "drawing" | "checking" | "fixing" }
  | { status: "ready"; definition: AvatarDefinition }
  | { status: "failed"; error: string });
export type Drawing = { description: string; startedAt?: string; options: DrawingOption[]; error?: string };

export function drawingResult(thread: ThreadShell, items: TurnItem[], runs: Pick<Run, "id" | "ordinal" | "status">[]): DrawingOption & { retry?: string } {
  const run = [...runs].sort((a, b) => b.ordinal - a.ordinal)[0];
  if (run && ["failed", "interrupted", "cancelled"].includes(run.status)) return { status: "failed", thread, error: run.status === "failed" ? "Drawing failed before it finished." : "Drawing was stopped." };
  const reply = [...items].reverse().find((item) => item.type === "assistant_message" && typeof item.text === "string" && item.text.trim());
  const parsed = reply?.text ? parseDrawing(reply.text) : { ok: false as const, error: "The model finished without an avatar." };
  if (parsed.ok) return { status: "ready", thread, definition: parsed.definition };
  return runs.length < 2 ? { status: "fixing", thread, retry: parsed.error } : { status: "failed", thread, error: parsed.error };
}

export function drawingPending(thread: ThreadShell): DrawingOption | null {
  if (threadBusy(thread) || (thread.activityRunStatus ?? thread.status) === "queued" || !thread.latestRunId) return { status: "drawing", thread };
  return null;
}
