import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runControlOmb } from "../../../scripts/control-omb.ts";
import type { QuickPhrase } from "../../../shared/quick-phrases.ts";
import { createExtensionHost } from "../../boot/extensions.ts";
import { runPhraseCommand } from "../../boot/phrase-routes.ts";
import * as ports from "../../testing/ports.ts";
import { launchRestartableServer } from "../../testing/restartable-server.ts";
import { openSse, type SseRecorder } from "../../testing/sse.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";

const dir = mkdtempSync(join(tmpdir(), "phrase-packages-"));
const first = { id: "quick-phrases", kind: "executor", version: "1.0.0" } as const;
const next = { ...first, version: "1.0.1" };
const source = join(dir, first.id, first.version);
beforeAll(() => {
  execFileSync(process.execPath, ["scripts/build-doro-executor.mjs", first.id, "--out", dir]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("runs the packaged API with two event streams, legacy data and a real chat while uninstalled", async () => {
  const [start, end] = (process.env.OMB_TEST_PORTS ?? "23960-23989").split("-").map(Number);
  const free = ports.freePortBlock;
  const range = vi.spyOn(ports, "freePortBlock").mockImplementation(offsets => free(offsets, start, end - start));
  const server = await launchRestartableServer({ scripted: true }).finally(() => range.mockRestore());
  const base = "/api/quick-phrases";
  async function api(method: string, path: string, body?: unknown, status = 200) {
    const response = await fetch(server.url + path, {
      method, headers: { origin: server.url, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const result = await response.json() as { phrases: QuickPhrase[]; phrase: QuickPhrase };
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  }
  const change = (action: string) => api("POST", "/api/extensions/quick-phrases/" + action, first);
  const streams: SseRecorder[] = [];
  try {
    console.info("Phrase fixture", server.port);
    const file = join(server.dataDir, "quick-phrases.json");
    const row = { content: " sample ", order: 2, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    writeFileSync(file, JSON.stringify([{ ...row, id: "b" }, { ...row, id: "a" }, { ...row, id: "a" }, null]));
    createExtensionCatalog(join(server.dataDir, "extensions"), probeEntry).stage(source, first);
    await change("activate");
    const original = await api("GET", base);
    expect(original.phrases).toMatchObject([{ id: "a", order: 0, content: "sample" }, { id: "b", order: 1 }]);
    for (let i = 0; i < 2; i++) streams.push(await openSse(server.url + "/api/events"));
    expect(await api("POST", base, { content: "a".repeat(65536) }, 400)).toEqual({ error: "Invalid JSON body." });
    expect(await api("POST", base, [], 400)).toEqual({ error: "JSON object required." });
    expect(await api("PATCH", base + "/a", { content: " " }, 400)).toMatchObject({ code: "empty_content" });
    expect(await api("DELETE", base + "/absent", undefined, 404)).toMatchObject({ code: "not_found" });
    expect(await api("PUT", base + "/reorder", { ids: [1] }, 400)).toMatchObject({ code: "invalid_order" });
    const { phrase } = await api("POST", base, { content: "first\r\nline" }, 201);
    expect(phrase).toMatchObject({ title: "first", content: "first\nline" });
    const updated = (frame: { kind: string }) => frame.kind === "quick_phrases.updated";
    const [a, b] = await Promise.all(streams.map(stream => stream.until(updated)));
    expect(a.seq).toBe(b.seq);
    expect(streams.map(stream => stream.frames.filter(updated).length)).toEqual([1, 1]);
    await api("PATCH", base + "/a", { content: "edited" });
    await api("PUT", base + "/reorder", { ids: ["b", "b", "absent"] });
    const { phrases } = await api("DELETE", base + "/" + phrase.id);
    expect(phrases).toMatchObject([{ id: "b", order: 0 }, { id: "a", order: 1, content: "edited" }]);
    const bytes = readFileSync(file);
    expect(JSON.parse(bytes.toString())).toEqual({ version: 1, phrases });
    await change("disable");
    await api("POST", base, { content: "disabled" }, 503);
    await change("uninstall");
    await api("GET", base, undefined, 503);
    const { bot } = await runControlOmb(["new-bot", "--name", "Sample", "--url", server.url]) as {
      bot: { id: string; activeTaskId: string };
    };
    writeFileSync(server.planPath, JSON.stringify({ [bot.id]: {
      unmounted: true, script: [{ key: "answer", match: ["Count rows"], reply: "Seven rows." }],
    } }));
    const sent = await fetch(server.url + "/api/bots/" + bot.id + "/messages", {
      method: "POST", headers: { origin: server.url, "content-type": "application/json" },
      body: JSON.stringify({ text: "Count rows", threadId: bot.activeTaskId }),
    });
    expect(sent.ok).toBe(true);
    await streams[0].until(frame => frame.kind === "message" && frame.threadId === bot.activeTaskId
      && frame.message?.role === "bot" && frame.message.text === "Seven rows.", 30000);
    await change("restore");
    await api("GET", base, undefined, 503);
    await change("activate");
    expect(await api("GET", base)).toEqual({ phrases, max: 50 });
    expect(readFileSync(file)).toEqual(bytes);
    await api("PATCH", base + "/b", { content: "restored" });
  } finally {
    for (const stream of streams) stream.close();
    await server.close();
  }
}, 75000);

it("serializes overlapping edits on opposite sides of a version change", async () => {
  const home = mkdtempSync(join(tmpdir(), "phrase-switch-"));
  const host = createExtensionHost(home);
  try {
    const versions = createExtensionCatalog(join(home, "extensions"), probeEntry);
    versions.stage(source, first);
    const candidate = join(dir, next.id, next.version);
    cpSync(source, candidate, { recursive: true });
    const manifest = join(candidate, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), ...next }));
    versions.stage(candidate, next);
    await host.change("activate", first);
    const execute = host.phraseRoutes(vi.fn()).execute!;
    let ready!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const a = runPhraseCommand(home, async (method, input) => {
      const reply = await execute(method, input);
      ready();
      await gate;
      return reply;
    }, "POST", { content: "one" });
    await started;
    const b = runPhraseCommand(home, execute, "POST", { content: "two" });
    await host.change("activate", next);
    resume();
    expect((await a).status).toBe(201);
    expect((await b).body.phrases?.map(row => row.content)).toEqual(["one", "two"]);
    expect(host.current(first.id)).toBe(next.version);
    expect((await runPhraseCommand(home, execute, "GET")).body.phrases).toEqual((await b).body.phrases);
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});
