import { Children, createElement, isValidElement, type KeyboardEvent, type MemoExoticComponent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setPinnedCircleOrder } from "@/lib/sidebar-preferences";
import { initialState, type Bot } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => false,
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

import { botRowProps } from "./Sidebar";
import { SidebarBotTile, SidebarTileGrid } from "./SidebarTiles";

const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "mausbot", threadId: "t", name: "DoroBot", title: "", description: "", notifications: true, color: "chrome",
  unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [], ...extra,
});
const dispatch = vi.fn();
const onMenu = vi.fn();
const props = (candidate: Bot, selected = false) => botRowProps({ ...initialState, bots: [candidate], selectedId: selected ? candidate.id : "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu });
const tile = (SidebarBotTile as MemoExoticComponent<(props: Parameters<typeof SidebarBotTile>[0]) => ReactNode>).type;

type Props = { children?: ReactNode; [key: string]: unknown };
function find(tree: ReactNode, attribute: string): ReactElement<Props> | undefined {
  for (const child of Children.toArray(tree)) {
    if (!isValidElement<Props>(child)) continue;
    if (child.props[attribute] !== undefined) return child;
    const found = find(child.props.children, attribute);
    if (found) return found;
  }
}

beforeEach(() => {
  dispatch.mockClear();
  onMenu.mockClear();
  vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800 });
  vi.stubGlobal("HTMLInputElement", class {});
});
afterEach(() => vi.unstubAllGlobals());

describe("the sidebar tiles", () => {
  it("draws a pinned tile 78 by 92, radius 8, a 56px avatar over a one-line 13px medium name", () => {
    const html = renderToStaticMarkup(createElement(SidebarBotTile, props(bot())));
    expect(html).toMatch(/data-sidebar-tile="pinned"[^>]*class="[^"]*\bh-\[92px\] w-\[78px\][^"]*\brounded-\[8px\]/);
    expect(html).toContain('width="56" height="56"');
    expect(html).toMatch(/truncate text-center text-\[13px\] font-medium leading-4 text-ink"[^>]*>DoroBot</);
    expect(html).not.toContain("data-provider-mark");
    expect(html).not.toContain("data-chief-line");
  });

  // This fork: the main bot leads the list as a card the sidebar's width, so a long name shows in full.
  it("draws the main tile as a card: the sidebar's width, a 44px avatar beside its 14px name over one quiet line", () => {
    const card = (extra: Partial<Bot> = {}) => renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot({ chiefOfStaff: true, ...extra })), primary: true }));
    const html = card();
    expect(html).toMatch(/data-sidebar-tile="primary"[^>]*class="[^"]*\bw-full items-center gap-3 rounded-xl p-2\.5\b/);
    expect(html).not.toContain("w-[78px]");
    expect(html).toContain('width="44" height="44"');
    expect(html).toMatch(/truncate text-\[14px\] font-medium leading-5 text-ink"[^>]*>DoroBot</);
    expect(html).toMatch(/data-chief-line=""[^>]*>Chief of Staff</);
    expect(card({ title: "Runs the team" })).toMatch(/data-chief-line=""[^>]*>Runs the team</);
    expect(card({ title: "Runs the team", busy: true })).toMatch(/data-chief-line=""[^>]*>Working</);
    expect(html).not.toContain("data-provider-mark");
  });

  it("gives the crown to the main tile only, and only when it is the Chief", () => {
    const tileHtml = (extra: Partial<Bot>, primary: boolean) => renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot(extra)), primary }));
    const main = tileHtml({ chiefOfStaff: true }, true);
    expect(main).toContain('data-testid="chief-badge"');
    expect(main).toContain('title="DoroBot · Chief of Staff"');
    expect(tileHtml({ chiefOfStaff: true }, false)).not.toContain('data-testid="chief-badge"');
    expect(tileHtml({}, true)).not.toContain('data-testid="chief-badge"');
  });

  it("fills the selected tile and marks it current, and shows working, waiting and unread as a dot on the avatar", () => {
    const selected = renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot(), true), primary: true }));
    expect(selected).toContain('aria-current="page"');
    expect(selected).toContain("[--tile:var(--color-raised)]");
    expect(renderToStaticMarkup(createElement(SidebarBotTile, props(bot({ busy: true }))))).toContain('data-testid="working-dot"');
    expect(renderToStaticMarkup(createElement(SidebarBotTile, props(bot({ activity: "waiting-on-you" }))))).toContain('data-testid="waiting-dot"');
    const unread = renderToStaticMarkup(createElement(SidebarBotTile, props(bot({ unread: true }))));
    expect(unread).toContain('data-testid="unread-dot"');
    expect(unread).toContain('aria-label="DoroBot · Unread"');
  });

  it("opens the bot on Enter and its menu from the ContextMenu key", () => {
    let tree: ReactNode;
    function Capture() { tree = tile({ ...props(bot()), primary: true }); return tree; }
    renderToStaticMarkup(createElement(Capture));
    const element = find(tree, "data-sidebar-tile")!;
    const key = (name: string) => (element.props.onKeyDown as (event: KeyboardEvent) => void)({
      key: name, shiftKey: false, preventDefault: vi.fn(), currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 20, width: 94, height: 92 }) },
    } as unknown as KeyboardEvent);
    key("Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "mausbot" });
    key("ContextMenu");
    expect(onMenu).toHaveBeenCalledWith({ botId: "mausbot", x: 57, y: 66 });
  });
});

describe("a tile with a dot", () => {
  it("lands on the thread the dot is about: a tile has no row under it to reach it from", () => {
    const withWork = bot({ threadId: "main", mainThreadId: "main", unread: true, tasks: [{ threadId: "main", title: "Main", createdAt: 1 }, { threadId: "work", title: "@Scout · work", createdAt: 2, unread: true }] });
    let tree: ReactNode;
    function Capture() { tree = tile({ ...props(withWork), primary: true }); return tree; }
    renderToStaticMarkup(createElement(Capture));
    (find(tree, "data-sidebar-tile")!.props.onKeyDown as (event: KeyboardEvent) => void)({ key: "Enter", preventDefault: vi.fn() } as unknown as KeyboardEvent);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "mausbot", threadId: "work" });
  });
});

describe("the tile grid", () => {
  const main = bot({ chiefOfStaff: true });
  const pins = (count: number) => Array.from({ length: count }, (_, index) => bot({ id: `pin${index}`, name: `Pin ${index}`, pinned: true }));
  const grid = (primary: Bot | null, pinned: Bot[]) => {
    const bots = [...(primary ? [primary] : []), ...pinned];
    const row = (candidate: Bot) => botRowProps({ ...initialState, bots, selectedId: "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu });
    return renderToStaticMarkup(createElement(SidebarTileGrid, { primary, pinned, row }));
  };
  const tiles = (html: string) => [...html.matchAll(/data-sidebar-bot-row="([^"]+)" data-sidebar-tile="([^"]+)" draggable="(true|false)"/g)]
    .map(([, id, kind, draggable]) => `${kind}:${id}${draggable === "true" ? ":drag" : ""}`);

  afterEach(() => setPinnedCircleOrder([]));

  it.each([0, 1, 2, 3, 5])("puts the main bot's card first, then %i pinned bots as same-size tiles in one centred, wrapping grid", (count) => {
    const html = grid(main, pins(count));
    const drag = count > 1 ? ":drag" : "";
    expect(tiles(html)).toEqual(["primary:mausbot", ...pins(count).map((pin) => `pinned:${pin.id}${drag}`)]);
    expect(html).toMatch(/^(?:<link [^>]+>)*<div data-sidebar-tiles="" class="flex max-h-\[40vh\] flex-wrap justify-center gap-1 overflow-y-auto /);
    expect(html.match(/\bh-\[92px\] w-\[78px\]/g) ?? []).toHaveLength(count);
    expect(html.match(/width="56(?:px)?" height="56(?:px)?"/g) ?? []).toHaveLength(count);
    expect(html.match(/width="44" height="44"/g)).toHaveLength(1);
    expect(html).not.toContain("data-sidebar-team-label");
    expect(html.match(/data-testid="chief-badge"/g)).toHaveLength(1);
  });

  it("follows the saved pinned order after the main bot, which never moves", () => {
    setPinnedCircleOrder(["pin2", "pin0", "mausbot"]);
    expect(tiles(grid(main, pins(3)))).toEqual(["primary:mausbot", "pinned:pin2:drag", "pinned:pin0:drag", "pinned:pin1:drag"]);
  });

  it("shows the pinned tiles alone when there is no main bot, and nothing when there is neither", () => {
    expect(tiles(grid(null, pins(2)))).toEqual(["pinned:pin0:drag", "pinned:pin1:drag"]);
    expect(grid(null, [])).toBe("");
  });

  it("labels the bots under the main bot's card, and never a grid without one", () => {
    const row = (candidate: Bot) => botRowProps({ ...initialState, bots: [main], selectedId: "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu });
    expect(renderToStaticMarkup(createElement(SidebarTileGrid, { primary: main, pinned: [], row, team: true }))).toMatch(/data-sidebar-team-label=""[^>]*>Bots</);
    expect(renderToStaticMarkup(createElement(SidebarTileGrid, { primary: null, pinned: pins(1), row, team: true }))).not.toContain("data-sidebar-team-label");
  });

  // A grid taller than its 40vh cap scrolls, and its 8px scrollbar takes from the room.
  it.each([[280, 3], [360, 4]])("fits %ipx of sidebar to %i tiles across, with or without a scrollbar", (width, columns) => {
    const html = grid(main, pins(5));
    const tile = Number(/data-sidebar-tile="pinned"[^>]*class="[^"]*\bw-\[(\d+)px\]/.exec(html)![1]);
    const gridClass = /data-sidebar-tiles="" class="([^"]*)"/.exec(html)![1]!;
    const gap = 4 * Number(/\bgap-(\d+)\b/.exec(gridClass)![1]);
    const gutters = 2 * 4 * Number(/\bpx-(\d+)\b/.exec(gridClass)![1]);
    const across = (room: number) => Math.floor((room + gap) / (tile + gap));
    expect(across(width - gutters)).toBe(columns);
    expect(across(width - gutters - 8)).toBe(columns);
  });
});
