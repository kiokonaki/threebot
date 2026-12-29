import { mentionQueryAt } from "../../../server/mention-rules.mts";

export type MentionBot = {
  slug: string;
  name: string;
  label: string;
  hidden?: boolean;
  shape?: string;
  color?: string;
  avatarImage?: string | null;
};

export type MentionQuery = {
  start: number;
  query: string;
};

export function mentionSuggestions(query: string, bots: MentionBot[]): MentionBot[] {
  const visible = bots.filter((b) => !b.hidden && b.name.trim().length > 0);
  const q = query.toLowerCase();

  if (q.trim() === "") {
    return [...visible].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 8);
  }

  const startsWithList: MentionBot[] = [];
  const includesList: MentionBot[] = [];

  for (const b of visible) {
    const nameLower = b.name.toLowerCase();
    if (nameLower.startsWith(q)) {
      startsWithList.push(b);
    } else if (nameLower.includes(q)) {
      includesList.push(b);
    }
  }

  startsWithList.sort((a, b) => a.name.localeCompare(b.name));
  includesList.sort((a, b) => a.name.localeCompare(b.name));

  return [...startsWithList, ...includesList].slice(0, 8);
}

export function activeMentionQuery(text: string, cursor: number, bots: MentionBot[]): MentionQuery | null {
  const visibleNames = bots.filter((b) => !b.hidden && b.name.trim().length > 0).map((b) => b.name);
  const q = mentionQueryAt(text, cursor);
  if (!q) return null;

  const textFromAt = text.slice(q.start, cursor).toLowerCase();
  for (const name of visibleNames) {
    const complete = `@${name.toLowerCase()} `;
    if (!textFromAt.startsWith(complete)) continue;
    const typed = textFromAt.slice(1);
    const canGrow = visibleNames.some((other) => {
      const candidate = other.toLowerCase();
      return candidate.length > typed.length && candidate.startsWith(typed);
    });
    if (!canGrow) return null;
  }

  return q;
}

export function mentionEdit(draft: string, cursor: number, bot: MentionBot): { from: number; to: number; insert: string } {
  const q = mentionQueryAt(draft, cursor);
  return { from: q ? q.start : cursor, to: draft[cursor] === " " ? cursor + 1 : cursor, insert: `@${bot.name} ` };
}
