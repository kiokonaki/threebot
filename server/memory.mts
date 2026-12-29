import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export const MEMORY_LIMITS = Object.freeze({
  snapshotBotLines: 200,
  snapshotBotChars: 8_000,
  snapshotSharedLines: 60,
  snapshotSharedChars: 2_500,
  fileChars: 200_000,
});

export type MemoryLimits = { -readonly [K in keyof typeof MEMORY_LIMITS]: number };
export type MemoryScope = "bot" | "shared";

export type MemorySnapshot = {
  bot: string;
  shared: string;
  revision: string;
  sharedRevision: string;
  truncated: { bot: boolean; shared: boolean };
};

export type MemoryFile = { path: string; text: string; revision: string };

export type MemorySaveResult =
  | { ok: true; revision: string }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string }
  | { ok: false; code: "invalid"; message: string };

const MANAGED_START = "<!-- bot:managed:start -->";
const MANAGED_END = "<!-- bot:managed:end -->";

export function memoryFilePath(botDir: string, sharedFile: string, scope: MemoryScope): string {
  return scope === "shared" ? sharedFile : path.join(botDir, "memory", "MEMORY.md");
}

function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

export function revisionOf(content: string): string {
  return createHash("sha256").update(normalizeText(content)).digest("hex");
}

function sanitizeMemoryText(value: string): string {
  return normalizeText(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replaceAll(MANAGED_START, "[managed marker removed]")
    .replaceAll(MANAGED_END, "[managed marker removed]")
    .replaceAll("<memory>", "&lt;memory&gt;")
    .replaceAll("</memory>", "&lt;/memory&gt;");
}

function clipSnapshot(value: string, maxLines: number, maxChars: number, file: string): { text: string; truncated: boolean } {
  const lines = normalizeText(value)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines[0] && /^#\s+/u.test(lines[0])) lines.shift();
  let truncated = false;
  const kept: string[] = [];
  let chars = 0;
  for (const line of lines) {
    if (kept.length >= maxLines || chars + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    kept.push(line);
    chars += line.length + 1;
  }
  if (truncated) kept.push(`(cut short here; read ${file} for the rest, and tidy it so it fits)`);
  return { text: kept.join("\n"), truncated };
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function readSnapshot({ botDir, sharedFile, limits = {} }: { botDir: string; sharedFile: string; limits?: Partial<MemoryLimits> }): Promise<MemorySnapshot> {
  const merged = { ...MEMORY_LIMITS, ...limits };
  const [botRaw, sharedRaw] = await Promise.all([readIfExists(memoryFilePath(botDir, sharedFile, "bot")), readIfExists(sharedFile)]);
  const bot = clipSnapshot(sanitizeMemoryText(botRaw), merged.snapshotBotLines, merged.snapshotBotChars, "memory/MEMORY.md");
  const shared = clipSnapshot(sanitizeMemoryText(sharedRaw), merged.snapshotSharedLines, merged.snapshotSharedChars, "the shared memory file");
  return {
    bot: bot.text,
    shared: shared.text,
    revision: revisionOf(botRaw),
    sharedRevision: revisionOf(sharedRaw),
    truncated: { bot: bot.truncated, shared: shared.truncated },
  };
}

export function renderMemoryBlock(snapshot: MemorySnapshot): string {
  if (!snapshot.shared.trim() && !snapshot.bot.trim()) return "";
  return [
    "<memory>",
    "### Shared by all Bots",
    snapshot.shared.trim() || "- (nothing saved yet)",
    "",
    "### This Bot (memory/MEMORY.md)",
    snapshot.bot.trim() || "- (nothing saved yet)",
    "</memory>",
  ].join("\n");
}

export function memorySignature(snapshot: MemorySnapshot): string {
  return `${snapshot.revision}|${snapshot.sharedRevision}`;
}

export async function readMemoryFiles({ botDir, sharedFile, botPath = "memory/MEMORY.md" }: { botDir: string; sharedFile: string; botPath?: string }): Promise<{ bot: MemoryFile; shared: MemoryFile }> {
  const [bot, shared] = await Promise.all([readIfExists(memoryFilePath(botDir, sharedFile, "bot")), readIfExists(sharedFile)]);
  return {
    bot: { path: botPath, text: bot, revision: revisionOf(bot) },
    shared: { path: ".botapp/shared-memory.md", text: shared, revision: revisionOf(shared) },
  };
}

export async function writeTextAtomic(file: string, content: string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const existing = await fs.stat(file).catch(() => null);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: mode ?? (existing ? existing.mode & 0o777 : 0o644) });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

const writers = new Map<string, Promise<void>>();

async function oneWriter<T>(file: string, work: () => Promise<T>): Promise<T> {
  const run = (writers.get(file) ?? Promise.resolve()).then(work);
  const settled = run.then(() => {}, () => {});
  writers.set(file, settled);
  try {
    return await run;
  } finally {
    if (writers.get(file) === settled) writers.delete(file);
  }
}

export function saveMemoryFile({ botDir, sharedFile, scope, text, expectedRevision }: { botDir: string; sharedFile: string; scope: MemoryScope; text: unknown; expectedRevision: unknown }): Promise<MemorySaveResult> {
  if (typeof text !== "string" || typeof expectedRevision !== "string") return Promise.resolve({ ok: false, code: "invalid", message: "text and expectedRevision are required" });
  if (text.length > MEMORY_LIMITS.fileChars) return Promise.resolve({ ok: false, code: "invalid", message: `Memory is limited to ${MEMORY_LIMITS.fileChars.toLocaleString("en-US")} characters.` });
  const file = memoryFilePath(botDir, sharedFile, scope);
  return oneWriter(file, async () => {
    const current = await readIfExists(file);
    const revision = revisionOf(current);
    if (revision !== expectedRevision) return { ok: false, code: "conflict", message: "Memory changed since you opened it.", revision, text: current };
    const next = normalizeText(text);
    await writeTextAtomic(file, next.endsWith("\n") || next === "" ? next : `${next}\n`);
    return { ok: true, revision: revisionOf(await readIfExists(file)) };
  });
}
