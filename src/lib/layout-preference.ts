export type LayoutPreference = "follow" | "modern";
const key = "doro-layout";
export let preference: LayoutPreference = "follow";

export function readLayoutPreference() {
  try { preference = localStorage.getItem(key) === "modern" ? "modern" : "follow"; } catch {}
}

export function saveLayoutPreference(value: LayoutPreference) {
  preference = value;
  try { localStorage.setItem(key, value); } catch {}
}
