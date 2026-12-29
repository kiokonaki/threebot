import { useEffect, useMemo, useRef, useState } from "react";
import { toast, uploadAttachment, type Attachment } from "../store";
import { uuid } from "./t3";

export type PendingAttachment = { state: "uploading" | "ready"; attachment: Attachment };
export type ComposerAttachments = ReturnType<typeof usePendingAttachments>;

function release(attachment: Attachment) {
  if (attachment.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(attachment.previewUrl);
}

export function usePendingAttachments(initial: Attachment[] = []) {
  const [items, setItems] = useState<PendingAttachment[]>(() => initial.map((attachment) => ({ state: "ready" as const, attachment })));
  const current = useRef(items);
  const mounted = useRef(false);
  current.current = items;
  const update = (next: PendingAttachment[]) => { current.current = next; setItems(next); };

  const remove = (id: string) => {
    const item = current.current.find((candidate) => candidate.attachment.id === id);
    if (!item) return;
    update(current.current.filter((candidate) => candidate.attachment.id !== id));
    release(item.attachment);
  };

  const clear = () => {
    for (const item of current.current) release(item.attachment);
    update([]);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const item of current.current) release(item.attachment);
    };
  }, []);

  const isPending = (id: string) => mounted.current && current.current.some((item) => item.attachment.id === id);

  const addFiles = async (files: FileList | File[]) => {
    const selected = Array.from(files).map((file) => ({ file, attachment: {
      type: file.type.startsWith("image/") ? "image" as const : "file" as const,
      id: uuid(), name: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size,
      previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    } satisfies Attachment }));
    update([...current.current, ...selected.map(({ attachment }): PendingAttachment => ({ state: "uploading", attachment }))]);
    for (const { file, attachment } of selected) {
      if (!isPending(attachment.id)) continue;
      try {
        const uploaded = await uploadAttachment(file);
        if (!isPending(attachment.id)) { release(uploaded); continue; }
        update(current.current.map((item) => item.attachment.id === attachment.id ? { state: "ready", attachment: uploaded } : item));
        release(attachment);
      } catch {
        if (!isPending(attachment.id)) continue;
        remove(attachment.id);
        toast(`Couldn't attach ${file.name}`);
      }
    }
  };

  const ready = useMemo(() => items.flatMap((item) => (item.state === "ready" ? [item.attachment] : [])), [items]);
  return { items, ready, busy: items.some((item) => item.state === "uploading"), addFiles, remove, clear };
}
