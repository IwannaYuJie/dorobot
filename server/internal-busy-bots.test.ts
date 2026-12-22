import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { buildBusyBotsPayload, isStrictLoopbackRequest } from "./internal-busy-bots.ts";

function fakeReq(overrides: {
  remoteAddress?: string;
  remoteFamily?: string;
  headers?: Record<string, string | undefined>;
} = {}): IncomingMessage {
  return {
    socket: {
      remoteAddress: overrides.remoteAddress,
      remoteFamily: overrides.remoteFamily ?? (overrides.remoteAddress ? "IPv4" : undefined),
    },
    headers: overrides.headers ?? { host: "127.0.0.1:8799" },
  } as unknown as IncomingMessage;
}

describe("isStrictLoopbackRequest", () => {
  it("allows direct 127.0.0.1, ::1, and IPv4-mapped loopback non-browser requests", () => {
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:8799" } }))).toBe(true);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "::1", headers: { host: "[::1]:8799" } }))).toBe(true);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "::ffff:127.0.0.1", headers: { host: "localhost:8799" } }))).toBe(true);
  });

  it("rejects remote peers, IPC sockets, reverse-proxy headers, non-loopback hosts, and browser probes", () => {
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "10.0.0.42", headers: { host: "127.0.0.1:8799" } }))).toBe(false);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: undefined, remoteFamily: undefined, headers: { host: "127.0.0.1:8799" } }))).toBe(false);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:8799", "x-forwarded-for": "1.2.3.4" } }))).toBe(false);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:8799", "x-real-ip": "1.2.3.4" } }))).toBe(false);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "example.com" } }))).toBe(false);
    expect(isStrictLoopbackRequest(fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:8799", "sec-fetch-site": "cross-site" } }))).toBe(false);
  });
});

describe("buildBusyBotsPayload", () => {
  it("returns idle when no bots, tasks, active turns, or rooms are busy", () => {
    const payload = buildBusyBotsPayload({
      bots: [
        { id: "b1", name: "Project Lead", busy: false, tasks: [{ busy: false }] },
        { id: "b2", name: "排版员", busy: false },
      ],
      groups: [{ id: "g1", name: "研发群", busyBotId: null }],
      isBotActive: () => false,
    });
    expect(payload).toEqual({ ok: true, idle: true, busyCount: 0, busyBots: [] });
  });

  it("aggregates busy bots across main thread, secondary tasks, active turns, and room speakers without duplicates", () => {
    const payload = buildBusyBotsPayload({
      bots: [
        { id: "b1", name: "插画师", busy: true },
        { id: "b2", name: "编辑", busy: false, tasks: [{ busy: true }] },
        { id: "b3", name: "审稿员", busy: false },
        { id: "b4", name: "主持人", busy: false },
        { id: "b5", name: "记录员", busy: false },
      ],
      groups: [
        { id: "g1", name: "主群", busyBotId: "b1" },
        { id: "g2", name: "协作群", busyBotId: "b4" },
      ],
      isBotActive: (id) => id === "b3",
    });
    expect(payload).toEqual({
      ok: true,
      idle: false,
      busyCount: 4,
      busyBots: [
        { id: "b1", name: "插画师" },
        { id: "b2", name: "编辑" },
        { id: "b3", name: "审稿员" },
        { id: "b4", name: "主持人" },
      ],
    });
  });
});
