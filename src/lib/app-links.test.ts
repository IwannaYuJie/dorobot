import { afterEach, describe, expect, it, vi } from "vitest";

import { openExternalLink, safeHttpUrl } from "./app-links";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("safeHttpUrl", () => {
  it("answers only a web address, so a server cannot hand the page a javascript: link", () => {
    expect(safeHttpUrl("https://example.com/key")).toBe("https://example.com/key");
    expect(safeHttpUrl("http://127.0.0.1:4100/api/published-pages/x/")).toBe("http://127.0.0.1:4100/api/published-pages/x/");
    for (const refused of ["javascript:alert(1)", "data:text/html,<script></script>", "mailto:a@b.c", "//evil.example", "not a url", "", null, undefined]) {
      expect(safeHttpUrl(refused)).toBeNull();
    }
  });
});

describe("openExternalLink", () => {
  it("is not handed to window.open in a browser unless it is a web address, an email draft or a note", async () => {
    const opened = vi.fn();
    vi.stubGlobal("window", { open: opened, location: { href: "http://127.0.0.1:4100/chat" } });

    await openExternalLink("javascript:alert(1)");
    await openExternalLink("data:text/html,<script></script>");
    await openExternalLink(" javascript:alert(1)");
    await openExternalLink("https://example.com/key");
    await openExternalLink("/api/published-pages/x/");
    await openExternalLink("mailto:a@b.c");
    await openExternalLink("obsidian://open?vault=notes");

    expect(opened.mock.calls.map(([url]) => url)).toEqual([
      "https://example.com/key",
      "http://127.0.0.1:4100/api/published-pages/x/",
      "mailto:a@b.c",
      "obsidian://open?vault=notes",
    ]);
    expect(opened).toHaveBeenCalledWith("https://example.com/key", "_blank", "noopener,noreferrer");
  });
});
