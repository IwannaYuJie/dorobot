import { useEffect, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";

const requests = new Set<(threadId: string) => void>();
const watchers = new Set<() => void>();
let openThreadId: string | null = null;

export function requestThreadBookmarks(threadId: string): void {
  for (const fn of Array.from(requests)) fn(threadId);
}

function publish(next: string | null) {
  if (next === openThreadId) return;
  openThreadId = next;
  for (const fn of Array.from(watchers)) fn();
}

export function useThreadBookmarksDrawerRequests(
  threadId: string,
  open: boolean,
  setOpen: Dispatch<SetStateAction<boolean>>,
): void {
  useEffect(() => {
    const handler = (target: string) => {
      if (target === threadId) setOpen((cur) => !cur);
    };
    requests.add(handler);
    return () => {
      requests.delete(handler);
    };
  }, [threadId, setOpen]);

  useEffect(() => {
    if (!open) return;
    publish(threadId);
    return () => {
      if (openThreadId === threadId) publish(null);
    };
  }, [threadId, open]);
}

function subscribe(fn: () => void) {
  watchers.add(fn);
  return () => {
    watchers.delete(fn);
  };
}

export function useThreadBookmarksDrawerOpen(threadId: string): boolean {
  return useSyncExternalStore(subscribe, () => openThreadId === threadId, () => false);
}
