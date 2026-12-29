const REPLY_BLOCK = /^<reply-context>\n?([\s\S]*?)\n?<\/reply-context>\s*/;
const MAX_QUOTE = 1000;

export function withReply(text: string, quote: string | null | undefined) {
  const cleaned = quote?.replace(/<\/?reply-context>/g, "").trim().slice(0, MAX_QUOTE);
  return cleaned ? `<reply-context>\n${cleaned}\n</reply-context>\n\n${text}` : text;
}

export function parseReply(text: string): { quote: string | null; text: string } {
  const match = REPLY_BLOCK.exec(text);
  return match ? { quote: match[1], text: text.slice(match[0].length) } : { quote: null, text };
}

export function replyLabel(quote: string) {
  return quote.replace(/\s+/g, " ").trim();
}
