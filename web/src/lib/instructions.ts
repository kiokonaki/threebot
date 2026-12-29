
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

async function request<T>(path: string, init: RequestInit = {}, { allowConflict = false }: { allowConflict?: boolean } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && !(allowConflict && res.status === 409)) throw Object.assign(new Error(body?.error ?? body?.message ?? `HTTP ${res.status}`), { body });
  return { status: res.status, body: body as T };
}

export const instructionsApi = {
  get: async (slug: string) => (await request<InstructionFile>(`/api/instructions?slug=${encodeURIComponent(slug)}`)).body,
  save: async (input: { slug: string; text: string; expectedRevision: string }) =>
    (await request<InstructionSaveResult>("/api/instructions", { method: "PUT", body: JSON.stringify(input) }, { allowConflict: true })).body,
};

export const INSTRUCTIONS_EXAMPLE =
  "## What this Bot does\n- Review code changes and tell me what blocks a merge.\n\n## What this Bot doesn't do\n- Don't touch the billing settings.\n\n## How this Bot talks\n- Spanish, direct, technical.";
