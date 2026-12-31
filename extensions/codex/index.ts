import type { ExecutorRequest } from "../../shared/plugin-api/executor.ts";
import type { CodexHost, CodexPackage } from "../../server/host/extensions/codex-provider.ts";

export const hostModules: Partial<CodexHost> = {};

export async function check() {
  const { CodexDriver } = await import("../../server/drivers/codex.ts");
  return CodexDriver.driverKind === "codex";
}

export function open(host: CodexHost): CodexPackage {
  Object.assign(hostModules, host);
  return {
    cursorFormat: "codex-thread-id",
    async create(input, expectedCli) {
      const { CodexDriver } = await import("../../server/drivers/codex.ts");
      return CodexDriver.create(input, expectedCli);
    },
  };
}

if (process.send && import.meta.main) process.on("message", async (request: ExecutorRequest) => {
  const { requestId } = request;
  if (request.type === "cancel") return;
  if (request.type === "dispose") {
    process.send?.({ type: "result", requestId, ok: true, value: true });
    process.disconnect?.();
    return;
  }
  try {
    if (request.type !== "invoke" || request.method !== "check") throw new Error("Unknown Codex method");
    process.send?.({ type: "result", requestId, ok: true, value: await check() });
  } catch (error) {
    process.send?.({ type: "result", requestId, ok: false, error: String(error) });
  }
});
