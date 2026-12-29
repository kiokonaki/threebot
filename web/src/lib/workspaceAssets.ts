import { assetUrl } from "../store";
import { workspaceEnvironment } from "./workspaceTransport";
import type { LibraryResource } from "./workspaceLinks";
import { workspaceFileKind } from "./workspaceLinks";

const signAsset: (resource: Record<string, unknown>, environmentId?: string) => Promise<string> = assetUrl;
export function workspaceAssetUrl(resource: LibraryResource, scopeThreadId: string | null = null) {
  const owner = resource._tag === "workspace-file" ? resource.threadId : scopeThreadId;
  if (resource._tag === "workspace-file") {
    const kind = workspaceFileKind(resource.path);
    if (["text", "file", "sheet", "doc", "audio", "video"].includes(kind)) {
      return signAsset({ ...resource, _tag: "media-file", ...(["text", "file", "sheet", "doc"].includes(kind) ? { disposition: "attachment" } : {}) }, workspaceEnvironment(owner));
    }
  }
  return signAsset(resource, workspaceEnvironment(owner));
}
