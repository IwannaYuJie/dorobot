import type { UiDispose } from "../../shared/plugin-api/ui.ts";

export interface NavigationSidebarSnapshot {
  readonly active: boolean;
  readonly label: string;
  readonly rail: boolean;
}

export interface NavigationSidebarApi {
  snapshot(): NavigationSidebarSnapshot;
  subscribe(listener: (snapshot: NavigationSidebarSnapshot) => void): () => void;
  openBookmarks(): void;
}

export interface NavigationSettingsEntryDescriptor {
  readonly id: string;
  readonly page: "appearance";
  readonly anchor: "look";
  readonly sectionKey: "settings.appearance.look";
  readonly labelKey: string;
  readonly synonyms: readonly string[];
  readonly topFor?: readonly string[];
}

export interface NavigationExtensionDescriptor {
  readonly id: "navigation";
  readonly version: string;
  readonly sidebar: {
    readonly bookmarks: {
      readonly id: "bookmarks";
      readonly labelKey: "sidebar.nav.bookmarks";
    };
  };
  readonly settings: readonly NavigationSettingsEntryDescriptor[];
}

const EXTENSION_VERSION = "1.0.0";
const SVG_NS = "http://www.w3.org/2000/svg";

/** Single declarative source for the sidebar bookmarks entry and appearance#look search/page index. */
export const navigationDescriptor: NavigationExtensionDescriptor = {
  id: "navigation",
  version: EXTENSION_VERSION,
  sidebar: {
    bookmarks: {
      id: "bookmarks",
      labelKey: "sidebar.nav.bookmarks",
    },
  },
  settings: [
    {
      id: "light-dark",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.theme.lightOrDark",
      topFor: ["dark mode", "night mode", "light mode"],
      synonyms: ["dark", "light", "system", "look"],
    },
    {
      id: "theme",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.theme.title",
      synonyms: ["skin", "look", "looks", "themes"],
    },
    {
      id: "bubbles",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.userBubbles.simpleTitle",
      synonyms: ["message color", "my messages", "bubbles", "look"],
    },
  ],
};

function createBookmarkIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z");
  svg.append(path);
  return svg;
}

export function mount(element: HTMLElement, api: NavigationSidebarApi): UiDispose {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("data-bookmarks-nav", navigationDescriptor.sidebar.bookmarks.id);
  button.setAttribute("data-navigation-extension", navigationDescriptor.id);
  button.setAttribute("data-navigation-version", navigationDescriptor.version);
  button.append(createBookmarkIcon());
  element.append(button);

  const render = (snap: NavigationSidebarSnapshot) => {
    button.setAttribute("aria-label", snap.label);
    button.title = snap.label;
    if (snap.active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
    button.className = [
      "flex shrink-0 items-center justify-center rounded-xl transition-colors size-9",
      snap.active ? "bg-raised text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
    ].join(" ");
  };

  const onClick = () => api.openBookmarks();
  button.addEventListener("click", onClick);
  render(api.snapshot());
  const unsubscribe = api.subscribe(render);

  return () => {
    unsubscribe();
    button.removeEventListener("click", onClick);
    button.remove();
  };
}
