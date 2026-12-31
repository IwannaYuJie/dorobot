import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deliverSseFrame, openSseHeartbeat, type SseFanoutClient, type SseLifecycle } from "../sse-fanout.ts";
import { ReplayBuffer, type ReplayFrame } from "./sse-replay.ts";
import { helloFrame, replayFrame, streamFrame } from "./stream-frame.ts";

function cursorSeq(streamId: string, raw: string | null) {
  if (!raw) return null;
  const [stream, value, extra] = raw.split(":");
  if (stream !== streamId || extra !== undefined || !/^\d+$/.test(value)) return null;
  const seq = Number(value);
  return Number.isSafeInteger(seq) ? seq : null;
}

export function createStreamSession(buffer = new ReplayBuffer()) {
  const streamId = randomUUID().slice(0, 8);
  const configured = Number(process.env.OMB_SSE_HEARTBEAT_MS);
  const everyMs = Number.isFinite(configured) && configured > 0 ? configured : 15_000;
  let lastSeq = 0;
  let audienceChangedAt: number | undefined;

  function record(payload: Record<string, unknown>, member: object | null, person?: string) {
    const entry = replayFrame(streamId, lastSeq + 1, payload, member, person);
    lastSeq = entry.seq;
    buffer.push(entry);
    return entry;
  }

  function open<C extends SseFanoutClient>(req: IncomingMessage, res: ServerResponse, options: {
    clients: Set<C>;
    client: (close: SseLifecycle) => C;
    live: () => boolean;
    member: boolean;
    since: string | null;
    project: (client: C, frame: ReplayFrame) => string | null;
  }) {
    const header = req.headers["last-event-id"];
    const since = cursorSeq(streamId, (Array.isArray(header) ? header[0] : header) ?? options.since);
    const resumed = since !== null && since <= lastSeq && buffer.covers(since, lastSeq) &&
      !(options.member && audienceChangedAt !== undefined && since <= audienceChangedAt);
    const close = openSseHeartbeat(res, { everyMs, live: options.live, onClose: () => options.clients.delete(client) });
    const client = options.client(close);
    req.socket.setTimeout(0);
    req.on("close", close);
    res.once("close", close);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    if (deliverSseFrame(client, "hello", helloFrame(`${streamId}:${lastSeq}`, resumed)) === "disconnected") return;
    if (resumed) {
      for (const entry of buffer) {
        if (entry.seq <= since || !entry.payload) continue;
        const frame = options.project(client, entry);
        if (frame !== null && deliverSseFrame(client, entry.kind, frame) === "disconnected") return;
      }
    }
    options.clients.add(client);
  }

  return {
    record, open,
    encode: (seq: number, payload: object) => streamFrame(streamId, seq, payload),
    audienceChanged: () => { audienceChangedAt = lastSeq; },
  };
}
