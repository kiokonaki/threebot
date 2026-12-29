export const BOT_INSTRUCTIONS_MAX = 12_000;

export type NewBotDetails = { does?: string; doesNot?: string; style?: string };

export function composeBotInstructions(details: NewBotDetails): string {
  const sections: [string, string][] = [
    ["What this Bot does", details.does?.trim() ?? ""],
    ["What this Bot doesn't do", details.doesNot?.trim() ?? ""],
    ["How this Bot talks", details.style?.trim() ?? ""],
  ];
  const written = sections.filter(([, body]) => body !== "");
  return written.length === 0 ? "" : `${written.map(([title, body]) => `## ${title}\n${body}`).join("\n\n")}\n`;
}
