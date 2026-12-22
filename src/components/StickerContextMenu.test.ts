// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StickerRecord } from "../../shared/stickers";
import { StickerContextMenu } from "./StickerContextMenu";
import { showStickerToast, recordStickerUsageApi } from "@/state/stickers";

vi.mock("@/state/stickers", () => ({
  useStickers: () => ({ byId: new Map() }),
  showStickerToast: vi.fn(),
  recordStickerUsageApi: vi.fn(),
}));

it("hands +1 to the sender without a premature toast or extra usage write", () => {
  const root = createRoot(document.createElement("div"));
  const sticker = { id: "s1" } as StickerRecord;
  const onSendSticker = vi.fn();
  try {
    flushSync(() => root.render(createElement(StickerContextMenu, {
      position: { x: 10, y: 10 }, sticker, onSendSticker, onClose: vi.fn(),
    })));
    document.querySelector<HTMLButtonElement>('[data-testid="sticker-ctx-plusone"]')!.click();
    expect(onSendSticker).toHaveBeenCalledExactlyOnceWith(sticker);
    expect(showStickerToast).not.toHaveBeenCalled();
    expect(recordStickerUsageApi).not.toHaveBeenCalled();
  } finally {
    flushSync(() => root.unmount());
  }
});
