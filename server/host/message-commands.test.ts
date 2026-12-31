import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { commandReceipt } from "../commands.ts";
import { closeMessageDb, readMessage } from "../message-db.ts";
import { createQuickPhrase, listQuickPhrases, reorderQuickPhrases } from "../quick-phrases-store.ts";
import { Store } from "../store.ts";
import { resetTestDataDir } from "../testing/cleanup.ts";
import { createMessageCommands } from "./message-commands.ts";
import { parsePhraseDocument, phraseDocument } from "./phrase-document.ts";

beforeEach(() => {
  closeMessageDb();
  resetTestDataDir(DATA_DIR);
});
afterEach(() => closeMessageDb());

const draft = { kind: "digest", role: "bot", turnId: "turn", text: "result" } as const;

it("publishes only committed messages and retains the old digest and compaction keys", () => {
  const store = new Store(() => ({ instanceId: "offline", model: "test" }));
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const committed: unknown[] = [];
  store.onChange((change) => {
    if (change.type !== "message") return;
    committed.push(readMessage(change.threadId, change.message.id)?.id);
  });
  const digest = commands.appendDigest("t", draft);
  expect(Object.keys(digest).sort()).toEqual(["at", "id"]);
  expect(commands.appendDigest("t", { ...draft, text: "retry" })).toEqual(digest);
  expect(commandReceipt("digest.append", "t:turn")?.result).toMatchObject({ ...digest, text: "result" });
  const summary = { summary: "done", firstKeptId: digest.id, foldedThroughId: "previous", tokensBefore: 20, by: "person" as const };
  const compact = commands.appendCompaction("t", digest.id, summary);
  expect(commands.appendCompaction("t", digest.id, summary)).toEqual(compact);
  expect(commandReceipt("compaction.append", `t:${digest.id}:${digest.id}`)?.result).toMatchObject(compact);
  expect(committed).toEqual([digest.id, compact.id]);
  expect(store.messagesBefore("t", compact.id, 1)?.messages.map((row) => row.id)).toEqual([digest.id]);
  expect(commands.appendDigest("other", draft).id).not.toBe(digest.id);
});

it("keeps the single committed row when a subscriber fails", () => {
  const store = new Store(() => ({ instanceId: "offline", model: "test" }));
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    store.onChange(() => { throw new Error("offline"); });
    const result = commands.appendDigest("t", draft);
    expect(commands.appendDigest("t", draft)).toEqual(result);
    expect(store.messagesFor("t").map((row) => row.id)).toEqual([result.id]);
    expect(error).toHaveBeenCalledTimes(1);
  } finally {
    error.mockRestore();
  }
});

it("reads both phrase formats with stable ordering and ignores duplicate ids", () => {
  const row = { content: " sample ", order: 3, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const legacy = [{ ...row, id: "b" }, { ...row, id: "a" }, { ...row, id: "a" }, null];
  const parsed = parsePhraseDocument(legacy);
  expect(parsed.map(({ id, order, content }) => [id, order, content])).toEqual([["a", 0, "sample"], ["b", 1, "sample"]]);
  const doc = phraseDocument(parsed);
  expect(doc.version).toBe(1);
  expect(parsePhraseDocument(doc)).toEqual(parsed);
  expect(legacy[0]?.order).toBe(3);
});

it("serializes overlapping edits and reads and replaces the versioned document", async () => {
  const a = createQuickPhrase(DATA_DIR, { content: "first" });
  const b = createQuickPhrase(DATA_DIR, { content: "second" });
  const list = await listQuickPhrases(DATA_DIR);
  expect(list).toEqual([(await a).phrase, (await b).phrase]);
  const sorted = await reorderQuickPhrases(DATA_DIR, [list[1].id]);
  expect(sorted.map((item) => item.content)).toEqual(["second", "first"]);
  expect(JSON.parse(readFileSync(join(DATA_DIR, "quick-phrases.json"), "utf8"))).toEqual({ version: 1, phrases: sorted });
  expect(readdirSync(DATA_DIR).some((name) => name.endsWith(".tmp"))).toBe(false);
});
