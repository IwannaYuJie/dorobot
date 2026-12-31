import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

import { SSE_MAX_BUFFERED_BYTES, type SseFanoutClient } from "../sse-fanout.ts";
import { ReplayBuffer } from "./sse-replay.ts";
import { createStreamSession } from "./stream-session.ts";

const clients = new Set<SseFanoutClient>();
afterEach(() => {
  for (const client of clients) client.close();
  vi.restoreAllMocks();
});

function connect(host: ReturnType<typeof createStreamSession>, options: {
  header?: string;
  since?: string;
  member?: boolean;
  slow?: boolean;
} = {}) {
  const req = new IncomingMessage(new Socket());
  if (options.header) req.headers["last-event-id"] = options.header;
  const res = new ServerResponse(req);
  const chunks: string[] = [];
  vi.spyOn(res, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return !options.slow;
  });
  vi.spyOn(res, "end").mockReturnValue(res);
  const destroy = vi.spyOn(res, "destroy").mockReturnValue(res);
  if (options.slow) Object.defineProperty(res, "writableLength", {
    get: () => chunks.length >= 2 ? SSE_MAX_BUFFERED_BYTES + 1 : 0,
  });
  host.open(req, res, {
    clients, live: () => true, member: !!options.member, since: options.since ?? null,
    client: (close) => ({ res, backpressured: false, close, abort: close.abort }),
    project: (_, entry) => {
      if (entry.person && entry.person !== "reader") return null;
      return options.member ? entry.clientFrame : entry.frame;
    },
  });
  const hello = JSON.parse(chunks[0].slice(6)) as { kind: string; cursor: string; resumed: boolean };
  return { req, res, chunks, hello, destroy };
}

function start(host: ReturnType<typeof createStreamSession>) {
  const { req, hello } = connect(host);
  req.emit("close");
  expect(hello).toEqual({ kind: "hello", cursor: expect.stringMatching(/^[0-9a-f]{8}:0$/), resumed: false });
  return hello.cursor;
}

function message(host: ReturnType<typeof createStreamSession>, id: string) {
  const payload = { kind: "message", id };
  return host.record(payload, payload);
}

it("prefers the header and replays the exact ordered suffix after hello, excluding live-only slots", () => {
  const host = createStreamSession();
  const since = start(host);
  const stream = since.split(":")[0];
  message(host, "first");
  host.record({ kind: "screen" }, null);
  const second = message(host, "second");
  host.record({ kind: "power" }, null);
  const third = message(host, "third");
  const writeHead = vi.spyOn(ServerResponse.prototype, "writeHead");
  const { chunks, hello } = connect(host, { header: stream + ":1", since });
  expect(writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ "content-type": "text/event-stream" }));
  expect(hello).toEqual({ kind: "hello", cursor: stream + ":5", resumed: true });
  expect(chunks).toEqual([`data: ${JSON.stringify(hello)}\n\n`, second.frame, third.frame]);
  expect(second.frame).toBe(`id: ${stream}:3\ndata: {"kind":"message","id":"second","seq":3}\n\n`);
  expect(connect(host, { since: hello.cursor }).chunks).toHaveLength(1);
});

it("sends no partial history for an expired cursor with no overlap, but honors the exact retained boundary", () => {
  const host = createStreamSession(new ReplayBuffer(2));
  const since = start(host);
  message(host, "old");
  message(host, "gap");
  const a = message(host, "new-a");
  const b = message(host, "new-b");
  const expired = connect(host, { since });
  expect(expired.hello.resumed).toBe(false);
  expect(expired.chunks).toHaveLength(1);
  const retained = connect(host, { since: since.slice(0, -1) + "2" });
  expect(retained.hello.resumed).toBe(true);
  expect(retained.chunks.slice(1)).toEqual([a.frame, b.frame]);
});

it("requires a snapshot for an older process even with a current query, and for impossible positions", () => {
  const old = start(createStreamSession());
  const host = createStreamSession();
  const since = start(host);
  message(host, "current");
  for (const header of [old, since + ":1", since.slice(0, -1) + "99", "invalid"]) {
    const { hello, chunks } = connect(host, { header, since });
    expect(hello.resumed).toBe(false);
    expect(chunks).toHaveLength(1);
  }
});

it("selects the member view and rechecks audience changes without falling back to the admin stream", () => {
  const host = createStreamSession();
  const since = start(host);
  const config = host.record({ kind: "config", private: true }, { kind: "config" }, "reader");
  const admin = host.record({ kind: "private" }, null);
  host.record({ kind: "private" }, { kind: "private" }, "another");
  const reader = connect(host, { since, member: true });
  expect(reader.chunks.slice(1)).toEqual([config.clientFrame]);
  expect(config.clientFrame).not.toBe(config.frame);
  host.audienceChanged();
  message(host, "later");
  expect(connect(host, { since: reader.hello.cursor, member: true }).hello.resumed).toBe(false);
  expect(connect(host, { since }).chunks.slice(1, 3)).toEqual([config.frame, admin.frame]);
});

it("removes a disconnected reader once and does not register one aborted during replay", () => {
  const host = createStreamSession();
  const since = start(host);
  const { req, res } = connect(host);
  expect(clients.size).toBe(1);
  req.emit("close");
  res.emit("close");
  expect(res.end).toHaveBeenCalledTimes(1);
  expect(clients.size).toBe(0);
  message(host, "first");
  message(host, "second");
  const slow = connect(host, { since, slow: true });
  expect(slow.destroy).toHaveBeenCalledTimes(1);
  expect(slow.chunks).toHaveLength(2);
  expect(clients.size).toBe(0);
});
