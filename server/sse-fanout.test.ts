import { createServer, type ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createBotBroadcasts } from "./host/bot-broadcasts.ts";
import { deliverSseFrame, openSseHeartbeat, SSE_MAX_BUFFERED_BYTES, type SseFanoutClient } from "./sse-fanout.ts";

type TestClient = SseFanoutClient & { drains: (() => void)[] };

function fakeClient(resOverrides: Partial<SseFanoutClient["res"]> = {}): TestClient {
  const drains: (() => void)[] = [];
  return {
    backpressured: false,
    drains,
    close: () => {},
    abort: vi.fn(),
    res: {
      writableLength: 0,
      write: () => true,
      once: (_event: "drain", listener: () => void) => drains.push(listener),
      ...resOverrides,
    },
  };
}

describe("bot broadcasts", () => {
  it("sends one complete final task list to a slow client across a burst of five changes", async () => {
    const tasks = Array.from({ length: 1_177 }, (_, i) => ({ threadId: String(i), title: "x".repeat(800) }));
    const frames: string[] = [];
    const client = fakeClient({
      write(frame) {
        client.res.writableLength += Buffer.byteLength(frame);
        frames.push(frame);
        return false;
      },
    });
    const broadcasts = createBotBroadcasts((id) => {
      const frame = `data: ${JSON.stringify({ kind: "bot", bot: { id, tasks } })}\n\n`;
      deliverSseFrame(client, "bot", frame);
    });
    for (let i = 0; i < 5; i++) {
      tasks[i].title = String(i).repeat(800);
      broadcasts.changed("worker");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(frames).toHaveLength(1);
    expect(client.res.writableLength * 5).toBeGreaterThan(SSE_MAX_BUFFERED_BYTES);
    expect(client.res.writableLength).toBeLessThan(SSE_MAX_BUFFERED_BYTES);
    expect(client.abort).not.toHaveBeenCalled();
    expect(JSON.parse(frames[0].slice(6)).bot).toEqual({ id: "worker", tasks });
  });

  it("keeps the first position of each bot and all intervening frames through microtasks", async () => {
    const sent: string[] = [];
    let version = 1;
    const broadcasts = createBotBroadcasts((id) => sent.push(id + version));
    broadcasts.ordered(() => sent.push("before"));
    expect(sent).toEqual(["before"]);
    broadcasts.changed("a");
    broadcasts.ordered(() => sent.push("routine.run"));
    broadcasts.changed("b");
    broadcasts.ordered(() => sent.push("message"));
    await Promise.resolve();
    version++;
    broadcasts.changed("a");
    broadcasts.ordered(() => sent.push("message.patch"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toEqual(["before", "a2", "routine.run", "b2", "message", "message.patch"]);
  });

  it("starts a new batch after a cursor boundary", async () => {
    const sent: string[] = [];
    const broadcasts = createBotBroadcasts((id) => sent.push(id));
    broadcasts.changed("a");
    broadcasts.flush();
    expect(sent).toEqual(["a"]);
    broadcasts.changed("a");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toEqual(["a", "a"]);
  });

  it("drains once on shutdown without leaving a scheduled broadcast", () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      const broadcasts = createBotBroadcasts((id) => sent.push(id));
      broadcasts.changed("a");
      broadcasts.ordered(() => sent.push("message"));
      broadcasts.close();
      broadcasts.changed("b");
      expect(sent).toEqual(["a", "message", "b"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("deliverSseFrame", () => {
  it("sends normally while write() returns true", () => {
    const client = fakeClient();
    expect(deliverSseFrame(client, "message", "frame-a")).toBe("sent");
    expect(client.backpressured).toBe(false);
  });

  it("marks the client backpressured when write() returns false, without dropping that frame", () => {
    const client = fakeClient({ write: () => false });
    expect(deliverSseFrame(client, "message", "frame-a")).toBe("sent");
    expect(client.backpressured).toBe(true);
  });

  it("drops a replaceable screen frame once backpressured, but never drops a durable event", () => {
    const written: string[] = [];
    const client = fakeClient({
      write: (chunk: string) => {
        written.push(chunk);
        return false;
      },
    });

    expect(deliverSseFrame(client, "screen", "screen-1")).toBe("sent");
    expect(client.backpressured).toBe(true);

    expect(deliverSseFrame(client, "screen", "screen-2")).toBe("dropped");

    expect(deliverSseFrame(client, "message", "message-1")).toBe("sent");

    expect(written).toEqual(["screen-1", "message-1"]);
  });

  it("resumes screen frames once the socket drains", () => {
    // A single screen frame exceeds the 16 KB highWaterMark, so even a healthy client's write() returns false.
    let full = true;
    const client = fakeClient({ write: () => !full });

    expect(deliverSseFrame(client, "screen", "screen-1")).toBe("sent");
    expect(client.backpressured).toBe(true);
    expect(deliverSseFrame(client, "screen", "screen-2")).toBe("dropped");
    expect(client.drains).toHaveLength(1);

    full = false;
    for (const drain of client.drains) drain();

    expect(client.backpressured).toBe(false);
    expect(deliverSseFrame(client, "screen", "screen-3")).toBe("sent");
  });

  it("queues one drain listener per backpressure episode, not per frame", () => {
    const client = fakeClient({ write: () => false });

    deliverSseFrame(client, "message", "message-1");
    deliverSseFrame(client, "message", "message-2");
    deliverSseFrame(client, "message", "message-3");

    expect(client.backpressured).toBe(true);
    expect(client.drains).toHaveLength(1);
  });

  it("treats a throwing write() as a dead connection", () => {
    const client = fakeClient({
      write: () => {
        throw new Error("socket hang up");
      },
    });
    expect(deliverSseFrame(client, "message", "message-1")).toBe("disconnected");
    expect(client.abort).toHaveBeenCalledOnce();
  });

  it("aborts when a single write pushes the buffer over the limit", () => {
    const client = fakeClient({
      write: () => {
        client.res.writableLength = SSE_MAX_BUFFERED_BYTES + 1;
        return false;
      },
    });
    expect(deliverSseFrame(client, "message", "large-frame")).toBe("disconnected");
    expect(client.abort).toHaveBeenCalledOnce();
  });
});

describe("openSseHeartbeat", () => {
  const opened: { close(): void }[] = [];
  afterEach(() => {
    for (const each of opened.splice(0)) each.close();
  });

  /** A response whose client never reads, so ending it leaves bytes queued and the request never sees "close". */
  async function stalledStream() {
    const server = createServer();
    const response = new Promise<ServerResponse>((resolve) => server.once("request", (_req, res) => resolve(res)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const socket: Socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    opened.push({ close: () => { socket.destroy(); server.closeAllConnections(); server.close(); } });
    socket.pause();
    socket.write("GET /api/events HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    const res = await response;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${"x".repeat(16 * 1024 * 1024)}\n\n`);
    const errors: Error[] = [];
    const writesAfterEnd: string[] = [];
    const write = res.write.bind(res) as (chunk: string) => boolean;
    res.write = ((chunk: string) => {
      if (res.writableEnded) writesAfterEnd.push(chunk);
      return write(chunk);
    }) as typeof res.write;
    return { res, errors, writesAfterEnd, recordErrors: () => res.on("error", (error) => errors.push(error)) };
  }

  it("stops and leaves before ending the response when the session stops being live, with the socket still open", async () => {
    const stream = await stalledStream();
    const live = false;
    const onClose = vi.fn(() => expect(stream.res.writableEnded).toBe(false));
    openSseHeartbeat(stream.res, { everyMs: 10, live: () => live, onClose });
    stream.recordErrors();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await sleep(60);
    expect(stream.res.writableEnded).toBe(true);
    expect(stream.res.writableFinished).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(stream.writesAfterEnd).toEqual([]);
    expect(stream.errors).toEqual([]);
  });

  it("never writes after another path ended the response while its socket stayed open", async () => {
    const stream = await stalledStream();
    const onClose = vi.fn();
    openSseHeartbeat(stream.res, { everyMs: 10, live: () => true, onClose });
    stream.recordErrors();
    stream.res.end();
    await sleep(60);
    expect(stream.res.writableFinished).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(stream.writesAfterEnd).toEqual([]);
    expect(stream.errors).toEqual([]);
  });

  it("keeps the process up when a write on the response fails", async () => {
    const stream = await stalledStream();
    const onClose = vi.fn();
    const close = openSseHeartbeat(stream.res, { everyMs: 1000, live: () => true, onClose });
    stream.res.end();
    stream.res.write("late frame\n\n");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    close();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("destroys a client past the buffer bound only after it left the fanout and its heartbeat stopped", async () => {
    const stream = await stalledStream();
    const fanout = new Set<SseFanoutClient>();
    let liveChecks = 0;
    const onClose = vi.fn(() => fanout.delete(client));
    const atDestroy: { inFanout: boolean; closes: number; liveChecks: number }[] = [];
    const destroy = stream.res.destroy.bind(stream.res);
    stream.res.destroy = ((error?: Error) => {
      atDestroy.push({ inFanout: fanout.has(client), closes: onClose.mock.calls.length, liveChecks });
      return destroy(error);
    }) as typeof stream.res.destroy;
    const close = openSseHeartbeat(stream.res, { everyMs: 10, live: () => ++liveChecks > 0, onClose });
    const client: SseFanoutClient = {
      res: stream.res,
      backpressured: false,
      close,
      abort: close.abort,
    };
    fanout.add(client);
    stream.recordErrors();
    // How much of a stalled socket's queue stays in writableLength is up to the OS (Windows hands all 16 MiB to the kernel), so the response reports past the bound.
    Object.defineProperty(stream.res, "writableLength", { value: SSE_MAX_BUFFERED_BYTES + 1 });

    if (deliverSseFrame(client, "message", "data: durable\n\n") === "disconnected") client.abort();

    expect(atDestroy).toEqual([{ inFanout: false, closes: 1, liveChecks }]);
    const checksAtEnd = liveChecks;
    client.close();
    client.close();
    await sleep(60);
    expect(atDestroy).toHaveLength(1);
    expect(onClose).toHaveBeenCalledOnce();
    expect(liveChecks).toBe(checksAtEnd);
    expect(stream.res.writableFinished).toBe(false);
    expect(stream.writesAfterEnd).toEqual([]);
    expect(stream.errors).toEqual([]);
  });

  it.each(["before", "during"] as const)("aborts when a heartbeat %s its write crosses the buffer limit", (phase) => {
    vi.useFakeTimers();
    const events = new EventEmitter();
    const onClose = vi.fn();
    const res = {
      writableLength: phase === "before" ? SSE_MAX_BUFFERED_BYTES + 1 : SSE_MAX_BUFFERED_BYTES,
      writableEnded: false,
      destroyed: false,
      write: vi.fn(() => { res.writableLength++; return false; }),
      end: vi.fn(() => { res.writableEnded = true; }),
      destroy: vi.fn(() => { expect(onClose).toHaveBeenCalledOnce(); res.destroyed = true; }),
      on: events.on.bind(events),
    };
    const close = openSseHeartbeat(res, { everyMs: 10, live: () => true, onClose });
    try {
      vi.advanceTimersByTime(10);
      expect(res.destroy).toHaveBeenCalledOnce();
      expect(res.write).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
      vi.advanceTimersByTime(100);
      expect(res.write).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
      close();
      close.abort();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      close.abort();
      vi.useRealTimers();
    }
  });

  it("keeps the abort path and asynchronous error handler after graceful close", () => {
    const events = new EventEmitter();
    const onClose = vi.fn();
    const res = {
      writableLength: 1,
      writableEnded: false,
      destroyed: false,
      write: vi.fn(() => false),
      end: vi.fn(() => { res.writableEnded = true; }),
      destroy: vi.fn(() => { expect(onClose).toHaveBeenCalledOnce(); res.destroyed = true; }),
      on: events.on.bind(events),
    };
    const close = openSseHeartbeat(res, { everyMs: 10, live: () => true, onClose });
    close();
    expect(res.end).toHaveBeenCalledOnce();
    expect(res.destroy).not.toHaveBeenCalled();
    expect(() => events.emit("error", new Error("late asynchronous write failure"))).not.toThrow();
    close.abort();
    close();
    expect(res.destroy).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
