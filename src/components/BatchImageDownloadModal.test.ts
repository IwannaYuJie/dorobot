// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync } from "fflate";
import { BatchImageDownloadModal } from "./BatchImageDownloadModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeItems(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    src: `/api/attachments/img-${idx + 1}.png`,
    name: `img-${idx + 1}.png`,
  }));
}

describe("BatchImageDownloadModal", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("supports select all, invert, clear, and closes on Escape when idle", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(BatchImageDownloadModal, { open: true, images: makeItems(3), onClose }));
    });

    const modal = document.body.querySelector<HTMLElement>('[data-testid="batch-image-download-modal"]')!;
    expect(modal.textContent).toContain("3 / 3");

    const buttons = Array.from(modal.querySelectorAll("button"));
    const findBtn = (label: string) => buttons.find((b) => b.textContent?.includes(label))!;

    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!.click();
    });
    expect(modal.textContent).toContain("2 / 3");

    await act(async () => {
      findBtn("Invert").click();
    });
    expect(modal.textContent).toContain("1 / 3");

    await act(async () => {
      findBtn("Clear").click();
    });
    expect(modal.textContent).toContain("0 / 3");

    await act(async () => {
      findBtn("Select all").click();
    });
    expect(modal.textContent).toContain("3 / 3");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows batch chips when more than 40 images exist and selects a batch range", async () => {
    await act(async () => {
      root.render(createElement(BatchImageDownloadModal, { open: true, images: makeItems(45), onClose: vi.fn() }));
    });

    const warning = document.body.querySelector<HTMLElement>('[data-testid="batch-image-limit-warning"]')!;
    expect(warning).not.toBeNull();
    const chip2 = Array.from(warning.querySelectorAll("button")).find((b) => b.textContent?.includes("Batch 2"))!;
    expect(chip2).toBeDefined();

    await act(async () => {
      chip2.click();
    });
    const modal = document.body.querySelector<HTMLElement>('[data-testid="batch-image-download-modal"]')!;
    expect(modal.textContent).toContain("5 / 45");
  });

  it("packs downloaded images into ZIP and displays skipped partial failures", async () => {
    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      if (blob instanceof Blob) capturedBlobs.push(blob);
      return "blob:mock-zip";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const fetchMock = vi.fn(async (url: unknown) => {
      const s = String(url);
      if (s.includes("img-2")) {
        return new Response("missing", { status: 404, statusText: "Not Found" });
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        createElement(BatchImageDownloadModal, {
          open: true,
          images: makeItems(2),
          zipBaseName: "room-photos",
          onClose: vi.fn(),
        }),
      );
    });

    const submit = document.body.querySelector<HTMLButtonElement>('[data-testid="batch-image-download-submit"]')!;
    await act(async () => {
      submit.click();
    });

    const modal = document.body.querySelector<HTMLElement>('[data-testid="batch-image-download-modal"]')!;
    expect(modal.textContent).toContain("1 images");
    expect(modal.textContent).toContain("1 image(s) failed");
    expect(modal.textContent).toContain("img-2.png");
    expect(capturedBlobs).toHaveLength(1);
    const archive = unzipSync(new Uint8Array(await capturedBlobs[0]!.arrayBuffer()));
    expect(Object.keys(archive)).toEqual(["img-1.png"]);
  });

  it("cancels an active download on Escape without closing the modal", async () => {
    const onClose = vi.fn();
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      ),
    );

    await act(async () => {
      root.render(createElement(BatchImageDownloadModal, { open: true, images: makeItems(2), onClose }));
    });

    const submit = document.body.querySelector<HTMLButtonElement>('[data-testid="batch-image-download-submit"]')!;
    await act(async () => {
      submit.click();
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(aborted).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });
});
