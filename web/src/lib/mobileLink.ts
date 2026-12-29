import type { AccessState } from "./api";

export type MobileLink = { kind: "tailscale" | "cloudflare"; url: string } | { kind: "none" };

export function mobileLink(state: AccessState): MobileLink {
  const ts = state.tailscale, tunnel = state.tunnel;
  if (ts.enabled && ts.url && ts.serving !== false) return { kind: "tailscale", url: ts.url };
  if (tunnel.enabled && tunnel.url) return { kind: "cloudflare", url: tunnel.url };
  return { kind: "none" };
}
