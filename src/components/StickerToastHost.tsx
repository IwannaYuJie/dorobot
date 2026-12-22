import { useEffect, useId, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useStickerToast } from "@/state/stickers";

const hostIds: string[] = [];
const hostListeners = new Set<() => void>();

function registerHost(id: string): () => void {
  hostIds.push(id);
  for (const fn of hostListeners) fn();
  return () => {
    const idx = hostIds.indexOf(id);
    if (idx >= 0) hostIds.splice(idx, 1);
    for (const fn of hostListeners) fn();
  };
}

export function StickerToastHost() {
  const id = useId();
  const toast = useStickerToast();
  const primaryId = useSyncExternalStore(
    (cb) => {
      hostListeners.add(cb);
      return () => hostListeners.delete(cb);
    },
    () => hostIds[0] ?? null,
    () => null,
  );

  useEffect(() => registerHost(id), [id]);

  if (!toast || primaryId !== id || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      key={toast.id}
      role="status"
      aria-live="polite"
      data-testid="sticker-toast"
      className="doro-sticker-toast"
    >
      {toast.text}
    </div>,
    document.body,
  );
}
