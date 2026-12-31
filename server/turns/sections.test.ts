import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ContextPart, ContextSurface, RecallRequest } from "../../shared/plugin-api/context.ts";
import { createToolBridge } from "../drivers/agents-bridge.ts";
import { availableTools } from "../drivers/agents-catalog.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import { CaptureBuffer } from "../memory-capture.ts";
import { beginMemoryTurn, endMemoryTurn, flushMemoryJournal, readMemoryJournal } from "../memory-journal.ts";
import { withRecalled } from "../recall.ts";
import { loadBundledSkills, renderSkillInstructions, selectBundledSkills, snapshotSkillInstructions } from "../skill-library.ts";
import { botPersona, buildSystemPrompt } from "../system-prompt.ts";
import { ensureWorkspace, readMemoryFile, SESSION_SEARCH_SYSTEM_PROMPT, writeMemoryFile } from "../workspace.ts";
import { knowledgeParts, recallSection, turnSections } from "./sections.ts";

const bot = { id: "sections-test", name: "Kiwi" };
const persona = botPersona(bot);
const task = "Create a verification skill for the orchard project 🍊";
const search = { id: "recall", label: "Recall", text: SESSION_SEARCH_SYSTEM_PROMPT };
const request: RecallRequest = { surface: "direct", message: task, conversations: true };
const surfaces: ContextSurface[] = ["preview", "direct", "room"];
const common: ContextPart[] = [search, { id: "files", label: "File locations", text: " /orchard" }];
const variants: ContextPart[] = [
  { id: "setup", label: "Setup preview", surface: "preview", text: " Setup preview." },
  { id: "assignment", label: "Teammate task", surface: "direct", text: " 任务" },
  { id: "people", label: "People", surface: "room", text: " Kiwi, Lee" },
];

it("uses the same ordered parts and phase definitions, with named surface differences", () => {
  const snapshots = surfaces.map(surface => turnSections(surface, {
    persona, soul: "保留语气", parts: [...common, ...variants],
  }));
  const shared = snapshots.map(prompt => prompt.sections.filter(section => !section.surface));
  expect(shared[0]).toEqual(shared[1]);
  expect(shared[0]).toEqual(shared[2]);
  expect(snapshots.map(prompt => prompt.sections.filter(s => s.surface).map(s => s.id)))
    .toEqual([["setup"], ["assignment"], ["people"]]);
  for (const [i, snapshot] of snapshots.entries()) {
    const legacy = buildSystemPrompt(persona, "保留语气", [...common, { ...variants[i]!, surface: undefined }]);
    for (const key of ["text", "stable", "volatile"] as const) expect(snapshot[key]).toBe(legacy[key]);
    expect(snapshot.sections.reduce((n, s) => n + s.bytes, 0)).toBe(Buffer.byteLength(snapshot.text));
    expect(snapshot.stable).toContain("session_search");
    expect(snapshot.volatile).toContain("/orchard");
  }
});

it.each(surfaces)("pins %s skills and enabled section versions without leaking disabled content", surface => {
  const skills = loadBundledSkills();
  const select = () => selectBundledSkills(task, ["skillAuthoring"], skills);
  const [selected] = select();
  expect(selected!.manifest.id).toBe("create-verification-skill");
  const part = { id: "weather", version: "1.0.0", label: "Weather", text: " 雨", enabled: true, phase: "volatile" } as const;
  const source: ContextPart = { ...part };
  const take = () => turnSections(surface, { persona, soul: "", parts: [search, source,
    ...knowledgeParts(surface, { memory: " Notes ", skillsIndex: " Index", instructions: snapshotSkillInstructions(select()) }),
  ] });
  const first = take();
  const original = renderSkillInstructions(select());
  expect(first.volatile).toContain(original);
  expect(first.volatile).toContain(surface === "room" ? "\nNotes" : " Notes ");
  expect(first.stable).toContain(" Index");
  selected!.manifest.version = source.version = "1.1.0";
  selected!.instructions = "New guidance";
  source.text = " 晴";
  const next = take();
  expect(next.volatile).toContain("New guidance");
  expect(next.volatile).toContain(" 晴");
  source.enabled = selected!.manifest.defaultEnabled = false;
  const disabled = take();
  expect(disabled.text).not.toMatch(/New guidance| 晴|create-verification-skill/);
  expect(disabled.sections.some(s => s.id === "weather" || s.skillId)).toBe(false);
  expect(disabled.stable).toBe(first.stable);
  expect(first.sections.find(s => s.id === "weather")).toMatchObject(part);
  expect(first.volatile).toContain(original);
  expect(Object.isFrozen(first.sections)).toBe(true);
  expect(first.sections.every(s => Object.isFrozen(s))).toBe(true);
});

it("submits each identified capture once per bot and thread, preserving pending restart work", () => {
  const onFlush = vi.fn();
  const buffer = new CaptureBuffer({ quietMs: () => 60000, maxTurns: 4, onFlush });
  const turn = { person: task, bot: "Noted", turnId: "a" };
  buffer.add("one", "chat", turn);
  buffer.add("one", "chat", { ...turn });
  buffer.flush("chat");
  buffer.add("one", "chat", turn);
  buffer.flushAll();
  expect(onFlush).toHaveBeenCalledTimes(1);
  expect(onFlush.mock.calls[0]![0].turns).toEqual([turn]);
  buffer.add("two", "chat", turn);
  buffer.add("one", "room", turn);
  const pending = buffer.drain();
  expect(pending).toHaveLength(2);
  for (const batch of pending) buffer.add(batch.botId, batch.threadId, batch.turns[0]!);
  buffer.flushAll();
  expect(onFlush).toHaveBeenCalledTimes(3);
  buffer.add("one", "chat", { person: task, bot: "Noted" });
  buffer.add("one", "chat", { person: task, bot: "Noted" });
  expect(buffer.drain()[0]!.turns).toHaveLength(2);
});

describe("optional recall executor", () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-package-"));
  const key = { id: "recall", kind: "executor", version: "1.0.0" } as const;
  const source = join(dir, key.id, key.version);
  const catalog = createExtensionCatalog(join(dir, "catalog"), probeEntry);
  const next = { ...key, version: "1.1.0" };
  const note = "果园的任务记录";
  beforeAll(() => {
    execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "recall", "--out", dir]);
    catalog.stage(source, key);
    const file = join(source, "manifest.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version: next.version }));
    catalog.stage(source, next);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(surfaces)("loads the built package for %s and leaves session search in the stable prompt", async surface => {
    await catalog.activate(key);
    const lookup = vi.fn(async () => note);
    const extra = await recallSection(catalog, { ...request, surface }, lookup);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(task, surface === "direct", expect.any(AbortSignal));
    expect(extra).toEqual({ id: "auto-recall", version: key.version, text: note, bytes: Buffer.byteLength(note) });
    const prompt = turnSections(surface, { persona, soul: "", parts: common });
    expect(prompt.text).not.toContain(note);
    expect(withRecalled(extra!.text, task)).toBe(note + "\n\n" + task);
    expect(prompt.stable).toContain("session_search");
  });

  it("respects a direct turn without history and does no lookup for an empty message or a disabled package", async () => {
    await catalog.activate(key);
    const lookup = vi.fn(async () => "");
    expect(await recallSection(catalog, { ...request, conversations: false }, lookup)).toBeUndefined();
    expect(await recallSection(catalog, { ...request, message: "  " }, lookup)).toBeUndefined();
    catalog.disable("executor", key.id);
    expect(await recallSection(catalog, request, lookup)).toBeUndefined();
    expect(lookup).toHaveBeenCalledExactlyOnceWith(task, false, expect.any(AbortSignal));
  });

  it("drops an in-flight result on disable or cancellation and discards a failed or timed-out lookup", async () => {
    await catalog.activate(key);
    expect(await recallSection(catalog, request, async () => {
      catalog.disable("executor", key.id);
      return note;
    })).toBeUndefined();
    await catalog.activate(key);
    const abort = new AbortController();
    expect(await recallSection(catalog, request, async () => {
      abort.abort();
      return note;
    }, { signal: abort.signal })).toBeUndefined();
    expect(await recallSection(catalog, request, async () => { throw new Error("offline"); })).toBeUndefined();
    let finish!: (note: string) => void;
    const lookup = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    expect(await recallSection(catalog, request, lookup, { timeoutMs: 700 })).toBeUndefined();
    finish(note);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect((await recallSection(catalog, request, async () => note))?.text).toBe(note);
  });

  it.each(["exit", "timeout"])("isolates worker %s and keeps the authorized tool definitions reachable", async mode => {
    const version = mode === "exit" ? "2.0.0" : "2.1.0";
    const file = join(source, "manifest.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version }));
    writeFileSync(join(source, "index.mjs"), `
      export function check() { return true; }
      process.on("message", ({ type }) => {
        if (type === "dispose") process.disconnect();
        if (type === "invoke" && "${mode}" === "exit") process.exit(17);
      });
    `);
    const candidate = { ...key, version };
    catalog.stage(source, candidate);
    await catalog.activate(candidate);
    const lookup = vi.fn(async () => note);
    const tools = availableTools({ botId: bot.id, skillAuthoring: true, sharedComputers: false, voiceNotes: false, cloudHome: false, chief: false });
    const before = JSON.stringify(tools);
    const result = await recallSection(catalog, request, lookup, { timeoutMs: 500 });
    expect(result).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(withRecalled(result?.text ?? "", task)).toBe(task);
    expect(JSON.stringify(tools)).toBe(before);
    const bridge = createToolBridge(tools);
    expect(bridge.listed.map(tool => tool.name)).toContain("memory_update");
    const response = await bridge.find({ query: "session_search" });
    expect(JSON.parse(response.text).matches[0].name).toBe("session_search");
  });

  it("keeps the in-flight version through rollback and records one host write", async () => {
    await catalog.activate(next);
    ensureWorkspace(bot.id);
    beginMemoryTurn(bot.id, "orchard");
    writeMemoryFile(bot.id, note);
    expect(endMemoryTurn("orchard")).toHaveLength(1);
    expect(endMemoryTurn("orchard")).toEqual([]);
    const current = await recallSection(catalog, request, async () => {
      await catalog.rollback(key);
      return note;
    });
    expect(current?.version).toBe(next.version);
    expect((await recallSection(catalog, request, async () => note))?.version).toBe(key.version);
    expect(current?.text).toBe(note);
    await flushMemoryJournal(bot.id);
    expect(readMemoryJournal(bot.id).filter(entry => entry.threadId === "orchard")).toHaveLength(1);
    expect(readMemoryFile(bot.id).text).toContain(note);
  });
});
