import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb, getMessageDb, readMessage } from "../message-db.ts";
import { Store } from "../store.ts";
import { resetTestDataDir } from "../testing/cleanup.ts";
import { createTurnSettlement } from "../turns/settle.ts";
import { deliveryId, deliveryLedger } from "./delivery.ts";
import { createMessageCommands } from "./message-commands.ts";

const destination = { channel: "sample", target: "local" };
const draft = { role: "bot", kind: "text", text: "sample answer" } as const;
const createStore = () => new Store(() => ({ instanceId: "offline", model: "sample" }));
const ledger = () => deliveryLedger(getMessageDb());

beforeEach(() => {
  closeMessageDb();
  resetTestDataDir(DATA_DIR);
});

it("commits only requested deliveries before publication, preserving fields, parent order and command replay", () => {
  const store = createStore();
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const before = store.appendMessage("t", { ...draft, role: "user" });
  commands.appendDigest("other", { role: "bot", kind: "digest", turnId: "a", text: "local" });
  expect(ledger().unresolved()).toEqual([]);
  const events: unknown[] = [];
  store.onChange(change => {
    if (change.type !== "message") return;
    events.push([change.message.id, getMessageDb().isTransaction, ledger().unresolved().length]);
  });
  const saved = commands.appendForDelivery("t", "action", draft, destination);
  expect(commands.appendForDelivery("t", "action", { ...draft, text: "again" }, destination)).toEqual(saved);
  const after = store.appendMessage("t", { ...draft, text: "after" });
  expect(store.messagesFor("t").map(message => message.id)).toEqual([before.id, saved.id, after.id]);
  expect(readMessage("t", saved.id)).toEqual({ ...draft, id: saved.id, at: saved.at, parentId: before.id });
  expect(events).toEqual([[saved.id, false, 1], [after.id, false, 1]]);
  expect(ledger().unresolved()).toMatchObject([{
    ...destination, deliveryId: saved.deliveryId, sourceKind: "message", sourceId: saved.id, threadId: "t", status: "pending",
  }]);
});

it("rolls the message, active leaf and command receipt back if the pending record cannot be written", () => {
  const store = createStore();
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const before = store.appendMessage("t", draft);
  const changes = vi.fn();
  store.onChange(changes);
  const db = getMessageDb();
  db.exec("CREATE TEMP TRIGGER stop_record BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'fixture stop'); END");
  const append = () => commands.appendForDelivery("t", "retry", draft, destination);
  expect(append).toThrow(/fixture stop/);
  expect(changes).not.toHaveBeenCalled();
  expect(db.prepare("SELECT id FROM messages").all()).toEqual([{ id: before.id }]);
  expect(db.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = 't'").get()?.active_leaf_id).toBe(before.id);
  expect(db.prepare("SELECT key FROM command_receipts WHERE kind = 'delivery.append'").all()).toEqual([]);
  expect(ledger().unresolved()).toEqual([]);
  db.exec("DROP TRIGGER stop_record");
  const saved = append();
  expect(readMessage("t", saved.id)?.parentId).toBe(before.id);
});

function interrupt(handoff: boolean) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
    cwd: join(import.meta.dirname, "../.."),
    env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_ENV: "test", AGENT_DATA_DIR: DATA_DIR,
      OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1" },
    encoding: "utf8",
    input: `
      import { Store } from "./server/store.ts";
      import { getMessageDb } from "./server/message-db.ts";
      import { deliveryLedger } from "./server/host/delivery.ts";
      import { createMessageCommands } from "./server/host/message-commands.ts";
      const store = new Store(() => ({ instanceId: "offline", model: "sample" }));
      const commands = createMessageCommands(store.appendMessage.bind(store));
      const saved = commands.appendForDelivery("t", "a", ${JSON.stringify(draft)}, ${JSON.stringify(destination)});
      if (${handoff}) {
        const take = deliveryLedger(getMessageDb()).claim(saved.deliveryId);
        if (!take) throw new Error("Missing claim");
        process.stdout.write("handed off");
      }
      process.exit(73);
    `,
  });
  expect(child.status, child.stderr).toBe(73);
  expect(child.stdout.includes("handed off")).toBe(handoff);
}

it("resumes an interrupted commit once across two recovery readers", () => {
  interrupt(false);
  const [row] = ledger().unresolved();
  expect(row.status).toBe("pending");
  expect(readMessage("t", row.sourceId)?.text).toBe(draft.text);
  const other = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const peer = deliveryLedger(other);
    expect(peer.unresolved()).toEqual([row]);
    const tickets = [peer.claim(row.deliveryId), ledger().claim(row.deliveryId)].filter(Boolean);
    expect(tickets).toEqual([{ deliveryId: row.deliveryId, attempt: 1 }]);
    expect(ledger().get(row.deliveryId)?.status).toBe("review");
  } finally { other.close(); }
});

it("leaves a missing acknowledgement for review through restart and counts a late success once", () => {
  interrupt(true);
  const [row] = ledger().unresolved();
  expect(row).toMatchObject({ status: "review", attempt: 1 });
  expect(ledger().claim(row.deliveryId)).toBeUndefined();
  const book = vi.fn();
  const receipt = { deliveryId: row.deliveryId, attempt: row.attempt, outcome: "success", result: "receipt" } as const;
  expect(createTurnSettlement().settleDelivery(receipt, book)).toBe(true);
  closeMessageDb();
  expect(createTurnSettlement().settleDelivery({ ...receipt, result: "duplicate" }, book)).toBe(false);
  expect(book).toHaveBeenCalledTimes(1);
  expect(ledger().get(row.deliveryId)).toMatchObject({ status: "success", result: "receipt" });
  expect(ledger().unresolved()).toEqual([]);
  expect(ledger().claim(row.deliveryId)).toBeUndefined();
});

it.each(["accepted", "unknown"] as const)("does not resend %s results when switching back to the previous sender", outcome => {
  const store = createStore();
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const id = commands.recordCallDelivery("call", destination);
  const ticket = ledger().claim(id)!;
  const book = vi.fn();
  const previous = createTurnSettlement();
  expect(createTurnSettlement().settleDelivery({ ...ticket, outcome, result: "waiting" }, book)).toBe(true);
  closeMessageDb();
  expect(commands.recordCallDelivery("call", destination)).toBe(id);
  expect(ledger().get(id)).toMatchObject({ status: "review", result: "waiting", outcome });
  expect(previous.settleDelivery({ ...ticket, outcome: "unsent" }, book)).toBe(false);
  expect(ledger().claim(id)).toBeUndefined();
  expect(book).not.toHaveBeenCalled();
  expect(previous.settleDelivery({ ...ticket, outcome: "success" }, book)).toBe(true);
  expect(book).toHaveBeenCalledOnce();
});

it("uses the existing call ID, separates sources and targets and retries only confirmed unsent work", () => {
  const store = createStore();
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const id = commands.recordCallDelivery("job", destination);
  expect(commands.recordCallDelivery("job", destination)).toBe(id);
  expect(deliveryId(destination, "message", "job")).not.toBe(id);
  expect(deliveryId({ ...destination, target: "another" }, "call", "job")).not.toBe(id);
  expect(deliveryId({ ...destination, channel: "another" }, "call", "job")).not.toBe(id);
  expect(ledger().unresolved()).toHaveLength(1);
  const first = ledger().claim(id)!;
  const book = vi.fn();
  const { settleDelivery } = createTurnSettlement();
  expect(settleDelivery({ ...first, outcome: "unsent", result: "offline" }, book)).toBe(true);
  closeMessageDb();
  expect(ledger().get(id)).toMatchObject({ status: "pending", result: "offline" });
  const second = ledger().claim(id)!;
  expect(second.attempt).toBe(2);
  expect(settleDelivery({ ...first, outcome: "unsent" }, book)).toBe(false);
  expect(ledger().claim(id)).toBeUndefined();
  expect(book).not.toHaveBeenCalled();
  expect(settleDelivery({ ...second, outcome: "success" }, book)).toBe(true);
  expect(book).toHaveBeenCalledOnce();
});
