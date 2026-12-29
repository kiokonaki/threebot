import { useLayoutEffect, useRef } from "react";
import type { AvatarDefinition } from "open-bot-avatar";
import { mountAvatar, type MountedAvatar } from "open-bot-avatar/dom";
import { botColor, fillInk, type AvatarState } from "../lib/character";
import { objectColors, objectMood } from "../lib/objectAvatars";
import { useApp } from "../store";

const LIVE_FROM = 56;
const EYE = "var(--bot-eye-bg, var(--bg-chat))";

export function ObjectAvatar({ definition, color, size, state, still = false }: { definition: AvatarDefinition; color?: string; size: number; state: AvatarState; still?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  const avatar = useRef<MountedAvatar | null>(null);
  const live = !still && size >= LIVE_FROM;
  const fill = botColor(color), ink = fillInk(fill), eye = ink?.eye ?? EYE;
  const colors = () => live ? { color: fill, eyeColor: eye } : objectColors(host.current!, fill, eye);
  const options = () => ({ definition, ...colors(), mood: objectMood(state), still: !live, followPointer: live, label: "" });
  const latest = useRef(options);
  latest.current = options;

  useLayoutEffect(() => {
    const mounted = mountAvatar(host.current!, latest.current());
    avatar.current = mounted;
    return () => {
      mounted.destroy();
      avatar.current = null;
    };
  }, []);
  const theme = useApp((s) => s.settings?.theme);
  const palette = useApp((s) => s.settings?.palette);
  useLayoutEffect(() => {
    avatar.current?.update(latest.current());
    const frame = requestAnimationFrame(() => avatar.current?.update(latest.current()));
    return () => cancelAnimationFrame(frame);
  }, [definition, color, state, live, theme, palette]);

  const outline = ink?.edge ? { filter: `drop-shadow(0 0 0.6px ${ink.edge}) drop-shadow(0 0 0.6px ${ink.edge})` } : undefined;
  return <span ref={host} className="block size-full" style={outline} />;
}
