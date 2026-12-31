import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { EventBus } from "../harness/bus.ts";
import { importPresetStickerPack } from "../preset-stickers.ts";
import { applyStickerGate, createStickerDelivery } from "../sticker-gate.ts";
import { getStickerThreadState } from "../stickers-db.ts";
import { createTurnSettlement } from "../turns/settle.ts";
import { observeTurnFold } from "../turns/observe.ts";
import { createStickerData } from "./tool-data.ts";

const base = { threadId: "chat", turnId: "a", provider: "sample", createdAt: "2026-01-01T00:00:00Z" };
const answer = { ...base, type: "item.completed", itemType: "assistant_text", itemId: "1", text: "你好 【表情：抱抱】", eventId: "answer" } as const;
const done = { ...base, type: "turn.completed", eventId: "done", ok: true } as const;
let db: DatabaseSync;
let dir: string;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  dir = mkdtempSync(join(tmpdir(), "delivery-"));
  importPresetStickerPack(db, dir);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function replies(search: ReturnType<typeof createStickerData>["search"]) {
  const order: string[] = [];
  const bus = new EventBus(() => {});
  const options = (event: RuntimeEvent) => ({
    db, threadId: event.threadId, enabled: true, config: { enabled: true, frequency: "high" as const, packIds: [] },
    text: event.type === "item.completed" && event.itemType === "assistant_text" ? event.text : "",
  });
  const delivery = createStickerDelivery(options, search, event => bus.publish(event));
  observeTurnFold(bus, () => false, createTurnSettlement(), () => {}, event => {
    if (event.type === "item.completed") order.push(applyStickerGate(options(event), delivery.selected(event)).text);
    if (event.type === "turn.completed") order.push(event.threadId);
  });
  return { ...delivery, order };
}

it("keeps a delayed search ahead of completion and folds a repeated reply exactly once", async () => {
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const delivery = replies(async eligible => {
    await ready;
    return eligible.find(item => item.id === "preset_v2_hug");
  });
  delivery.send(answer);
  delivery.send({ ...answer, eventId: "repeat" });
  delivery.send(done);
  delivery.send({ ...done, threadId: "other" });
  expect(delivery.order).toEqual(["other"]);
  finish();
  await delivery.flush();
  expect(delivery.order).toEqual(["other", "你好\n{{sticker:preset_v2_hug}}", "chat"]);
  expect(getStickerThreadState(db, "chat").recent).toEqual(["preset_v2_hug"]);
});

it("retains text after a failed or disabled search and keeps known IDs and the next turn readable", async () => {
  const invoke = vi.fn(async () => { throw new Error("worker exited"); });
  const data = createStickerData(() => db, dir, { current: () => "1.0.0", invoke });
  const delivery = replies(data.search);
  delivery.send(answer);
  delivery.send(done);
  await delivery.flush();
  expect(delivery.order).toEqual(["你好", "chat"]);
  expect(invoke).toHaveBeenCalledTimes(1);
  const disabled = replies(createStickerData(() => db, dir, { current: () => undefined, invoke }).search);
  disabled.send({ ...answer, turnId: "b" });
  disabled.send({ ...answer, turnId: "c", text: "{{sticker:preset_working}}" });
  await disabled.flush();
  expect(disabled.order).toEqual(["你好", "{{sticker:preset_working}}"]);
  expect(invoke).toHaveBeenCalledTimes(1);
});
