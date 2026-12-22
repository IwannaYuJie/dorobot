import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreContext } from "@/state/store";
import type { SetupDetection } from "../../shared/setup-import";
import { AiAppsImportView, ImportSettings, type AiAppsImportViewProps } from "./ImportSettings";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const FOUND: SetupDetection = {
  skills: [{ name: "pdf", source: "claudeCode" }, { name: "review", source: "codex" }],
  tools: [{ name: "notion", source: "cursor" }],
};
const apps = (overrides: Partial<AiAppsImportViewProps> = {}) => text(renderToStaticMarkup(createElement(AiAppsImportView, {
  detection: FOUND, chosen: { skills: true, tools: true }, status: "idle", result: null, onChoose: vi.fn(), onBring: vi.fn(), ...overrides,
})));

describe("Settings → Import", () => {
  afterEach(() => vi.unstubAllGlobals());

  const render = (page: object) => {
    vi.stubGlobal("window", page);
    const value = { state: { config: {} }, dispatch: vi.fn() } as never;
    return renderToStaticMarkup(createElement(StoreContext.Provider, { value },
      createElement(ImportSettings, null, "Import backup")));
  };

  it("keeps the local desktop importer ahead of the backup row", () => {
    const markup = render({ ogb: { remoteClient: { active: false } } });
    expect(markup).toContain('data-import-section="apps"');
    expect(text(markup)).toContain("From your AI apps");
    expect(markup).toContain("Import backup");
    expect(markup).not.toMatch(/data-grok-move|Move from Grok Bot/);
  });

  it("keeps only the backup row in a browser and on a paired client", () => {
    for (const page of [{}, { ogb: { remoteClient: { active: true } } }]) {
      const markup = render(page);
      expect(markup).toContain("Import backup");
      expect(markup).not.toMatch(/data-import-section|From your AI apps|Move from Grok Bot/);
    }
  });

  it("offers the welcome step's rows, with its counts, sources and switched-off note", () => {
    const shown = apps();
    expect(shown).toContain("2 from Claude Code and Codex");
    expect(shown).toContain("1 MCP server from Cursor");
    expect(shown).toContain("Added switched off.");
    expect(shown).toContain("Bring them in");
  });

  it("says what happened: looking, nothing new, or the result", () => {
    expect(apps({ detection: undefined })).toContain("Looking on this computer…");
    expect(apps({ detection: { skills: [], tools: [] } })).toContain("Nothing new to bring in from your AI apps.");
    expect(apps({ result: { skills: { added: ["pdf"], present: [], skipped: [], filesLeftOut: 0, review: [] } } })).toContain("Added 1 skill.");
  });
});
