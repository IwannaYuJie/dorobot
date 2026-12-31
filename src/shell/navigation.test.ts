// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import {
  appearanceLookEntries,
  fullContext,
  isAppearanceLookItemId,
  isValidSettingsAnchor,
  mergeNavigationSettingsIndex,
  searchSettings,
  SETTINGS_INDEX,
} from "@/components/settings/settings-index";
import type { AppSettingsSection } from "@/state/store";
import type { UiExtensionManifest } from "../../shared/plugin-api/ui";
import { createUiCatalogStore } from "./catalog";
import {
  BUILT_IN_NAVIGATION_DESCRIPTOR,
  resetNavigationDescriptorCache,
  validateNavigationDescriptor,
  type NavigationDescriptor,
} from "./navigation";
import { UiCatalogProvider } from "./slots";

const fixture = vi.hoisted(() => ({
  section: "overview" as AppSettingsSection,
  dispatch: vi.fn(),
  scrolled: [] as Element[],
}));

vi.mock("@/lib/scroll-within", () => ({
  scrollWithin: (_scroller: unknown, target: Element) => {
    fixture.scrolled.push(target);
  },
  scrollParent: () => null,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async () => ({ themes: [], items: [] })),
  useStore: () => ({
    state: {
      appSettingsSection: fixture.section,
      instances: [],
      bots: [],
      config: { features: {}, composio: { mode: "self" }, rooms: { turnTimeoutMinutes: 5 } },
      appSettingsCloudLink: 0,
      appSettingsPhonePairing: 0,
    },
    dispatch: (action: { type: string; section?: AppSettingsSection }) => {
      fixture.dispatch(action);
      if (action.type === "toggleAppSettings" && action.section) {
        fixture.section = action.section;
      }
    },
    refreshInstances: vi.fn(),
  }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => null }));
vi.mock("@/components/DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: {} } }),
  windowFramed: () => false,
}));
vi.mock("@/components/SidebarProfileMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/SidebarProfileMenu")>(),
  useServerUpdateItem: () => null,
}));
for (const [path, name] of [
  ["@/components/EnginesSettings", "EnginesSettings"],
  ["@/components/RemoteComputerSection", "RemoteComputerSection"],
  ["@/components/PhoneDevicesSection", "PhoneDevicesSection"],
  ["@/components/ServerPairingCard", "ServerPairingCard"],
  ["@/components/LocalComputerSection", "LocalComputerSection"],
  ["@/components/CloudAccountSettings", "CloudAccountSettings"],
  ["@/components/PeopleSection", "PeopleSection"],
  ["@/components/ActivitySection", "ActivitySection"],
  ["@/components/UsageSection", "UsageSection"],
  ["@/components/ImportSettings", "ImportSettings"],
  ["@/components/CustomDomainSettings", "CustomDomainSettings"],
  ["@/components/VaultSettings", "VaultSettings"],
  ["@/components/PlanUsage", "PlanUsageSummary"],
  ["@/components/CustomThemesSettings", "CustomThemesSettings"],
] as const) {
  vi.doMock(path, async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    [name]: () => null,
  }));
}

const { SettingsWindow } = await import("@/components/settings/SettingsWindow");

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeAll(() => {
  HTMLElement.prototype.checkVisibility ??= () => true;
});

beforeEach(() => {
  vi.clearAllMocks();
  resetNavigationDescriptorCache();
  fixture.section = "appearance";
  fixture.scrolled.length = 0;
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  resetNavigationDescriptorCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("navigation descriptor single-source appearance rendering and anchor validation", () => {
  it("rejects nonexistent anchors on valid pages and keeps them out of search results", () => {
    expect(isValidSettingsAnchor("appearance", "look")).toBe(true);
    expect(isValidSettingsAnchor("appearance", "ghost-section")).toBe(false);

    const invalidDescriptor = {
      ...BUILT_IN_NAVIGATION_DESCRIPTOR,
      version: "1.0.0",
      settings: [
        {
          id: "ghost-entry",
          page: "appearance",
          anchor: "ghost-section",
          labelKey: "settings.theme.title",
          synonyms: ["spectral-anchor"],
        },
      ],
    };
    expect(validateNavigationDescriptor(invalidDescriptor)).toBeNull();

    const merged = mergeNavigationSettingsIndex(SETTINGS_INDEX, [
      {
        id: "ghost-entry",
        page: "appearance",
        anchor: "ghost-section",
        labelKey: "settings.theme.title",
        synonyms: ["spectral-anchor"],
      },
    ]);
    expect(merged.some((entry) => entry.id === "ghost-entry")).toBe(false);

    const hits = searchSettings(
      "spectral-anchor",
      fullContext(),
      (entry) => t(entry.labelKey),
      (page) => t(page.labelKey),
      [
        {
          id: "ghost-entry",
          page: "appearance",
          anchor: "ghost-section",
          labelKey: "settings.theme.title",
          synonyms: ["spectral-anchor"],
        },
      ],
    );
    expect(hits).toEqual([]);
  });

  it("drives Settings search and AppearancePage look section DOM from the same descriptor and highlights the real DOM target on hit click", async () => {
    const customDescriptor: NavigationDescriptor = {
      id: "navigation",
      version: "1.0.2",
      sidebar: {
        bookmarks: {
          id: "bookmarks",
          labelKey: "sidebar.nav.bookmarks",
        },
      },
      settings: [
        {
          id: "bubbles",
          page: "appearance",
          anchor: "look",
          sectionKey: "settings.section.appearance",
          labelKey: "settings.userBubbles.title",
          synonyms: ["chromatic-bubbles", "look"],
        },
        {
          id: "theme",
          page: "appearance",
          anchor: "look",
          sectionKey: "settings.section.appearance",
          labelKey: "settings.simple.themes.browse",
          synonyms: ["chromatic-skin", "look"],
        },
        {
          id: "light-dark",
          page: "appearance",
          anchor: "look",
          sectionKey: "settings.section.appearance",
          labelKey: "settings.theme.lightOrDark",
          synonyms: ["chromatic-light", "look"],
        },
      ],
    };

    const manifest: UiExtensionManifest = {
      id: "navigation",
      version: "1.0.2",
      hostApi: { min: 1, max: 1 },
      kind: "ui",
      slot: "sidebar",
      entry: "/assets/extensions/navigation/1.0.2/index.js",
      styles: [],
    };
    const store = createUiCatalogStore([manifest]);
    const loader = {
      fetchImpl: (async () =>
        new Response("export function mount(){}", {
          status: 200,
          headers: { "content-type": "text/javascript" },
        })) as typeof fetch,
      importModule: async () => ({
        mount: () => () => {},
        navigationDescriptor: customDescriptor,
      }),
    };

    const renderWindow = () =>
      flushSync(() =>
        root!.render(
          createElement(
            UiCatalogProvider,
            { store, autoLoad: false, loader },
            createElement(SettingsWindow),
          ),
        ),
      );

    fixture.section = "appearance";
    renderWindow();
    await flush();

    // Real AppearancePage look block renders section heading, item order, and row titles from the same descriptor.
    const lookBlock = host!.querySelector<HTMLElement>('[data-settings-block="look"]');
    expect(lookBlock).not.toBeNull();
    expect(lookBlock!.querySelector("h3")?.textContent).toBe(t("settings.section.appearance"));
    const itemOrder = Array.from(lookBlock!.querySelectorAll<HTMLElement>("[data-settings-item]")).map((el) =>
      el.getAttribute("data-settings-item"),
    );
    expect(itemOrder).toEqual(["bubbles", "theme", "light-dark"]);
    const rowTitles = Array.from(lookBlock!.querySelectorAll<HTMLElement>("[data-settings-item] [data-setting-row]")).map(
      (row) => row.querySelector<HTMLElement>('[id]')?.textContent ?? "",
    );
    expect(rowTitles).toEqual([
      t("settings.userBubbles.title"),
      t("settings.simple.themes.browse"),
      t("settings.theme.lightOrDark"),
    ]);

    // Search index uses the same descriptor synonym and clicking the hit lands on and highlights [data-settings-block="look"].
    const searchInput = host!.querySelector<HTMLInputElement>("[data-settings-search]")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "chromatic-skin");
    flushSync(() => searchInput.dispatchEvent(new Event("input", { bubbles: true })));

    const hit = host!.querySelector<HTMLButtonElement>('[data-settings-hit="theme"]');
    expect(hit).not.toBeNull();
    expect(hit!.textContent).toContain(t("settings.simple.themes.browse"));

    flushSync(() => hit!.click());
    renderWindow();
    await new Promise((r) => setTimeout(r, 40));

    const highlightedBlock = host!.querySelector<HTMLElement>('[data-settings-block="look"]');
    expect(highlightedBlock).not.toBeNull();
    expect(highlightedBlock!.hasAttribute("data-settings-highlight")).toBe(true);
    expect(fixture.scrolled).toContain(highlightedBlock);
  });

  it("rejects unrendered ghost anchors such as transfer#move from validation and search", () => {
    expect(isValidSettingsAnchor("transfer", "bring-in")).toBe(true);
    expect(isValidSettingsAnchor("transfer", "take-out")).toBe(true);
    expect(isValidSettingsAnchor("transfer", "move")).toBe(false);
    expect(isValidSettingsAnchor("account", "emails")).toBe(false);

    expect(
      validateNavigationDescriptor({
        ...BUILT_IN_NAVIGATION_DESCRIPTOR,
        version: "1.0.3",
        settings: [
          {
            id: "move-ghost",
            page: "transfer",
            anchor: "move",
            labelKey: "settings.data.move",
            synonyms: ["ghost-move-cloud"],
          },
        ],
      }),
    ).toBeNull();

    const merged = mergeNavigationSettingsIndex(SETTINGS_INDEX, [
      {
        id: "move-ghost",
        page: "transfer",
        anchor: "move",
        labelKey: "settings.data.move",
        synonyms: ["ghost-move-cloud"],
      },
    ]);
    expect(merged.some((entry) => entry.page === "transfer" && entry.anchor === "move")).toBe(false);

    for (const query of ["keep here", "move to cloud", "ghost-move-cloud"]) {
      const hits = searchSettings(
        query,
        fullContext(),
        (entry) => t(entry.labelKey),
        (page) => t(page.labelKey),
        [
          {
            id: "move-ghost",
            page: "transfer",
            anchor: "move",
            labelKey: "settings.data.move",
            synonyms: ["ghost-move-cloud"],
          },
        ],
      );
      expect(hits.some((hit) => hit.entry.page === "transfer" && hit.entry.anchor === "move"), query).toBe(false);
    }
  });

  it("does not inherit stale anchor from the previous page when moving an existing item without specifying anchor", () => {
    const movedTheme = {
      id: "theme",
      page: "overview" as const,
      labelKey: "settings.theme.title" as const,
      synonyms: ["relocated-theme-overview"],
    };

    const merged = mergeNavigationSettingsIndex(SETTINGS_INDEX, [movedTheme]);
    const entry = merged.find((item) => item.id === "theme");
    expect(entry).toBeDefined();
    expect(entry!.page).toBe("overview");
    expect(entry!.anchor).toBeUndefined();

    const hits = searchSettings(
      "relocated-theme-overview",
      fullContext(),
      (item) => t(item.labelKey),
      (page) => t(page.labelKey),
      [movedTheme],
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]!.entry.page).toBe("overview");
    expect(hits[0]!.entry.anchor).toBeUndefined();

    const movedWithValidAnchor = mergeNavigationSettingsIndex(SETTINGS_INDEX, [
      { ...movedTheme, anchor: "sidebar" },
    ]);
    expect(movedWithValidAnchor.find((item) => item.id === "theme")).toMatchObject({
      page: "overview",
      anchor: "sidebar",
    });

    const movedWithInvalidAnchor = mergeNavigationSettingsIndex(SETTINGS_INDEX, [
      { ...movedTheme, anchor: "look" },
    ]);
    expect(movedWithInvalidAnchor.find((item) => item.id === "theme")).toMatchObject({
      page: "appearance",
      anchor: "look",
    });
  });

  it("blocks unrecognized appearance#look row IDs from entering search or wiping rendered look rows", async () => {
    expect(isAppearanceLookItemId("theme")).toBe(true);
    expect(isAppearanceLookItemId("unrecognized-look-row")).toBe(false);

    const ghostLookRow = {
      id: "unrecognized-look-row",
      page: "appearance" as const,
      anchor: "look",
      sectionKey: "settings.appearance.look" as const,
      labelKey: "settings.theme.title" as const,
      synonyms: ["orphan-look-control"],
    };

    expect(
      validateNavigationDescriptor({
        ...BUILT_IN_NAVIGATION_DESCRIPTOR,
        version: "1.0.4",
        settings: [ghostLookRow],
      }),
    ).toBeNull();

    const merged = mergeNavigationSettingsIndex(SETTINGS_INDEX, [ghostLookRow]);
    expect(merged.some((entry) => entry.id === "unrecognized-look-row")).toBe(false);
    expect(appearanceLookEntries(merged).map((entry) => entry.id)).toEqual(["light-dark", "theme", "bubbles"]);

    const searchHits = searchSettings(
      "orphan-look-control",
      fullContext(),
      (entry) => t(entry.labelKey),
      (page) => t(page.labelKey),
      [ghostLookRow],
    );
    expect(searchHits).toEqual([]);

    const manifest: UiExtensionManifest = {
      id: "navigation",
      version: "1.0.4",
      hostApi: { min: 1, max: 1 },
      kind: "ui",
      slot: "sidebar",
      entry: "/assets/extensions/navigation/1.0.4/index.js",
      styles: [],
    };
    const store = createUiCatalogStore([manifest]);
    const loader = {
      fetchImpl: (async () =>
        new Response("export function mount(){}", {
          status: 200,
          headers: { "content-type": "text/javascript" },
        })) as typeof fetch,
      importModule: async () => ({
        mount: () => () => {},
        navigationDescriptor: {
          ...BUILT_IN_NAVIGATION_DESCRIPTOR,
          version: "1.0.4",
          settings: [ghostLookRow],
        },
      }),
    };

    fixture.section = "appearance";
    flushSync(() =>
      root!.render(
        createElement(
          UiCatalogProvider,
          { store, autoLoad: false, loader },
          createElement(SettingsWindow),
        ),
      ),
    );
    await flush();

    const renderedItems = Array.from(
      host!.querySelectorAll<HTMLElement>('[data-settings-block="look"] [data-settings-item]'),
    ).map((el) => el.getAttribute("data-settings-item"));
    expect(renderedItems).toEqual(["light-dark", "theme", "bubbles"]);

    const searchInput = host!.querySelector<HTMLInputElement>("[data-settings-search]")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "orphan-look-control");
    flushSync(() => searchInput.dispatchEvent(new Event("input", { bubbles: true })));
    expect(host!.querySelector("[data-settings-hit]")).toBeNull();
    expect(host!.querySelector("[data-settings-no-match]")).not.toBeNull();
  });
});
