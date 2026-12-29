import { createHmac, timingSafeEqual } from "node:crypto";

export function tokenForBot(secret: string, slug: string): string {
  return createHmac("sha256", secret).update(`threebot-bot:${slug}`).digest("hex");
}

export function bearerToken(header: unknown): string | null {
  const match = /^Bearer\s+(.+)$/iu.exec(String(header ?? "").trim());
  return match?.[1]?.trim() || null;
}

export function tokenMatches(value: string | null | undefined, expected: string | null | undefined): boolean {
  if (!value || !expected) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
