import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MANAGED_END, MANAGED_START, replaceCustom, splitManaged } from "./bot-template.mts";
import { withFileLock } from "./file-lock.mts";
import { writeTextAtomic } from "./memory.mts";

export const INSTRUCTION_LIMITS = Object.freeze({
  customChars: 12_000,
  warnTotalBytes: 24_000,
  maxTotalBytes: 32_000,
});

export type InstructionFile = {
  path: string;
  text: string;
  revision: string;
  bytes: number;
  totalBytes: number;
  maxChars: number;
  warnAt: number;
  maxTotalBytes: number;
  managed: boolean;
};

export type InstructionSaveResult =
  | { ok: true; revision: string; bytes: number; totalBytes: number }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string }
  | { ok: false; code: "invalid"; message: string };

const normalize = (value: string) => value.replace(/\r\n?/g, "\n");
const revisionOf = (content: string) => createHash("sha256").update(normalize(content)).digest("hex");

export function instructionTextError(text: string): string | null {
  return text.length > INSTRUCTION_LIMITS.customChars
    ? `Instructions are limited to ${INSTRUCTION_LIMITS.customChars.toLocaleString("en-US")} characters.`
    : null;
}

export function instructionTotalError(totalBytes: number): string | null {
  return totalBytes > INSTRUCTION_LIMITS.maxTotalBytes
    ? `The file would be ${totalBytes.toLocaleString("en-US")} bytes; the limit is ${INSTRUCTION_LIMITS.maxTotalBytes.toLocaleString("en-US")}. Shorten the instructions.`
    : null;
}

export function sanitizeInstructions(value: string): string {
  return normalize(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replaceAll(MANAGED_START, "[managed marker removed]")
    .replaceAll(MANAGED_END, "[managed marker removed]")
    .replaceAll("<memory>", "&lt;memory&gt;")
    .replaceAll("</memory>", "&lt;/memory&gt;");
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function customText(existing: string): { managed: boolean; text: string } {
  const parts = splitManaged(existing);
  if (!parts) return { managed: false, text: "" };
  return { managed: true, text: parts.custom.replace(/^\n+/u, "") };
}

export type InstructionsTarget =
  | { kind: "agents"; botDir: string }
  | { kind: "adopted"; botDir: string; renderedFiles: string[] };

export const ADOPTED_INSTRUCTIONS = "INSTRUCTIONS.md";

const ADOPTED_SECTION_OVERHEAD = 400;
const adoptedSectionBytes = (text: string) => text.trim() ? Buffer.byteLength(text, "utf8") + ADOPTED_SECTION_OVERHEAD : 0;

const targetFile = (target: InstructionsTarget) => path.join(target.botDir, target.kind === "agents" ? "AGENTS.md" : ADOPTED_INSTRUCTIONS);

export async function readAdoptedInstructions(botDir: string): Promise<string> {
  return sanitizeInstructions(await readIfExists(path.join(botDir, ADOPTED_INSTRUCTIONS))).trim();
}

async function renderedBytes(target: InstructionsTarget, existing: string): Promise<number> {
  if (target.kind === "agents") return Buffer.byteLength(existing, "utf8");
  const sizes = await Promise.all(target.renderedFiles.map(async (file) => Buffer.byteLength(await readIfExists(file), "utf8")));
  return Math.max(0, ...sizes);
}

async function current(target: InstructionsTarget) {
  const existing = await readIfExists(targetFile(target));
  if (target.kind === "agents") return { existing, ...customText(existing) };
  return { existing, managed: true, text: normalize(existing) };
}

export async function readInstructions(target: InstructionsTarget): Promise<InstructionFile> {
  const { existing, managed, text } = await current(target);
  return {
    path: target.kind === "agents" ? "AGENTS.md" : `.bot/${ADOPTED_INSTRUCTIONS}`,
    text,
    revision: revisionOf(text),
    bytes: Buffer.byteLength(text, "utf8"),
    totalBytes: await renderedBytes(target, existing),
    maxChars: INSTRUCTION_LIMITS.customChars,
    warnAt: INSTRUCTION_LIMITS.warnTotalBytes,
    maxTotalBytes: INSTRUCTION_LIMITS.maxTotalBytes,
    managed,
  };
}

export function saveInstructions(target: InstructionsTarget, { text, expectedRevision }: {
  text: unknown; expectedRevision: unknown;
}): Promise<InstructionSaveResult> {
  if (typeof text !== "string" || typeof expectedRevision !== "string") {
    return Promise.resolve({ ok: false, code: "invalid", message: "text and expectedRevision are required" });
  }
  const textError = instructionTextError(text);
  if (textError) return Promise.resolve({ ok: false, code: "invalid", message: textError });
  const file = targetFile(target);
  return withFileLock(file, async () => {
    const { existing, managed, text: before } = await current(target);
    if (!managed) return { ok: false, code: "invalid", message: "The Bot's instructions file is missing its managed block. Reload the tab." };
    if (revisionOf(before) !== expectedRevision) {
      return { ok: false, code: "conflict", message: "The instructions changed since you opened them.", revision: revisionOf(before), text: before };
    }
    const next = sanitizeInstructions(text).trim();
    const content = target.kind === "agents" ? replaceCustom(existing, next) : next ? `${next}\n` : "";
    const totalBytes = target.kind === "agents"
      ? Buffer.byteLength(content, "utf8")
      : await renderedBytes(target, existing) - adoptedSectionBytes(before) + adoptedSectionBytes(content);
    const totalError = instructionTotalError(totalBytes);
    if (totalError) return { ok: false, code: "invalid", message: totalError };
    await writeTextAtomic(file, content);
    const saved = target.kind === "agents" ? customText(content).text : content;
    return {
      ok: true,
      revision: revisionOf(saved),
      bytes: Buffer.byteLength(saved, "utf8"),
      totalBytes,
    };
  });
}
