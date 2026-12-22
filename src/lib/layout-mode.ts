import { useSyncExternalStore } from "react";
import { QQ_THEME_ID, safeLook, subscribeTheme, wornTheme } from "./theme/runtime";

import { preference, readLayoutPreference, saveLayoutPreference, type LayoutPreference } from "./layout-preference";

export type { LayoutPreference };
export { QQ_THEME_ID };
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function applyLayout() {
  const root = document.documentElement;
  if (preference === "follow" && wornTheme()?.id === QQ_THEME_ID && !safeLook()) {
    root.dataset.layout = "qq2008";
  } else {
    delete root.dataset.layout;
  }
  for (const listener of listeners) listener();
}

export function startLayoutMode() {
  readLayoutPreference();
  applyLayout();
  return subscribeTheme(applyLayout);
}

export function setLayoutPreference(value: LayoutPreference) {
  saveLayoutPreference(value);
  applyLayout();
}

export function useLayoutPreference() {
  return useSyncExternalStore(subscribe, () => preference, () => "follow" as const);
}

export function useQQLayout() {
  return useSyncExternalStore(subscribe, () => globalThis.document?.documentElement?.dataset?.layout === "qq2008", () => false);
}
