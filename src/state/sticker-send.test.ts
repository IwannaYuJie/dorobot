import { describe, expect, it, vi } from "vitest";
import { dispatchSticker, finishStickerUpload } from "./sticker-send";
import { markStickerUsedLocally, showStickerToast } from "./stickers";
import type { StickerRecord } from "../../shared/stickers";

vi.mock("./stickers", () => ({ markStickerUsedLocally: vi.fn(), showStickerToast: vi.fn() }));
vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }));

describe("sticker delivery", () => {
  it.each([{ type: "send", botId: "b" }, { type: "sendGroup", groupId: "g" }] as const)(
    "counts only confirmed %s messages", (target) => {
      vi.clearAllMocks();
      const dispatch = vi.fn();
      dispatchSticker(dispatch, target, "thread", "s1", { sendId: "one" });
      expect(markStickerUsedLocally).not.toHaveBeenCalled();
      dispatch.mock.calls[0]![0].onSuccess("queued");
      expect(showStickerToast).toHaveBeenLastCalledWith("task.queued");
      expect(markStickerUsedLocally).not.toHaveBeenCalled();
      dispatchSticker(dispatch, target, "thread", "s1", { sendId: "two" });
      dispatch.mock.calls[1]![0].onSuccess("sent");
      expect(markStickerUsedLocally).toHaveBeenCalledExactlyOnceWith("s1");
    },
  );

  it("reports duplicates and partial imports without sending a different file", () => {
    const send = vi.fn();
    finishStickerUpload({ imported: [], duplicates: 1, errors: [] }, send);
    expect(showStickerToast).toHaveBeenLastCalledWith("stickers.savedFromChat");
    finishStickerUpload({ imported: [{ id: "s1" } as StickerRecord], duplicates: 0, errors: ["bad file"] }, send);
    expect(showStickerToast).toHaveBeenLastCalledWith(expect.stringContaining("bad file"));
    expect(send).not.toHaveBeenCalled();
  });
});
