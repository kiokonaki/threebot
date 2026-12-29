
import fs from "node:fs/promises";

export type BetaSettings = { projects: boolean; settleBotThreads: boolean };
export type SavedBeta = { readonly [key: string]: unknown } | null | undefined;
export type SavedSettings = { beta?: SavedBeta; [key: string]: unknown };

export const BETA_DEFAULTS: Readonly<BetaSettings> = Object.freeze({ projects: false, settleBotThreads: false });

export function betaSettings(saved: SavedBeta): BetaSettings {
  const out: BetaSettings = { ...BETA_DEFAULTS };
  for (const key of Object.keys(BETA_DEFAULTS) as (keyof BetaSettings)[]) if (typeof saved?.[key] === "boolean") out[key] = saved[key];
  return out;
}

export function patchBeta(current: SavedBeta, patch: unknown): BetaSettings {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw Object.assign(new Error("beta must be an object"), { status: 400 });
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in BETA_DEFAULTS)) throw Object.assign(new Error(`Unknown beta feature: ${key}`), { status: 400 });
    if (typeof value !== "boolean") throw Object.assign(new Error(`beta.${key} must be true or false`), { status: 400 });
  }
  return { ...betaSettings(current), ...patch };
}

export async function boardHasItems(file: string): Promise<boolean> {
  let text: string;
  try { text = await fs.readFile(file, "utf8"); } catch { return false; }
  try {
    const raw = JSON.parse(text);
    return !!raw?.items && typeof raw.items === "object" && Object.keys(raw.items).length > 0;
  } catch {
    return text.trim().length > 0;
  }
}

export async function settleBetaDefaults(saved: SavedSettings | null | undefined, { projectsFile }: { projectsFile: string }): Promise<(SavedSettings & { beta: BetaSettings }) | null> {
  if (typeof saved?.beta?.projects === "boolean") return null;
  return { ...(saved ?? {}), beta: { ...betaSettings(saved?.beta), projects: await boardHasItems(projectsFile) } };
}
