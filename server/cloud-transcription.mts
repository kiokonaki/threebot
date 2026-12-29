import fs from "node:fs/promises";
import { decrypt, encrypt, loadOrCreateKey, writeAtomic, type VaultEnvelope } from "./vault.mts";

export const PROVIDERS = ["openai", "gemini"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const MODELS: Record<Provider, readonly string[]> = {
  openai: ["gpt-live-transcribe", "gpt-4o-transcribe", "gpt-transcribe", "gpt-4o-mini-transcribe"],
  gemini: ["gemini-3.5-transcribe"],
};

export const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const TIMEOUT_MS = 90_000;

type Stored = { provider: Provider | null; models: Record<Provider, string>; keys: Partial<Record<Provider, string>> };
export type CloudTranscriptionStatus = { provider: Provider | null; model: string | null; models: Record<Provider, string>; options: typeof MODELS; hasKey: Record<Provider, boolean> };
export type CloudTranscriptionPatch = { provider?: Provider | null; model?: string; apiKey?: { provider: Provider; value: string } };

const DEFAULTS: Stored = { provider: null, models: { openai: MODELS.openai[0]!, gemini: MODELS.gemini[0]! }, keys: {} };

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider);

export function languageHints(lang: string): { iso: string[]; bcp47: string[] } {
  const tag = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) ? lang : "";
  const base = tag.split("-")[0] ?? "";
  if (!base) return { iso: [], bcp47: [] };
  return base === "en" ? { iso: ["en"], bcp47: [tag] } : { iso: [base, "en"], bcp47: [tag, "en-US"] };
}

export function createCloudTranscription({ file, keyFile, fetch: request = globalThis.fetch }: { file: string; keyFile: string; fetch?: typeof globalThis.fetch }) {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T,>(task: () => Promise<T>) => { const next = queue.then(task, task); queue = next.catch(() => {}); return next; };

  async function load(): Promise<Stored> {
    let text: string;
    try { text = await fs.readFile(file, "utf8"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULTS); throw e; }
    const saved = decrypt(await loadOrCreateKey(keyFile), JSON.parse(text) as VaultEnvelope) as unknown as Partial<Stored>;
    const models = { ...DEFAULTS.models };
    for (const provider of PROVIDERS) if (MODELS[provider].includes(saved.models?.[provider] ?? "")) models[provider] = saved.models![provider];
    const keys: Stored["keys"] = {};
    for (const provider of PROVIDERS) if (typeof saved.keys?.[provider] === "string" && saved.keys[provider]) keys[provider] = saved.keys[provider];
    return { provider: isProvider(saved.provider) ? saved.provider : null, models, keys };
  }

  const save = async (stored: Stored) => writeAtomic(file, JSON.stringify(encrypt(await loadOrCreateKey(keyFile), stored)));

  const view = (stored: Stored): CloudTranscriptionStatus => ({
    provider: stored.provider,
    model: stored.provider ? stored.models[stored.provider] : null,
    models: stored.models,
    options: MODELS,
    hasKey: { openai: !!stored.keys.openai, gemini: !!stored.keys.gemini },
  });

  async function status() { return view(await load()); }

  function update(patch: CloudTranscriptionPatch) {
    return serial(async () => {
      const stored = await load();
      if (patch.apiKey !== undefined) {
        const { provider, value } = patch.apiKey ?? {};
        if (!isProvider(provider) || typeof value !== "string" || value.length > 512 || /[\s\x00-\x1f]/.test(value.trim())) throw httpError(400, "That API key doesn't look right.");
        if (value.trim()) stored.keys[provider] = value.trim(); else delete stored.keys[provider];
      }
      if (patch.provider !== undefined) {
        if (patch.provider !== null && !isProvider(patch.provider)) throw httpError(400, "Unknown transcription provider.");
        stored.provider = patch.provider;
      }
      if (patch.model !== undefined) {
        const provider = stored.provider;
        if (!provider || !MODELS[provider].includes(patch.model)) throw httpError(400, "Pick one of the listed models.");
        stored.models[provider] = patch.model;
      }
      if (stored.provider && !stored.keys[stored.provider]) throw httpError(400, "Save an API key for this provider first.");
      await save(stored);
      return view(stored);
    });
  }

  async function transcribe(wav: Buffer, lang: string): Promise<string> {
    const stored = await load();
    const provider = stored.provider;
    const key = provider ? stored.keys[provider] : undefined;
    if (!provider || !key) throw httpError(409, "Cloud transcription is off. Turn it on in Settings › Beta.");
    if (!wav.length || wav.length > MAX_AUDIO_BYTES) throw httpError(413, "That recording is too long to transcribe.");
    const seconds = wavSeconds(wav);
    if (seconds === null) throw httpError(415, "That recording isn't a WAV file.");
    if (seconds > MAX_LIVE_MS / 1000) throw httpError(413, "That recording is longer than 5 minutes.");
    const hints = languageHints(lang);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const model = stored.models[provider];
    let res: Response;
    try {
      if (provider === "openai") {
        const form = new FormData();
        form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
        const fileModel = model === "gpt-live-transcribe" ? "gpt-transcribe" : model;
        form.set("model", fileModel);
        if (fileModel === "gpt-transcribe") for (const code of hints.iso) form.append("languages[]", code);
        form.set("response_format", "json");
        res = await request("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal });
      } else {
        const body = {
          contents: [{ parts: [{ inline_data: { mime_type: "audio/wav", data: wav.toString("base64") } }] }],
          generationConfig: { audioTranscriptionConfig: { languageCodes: hints.bcp47 } },
        };
        res = await request(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST", headers: { "x-goog-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body), signal,
        });
      }
    } catch (e) {
      const name = (e as Error)?.name;
      throw httpError(502, name === "TimeoutError" ? `${label(provider)} took too long to transcribe.` : `Couldn't reach ${label(provider)}.`);
    }
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw httpError(502, providerError(provider, res.status, data));
    return extractText(provider, data);
  }

  async function liveTarget() {
    const stored = await load();
    if (stored.provider !== "openai" || !stored.keys.openai) throw httpError(409, "Live dictation needs OpenAI. Turn it on in Settings › Beta.");
    return { key: stored.keys.openai, model: stored.models.openai };
  }

  return { status, update, transcribe, liveTarget };
}

export const MAX_LIVE_MS = 5 * 60 * 1000;
const MAX_LIVE_AUDIO_BYTES = 300 * 24_000 * 2;
export const MAX_LIVE_FRAME_BYTES = 96_000;
const MAX_LIVE_BUFFERED_BYTES = 1024 * 1024;
export const LIVE_CONNECT_MS = 10_000;
const FINISH_MS = 8_000;

export type LiveSocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "open", listener: () => void): unknown;
};
const OPEN = 1;

export function liveSessionConfig(model: string, lang: string) {
  const hints = languageHints(lang);
  const live = model === "gpt-live-transcribe";
  const transcription = live || model === "gpt-transcribe"
    ? { model, ...(hints.iso.length ? { languages: hints.iso } : {}) }
    : { model, ...(hints.iso[0] ? { language: hints.iso[0] } : {}) };
  return {
    type: "session.update",
    session: { type: "transcription", audio: { input: {
      format: { type: "audio/pcm", rate: 24_000 },
      transcription,
      noise_reduction: { type: "near_field" },
      turn_detection: live ? null : { type: "server_vad", silence_duration_ms: 500 },
    } } },
  };
}

export function relayLiveDictation(client: LiveSocket, upstream: LiveSocket, { model, lang, maxMs = MAX_LIVE_MS, finishMs = FINISH_MS, connectMs = LIVE_CONNECT_MS, log = console }: { model: string; lang: string; maxMs?: number; finishMs?: number; connectMs?: number; log?: Pick<Console, "warn"> }) {
  const pending = new Set<string>();
  const queued: string[] = [];
  let queuedBytes = 0;
  let audioBytes = 0;
  let stopping = false;
  let closed = false;
  let awaitingFlush = false;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  const toClient = (event: object) => { if (client.readyState === OPEN) client.send(JSON.stringify(event)); };
  const toUpstream = (event: object) => {
    if (closed) return;
    const text = JSON.stringify(event);
    const bytes = Buffer.byteLength(text);
    if (queuedBytes + upstream.bufferedAmount + bytes > MAX_LIVE_BUFFERED_BYTES) {
      toClient({ type: "error", message: "OpenAI's connection is too slow. Try dictation again." });
      return finish(1013, "upstream backpressure");
    }
    if (upstream.readyState === OPEN) {
      try { upstream.send(text); } catch { finish(1011, "upstream closed"); }
    } else if (upstream.readyState === 0) { queued.push(text); queuedBytes += bytes; }
    else finish(1011, "upstream closed");
  };
  const finish = (code = 1000, reason = "done") => {
    if (closed) return;
    closed = true;
    clearTimeout(cap);
    clearTimeout(finishTimer);
    clearTimeout(connectTimer);
    queued.length = 0;
    queuedBytes = 0;
    if (upstream.readyState <= OPEN) upstream.close();
    if (client.readyState <= OPEN) client.close(code, reason);
  };
  let finishTimer: ReturnType<typeof setTimeout> | undefined;
  const maybeFinish = () => { if (stopping && pending.size === 0 && !awaitingFlush) finish(); };
  const stop = () => {
    if (stopping || closed) return;
    stopping = true;
    clearTimeout(cap);
    finishTimer = setTimeout(() => finish(), finishMs);
    if (audioBytes) {
      awaitingFlush = true;
      toUpstream({ type: "input_audio_buffer.commit" });
      toUpstream({ type: "input_audio_buffer.clear" });
    }
    maybeFinish();
  };
  const cap = setTimeout(() => { toClient({ type: "limit" }); stop(); }, maxMs);
  if (upstream.readyState === 0) connectTimer = setTimeout(() => {
    toClient({ type: "error", message: "Couldn't reach OpenAI." });
    finish(1011, "upstream connection timeout");
  }, connectMs);

  toUpstream(liveSessionConfig(model, lang));
  upstream.on("open", () => {
    if (closed) return;
    clearTimeout(connectTimer);
    const messages = queued.splice(0);
    queuedBytes = 0;
    for (const text of messages) toUpstream(JSON.parse(text));
  });
  upstream.on("message", (data) => {
    let event: { type?: string; item_id?: string; previous_item_id?: string | null; delta?: string; transcript?: string; error?: { message?: string; code?: string } };
    try { event = JSON.parse(String(data)); } catch { return; }
    switch (event.type) {
      case "input_audio_buffer.committed":
        if (event.item_id) {
          pending.add(event.item_id);
          toClient({ type: "committed", item: event.item_id, previous: event.previous_item_id ?? null });
        }
        return;
      case "input_audio_buffer.cleared":
        if (stopping) awaitingFlush = false;
        return maybeFinish();
      case "conversation.item.input_audio_transcription.delta":
        if (event.item_id && typeof event.delta === "string") toClient({ type: "delta", item: event.item_id, text: event.delta });
        return;
      case "conversation.item.input_audio_transcription.completed":
        if (event.item_id) { pending.delete(event.item_id); toClient({ type: "done", item: event.item_id, text: String(event.transcript ?? "") }); }
        return maybeFinish();
      case "conversation.item.input_audio_transcription.failed":
        if (event.item_id) pending.delete(event.item_id);
        toClient({ type: "error", message: "OpenAI couldn't transcribe part of that." });
        return maybeFinish();
      case "error":
        if (stopping && event.error?.code === "input_audio_buffer_commit_empty") return;
        log.warn(`live dictation: OpenAI error ${event.error?.code ?? ""}`);
        toClient({ type: "error", message: `OpenAI: ${providerMessage(event.error?.message) || "error"}` });
        return finish(1011, "upstream error");
    }
  });
  upstream.on("error", () => { toClient({ type: "error", message: "Couldn't reach OpenAI." }); finish(1011, "upstream error"); });
  upstream.on("close", () => finish(stopping ? 1000 : 1011, stopping ? "done" : "upstream closed"));

  client.on("message", (data, isBinary) => {
    if (closed) return;
    if (isBinary) {
      if (stopping) return;
      let frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (!frame.length || frame.length % 2 || frame.length > MAX_LIVE_FRAME_BYTES) return;
      frame = frame.subarray(0, MAX_LIVE_AUDIO_BYTES - audioBytes);
      audioBytes += frame.length;
      toUpstream({ type: "input_audio_buffer.append", audio: frame.toString("base64") });
      if (!closed && audioBytes === MAX_LIVE_AUDIO_BYTES) { toClient({ type: "limit" }); stop(); }
      return;
    }
    try { if (JSON.parse(String(data))?.type === "stop") stop(); } catch {  }
  });
  client.on("close", () => finish());
  client.on("error", () => finish());
  return { stop };
}

export function wavSeconds(wav: Buffer): number | null {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return null;
  let byteRate = 0;
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString("ascii", at, at + 4), size = wav.readUInt32LE(at + 4);
    if (id === "fmt " && at + 16 <= wav.length - 8) {
      if (wav.readUInt16LE(at + 8) !== 1) return null;
      byteRate = wav.readUInt32LE(at + 16);
    }
    if (id === "data") return byteRate ? Math.min(size, wav.length - at - 8) / byteRate : null;
    at += 8 + size + (size % 2);
  }
  return null;
}

const label = (provider: Provider) => provider === "openai" ? "OpenAI" : "Gemini";

export function providerMessage(message: unknown) {
  return typeof message === "string" ? message.replace(/\b(sk-|AIza)(?:[\w*.-]*[\w*])?/g, "[key]").slice(0, 300) : "";
}

function providerError(provider: Provider, status: number, data: unknown) {
  const message = providerMessage((data as { error?: { message?: unknown } } | null)?.error?.message);
  const detail = message ? `: ${message}` : "";
  if (status === 401 || status === 403) return `${label(provider)} rejected the API key${detail}`;
  if (status === 429) return `${label(provider)} is rate limiting or out of quota${detail}`;
  return `${label(provider)} couldn't transcribe that (HTTP ${status})${detail}`;
}

export function extractText(provider: Provider, data: unknown): string {
  if (provider === "openai") {
    const text = (data as { text?: unknown } | null)?.text;
    if (typeof text !== "string") throw httpError(502, "OpenAI returned no transcript.");
    return text.trim();
  }
  const parts = (data as { candidates?: { content?: { parts?: { text?: unknown }[] } }[] } | null)?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) throw httpError(502, "Gemini returned no transcript.");
  return parts.map((part) => typeof part.text === "string" ? part.text : "").join("").trim();
}
