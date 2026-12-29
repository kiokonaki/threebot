export const MOBILE_CHAT_QUERY = "(max-width: 760px), (pointer: coarse)";

type ComposerTarget = Pick<HTMLTextAreaElement, "readOnly" | "focus" | "blur">;

export function composerFocusBehavior(requiresTap: boolean) {
  let state: "idle" | "tapped" | "editing" = "idle";
  return {
    onEntry(target: ComposerTarget | null) {
      state = "idle";
      if (!target) return;
      target.readOnly = requiresTap;
      if (requiresTap) target.blur();
      else target.focus();
    },
    onPointerDown(target: ComposerTarget) {
      if (!requiresTap) return;
      if (state !== "editing") state = "tapped";
      target.readOnly = false;
    },
    onClick(target: ComposerTarget) {
      if (!requiresTap || state === "editing") return;
      state = "tapped";
      target.readOnly = false;
      target.focus();
    },
    onFocus(target: ComposerTarget) {
      if (requiresTap && state === "idle") {
        state = "idle";
        target.readOnly = true;
        target.blur();
        return;
      }
      state = "editing";
    },
    onBlur(target: ComposerTarget) {
      state = "idle";
      target.readOnly = requiresTap;
    },
    onPointerCancel(target: ComposerTarget) {
      if (state !== "tapped") return;
      state = "idle";
      if (requiresTap) target.readOnly = true;
    },
  };
}

export function takeAttachmentFiles(input: Pick<HTMLInputElement, "files" | "value">): File[] {
  const files = Array.from(input.files ?? []);
  input.value = "";
  return files;
}

export function splitBubbles(text: string): string[] {
  if (text.length > 900 || /```|~~~|\$\$|\\\[|\n\|/.test(text)) return [text];
  const parts = text.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    if (out.length && (/^([-*]|\d+\.)\s/.test(p) || /:$/.test(out[out.length - 1]))) out[out.length - 1] += "\n\n" + p;
    else out.push(p);
  }
  return out.length > 4 ? [text] : out;
}

export function isClearCommand(text: string) {
  return /^\/clear\s*$/i.test(text.trim());
}

const LIST_ITEM = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?/;

export function listNewline(value: string, start: number, end = start): { from: number; to: number; insert: string } | null {
  if (start !== end) return null;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const newline = value.indexOf("\n", start);
  const lineEnd = newline === -1 ? value.length : newline;
  const line = value.slice(lineStart, lineEnd);
  const match = LIST_ITEM.exec(line);
  if (!match || start < lineStart + match[0].length) return null;
  if (!line.slice(match[0].length).trim()) return { from: lineStart, to: lineEnd, insert: "" };
  const [, indent, bullet, number, delimiter] = match;
  const task = /\[[ xX]\]/.test(match[0]) ? "[ ] " : "";
  const marker = bullet ?? `${Number(number) + 1}${delimiter}`;
  return { from: start, to: end, insert: `\n${indent}${marker} ${task}` };
}

export function replaceText(el: HTMLTextAreaElement, edit: { from: number; to: number; insert: string }, setText: (value: string) => void) {
  el.setSelectionRange(edit.from, edit.to);
  const done = edit.insert ? document.execCommand?.("insertText", false, edit.insert) : document.execCommand?.("delete");
  if (done) return;
  el.setRangeText(edit.insert, edit.from, edit.to, "end");
  setText(el.value);
}
