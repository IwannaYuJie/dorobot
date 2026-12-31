import { botMemoryUpdate } from "../memory-forget.ts";
import { appendMemoryLog } from "../workspace.ts";

type Options = Parameters<typeof botMemoryUpdate>[2];

export function memoryCommand(method: string, path: string) {
  if (method !== "POST") return;
  if (path === "/api/internal/memory") return "update";
  if (path === "/api/internal/memory/log") return "log";
}

// Only called after the original ownership, guest and room checks. The reader rechecks the turn after I/O.
export async function handleInternalMemory(command: "update" | "log", ctx: {
  readInternalBody: () => Promise<Parameters<typeof botMemoryUpdate>[1] & { text: string }>;
  ownersWrite: <T>(write: () => T) => T;
  layer: () => string;
  source: () => string;
  ownersAsk: () => boolean;
  aboutMe: Options["aboutMe"];
  prefer: () => Options["prefer"];
  onOwnerForget: Options["onOwnerForget"];
  reply: (status: number, result: unknown) => void;
}) {
  const body = await ctx.readInternalBody();
  if (command === "log") {
    const result = ctx.ownersWrite(() => appendMemoryLog(ctx.layer(), body.text, { source: ctx.source() }));
    return ctx.reply(result.ok ? 200 : 400, result);
  }
  const owner = ctx.ownersAsk();
  const result = ctx.ownersWrite(() => botMemoryUpdate(ctx.layer(), body, {
    source: ctx.source(), aboutMe: owner ? ctx.aboutMe : null,
    prefer: body?.action === "prefer" ? ctx.prefer() : null,
    onOwnerForget: owner ? ctx.onOwnerForget : undefined,
  }));
  return ctx.reply(result.ok ? 200 : result.code === "conflict" ? 409 : 400, result);
}
