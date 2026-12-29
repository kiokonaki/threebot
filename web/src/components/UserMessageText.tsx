import { memo, useMemo } from "react";
import { mentionSegments } from "../../../server/mention-rules.mts";
import { BotMention } from "./BotMention";
import type { Bot } from "../lib/types";
import { useApp } from "../store";

export const UserMessageText = memo(function UserMessageText({ text, muted = false }: { text: string; muted?: boolean }) {
  const bots = useApp((s) => s.bots);
  const namesKey = useMemo(
    () => Object.values(bots).map((bot) => bot.name).filter((name) => name.trim() !== "").join("\u0000"),
    [bots]
  );
  const segments = useMemo(() => mentionSegments(text, namesKey === "" ? [] : namesKey.split("\u0000")), [text, namesKey]);

  if (!segments.some((segment) => segment.bot !== undefined)) return <>{text}</>;

  const byName = new Map<string, Bot>(Object.values(bots).map((bot) => [bot.name.toLowerCase(), bot]));
  return (
    <>
      {segments.map((segment, index) => {
        const bot = segment.bot === undefined ? undefined : byName.get(segment.bot.toLowerCase());
        return bot ? <BotMention key={`${index}:${bot.slug}`} bot={bot} muted={muted} /> : <span key={index}>{segment.text}</span>;
      })}
    </>
  );
});
