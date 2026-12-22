// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drawerClosesOnKey, modalOutside, useDrawerDismiss } from "./use-drawer-dismiss";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Drawer({ id, onClose }: { id: string; onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);
  useDrawerDismiss(ref, onClose);
  return createElement("aside", { ref, "data-id": id });
}

function press(key = "Escape"): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe("useDrawerDismiss", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  it("closes on Escape and ignores other keys", () => {
    const onClose = vi.fn();
    act(() => root.render(createElement(Drawer, { id: "a", onClose })));
    press("Enter");
    expect(onClose).not.toHaveBeenCalled();
    const event = press();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("closes only the topmost of two open drawers per Escape", () => {
    const first = vi.fn();
    const second = vi.fn();
    act(() =>
      root.render(
        createElement("div", null, createElement(Drawer, { id: "a", onClose: first }), createElement(Drawer, { id: "b", onClose: second })),
      ),
    );
    press();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    act(() => root.render(createElement("div", null, createElement(Drawer, { id: "a", onClose: first }))));
    press();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("steps aside while a modal dialog outside the drawer is open", () => {
    const onClose = vi.fn();
    act(() => root.render(createElement(Drawer, { id: "a", onClose })));
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    press();
    expect(onClose).not.toHaveBeenCalled();
    dialog.remove();
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close when another handler already used Escape or during IME composition", () => {
    const aside = document.createElement("aside");
    expect(drawerClosesOnKey({ key: "Escape", defaultPrevented: true, isComposing: false }, aside)).toBe(false);
    expect(drawerClosesOnKey({ key: "Escape", defaultPrevented: false, isComposing: true }, aside)).toBe(false);
    expect(drawerClosesOnKey({ key: "Escape", defaultPrevented: false, isComposing: false }, aside)).toBe(true);
  });

  it("treats a modal inside the drawer as its own content", () => {
    const aside = document.createElement("aside");
    const inner = document.createElement("div");
    inner.setAttribute("aria-modal", "true");
    aside.appendChild(inner);
    document.body.appendChild(aside);
    expect(modalOutside(aside)).toBe(false);
  });
});
