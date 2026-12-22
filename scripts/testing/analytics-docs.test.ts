import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8").replace(/\r\n/g, "\n");

describe("docs/analytics.md", () => {
  it("does not expose a usage reporting option or start a daily snapshot", () => {
    expect(read("src/App.tsx")).not.toMatch(/initAnalytics|useUsageSnapshot/);
    expect(read("src/components/settings/pages/AppPages.tsx")).not.toMatch(/AnalyticsRow|settings\.general\.privacy/);
  });

  it("is the page the docs site shows", () => {
    const docs = read("docs/analytics.md");
    const site = read("apps/docs/content/docs/security/analytics.mdx");
    expect(site.slice(site.indexOf("\n---\n", 3) + "\n---\n".length)).toBe(docs.slice(docs.indexOf("\n") + 1));
  });
});
