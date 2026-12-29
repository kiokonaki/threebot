import { createHash } from "node:crypto";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = "RokaSwK/threebot";

export type Channel = "stable" | "preview";
type HeaderRecord = Headers | Record<string, string | undefined> | undefined;
type Reply<Body> = ({ ok: true; status: number; headers?: HeaderRecord } & Body) | { ok: false; status: number; headers?: HeaderRecord };
export type FetchJson = (url: string, init?: RequestInit) => Promise<Reply<{ json(): Promise<unknown> }>>;
export type FetchBytes = (url: string, init?: RequestInit) => Promise<Reply<{ arrayBuffer(): Promise<ArrayBuffer> }>>;
interface GitHubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string | null;
  html_url?: string | null;
  published_at?: string | null;
  assets?: { name: string; browser_download_url: string }[];
}
export interface Release {
  version: string;
  archive: string;
  sums: string;
  notes: string;
  url: string;
  publishedAt: string | null;
}

export const packageRoot = path.resolve(here, "..");
export function currentVersion(root: string = packageRoot): string {
  for (const file of [path.join(root, "package.json"), path.join(root, "server", "package.json")]) {
    try { const version = JSON.parse(readFileSync(file, "utf8")).version; if (version) return version; } catch {}
  }
  return "0.0.0";
}

export function homeDir(env = process.env) {
  return env.THREEBOT_HOME || path.join(homedir(), ".threebot");
}
export function runtimePaths(home: string = homeDir()) {
  const runtime = path.join(home, "runtime");
  return { home, runtime, versions: path.join(runtime, "versions"), current: path.join(runtime, "current"), previous: path.join(runtime, "previous") };
}

export function installedRuntime(root: string = packageRoot, home: string = homeDir()): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  return path.dirname(real(root)) === real(runtimePaths(home).versions);
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(String(a).replace(/^v/, "")), y = SEMVER.exec(String(b).replace(/^v/, ""));
  if (!x || !y) throw new Error(`Not a version: ${!x ? a : b}`);
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  return x[4].localeCompare(y[4], "en", { numeric: true });
}

export const assetName = (version: string) => `threebot-${version}.tar.gz`;

function getHeader(headers: HeaderRecord, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return null;
}

interface ListReleasesOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchJson;
  etag?: string | null;
  cached?: GitHubRelease[];
}

interface ListReleasesResult {
  releases: GitHubRelease[];
  etag: string | null;
}

async function listReleases({ env = process.env, fetchImpl = fetch, etag, cached }: ListReleasesOptions = {}): Promise<ListReleasesResult> {
  const api = env.THREEBOT_RELEASES_URL || `https://api.github.com/repos/${REPO}/releases?per_page=30`;
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "threebot-updater" };
  if (etag) headers["if-none-match"] = etag;
  const res = await fetchImpl(api, { headers });
  if (res.status === 304) {
    return { releases: cached ?? [], etag: etag ?? null };
  }
  if (!res.ok) {
    if (res.status === 429 || (res.status === 403 && getHeader(res.headers, "x-ratelimit-remaining") === "0")) {
      const reset = Number(getHeader(res.headers, "x-ratelimit-reset"));
      throw new Error(reset > 0 ? `GitHub API rate limit exceeded (resets at ${new Date(reset * 1000).toISOString()})` : `GitHub API rate limit exceeded (HTTP ${res.status})`);
    }
    throw new Error(`Couldn't list releases (HTTP ${res.status})`);
  }
  const newEtag = getHeader(res.headers, "etag");
  const list = await res.json();
  const releases = Array.isArray(list) ? (list as GitHubRelease[]).filter((r) => r && typeof r.tag_name === "string" && !r.draft) : [];
  return { releases, etag: newEtag };
}

const releaseUrl = (r: GitHubRelease) => r.html_url ?? `https://github.com/${REPO}/releases/tag/v${r.tag_name.replace(/^v/, "")}`;

function pickRelease(all: GitHubRelease[], { version, channel = "stable", env = process.env }: { version?: string; channel?: Channel; env?: NodeJS.ProcessEnv }): Release | null {
  const releases = all.filter((r) => channel === "preview" || !r.prerelease);
  const wanted = version ? releases.find((r) => r.tag_name.replace(/^v/, "") === String(version).replace(/^v/, "")) : releases
    .filter((r) => SEMVER.test(r.tag_name.replace(/^v/, "")))
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name))[0];
  if (!wanted) return null;
  const v = wanted.tag_name.replace(/^v/, "");
  const base = env.THREEBOT_RELEASE_BASE_URL ? `${env.THREEBOT_RELEASE_BASE_URL.replace(/\/$/, "")}/v${v}` : null;
  const asset = (name: string) => base ? `${base}/${name}` : wanted.assets?.find((a) => a.name === name)?.browser_download_url;
  const archive = asset(assetName(v)), sums = asset("SHA256SUMS");
  if (!archive || !sums) return null;
  return { version: v, archive, sums, notes: wanted.body ?? "", url: releaseUrl(wanted), publishedAt: wanted.published_at ?? null };
}

export async function findRelease({ version, channel = "stable", env = process.env, fetchImpl = fetch }: { version?: string; channel?: Channel; env?: NodeJS.ProcessEnv; fetchImpl?: FetchJson } = {}): Promise<Release | null> {
  const { releases } = await listReleases({ env, fetchImpl });
  return pickRelease(releases, { version, channel, env });
}

export function expectedSum(sumsText: string, name: string): string | null {
  for (const line of String(sumsText).split("\n")) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return null;
}

async function download(url: string, fetchImpl: FetchBytes): Promise<Buffer> {
  const res = await fetchImpl(url, { headers: { "user-agent": "threebot-updater" }, redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed: ${url} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

export type RunError = Error & { code?: number | string | null; stdout?: string; stderr?: string };
const quoteCmdToken = (value: string) => `"${String(value).replace(/"/g, '""')}"`;

export function run(command: string, args: string[], options: SpawnOptions = {}): Promise<string> {
  const viaCmd = process.platform === "win32" && !options.shell && /\.(cmd|bat)$/i.test(command);
  if (viaCmd) {
    const line = `"${[command, ...args].map(quoteCmdToken).join(" ")}"`;
    command = process.env.ComSpec || "cmd.exe";
    args = ["/d", "/s", "/c", line];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: viaCmd, ...options });
    let out = "", err = "";
    child.stdout?.on("data", (d) => { out += d; });
    child.stderr?.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(out) : reject(Object.assign(new Error(`${command} ${args.join(" ")} failed (${code}): ${(err || out).trim().slice(-800)}`), { code, stdout: out, stderr: err })));
  });
}

export async function installRelease(release: Pick<Release, "version" | "archive" | "sums">, { home = homeDir(), fetchImpl = fetch, log = () => {}, npm = "npm" }: { home?: string; fetchImpl?: FetchBytes; log?: (line: string) => void; npm?: string } = {}): Promise<string> {
  const paths = runtimePaths(home);
  const target = path.join(paths.versions, release.version);
  if (existsSync(path.join(target, ".install-complete"))) return target;
  await fs.mkdir(paths.versions, { recursive: true });
  log(`Downloading Threebot ${release.version}`);
  const [archive, sums] = await Promise.all([download(release.archive, fetchImpl), download(release.sums, fetchImpl)]);
  const expected = expectedSum(sums.toString("utf8"), assetName(release.version));
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${assetName(release.version)}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`Checksum mismatch for ${assetName(release.version)}: expected ${expected}, got ${actual}`);
  log(`Checksum OK (${actual.slice(0, 12)}…)`);
  const staging = await fs.mkdtemp(path.join(paths.versions, ".staging-"));
  try {
    const file = path.join(staging, assetName(release.version));
    await fs.writeFile(file, archive);
    await run("tar", ["-xzf", file, "-C", staging, "--strip-components=1"]);
    await fs.rm(file);
    const unpacked = currentVersion(staging);
    if (unpacked !== release.version) throw new Error(`The archive holds version ${unpacked}, not ${release.version}`);
    log("Installing server dependencies");
    await run(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: path.join(staging, "server"), shell: process.platform === "win32" });
    await fs.writeFile(path.join(staging, ".install-complete"), new Date().toISOString() + "\n");
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staging, target);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
}

export const updateLogFile = (home: string = homeDir()) => path.join(home, "logs", "update.log");
export function updateLogger(home: string = homeDir(), { print = (line: string) => void process.stdout.write(line + "\n"), now = () => new Date() }: { print?: ((line: string) => void) | null; now?: () => Date } = {}) {
  const file = updateLogFile(home);
  return (line: string) => {
    print?.(line);
    try { mkdirSync(path.dirname(file), { recursive: true }); appendFileSync(file, `${now().toISOString()} ${line}\n`); } catch {}
  };
}

export function startUpdater(version: string, { preview = false, cli = path.join(here, "cli.mjs"), env = process.env, platform = process.platform }: { preview?: boolean; cli?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): ChildProcess {
  const args = [process.execPath, cli, "update", "--yes", ...(preview ? ["--preview"] : []), version];
  const keep = ["PATH", "HOME", "THREEBOT_HOME", "THREEBOT_RELEASES_URL", "THREEBOT_RELEASE_BASE_URL"].filter((k) => env[k]).map((k) => `--setenv=${k}=${env[k]}`);
  const command = platform === "linux" ? ["systemd-run", "--user", "--collect", "--quiet", ...keep, ...args] : args;
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", env });
  child.unref();
  return child;
}

async function swapLink(link: string, target: string) {
  const temp = `${link}.${process.pid}.tmp`;
  await fs.rm(temp, { force: true });
  if (process.platform === "win32") await fs.symlink(target, temp, "junction");
  else await fs.symlink(target, temp);
  if (process.platform === "win32") {
    await fs.rm(link, { force: true, recursive: true });
    await fs.rename(temp, link);
  } else {
    await fs.rename(temp, link);
  }
}
export async function readLink(link: string): Promise<string | null> {
  try { return path.resolve(path.dirname(link), await fs.readlink(link)); } catch { return null; }
}

export async function activate(versionDir: string, home: string = homeDir()): Promise<string | null> {
  const paths = runtimePaths(home);
  await fs.mkdir(paths.runtime, { recursive: true });
  const before = await readLink(paths.current);
  if (before && path.resolve(before) !== path.resolve(versionDir)) await swapLink(paths.previous, before);
  await swapLink(paths.current, versionDir);
  return before;
}

export async function rollback(home: string = homeDir()): Promise<string> {
  const paths = runtimePaths(home);
  const previous = await readLink(paths.previous);
  if (!previous || !existsSync(previous)) throw new Error("There is no earlier version to go back to.");
  await swapLink(paths.current, previous);
  await fs.rm(paths.previous, { force: true });
  return previous;
}

export async function prune(home: string = homeDir()): Promise<string[]> {
  const paths = runtimePaths(home);
  const keep = new Set([await readLink(paths.current), await readLink(paths.previous)].filter(Boolean).map((p) => path.resolve(p!)));
  const removed: string[] = [];
  for (const name of await fs.readdir(paths.versions).catch(() => [])) {
    const dir = path.resolve(paths.versions, name);
    if (keep.has(dir)) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export const channelFor = (version: string): Channel => String(version).includes("-") ? "preview" : "stable";

export interface ReleaseInfo { version: string; url: string; notes: string; publishedAt: string | null }
const MAX_NOTES = 60_000;
const releaseInfo = (r: { version: string; url: string; notes: string; publishedAt: string | null }): ReleaseInfo => ({ version: r.version, url: r.url, notes: r.notes.slice(0, MAX_NOTES), publishedAt: r.publishedAt });
export interface UpdateStatus {
  latest: ReleaseInfo | null;
  current: ReleaseInfo | null;
  updateAvailable: boolean;
  error: string | null;
  checkedAt: string | null;
}
export const DEFAULT_UPDATE_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_UPDATE_JITTER_RATIO = 0.15;

export function createUpdateChecker({
  env = process.env,
  fetchImpl = fetch,
  ttlMs = DEFAULT_UPDATE_INTERVAL_MS,
  maxBackoffMs = 2 * 60 * 60 * 1000,
  version = currentVersion(),
  now = Date.now,
  jitterRatio = 0,
  random = Math.random,
}: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchJson;
  ttlMs?: number;
  maxBackoffMs?: number;
  version?: string;
  now?: () => number;
  jitterRatio?: number;
  random?: () => number;
} = {}) {
  const channel = channelFor(version);
  let value: UpdateStatus = { latest: null, current: null, updateAvailable: false, error: null, checkedAt: null };
  let nextAt = 0, failures = 0, inflight: Promise<UpdateStatus> | null = null, inflightForced = false;
  let lastEtag: string | null = null, cachedReleases: GitHubRelease[] = [];

  const intervalWithJitter = (baseMs: number) => {
    if (jitterRatio <= 0) return baseMs;
    const factor = 1 + (random() * 2 - 1) * jitterRatio;
    return Math.round(baseMs * factor);
  };

  const refresh = async (force: boolean): Promise<UpdateStatus> => {
    const at = now();
    try {
      const { releases: all, etag } = await listReleases({ env, fetchImpl, etag: force ? null : lastEtag, cached: cachedReleases });
      lastEtag = etag;
      cachedReleases = all;
      const latest = pickRelease(all, { channel, env });
      const mine = all.find((r) => r.tag_name.replace(/^v/, "") === version);
      const current = mine ? releaseInfo({ version, url: releaseUrl(mine), notes: mine.body ?? "", publishedAt: mine.published_at ?? null }) : null;
      value = { latest: latest && releaseInfo(latest), current, updateAvailable: Boolean(latest && compareVersions(latest.version, version) > 0), error: null, checkedAt: new Date(at).toISOString() };
      failures = 0;
      nextAt = at + intervalWithJitter(ttlMs);
    } catch (error) {
      value = { ...value, error: error instanceof Error ? error.message : String(error), checkedAt: new Date(at).toISOString() };
      const backoff = Math.min(ttlMs * 2 ** failures++, maxBackoffMs);
      nextAt = at + intervalWithJitter(backoff);
    }
    return value;
  };
  return async function check({ force = false }: { force?: boolean } = {}): Promise<UpdateStatus> {
    if (!force && now() < nextAt) return value;
    if (inflight && (inflightForced || !force)) return inflight;
    const run: Promise<UpdateStatus> = (inflight ?? Promise.resolve()).then(() => refresh(force)).finally(() => {
      if (inflight === run) { inflight = null; inflightForced = false; }
    });
    inflight = run;
    inflightForced = force;
    return run;
  };
}

export function startUpdateChecks(check: () => unknown, { everyMs = 60 * 1000 }: { everyMs?: number } = {}): () => void {
  const tick = () => void check();
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
