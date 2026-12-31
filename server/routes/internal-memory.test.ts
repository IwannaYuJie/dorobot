import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { botMemoryUpdate } from "../memory-forget.ts";
import { appendMemoryLog } from "../workspace.ts";
import { handleInternalMemory, memoryCommand } from "./internal-memory.ts";

vi.mock("../memory-forget.ts", () => ({ botMemoryUpdate: vi.fn() }));
vi.mock("../workspace.ts", () => ({ appendMemoryLog: vi.fn() }));

function fixture(owner = true) {
  return {
    readInternalBody: vi.fn(async () => ({ action: "prefer", text: "note" })),
    ownersWrite: <T>(write: () => T) => write(), source: () => "thread", layer: () => "layer",
    aboutMe: { forget: vi.fn() }, prefer: vi.fn(() => null), onOwnerForget: vi.fn(),
    ownersAsk: vi.fn(() => owner), reply: vi.fn(),
  };
}

it("leaves other paths and methods alone and keeps both writes after all existing gates", () => {
  expect(memoryCommand("GET", "/api/internal/memory")).toBeUndefined();
  expect(memoryCommand("POST", "/api/internal/memory/log/")).toBeUndefined();
  expect(memoryCommand("POST", "/api/internal/memory")).toBe("update");
  expect(memoryCommand("POST", "/api/internal/memory/log")).toBe("log");
  const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  let at = -1;
  for (const marker of ['if (path.startsWith("/api/internal/"))', "const readInternalBody =", "if (!internalCapabilityIsActive(",
    "memoryCommand(method, path)", "cloudHomeOwnTurnRefusal(", "internalSender.memoryEnabled === false",
    "cloudGuestDriven(", "!roomFeedsBot(", "handleInternalMemory(command,", 'path === "/api/internal/browser/mcp"']) {
    const next = src.indexOf(marker, at + 1);
    expect(next, marker).toBeGreaterThan(at);
    at = next;
  }
});

it.each([true, false])("preserves conflict replies and owner callbacks for owner=%s", async owner => {
  const ctx = fixture(owner);
  const result = { ok: false, code: "conflict", error: "changed" } as const;
  vi.mocked(botMemoryUpdate).mockReturnValueOnce(result);
  await handleInternalMemory("update", ctx);
  expect(ctx.readInternalBody).toHaveBeenCalledOnce();
  expect(ctx.prefer).toHaveBeenCalledOnce();
  expect(botMemoryUpdate).toHaveBeenLastCalledWith("layer", { action: "prefer", text: "note" }, {
    source: "thread", aboutMe: owner ? ctx.aboutMe : null, prefer: null, onOwnerForget: owner ? ctx.onOwnerForget : undefined,
  });
  expect(ctx.reply).toHaveBeenCalledWith(409, result);
});

it("answers log writes only once and never requests profile data", async () => {
  const ctx = fixture();
  const result = { ok: true, file: "journal", line: "note" } as const;
  vi.mocked(appendMemoryLog).mockReturnValueOnce(result);
  await handleInternalMemory("log", ctx);
  expect(appendMemoryLog).toHaveBeenLastCalledWith("layer", "note", { source: "thread" });
  expect(ctx.ownersAsk).not.toHaveBeenCalled();
  expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(200, result);
});

it.each(["update", "log"] as const)("retains invalid input and expired turn handling for %s", async command => {
  const ctx = fixture();
  const bad = { ok: false, code: "invalid", error: "invalid" } as const;
  if (command === "log") vi.mocked(appendMemoryLog).mockReturnValueOnce(bad);
  else vi.mocked(botMemoryUpdate).mockReturnValueOnce(bad);
  await handleInternalMemory(command, ctx);
  expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(400, bad);
  ctx.readInternalBody.mockRejectedValueOnce(Object.assign(new Error("expired"), { status: 401 }));
  await expect(handleInternalMemory(command, ctx)).rejects.toMatchObject({ status: 401 });
  expect(ctx.reply).toHaveBeenCalledOnce();
});
