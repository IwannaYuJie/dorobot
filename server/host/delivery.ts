import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DeliveryReceipt, DeliveryRecord, DeliveryTarget, DeliveryTicket } from "../../shared/plugin-api/delivery.ts";

export const DELIVERY_APPEND = "delivery.append";

export function ensureDeliveryTable(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deliveries (
      deliveryId TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      target TEXT NOT NULL,
      sourceKind TEXT NOT NULL,
      sourceId TEXT NOT NULL,
      threadId TEXT,
      attempt INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      outcome TEXT,
      result TEXT
    );
    CREATE INDEX IF NOT EXISTS deliveries_open ON deliveries(status) WHERE status <> 'success';
  `);
}

export function deliveryId({ channel, target }: DeliveryTarget, kind: DeliveryRecord["sourceKind"], sourceId: string) {
  return createHash("sha256").update(JSON.stringify([channel, target, kind, sourceId])).digest("hex");
}

function record(db: DatabaseSync, destination: DeliveryTarget, kind: DeliveryRecord["sourceKind"], sourceId: string, threadId: string | null) {
  const id = deliveryId(destination, kind, sourceId);
  db.prepare(`INSERT INTO deliveries (deliveryId, channel, target, sourceKind, sourceId, threadId)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(deliveryId) DO NOTHING`)
    .run(id, destination.channel, destination.target, kind, sourceId, threadId);
  return id;
}

export function messageDeliveryCommand(threadId: string, actionId: string, { channel, target }: DeliveryTarget) {
  return { kind: DELIVERY_APPEND, key: JSON.stringify([threadId, actionId, channel, target]) };
}

export function recordMessageDelivery(db: DatabaseSync, key: string, committed: string) {
  const [threadId, , channel, target] = JSON.parse(key);
  record(db, { channel, target }, "message", JSON.parse(committed).id, threadId);
}

export function deliveryLedger(db: DatabaseSync) {
  function recordCall(callId: string, destination: DeliveryTarget) {
    return record(db, destination, "call", callId, null);
  }

  function get(id: string) {
    return db.prepare("SELECT * FROM deliveries WHERE deliveryId = ?").get(id) as DeliveryRecord | undefined;
  }

  function unresolved() {
    return db.prepare("SELECT * FROM deliveries WHERE status <> 'success' ORDER BY rowid").all() as unknown as DeliveryRecord[];
  }

  /** Claim immediately before handoff. A missing receipt after a restart must not cause a resend. */
  function claim(id: string) {
    return db.prepare(`UPDATE deliveries SET status = 'review', attempt = attempt + 1, outcome = NULL, result = NULL
      WHERE deliveryId = ? AND status = 'pending' RETURNING deliveryId, attempt`).get(id) as DeliveryTicket | undefined;
  }

  function settle({ deliveryId, attempt, outcome, result }: DeliveryReceipt) {
    const status = outcome === "success" ? "success" : outcome === "unsent" ? "pending" : "review";
    const update = db.prepare(`UPDATE deliveries SET status = ?, outcome = ?, result = ?
      WHERE deliveryId = ? AND attempt = ? AND status = 'review'
        AND (outcome IS NULL OR ? = 'success' OR (outcome = 'unknown' AND ? = 'accepted'))`);
    return update.run(status, outcome, result ?? null, deliveryId, attempt, outcome, outcome).changes === 1;
  }

  return { recordCall, get, unresolved, claim, settle };
}
