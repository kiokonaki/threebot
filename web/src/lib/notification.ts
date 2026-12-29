export type NotificationPayload = {
  title?: unknown;
  body?: unknown;
  tag?: unknown;
  url?: unknown;
  icon?: unknown;
  badge?: unknown;
  timestamp?: unknown;
};

export type NotificationViewOptions = NotificationOptions & { timestamp?: number };

export type NotificationContent = { title: string; options: NotificationViewOptions };

export function notificationContent(payload: NotificationPayload): NotificationContent {
  const tag = typeof payload.tag === "string" && payload.tag ? payload.tag : "threebot";
  const options: NotificationViewOptions = {
    body: typeof payload.body === "string" ? payload.body : "Finished",
    tag,
    icon: typeof payload.icon === "string" && payload.icon ? payload.icon : "/icon-192.png",
    data: { url: typeof payload.url === "string" ? payload.url : "./" },
  };
  if (typeof payload.badge === "string" && payload.badge) options.badge = payload.badge;
  if (typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)) options.timestamp = payload.timestamp;
  return { title: typeof payload.title === "string" && payload.title ? payload.title : "Threebot", options };
}

export function waitingTag(slug: string, threadId: string): string {
  return `waiting:${slug}:${threadId}`;
}

export function waitingThread(tag: string): string | null {
  const match = /^waiting:[^:]+:(.+)$/su.exec(tag);
  return match ? match[1] : null;
}

export function notificationTarget(slug: string, kind: "finished" | "waiting", threadId: string): { tag: string; url: string } {
  const bot = encodeURIComponent(slug);
  return kind === "waiting"
    ? { tag: waitingTag(slug, threadId), url: `/?bot=${bot}&thread=${encodeURIComponent(threadId)}` }
    : { tag: slug, url: `/?bot=${bot}` };
}

export function botBadge(bot: { slug: string; avatarImage?: string | null }): string {
  return typeof bot.avatarImage === "string" && bot.avatarImage ? "/api/push/badge.png" : `/api/bots/${encodeURIComponent(bot.slug)}/badge.png`;
}
