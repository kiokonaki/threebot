import { createHash } from "node:crypto";
import sharp from "sharp";
import { renderBotAvatar, type AvatarBot } from "./bot-avatar.mts";
import { avatarImageFile, readAvatarImage } from "./avatar-images.mts";

const ICON_SIZE = 192;
const BADGE_SIZE = 96;
const cache = new Map<string, { look: string; png: Promise<Buffer> }>();

function cached(slot: string, key: string, render: () => Promise<Buffer>): Promise<Buffer> {
  const hit = cache.get(slot);
  if (hit?.look === key) return hit.png;
  const png = render();
  const entry = { look: key, png };
  cache.set(slot, entry);
  png.catch(() => { if (cache.get(slot) === entry) cache.delete(slot); });
  return png;
}

export type IconBot = AvatarBot & { slug: string; workspaceRoot: string; avatarImage?: unknown };

export const APP_BADGE_URL = "/api/push/badge.png";
const APP_LOOK: AvatarBot = { shape: "ball", color: "purple" };
const EMBED_ICON = 64;
const EMBED_ICON_BYTES = 1_400;

async function smallIcon(png: Buffer): Promise<Buffer> {
  let out = Buffer.alloc(0);
  for (const [size, quality] of [[EMBED_ICON, 50], [56, 40], [48, 35], [40, 30], [32, 25], [24, 20]]) {
    out = await sharp(png).resize(size, size).webp({ quality, alphaQuality: quality }).toBuffer();
    if (out.length <= EMBED_ICON_BYTES) break;
  }
  return out;
}
const EMBED_BADGE = 36;

function look(bot: AvatarBot): string {
  return JSON.stringify({ shape: bot.shape, color: bot.color, definition: bot.avatarDefinition ?? null });
}

export function iconVersion(bot: IconBot): string {
  return createHash("sha256").update(avatarImageFile(bot.avatarImage) ?? look(bot)).digest("base64url").slice(0, 12);
}

export function botAvatarUrl(bot: IconBot): string {
  return `/api/bots/${encodeURIComponent(bot.slug)}/avatar.png?v=${iconVersion(bot)}`;
}

export function botBadgeUrl(bot: IconBot): string {
  return avatarImageFile(bot.avatarImage) ? APP_BADGE_URL : `/api/bots/${encodeURIComponent(bot.slug)}/badge.png?v=${iconVersion(bot)}`;
}

export async function botFace(bot: IconBot): Promise<{ png: Buffer; version: string; fallback: boolean }> {
  const picture = avatarImageFile(bot.avatarImage);
  if (picture) {
    try {
      const png = await cached(`avatar:${bot.slug}`, picture, async () => sharp(await readAvatarImage(bot, bot.avatarImage)).resize(ICON_SIZE, ICON_SIZE).png().toBuffer());
      return { png, version: iconVersion(bot), fallback: false };
    } catch {  }
  }
  const drawn = await cached(`avatar-drawn:${bot.slug}`, look(bot), async () => sharp(Buffer.from(renderBotAvatar(bot))).resize(ICON_SIZE, ICON_SIZE).png().toBuffer());
  return { png: drawn, version: iconVersion({ ...bot, avatarImage: null }), fallback: Boolean(picture) };
}

export async function botAvatarPng(bot: IconBot): Promise<Buffer> {
  return (await botFace(bot)).png;
}

async function silhouette(look: AvatarBot): Promise<Buffer> {
  const { data, info } = await sharp(Buffer.from(renderBotAvatar(look)))
    .resize(BADGE_SIZE, BADGE_SIZE)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const white = Buffer.from(data);
  for (let index = 0; index < white.length; index += 4) {
    white[index] = 255;
    white[index + 1] = 255;
    white[index + 2] = 255;
  }
  return sharp(white, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
}

export async function botBadgePng(bot: IconBot): Promise<Buffer> {
  if (avatarImageFile(bot.avatarImage)) throw Object.assign(new Error("not found"), { status: 404 });
  return cached(`badge:${bot.slug}`, look(bot), () => silhouette(bot));
}

export function appBadgePng(): Promise<Buffer> {
  return cached("app-badge", look(APP_LOOK), () => silhouette(APP_LOOK));
}

export async function botIconData(bot: IconBot): Promise<{ iconData: string; badgeData: string }> {
  const face = await botFace(bot);
  const photo = Boolean(avatarImageFile(bot.avatarImage));
  const [icon, badge] = await Promise.all([
    cached(`embed-icon:${bot.slug}`, face.version, () => smallIcon(face.png)),
    cached(`embed-badge:${bot.slug}`, iconVersion(bot), async () => sharp(await (photo ? appBadgePng() : botBadgePng(bot))).resize(EMBED_BADGE, EMBED_BADGE).png({ palette: true, colours: 4, compressionLevel: 9 }).toBuffer()),
  ]);
  return { iconData: `data:image/webp;base64,${icon.toString("base64")}`, badgeData: `data:image/png;base64,${badge.toString("base64")}` };
}

export async function botIdentity(bot: IconBot): Promise<{ icon: string; badge: string; iconData?: string; badgeData?: string }> {
  const urls = { icon: botAvatarUrl(bot), badge: botBadgeUrl(bot) };
  return { ...urls, ...await botIconData(bot).catch(() => ({})) };
}

export async function roomIdentity(speaker: IconBot | null | undefined): Promise<{ icon: string; badge: string; iconData?: string; badgeData?: string }> {
  return speaker ? botIdentity(speaker) : { icon: "/icon-192.png", badge: APP_BADGE_URL };
}
