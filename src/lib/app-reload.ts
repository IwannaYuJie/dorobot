import type { Action, AppState } from "@/state/store";
import { openThread, visibleNotificationThread } from "@/state/thread-navigation";

type ReloadTarget = Pick<AppState, "activeView" | "selectedId" | "webPanelId"> & { threadId: string | null };
const reloadParam = "_doroReload";

async function refreshWorker() {
  const registration = await navigator.serviceWorker?.getRegistration();
  await registration?.update();
}

async function clearStaticCaches() {
  const storage = window.caches;
  if (!storage) return;
  const names = await storage.keys();
  await Promise.allSettled(names.filter(name => /^dorobot-(assets|shell)-v\d+$/.test(name)).map(name => storage.delete(name)));
}

export async function reloadApp(current: () => AppState) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([refreshWorker(), clearStaticCaches()]),
    new Promise<void>(resolve => { timeout = setTimeout(resolve, 1200); }),
  ]);
  clearTimeout(timeout);

  const state = current();
  const { activeView, selectedId, webPanelId } = state;
  const target: ReloadTarget = { activeView, selectedId, webPanelId, threadId: visibleNotificationThread(state) };
  try {
    const url = new URL(location.href);
    url.searchParams.set(reloadParam, String(Date.now()));
    history.replaceState({ ...history.state, doroReload: target }, "", url);
  } catch {}
  location.reload();
}

export function restoreAppReload(state: AppState, dispatch: (action: Action) => void, showThreads: boolean): boolean {
  if (typeof location === "undefined" || !new URLSearchParams(location.search).has(reloadParam)) return false;
  const url = new URL(location.href);
  url.searchParams.delete(reloadParam);
  const { doroReload: target, ...rest } = history.state ?? {};
  history.replaceState(rest, "", url);
  if (!target) return false;
  const { activeView, selectedId, threadId, webPanelId }: ReloadTarget = target;
  switch (activeView) {
    case "chat":
      if (!threadId) return false;
      if (state.selectedId === selectedId && visibleNotificationThread(state) === threadId) return true;
      return openThread(dispatch, { botId: selectedId, threadId }, state, showThreads);
    case "bookmarks": dispatch({ type: "showBookmarks" }); break;
    case "task-board": dispatch({ type: "showTaskBoard" }); break;
    case "files": dispatch({ type: "showFiles" }); break;
    case "routines": dispatch({ type: "showRoutines" }); break;
    case "team-map": dispatch({ type: "showTeamMap" }); break;
    case "web-panel": if (webPanelId) dispatch({ type: "showWebPanel", id: webPanelId }); break;
  }
  return true;
}
