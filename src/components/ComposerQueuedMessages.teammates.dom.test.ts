// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QueuedComposerMessages } from "./ComposerQueuedMessages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const items = [{ queueId: "q1", text: "please switch direction" }];

describe("QueuedComposerMessages teammate interrupt guard", () => {
  it("requires a two-step confirmation before cancelling active teammates when live steer is unavailable", () => {
    const onSteer = vi.fn();
    act(() => {
      root.render(
        createElement(QueuedComposerMessages, {
          items,
          onSteer,
          steerInterrupts: true,
          waitingForTeammates: true,
          onCancel: () => undefined,
        }),
      );
    });

    const stopBtn = container.querySelector('button[aria-label="Stop all and send"]') as HTMLButtonElement | null;
    expect(stopBtn).not.toBeNull();

    // First click arms confirmation banner without calling onSteer.
    act(() => stopBtn!.click());
    expect(onSteer).not.toHaveBeenCalled();
    const banner = container.querySelector("[data-teammate-interrupt-confirm]");
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain("Teammates are still working.");

    // Cancel disarms without calling onSteer.
    const cancelBtn = Array.from(banner!.querySelectorAll("button")).find((btn) => btn.textContent === "Cancel");
    expect(cancelBtn).toBeDefined();
    act(() => cancelBtn!.click());
    expect(container.querySelector("[data-teammate-interrupt-confirm]")).toBeNull();
    expect(onSteer).not.toHaveBeenCalled();

    // Re-arm and confirm calls onSteer once and closes banner.
    act(() => stopBtn!.click());
    const confirmBtn = container.querySelector("[data-teammate-interrupt-confirm-action]") as HTMLButtonElement | null;
    expect(confirmBtn).not.toBeNull();
    act(() => confirmBtn!.click());
    expect(onSteer).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-teammate-interrupt-confirm]")).toBeNull();
  });

  it("keeps single-click smoothness when not waiting on teammates or when live steer is supported", () => {
    const onSteerNormal = vi.fn();
    act(() => {
      root.render(
        createElement(QueuedComposerMessages, {
          items,
          onSteer: onSteerNormal,
          steerInterrupts: true,
          waitingForTeammates: false,
          onCancel: () => undefined,
        }),
      );
    });
    const normalBtn = container.querySelector('button[aria-label="Stop and send"]') as HTMLButtonElement | null;
    expect(normalBtn).not.toBeNull();
    act(() => normalBtn!.click());
    expect(onSteerNormal).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-teammate-interrupt-confirm]")).toBeNull();

    const onSteerLive = vi.fn();
    act(() => {
      root.render(
        createElement(QueuedComposerMessages, {
          items,
          onSteer: onSteerLive,
          steerInterrupts: false,
          waitingForTeammates: true,
          onCancel: () => undefined,
        }),
      );
    });
    const liveBtn = container.querySelector('button[aria-label="Steer queued message now"]') as HTMLButtonElement | null;
    expect(liveBtn).not.toBeNull();
    act(() => liveBtn!.click());
    expect(onSteerLive).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-teammate-interrupt-confirm]")).toBeNull();
  });
});
