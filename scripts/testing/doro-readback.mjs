import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values: { base, out } } = parseArgs({ options: { base: { type: "string" }, out: { type: "string" } } });
assert(base && out, "Use --base <commit> --out <report directory>");
const root = resolve(import.meta.dirname, "../..");
const lab = process.env.LAB;
assert(lab, "Set LAB to the offline workbench");
const gitDir = join(lab, "base.git");
const temp = mkdtempSync(join(lab, "tmp", "readback-"));
const archive = join(temp, "base.tar");
const old = join(temp, "a");
const home = join(temp, "home");
const data = join(home, ".agent-data");
const report = { base, steps: [] };

function run(cwd, file, args, options = {}, expected = 0) {
  const child = spawnSync(file, args, { cwd, stdio: "inherit", ...options });
  if (child.error) throw child.error;
  assert.equal(child.status, expected, file + " exited with " + (child.signal ?? child.status));
}

async function sample(phase, previous) {
  const { default: assert } = await import("node:assert/strict");
  const { join } = await import("node:path");
  const { writeFileSync, mkdirSync, readFileSync } = await import("node:fs");
  const { Store } = await import("./server/store.ts");
  const { closeMessageDb } = await import("./server/message-db.ts");
  const { commandReceipt } = await import("./server/commands.ts");
  const { DATA_DIR } = await import("./server/config.ts");
  const { listQuickPhrases, createQuickPhrase, reorderQuickPhrases } = await import("./server/quick-phrases-store.ts");
  assert.equal(DATA_DIR, process.env.AGENT_DATA_DIR);
  const legacy = join(DATA_DIR, "legacy");
  const thread = "sample";
  const store = new Store(() => ({ instanceId: "offline", model: "sample" }));
  const ids = (items) => items.map((row) => row.id);
  const events = [];
  store.onChange((event) => {
    if (event.type === "message" && event.threadId === thread) events.push(event.message.id);
  });
  const digest = (turnId) => ({ role: "bot", kind: "digest", turnId, text: "sample " + turnId });
  const oldAppend = (id) => store.appendMessage(thread, digest(id), { kind: "digest.append", key: thread + ":" + id });
  const rows = () => store.messagesFor(thread);
  const version = (dir) => JSON.parse(readFileSync(join(dir, "quick-phrases.json"), "utf8")).version;
  const phrases = async (dir) => (await listQuickPhrases(dir)).map(({ id, order, content }) => ({ id, order, content }));
  const page = (all) => {
    const cursor = all.at(-1);
    const before = store.messagesBefore(thread, cursor, 2);
    assert.deepEqual(ids(before.messages), all.slice(-3, -1));
    assert.equal(before.activeLeafId, cursor);
    assert.equal(before.hasMore, all.length > 3);
    assert.equal(store.messagesBefore(thread, "unknown", 2), null);
    return { cursor, previous: ids(before.messages), hasMore: before.hasMore };
  };
  if (previous) {
    page(previous.messages);
    assert.deepEqual(ids(rows()), previous.messages);
    assert.deepEqual(await phrases(DATA_DIR), previous.v1);
    assert.deepEqual(await phrases(legacy), previous.legacy);
  }
  if (phase === "A-write") {
    store.appendMessage(thread, { role: "user", kind: "text", text: "one" });
    store.appendMessage(thread, { role: "bot", kind: "text", text: "two" });
    oldAppend("a");
    assert.deepEqual(events, ids(rows()));
    assert.equal(events.length, 3);
    await createQuickPhrase(DATA_DIR, { content: "north" });
    const { phrases: pair } = await createQuickPhrase(DATA_DIR, { content: "south" });
    mkdirSync(legacy);
    writeFileSync(join(legacy, "quick-phrases.json"), JSON.stringify([...pair].reverse()));
    assert.equal(version(legacy), undefined);
    assert.deepEqual(await phrases(legacy), await phrases(DATA_DIR));
  } else if (phase === "A-read") {
    const receipt = commandReceipt("digest.append", thread + ":cut");
    assert.equal(receipt.result.id, previous.messages.at(-1));
    assert.equal(oldAppend("cut").id, receipt.result.id);
    assert.equal(oldAppend("b").id, previous.messages.at(-2));
    assert.deepEqual(ids(rows()), previous.messages);
    assert.deepEqual(events, []);
    assert.equal(version(legacy), 1);
    assert.deepEqual(rows().map((row) => row.text), ["one", "two", "sample a", "sample b", "sample cut"]);
    assert.deepEqual(previous.v1.map((item) => item.content), ["south", "north"]);
  } else {
    const { createMessageCommands } = await import("./server/host/message-commands.ts");
    const commands = createMessageCommands(store.appendMessage.bind(store));
    const append = (id) => commands.appendDigest(thread, digest(id));
    assert.equal(append("a").id, previous.messages[2]);
    assert.deepEqual(events, []);
    if (phase === "B-write") {
      assert.equal(version(legacy), undefined);
      const saved = append("b");
      assert.deepEqual(append("b"), saved);
      assert.deepEqual(events, [saved.id]);
      const reversed = ids(previous.v1).reverse();
      await reorderQuickPhrases(DATA_DIR, reversed);
      await reorderQuickPhrases(legacy, reversed);
      assert.deepEqual(ids(await phrases(DATA_DIR)), reversed);
      assert.deepEqual((await phrases(legacy)).map((p) => p.order), [0, 1]);
      assert.deepEqual(await phrases(DATA_DIR), await phrases(legacy));
    } else {
      const saved = append("cut");
      assert.deepEqual(events, [saved.id]);
      const messages = [...previous.messages, saved.id];
      writeFileSync(process.env.RESULT, JSON.stringify({ phase, events, messages, page: page(messages),
        v1: previous.v1, legacy: previous.legacy, legacyFormat: 1 }));
      process.exit(73);
    }
  }
  const messages = ids(rows());
  assert.equal(new Set(messages).size, messages.length);
  assert.equal(version(DATA_DIR), 1);
  const result = {
    phase, messages, events, page: page(messages), v1: await phrases(DATA_DIR), legacy: await phrases(legacy),
    legacyFormat: version(legacy) ?? "array",
  };
  if (phase === "A-read") result.reconciled = messages.at(-1);
  closeMessageDb();
  writeFileSync(process.env.RESULT, JSON.stringify(result));
}

function step(cwd, phase, expected = 0) {
  const result = join(temp, phase + ".json");
  const previous = report.steps.at(-1);
  run(cwd, process.execPath, ["--input-type=module", "-"], {
    env: { ...process.env, HOME: home, TMPDIR: join(lab, "tmp"), AGENT_DATA_DIR: data, RESULT: result, NODE_ENV: "test" },
    stdio: ["pipe", "inherit", "inherit"],
    input: `await (${sample.toString()})(${JSON.stringify(phase)}, ${JSON.stringify(previous)});`,
  }, expected);
  const entry = JSON.parse(readFileSync(result, "utf8"));
  report.steps.push({ ...entry, exit: expected });
  console.log(phase, "exit", expected, "messages", entry.messages.length, "events", entry.events.length);
}

try {
  mkdirSync(old);
  mkdirSync(data, { recursive: true });
  run(lab, "git", ["--git-dir=" + gitDir, "archive", "--format=tar", "--output=" + archive, base]);
  run(old, "tar", ["-xf", archive]);
  rmSync(archive);
  run(old, "pnpm", ["--filter", ".", "install", "--offline", "--frozen-lockfile", "--ignore-scripts",
    "--store-dir", join(lab, "store"), "--package-import-method=copy", "--child-concurrency=1"]);
  step(old, "A-write");
  step(root, "B-write");
  step(root, "B-interrupted", 73);
  step(old, "A-read");
  report.passed = true;
} finally {
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
}
