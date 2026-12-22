import { useEffect, useRef, type RefObject } from "react";

// Doro: side drawers (task board, bookmarks) close on Escape, the topmost first, and step aside for any modal
// dialog or popover opened on top of them. On a narrow screen they float over the chat with a scrim that closes
// them on tap (see `.doro-side-drawer` in doro.css).

type Entry = { close: () => void; root: RefObject<HTMLElement | null> };
const stack: Entry[] = [];

/** A modal dialog outside this drawer owns Escape while it is open. */
export function modalOutside(root: HTMLElement | null, doc: Document = document): boolean {
  for (const dialog of Array.from(doc.querySelectorAll('[aria-modal="true"]'))) {
    if (!root || !root.contains(dialog)) return true;
  }
  return false;
}

export function drawerClosesOnKey(
  event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing">,
  root: HTMLElement | null,
  doc: Document = document,
): boolean {
  return event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !modalOutside(root, doc);
}

export function useDrawerDismiss(rootRef: RefObject<HTMLElement | null>, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const entry: Entry = { close: () => closeRef.current(), root: rootRef };
    stack.push(entry);
    const onKey = (event: KeyboardEvent) => {
      if (stack[stack.length - 1] !== entry) return;
      if (!drawerClosesOnKey(event, rootRef.current)) return;
      event.preventDefault();
      entry.close();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const at = stack.indexOf(entry);
      if (at >= 0) stack.splice(at, 1);
    };
  }, [rootRef]);
}
