import { AppWindow, Bookmark, FolderOpen, Globe, ListTodo, Puzzle, UsersRound, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";

import { useAppTriggers } from "@/lib/app-triggers";
import { automationsFrom, hasUnseenProblemRun } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { useCloudFilesReady } from "@/lib/cloud-files";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useWebPanels } from "@/lib/web-panel-preferences";
import { useSidebarToolsLayout, type SidebarDensity } from "@/lib/sidebar-preferences";
import { createNavigationSidebarBridge, type NavigationSidebarBridge } from "@/shell/navigation";
import { UiSlot } from "@/shell/slots";
import { useStore } from "@/state/store";
import { useTaskBoardBadgeCount } from "@/state/task-board";
import type { UiExtensionContext } from "../../shared/plugin-api/ui";

import { SidebarSectionHeader } from "./SidebarSectionHeader";


function NavRow({
  id,
  label,
  icon,
  active = false,
  attention = false,
  badgeCount = 0,
  iconsOnly,
  rail = false,
  tourId,
  onClick,
}: {
  id: string;
  label: string;
  icon: (active: boolean) => ReactNode;
  active?: boolean;
  attention?: boolean;
  badgeCount?: number;
  iconsOnly: boolean;
  rail?: boolean;
  tourId?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-tour={tourId}
      data-sidebar-nav={id}
      onClick={onClick}
      aria-label={iconsOnly ? label : undefined}
      title={iconsOnly ? label : undefined}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex items-center rounded-xl transition-colors",
        rail ? "size-9 shrink-0 justify-center" : iconsOnly ? "mx-auto size-[46px] shrink-0 justify-center" : "w-full min-h-9 gap-3 px-3 py-1.5 text-left",
        active ? "bg-raised text-ink" : "text-ink hover:bg-raised/50",
      )}
    >
      {icon(active)}
      {!iconsOnly && <span className="flex-1 truncate text-[14px] font-medium leading-5">{label}</span>}
      {!iconsOnly && badgeCount > 0 && (
        <span
          data-testid="task-board-badge"
          className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-accent"
        >
          {badgeCount > 99 ? "99+" : badgeCount}
        </span>
      )}
      {iconsOnly && badgeCount > 0 && !attention && (
        <span
          data-testid="task-board-badge"
          className={cn(
            "flex min-w-[16px] items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-4 text-accent-ink",
            rail ? "absolute -right-0.5 -top-0.5" : "absolute right-1.5 top-1.5",
          )}
        >
          {badgeCount > 99 ? "99+" : badgeCount}
        </span>
      )}
      {attention && (
        <span
          data-testid="routines-attention"
          className={cn("size-2 shrink-0 rounded-full bg-danger", iconsOnly && (rail ? "absolute right-1 top-1" : "absolute right-2 top-2"))}
        />
      )}
    </button>
  );
}

export function SidebarTaskBoardButton({ rail = false }: { rail?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const count = useTaskBoardBadgeCount();
  const label = t("sidebar.nav.taskBoard");
  const active = state.activeView === "task-board";
  return (
    <button
      type="button"
      data-task-board-nav="task-board"
      onClick={() => dispatch({ type: "showTaskBoard" })}
      aria-label={count > 0 ? `${label} (${count})` : label}
      title={count > 0 ? `${label} (${count})` : label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-xl transition-colors",
        rail ? "size-9" : "size-9",
        active ? "bg-raised text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
      )}
    >
      <ListTodo size={18} />
      {count > 0 && (
        <span
          data-testid="task-board-badge"
          className="absolute -right-0.5 -top-0.5 flex min-w-[16px] items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-4 text-accent-ink"
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
}

export function SidebarBookmarksButton({ rail = false }: { rail?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const advanced = useAdvancedMode();
  const label = t("sidebar.nav.bookmarks");
  const active = state.activeView === "bookmarks";
  const openBookmarks = useCallback(() => dispatch({ type: "showBookmarks" }), [dispatch]);
  const slotContext = useMemo<UiExtensionContext>(() => {
    const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
    const desktop = typeof window !== "undefined" && Boolean(window.ogb);
    return {
      mode: advanced ? "advanced" : "simple",
      surface: remoteClient ? "paired" : desktop ? "desktop" : "web",
    };
  }, [advanced]);
  const projected = useMemo(() => ({ active, label, rail }), [active, label, rail]);
  const bridgeRef = useRef<NavigationSidebarBridge | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = createNavigationSidebarBridge(projected, openBookmarks);
  }
  useEffect(() => {
    bridgeRef.current?.update(projected, openBookmarks);
  }, [projected, openBookmarks]);

  const fallback = (
    <button
      type="button"
      data-bookmarks-nav="bookmarks"
      onClick={openBookmarks}
      aria-label={label}
      title={label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex shrink-0 items-center justify-center rounded-xl transition-colors",
        rail ? "size-9" : "size-9",
        active ? "bg-raised text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
      )}
    >
      <Bookmark size={18} />
    </button>
  );

  return (
    <UiSlot
      slot="sidebar"
      extensionId="navigation"
      context={slotContext}
      api={bridgeRef.current.api}
      fallback={fallback}
      className="flex shrink-0 items-center"
    />
  );
}

export function SidebarAppsButton() {
  const { state, dispatch } = useStore();
  const label = t("sidebar.nav.apps");
  return (
    <button
      type="button"
      data-tour="nav-apps"
      data-sidebar-nav="apps"
      onClick={() => dispatch({ type: "togglePlugins", open: true })}
      aria-label={label}
      title={label}
      aria-pressed={state.pluginsOpen}
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors",
        state.pluginsOpen ? "bg-raised text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
      )}
    >
      <Puzzle size={18} />
    </button>
  );
}

/** An unseen failed run of an automation the Automations page lists (the same list, so opening it clears the dot), or an app trigger in trouble. */
export function useAutomationsNeedYou(): boolean {
  const { state } = useStore();
  const appTriggers = useAppTriggers();
  const routinesOnly = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const unseenProblem = useMemo(() => hasUnseenProblemRun(automationsFrom({
    routines: state.routines, webhooks: routinesOnly ? [] : state.webhooks, appTriggers: appTriggers.triggers, runs: state.routineRuns, bots: state.bots,
  })), [state.routines, state.webhooks, appTriggers.triggers, state.routineRuns, state.bots, routinesOnly]);
  return unseenProblem || appTriggers.triggers.some((trigger) => trigger.enabled && trigger.problem);
}

export function SidebarBottomButtons() {
  return (
    <div data-sidebar-bottom-buttons="" className="flex shrink-0 items-center gap-0.5">
      <SidebarBookmarksButton />
      <SidebarAppsButton />
    </div>
  );
}

export function SidebarFooterNav({
  density,
  rail = false,
  collapsed = false,
  onToggleCollapsed,
}: {
  density: SidebarDensity;
  rail?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}) {
  const { state, dispatch } = useStore();
  const advanced = useAdvancedMode();
  const webPanels = useWebPanels();
  const iconsOnly = density === "icons";
  const toolsLayout = useSidebarToolsLayout();
  const toolbar = advanced && !iconsOnly && toolsLayout === "toolbar";
  const iconSize = iconsOnly && !rail ? 20 : 18;
  const tone = (active: boolean) => (active ? "text-accent" : "text-ink-secondary");
  const automationsNeedYou = useAutomationsNeedYou();
  const taskBoardBadge = useTaskBoardBadgeCount();
  const taskBoardRow = <NavRow
    id="task-board"
    label={t("sidebar.nav.taskBoard")}
    iconsOnly={iconsOnly || toolbar}
    active={state.activeView === "task-board"}
    badgeCount={taskBoardBadge}
    icon={(active) => <ListTodo size={iconSize} className={tone(active)} />}
    onClick={() => dispatch({ type: "showTaskBoard" })}
  />;
  const automationsRow = <NavRow
    id="automations"
    label={t("sidebar.nav.automations")}
    tourId="nav-automations"
    iconsOnly={iconsOnly || toolbar}
    active={state.activeView === "routines"}
    attention={automationsNeedYou}
    icon={(active) => <Zap size={iconSize} className={tone(active)} />}
    onClick={() => dispatch({ type: "showRoutines", view: "list" })}
  />;
  const filesRow = useCloudFilesReady() && <NavRow
    id="files"
    label={t("sidebar.nav.files")}
    iconsOnly={iconsOnly}
    rail={rail}
    active={state.activeView === "files"}
    icon={(active) => <FolderOpen size={iconSize} className={tone(active)} />}
    onClick={() => dispatch({ type: "showFiles" })}
  />;
  if (!advanced && !iconsOnly) return null;
  const appsRow = iconsOnly && <NavRow
    id="apps"
    label={t("sidebar.nav.apps")}
    tourId="nav-apps"
    iconsOnly={iconsOnly}
    rail={rail}
    active={state.pluginsOpen}
    icon={(active) => <Puzzle size={iconSize} className={tone(active)} />}
    onClick={() => dispatch({ type: "togglePlugins", open: true })}
  />;
  if (rail) return <nav data-tour="tools" aria-label={t("sidebar.tools")} className="flex flex-col items-center gap-0.5">{appsRow}</nav>;

  const rows = (
    <>
      {taskBoardRow}
      {automationsRow}
      {appsRow}
      {(advanced || iconsOnly) && (
        <NavRow
          id="team-map"
          label={t("sidebar.nav.teamMap")}
          tourId="team-tools"
          iconsOnly={iconsOnly || toolbar}
          active={state.activeView === "team-map"}
          icon={(active) => <UsersRound size={iconSize} className={tone(active)} />}
          onClick={() => dispatch({ type: "showTeamMap" })}
        />
      )}
      {filesRow}
      {advanced && webPanels.map((panel) => (
        <NavRow
          key={panel.id}
          id={`web-panel-${panel.id}`}
          label={panel.name}
          iconsOnly={iconsOnly || toolbar}
          active={state.activeView === "web-panel" && state.webPanelId === panel.id}
          icon={(active) => (panel.page ? <AppWindow size={iconSize} className={tone(active)} /> : <Globe size={iconSize} className={tone(active)} />)}
          onClick={() => dispatch({ type: "showWebPanel", id: panel.id })}
        />
      ))}
    </>
  );

  if (iconsOnly) {
    return <nav data-tour="tools" aria-label={t("sidebar.tools")} className="flex flex-col items-center gap-1">{rows}</nav>;
  }
  return (
    <div data-tour="tools">
      <SidebarSectionHeader
        name={t("sidebar.tools")}
        collapsed={collapsed}
        alert={collapsed && automationsNeedYou}
        onToggle={onToggleCollapsed}
        reorderable={false}
        dragging={false}
      />
      {!collapsed && <nav aria-label={t("sidebar.tools")} className={toolbar ? "flex flex-row gap-1" : "flex flex-col gap-0.5"}>{rows}</nav>}
    </div>
  );
}
