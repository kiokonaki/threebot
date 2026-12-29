
import { cacheStopped, forgetRecords, onRecordsDropped, readAsset, writeAsset } from "./threadCache";

export type StoredAsset = { v: 1; key: string; savedAt: number; bytes: number; mimeType: string; blob: Blob };

const IMAGE_LIMIT = 4 * 1024 * 1024;
const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;
const FETCH_PATIENCE_MS = 15_000;
const SIGN_PATIENCE_MS = 5_000;
export function promptly(sign: () => Promise<string>): Promise<string> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return Promise.reject(new Error("Offline"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Signing timed out")), SIGN_PATIENCE_MS); });
  return Promise.race([sign(), late]).finally(() => clearTimeout(timer));
}
const immutable = (key: string) => !key.startsWith("workspace:");
const pending = new Map<string, Promise<string | null>>();
const urls = new Map<string, { url: string; savedAt: number }>();
const epochs = new Map<string, number>();
const epochOf = (key: string) => epochs.get(key) ?? 0;
const EXPIRES_MS = 30 * 24 * 60 * 60 * 1000;

function alive(key: string): string | null {
  const handle = urls.get(key);
  if (!handle) return null;
  if (Date.now() - handle.savedAt <= EXPIRES_MS && !cacheStopped()) return handle.url;
  revokeAssetHandles([`asset:${key}`]);
  return null;
}

function publish(key: string, blob: Blob, savedAt: number, epoch: number): string | null {
  if (cacheStopped() || epochOf(key) !== epoch) return null;
  const previous = alive(key);
  if (previous) return previous;
  const url = URL.createObjectURL(blob);
  urls.set(key, { url, savedAt });
  return url;
}

onRecordsDropped((ids) => revokeAssetHandles(ids));

export function assetKey(resource: Record<string, unknown>, scope?: string): string | null {
  if (typeof resource._tag !== "string") return null;
  if (typeof resource.attachmentId === "string" && resource.attachmentId) return `attachment:${resource.attachmentId}`;
  if (resource._tag === "tool-output-image" && typeof resource.itemId === "string") return `tool-image:${String(resource.threadId ?? scope ?? "")}:${resource.itemId}:${String(resource.index ?? 0)}`;
  if (resource._tag === "workspace-file" && typeof resource.path === "string") return `workspace:${String(resource.threadId ?? scope ?? "")}:${resource.path}`;
  return null;
}

const stored = (value: unknown): value is StoredAsset => !!value && typeof value === "object" && (value as StoredAsset).v === 1 && (value as StoredAsset).blob instanceof Blob && RASTER.test((value as StoredAsset).blob.type);

export async function localAssetUrl(key: string): Promise<string | null> {
  const handle = alive(key);
  if (handle) return handle;
  const epoch = epochOf(key);
  const record = await readAsset(key, stored);
  return record ? publish(key, record.blob, record.savedAt, epoch) : null;
}

async function keepPicture(key: string, signed: string, owner: string | undefined): Promise<string | null> {
  const epoch = epochOf(key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_PATIENCE_MS);
  try {
    const response = await fetch(signed, { credentials: "same-origin", signal: controller.signal });
    const type = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (!response.ok || !RASTER.test(type) || !response.body || Number(response.headers.get("content-length") ?? "0") > IMAGE_LIMIT) {
      controller.abort();
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > IMAGE_LIMIT) { controller.abort(); return null; }
      chunks.push(value);
    }
    if (size === 0) return null;
    const blob = new Blob(chunks as BlobPart[], { type });
    const savedAt = Date.now();
    if (!(await writeAsset(key, { v: 1, key, savedAt, bytes: size, mimeType: type, blob }, owner))) return null;
    return publish(key, blob, savedAt, epoch);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function dropAsset(key: string): Promise<void> {
  revokeAssetHandles([`asset:${key}`]);
  await forgetRecords([`asset:${key}`]).catch(() => {});
}

export function revokeAssetHandles(ids: string[]) {
  for (const id of ids) {
    if (!id.startsWith("asset:")) continue;
    const key = id.slice("asset:".length);
    epochs.set(key, epochOf(key) + 1);
    const handle = urls.get(key);
    if (!handle) continue;
    try { URL.revokeObjectURL(handle.url); } catch {  }
    urls.delete(key);
  }
}

export async function assetSource(
  sign: () => Promise<string>,
  key: string | null,
  { knownBytes, owner }: { knownBytes?: number; owner?: string } = {},
): Promise<string> {
  if (key) {
    const handle = alive(key);
    if (handle) return handle;
    if (immutable(key)) {
      const copy = await localAssetUrl(key);
      if (copy) return copy;
    }
  }
  const signed = await promptly(sign).catch(() => null);
  if (signed) {
    if (!key || !/^(https?:)?\//.test(signed)) return signed;
    if (knownBytes !== undefined && knownBytes > IMAGE_LIMIT) return signed;
    const shared = pending.get(key);
    if (shared) return (await shared) ?? signed;
    const work = keepPicture(key, signed, owner).finally(() => pending.delete(key));
    pending.set(key, work);
    return (await work) ?? signed;
  }
  const copy = key ? await localAssetUrl(key) : null;
  if (copy) return copy;
  throw new Error("Couldn't load this picture");
}

export function resetAssetCopies() {
  for (const [key, handle] of urls) {
    try { URL.revokeObjectURL(handle.url); } catch {  }
    epochs.set(key, epochOf(key) + 1);
  }
  urls.clear();
  pending.clear();
}

export const isAssetSource = (url: string) => url.startsWith("/t3/") || url.startsWith("blob:");
