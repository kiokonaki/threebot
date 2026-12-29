import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { parseHTML } from "linkedom";
import config from "./avatar-config.json" with { type: "json" };
import { avatarInk, colorHex, NAMED_COLORS } from "./avatar-color.mts";
import { cutoutEyes } from "./avatar-eyes.mts";
import { decorateT3Avatar } from "./avatar-t3.mts";
import { avatarImageFile } from "./avatar-images.mts";
import { Character } from "./character.mts";
import { objectDefinition, renderObjectIcon } from "./object-avatars.mts";

const { document } = parseHTML("<!doctype html><html><body></body></html>");

export interface AvatarBot { shape: string; color: string; avatarDefinition?: unknown }

const iconInk = (fill: string) => {
  const { light, dark } = avatarInk(fill);
  return { edge: light.edge ?? dark.edge, eye: light.eye ?? dark.eye };
};

function outlined(svg: string, edge: string) {
  const open = svg.indexOf(">") + 1, close = svg.lastIndexOf("</svg>");
  const filter = `<filter id="threebot-edge" x="-10%" y="-10%" width="120%" height="120%">`
    + `<feMorphology in="SourceAlpha" operator="dilate" radius="1.4" result="grown"/><feFlood flood-color="${edge}"/><feComposite operator="in" in2="grown"/>`
    + `<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;
  return `${svg.slice(0, open)}<defs>${filter}</defs><g filter="url(#threebot-edge)">${svg.slice(open, close)}</g></svg>`;
}

const icons = new Map<string, string>();
export function renderBotAvatar(bot: AvatarBot): string {
  const object = objectDefinition(bot);
  if (object) {
    const fill = colorHex(bot.color);
    const key = `object:${object.body.path}:${JSON.stringify(object.eyes)}:${fill}`;
    const edge = iconInk(fill).edge;
    if (!icons.has(key)) icons.set(key, edge ? outlined(renderObjectIcon(object, fill), edge) : renderObjectIcon(object, fill));
    return icons.get(key)!;
  }
  const special = config.specialShapes.find(avatar => avatar.id === bot.shape);
  const shape = special ? special.id : config.shapes.includes(bot.shape) || config.pickerShapes.includes(bot.shape) ? bot.shape : Object.hasOwn(config.shapeAliases, bot.shape) ? (config.shapeAliases as Record<string, string>)[bot.shape] : "blob";
  const fill = special ? NAMED_COLORS[special.color] : colorHex(bot.color);
  const key = special ? shape : `${shape}:${fill}`;
  if (icons.has(key)) return icons.get(key)!;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const character = new Character(svg, { shape: special ? "ball" : shape, state: "idle", inkFlat: fill, eyeColor: "#ffffff", sizePx: 64, paused: "hold-pose", random: () => 0.5 });
  const ink = special ? null : iconInk(fill);
  if (special) decorateT3Avatar(svg, character.parts()).holdFrame();
  else if (!ink?.eye) cutoutEyes(svg, character.parts());
  character.destroy();
  if (ink) {
    const { body, eyes } = character.parts();
    body.setAttribute("fill", fill);
    if (ink.eye) for (const eye of eyes) eye.setAttribute("fill", ink.eye);
    if (ink.edge) { body.setAttribute("stroke", ink.edge); body.setAttribute("stroke-width", "1.5"); }
  }
  const content = svg.outerHTML;
  icons.set(key, content);
  return content;
}

export async function ensureBotFavicon(bot: AvatarBot & { workspaceRoot: string; avatarImage?: unknown }) {
  const picture = avatarImageFile(bot.avatarImage);
  if (picture) return picture;
  const svg = renderBotAvatar(bot);
  const revision = createHash("sha256").update(svg).digest("hex").slice(0, 12);
  const relativePath = `.bot/avatar-${revision}.svg`;
  const file = path.join(bot.workspaceRoot, relativePath);
  if (await readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  }) !== svg) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, svg);
  }
  return relativePath;
}

interface ProjectClient { call(method: string, input: Record<string, unknown>): Promise<unknown> }
interface BotProject { id: string; title?: string; faviconPath?: string | null; projectIcon?: unknown }

export async function syncBotProject(client: ProjectClient, bot: AvatarBot & { workspaceRoot: string; avatarImage?: unknown; name: string }, project: BotProject) {
  const faviconPath = await ensureBotFavicon(bot);
  if (project.title === bot.name && project.faviconPath === faviconPath && project.projectIcon == null) return;
  await client.call("projects.mutate", {
    type: "project.update", commandId: randomUUID(), projectId: project.id,
    title: bot.name, faviconPath, projectIcon: null,
  });
}
