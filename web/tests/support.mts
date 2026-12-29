import assert from "node:assert/strict";
import type { Window as HappyWindow } from "happy-dom";
import { build, type InlineConfig } from "vite";

export type BuildOutput = Extract<Awaited<ReturnType<typeof build>>, { output: unknown }>;

export async function buildOnce(config: InlineConfig): Promise<BuildOutput> {
  const result = await build(config);
  assert.ok(!Array.isArray(result) && "output" in result, "Vite returned one finished build");
  return result;
}

export type TestWindow = Window & typeof globalThis & { happyDOM: HappyWindow["happyDOM"] };
export const domWindow = (window: HappyWindow): TestWindow => window as unknown as TestWindow;

export function isModule(id: string, expected: string): boolean {
  return id === expected || id.replaceAll("\\", "/") === expected.replaceAll("\\", "/");
}

export function entryChunk(bundle: BuildOutput) {
  const entry = bundle.output.find((output) => output.type === "chunk" && output.isEntry);
  assert.ok(entry?.type === "chunk", "the bundle has an entry chunk");
  return entry;
}
