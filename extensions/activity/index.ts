import type { UiDispose } from "../../shared/plugin-api/ui.ts";

export type ActivityOutcome = "ran" | "failed" | "running" | "allowed" | "denied" | "waiting";
export type ActivityFilterKind = "all" | "approvals" | "failed" | "running";

export interface ActivityPanelRecord {
  readonly at: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly tool: string;
  readonly app: string | null;
  readonly label: string;
  readonly summary?: string;
  readonly outcome: ActivityOutcome;
  readonly current: boolean;
  readonly focused: boolean;
  readonly tooltip: string;
}

export interface ActivityPanelLabels {
  readonly aria: string;
  readonly title: string;
  readonly subtitle: string;
  readonly reload: string;
  readonly close: string;
  readonly loading: string;
  readonly empty: string;
  readonly errorPrefix: string;
  readonly filterPlaceholder: string;
  readonly filterAll: string;
  readonly filterApprovals: string;
  readonly filterFailed: string;
  readonly filterRunning: string;
  readonly noMatches: string;
  readonly today: string;
  readonly yesterday: string;
  readonly dateLocale: string;
  readonly outcome: Readonly<Record<ActivityOutcome, string>>;
}

export interface ActivityPanelSnapshot {
  readonly botId: string;
  readonly botName: string;
  readonly currentThreadId: string;
  readonly rows: readonly ActivityPanelRecord[] | null;
  readonly error: string | null;
  readonly focusKey: string | null;
  readonly labels: ActivityPanelLabels;
}

export interface ActivityPanelApi {
  snapshot(): ActivityPanelSnapshot;
  subscribe(listener: (snapshot: ActivityPanelSnapshot) => void): () => void;
  reload(): Promise<void>;
  close(): void;
  jumpToThread(threadId: string): void;
}

const EXTENSION_VERSION = "1.0.0";
const SVG_NS = "http://www.w3.org/2000/svg";

const PANEL_CSS = `
.doro-ext-activity {
  display: flex;
  flex-direction: column;
  width: 400px;
  max-width: 100%;
  height: 100%;
  flex-shrink: 0;
  border-left: 1px solid color-mix(in srgb, var(--color-hairline) 40%, transparent);
  background: var(--color-panel);
  color: var(--color-ink);
}
@media (max-width: 767px) {
  .doro-ext-activity {
    position: absolute;
    inset: 0 0 0 auto;
    z-index: 30;
  }
}
.doro-ext-activity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
}
.doro-ext-activity-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--color-ink);
}
.doro-ext-activity-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.doro-ext-activity-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-ink-secondary);
  cursor: pointer;
}
.doro-ext-activity-icon-btn:hover {
  background: var(--color-raised);
  color: var(--color-ink);
}
.doro-ext-activity-sub {
  margin: 0;
  padding: 0 16px 10px;
  font-size: 12px;
  color: var(--color-ink-secondary);
  border-bottom: 1px solid color-mix(in srgb, var(--color-hairline) 40%, transparent);
}
.doro-ext-activity-filters {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--color-hairline) 30%, transparent);
}
.doro-ext-activity-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.doro-ext-activity-pill {
  border: 1px solid color-mix(in srgb, var(--color-hairline) 60%, transparent);
  background: transparent;
  color: var(--color-ink-secondary);
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.doro-ext-activity-pill[aria-pressed="true"] {
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  border-color: color-mix(in srgb, var(--color-accent) 40%, transparent);
  color: var(--color-accent);
}
.doro-ext-activity-search {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid color-mix(in srgb, var(--color-hairline) 60%, transparent);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  background: var(--color-inset, transparent);
  color: var(--color-ink);
}
.doro-ext-activity-list {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
}
.doro-ext-activity-msg {
  padding: 24px 16px;
  font-size: 13px;
  color: var(--color-ink-secondary);
}
.doro-ext-activity-err {
  padding: 12px 16px;
  font-size: 13px;
  color: var(--color-danger);
}
.doro-ext-activity-day {
  position: sticky;
  top: 0;
  margin: 0;
  padding: 12px 16px 4px;
  background: var(--color-panel);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--color-ink-secondary);
}
.doro-ext-activity-row {
  display: flex;
  width: 100%;
  align-items: flex-start;
  gap: 12px;
  border: 0;
  border-bottom: 1px solid color-mix(in srgb, var(--color-hairline) 20%, transparent);
  background: transparent;
  padding: 8px 16px;
  text-align: left;
  cursor: pointer;
  color: inherit;
}
.doro-ext-activity-row:hover,
.doro-ext-activity-row[data-activity-focused] {
  background: color-mix(in srgb, var(--color-raised) 60%, transparent);
}
.doro-ext-activity-time {
  margin-top: 2px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--color-ink-secondary);
}
.doro-ext-activity-main {
  min-width: 0;
  flex: 1;
}
.doro-ext-activity-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--color-ink);
}
.doro-ext-activity-app {
  font-weight: 500;
  flex-shrink: 0;
}
.doro-ext-activity-dot {
  color: var(--color-ink-secondary);
}
.doro-ext-activity-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.doro-ext-activity-summary {
  display: block;
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--color-ink-secondary);
}
.doro-ext-activity-chip {
  margin-top: 2px;
  flex-shrink: 0;
  border-radius: 4px;
  padding: 2px 6px;
  font-size: 11px;
  font-weight: 500;
}
.doro-ext-activity-chip[data-tone="ok"],
.doro-ext-activity-chip[data-tone="accent"] {
  background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  color: var(--color-accent);
}
.doro-ext-activity-chip[data-tone="danger"] {
  background: color-mix(in srgb, var(--color-danger) 15%, transparent);
  color: var(--color-danger);
}
.doro-ext-activity-chip[data-tone="warn"] {
  background: color-mix(in srgb, var(--color-warning) 15%, transparent);
  color: var(--color-warning);
}
`;

function createIcon(paths: readonly string[], size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const ICON_LIST = ["m3 17 2 2 4-4", "m3 7 2 2 4-4", "M13 6h8", "M13 12h8", "M13 18h8"];
const ICON_RELOAD = ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8", "M21 3v5h-5", "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16", "M8 16H3v5"];
const ICON_CLOSE = ["M18 6 6 18", "m6 6 12 12"];

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatDayLabel(date: Date, now: Date, labels: ActivityPanelLabels): string {
  const key = localDayKey(date);
  if (key === localDayKey(now)) return labels.today;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (key === localDayKey(yesterday)) return labels.yesterday;
  const base = date.toLocaleDateString(labels.dateLocale, { weekday: "short", month: "short", day: "numeric" });
  return date.getFullYear() === now.getFullYear()
    ? base
    : date.toLocaleDateString(labels.dateLocale, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

function formatActivityTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function outcomeTone(outcome: ActivityOutcome): "ok" | "danger" | "accent" | "warn" {
  switch (outcome) {
    case "ran":
    case "allowed":
      return "ok";
    case "failed":
    case "denied":
      return "danger";
    case "running":
      return "accent";
    case "waiting":
      return "warn";
  }
}

function matchesFilter(row: ActivityPanelRecord, kind: ActivityFilterKind, query: string): boolean {
  if (kind === "approvals" && row.outcome !== "allowed" && row.outcome !== "denied" && row.outcome !== "waiting") {
    return false;
  }
  if (kind === "failed" && row.outcome !== "failed" && row.outcome !== "denied") {
    return false;
  }
  if (kind === "running" && row.outcome !== "running" && row.outcome !== "waiting") {
    return false;
  }
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [row.app ?? "", row.label, row.tool, row.summary ?? "", row.outcome].join(" ").toLowerCase();
  return haystack.includes(needle);
}

interface DayGroup {
  key: string;
  label: string;
  rows: ActivityPanelRecord[];
}

function groupRowsByDay(rows: readonly ActivityPanelRecord[], labels: ActivityPanelLabels): DayGroup[] {
  const now = new Date();
  const days: DayGroup[] = [];
  for (const row of rows) {
    const date = new Date(row.at);
    const key = Number.isNaN(date.getTime()) ? "unknown" : localDayKey(date);
    const last = days[days.length - 1];
    if (last && last.key === key) {
      last.rows.push(row);
    } else {
      days.push({
        key,
        label: key === "unknown" ? "--" : formatDayLabel(date, now, labels),
        rows: [row],
      });
    }
  }
  return days;
}

export function mount(element: HTMLElement, api: ActivityPanelApi): UiDispose {
  const style = document.createElement("style");
  style.setAttribute("data-doro-activity-style", EXTENSION_VERSION);
  style.textContent = PANEL_CSS;

  const aside = document.createElement("aside");
  aside.className = "doro-ext-activity";
  aside.setAttribute("data-activity-extension", "activity");
  aside.setAttribute("data-activity-version", EXTENSION_VERSION);

  const head = document.createElement("div");
  head.className = "doro-ext-activity-head";

  const titleWrap = document.createElement("span");
  titleWrap.className = "doro-ext-activity-title";
  const titleText = document.createElement("span");
  titleWrap.append(createIcon(ICON_LIST, 16), titleText);

  const actions = document.createElement("span");
  actions.className = "doro-ext-activity-actions";

  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "doro-ext-activity-icon-btn";
  reloadBtn.setAttribute("data-activity-reload", "");
  reloadBtn.append(createIcon(ICON_RELOAD, 14));

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "doro-ext-activity-icon-btn";
  closeBtn.setAttribute("data-activity-close", "");
  closeBtn.append(createIcon(ICON_CLOSE, 18));

  actions.append(reloadBtn, closeBtn);
  head.append(titleWrap, actions);

  const subtitle = document.createElement("p");
  subtitle.className = "doro-ext-activity-sub";

  const filterBar = document.createElement("div");
  filterBar.className = "doro-ext-activity-filters";
  const pillsWrap = document.createElement("div");
  pillsWrap.className = "doro-ext-activity-pills";
  const filterKinds: readonly ActivityFilterKind[] = ["all", "approvals", "failed", "running"];
  const filterButtons = new Map<ActivityFilterKind, HTMLButtonElement>();
  let activeFilter: ActivityFilterKind = "all";
  let queryText = "";

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "doro-ext-activity-search";
  searchInput.setAttribute("data-activity-filter", "");

  const list = document.createElement("div");
  list.className = "doro-ext-activity-list";
  list.setAttribute("data-activity-list", "");

  let currentSnap = api.snapshot();
  let lastScrolledFocusKey: string | null = null;

  const renderList = () => {
    const snap = currentSnap;
    list.replaceChildren();

    if (snap.error) {
      const err = document.createElement("div");
      err.className = "doro-ext-activity-err";
      err.textContent = snap.labels.errorPrefix.replace("{message}", snap.error);
      list.append(err);
    }

    if (!snap.rows && !snap.error) {
      const loading = document.createElement("div");
      loading.className = "doro-ext-activity-msg";
      loading.textContent = snap.labels.loading;
      list.append(loading);
      return;
    }

    if (snap.rows && snap.rows.length === 0 && !snap.error) {
      const empty = document.createElement("div");
      empty.className = "doro-ext-activity-msg";
      empty.textContent = snap.labels.empty;
      list.append(empty);
      return;
    }

    const filtered = (snap.rows ?? []).filter((row) => matchesFilter(row, activeFilter, queryText));
    if (snap.rows && snap.rows.length > 0 && filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "doro-ext-activity-msg";
      empty.setAttribute("data-activity-no-matches", "");
      empty.textContent = snap.labels.noMatches;
      list.append(empty);
      return;
    }

    const days = groupRowsByDay(filtered, snap.labels);
    for (const day of days) {
      const section = document.createElement("section");
      const heading = document.createElement("h3");
      heading.className = "doro-ext-activity-day";
      heading.textContent = day.label;
      section.append(heading);

      for (const row of day.rows) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "doro-ext-activity-row";
        btn.title = row.tooltip;
        btn.setAttribute("data-activity-row", "");
        btn.setAttribute("data-activity-thread", row.threadId);
        btn.setAttribute("data-activity-outcome", row.outcome);
        if (row.turnId) btn.setAttribute("data-activity-turn", row.turnId);
        if (row.focused) {
          btn.setAttribute("data-activity-focused", "");
          btn.setAttribute("aria-current", "true");
        }
        btn.addEventListener("click", () => api.jumpToThread(row.threadId));

        const time = document.createElement("span");
        time.className = "doro-ext-activity-time";
        time.textContent = formatActivityTime(row.at);

        const main = document.createElement("span");
        main.className = "doro-ext-activity-main";

        const line = document.createElement("span");
        line.className = "doro-ext-activity-line";
        if (row.app) {
          const appEl = document.createElement("span");
          appEl.className = "doro-ext-activity-app";
          appEl.textContent = row.app;
          const dotEl = document.createElement("span");
          dotEl.className = "doro-ext-activity-dot";
          dotEl.textContent = "·";
          line.append(appEl, dotEl);
        }
        const labelEl = document.createElement("span");
        labelEl.className = "doro-ext-activity-label";
        labelEl.textContent = row.label;
        line.append(labelEl);
        main.append(line);

        if (row.summary) {
          const summaryEl = document.createElement("span");
          summaryEl.className = "doro-ext-activity-summary";
          summaryEl.textContent = row.summary;
          main.append(summaryEl);
        }

        const chip = document.createElement("span");
        chip.className = "doro-ext-activity-chip";
        chip.setAttribute("data-tone", outcomeTone(row.outcome));
        chip.textContent = snap.labels.outcome[row.outcome];

        btn.append(time, main, chip);
        section.append(btn);
      }

      list.append(section);
    }

    const focusedEl = list.querySelector<HTMLElement>("[data-activity-focused]");
    const nextFocusKey = snap.focusKey && focusedEl ? `${snap.botId}:${snap.focusKey}` : null;
    if (focusedEl && nextFocusKey && nextFocusKey !== lastScrolledFocusKey) {
      lastScrolledFocusKey = nextFocusKey;
      focusedEl.scrollIntoView({ block: "nearest" });
    }
  };

  for (const kind of filterKinds) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "doro-ext-activity-pill";
    pill.setAttribute("data-activity-filter-kind", kind);
    pill.setAttribute("aria-pressed", String(kind === activeFilter));
    pill.addEventListener("click", () => {
      activeFilter = kind;
      for (const [candidate, el] of filterButtons) {
        el.setAttribute("aria-pressed", String(candidate === activeFilter));
      }
      renderList();
    });
    filterButtons.set(kind, pill);
    pillsWrap.append(pill);
  }

  const onSearchInput = () => {
    queryText = searchInput.value;
    renderList();
  };
  searchInput.addEventListener("input", onSearchInput);

  filterBar.append(pillsWrap, searchInput);
  aside.append(head, subtitle, filterBar, list);
  element.append(style, aside);

  const render = (snap: ActivityPanelSnapshot) => {
    const botChanged = snap.botId !== currentSnap.botId;
    currentSnap = snap;
    if (botChanged) {
      lastScrolledFocusKey = null;
    }
    aside.setAttribute("aria-label", snap.labels.aria);
    aside.setAttribute("data-activity-bot", snap.botId);
    titleText.textContent = snap.labels.title;
    subtitle.textContent = snap.labels.subtitle;
    reloadBtn.title = snap.labels.reload;
    reloadBtn.setAttribute("aria-label", snap.labels.reload);
    closeBtn.title = snap.labels.close;
    closeBtn.setAttribute("aria-label", snap.labels.close);
    searchInput.placeholder = snap.labels.filterPlaceholder;
    searchInput.setAttribute("aria-label", snap.labels.filterPlaceholder);
    filterButtons.get("all")!.textContent = snap.labels.filterAll;
    filterButtons.get("approvals")!.textContent = snap.labels.filterApprovals;
    filterButtons.get("failed")!.textContent = snap.labels.filterFailed;
    filterButtons.get("running")!.textContent = snap.labels.filterRunning;
    renderList();
  };

  const onReload = () => {
    void api.reload();
  };
  const onClose = () => {
    api.close();
  };
  reloadBtn.addEventListener("click", onReload);
  closeBtn.addEventListener("click", onClose);

  render(api.snapshot());
  const unsubscribe = api.subscribe(render);

  return () => {
    unsubscribe();
    reloadBtn.removeEventListener("click", onReload);
    closeBtn.removeEventListener("click", onClose);
    searchInput.removeEventListener("input", onSearchInput);
    aside.remove();
    style.remove();
  };
}
