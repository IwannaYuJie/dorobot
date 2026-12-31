import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import type { ExecutorRequest, ExecutorResponse, ExecutorValue } from "../../shared/plugin-api/executor.ts";

export function check() { return true; }

if (process.send) {
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "manifest.json"), "utf8"));
  const send = (response: ExecutorResponse) => process.send!(response);
  const result = (requestId: string, value: ExecutorValue) => send({ type: "result", requestId, ok: true, value });
  const waiting = new Map<string, ExecutorValue>();

  process.on("message", (request: ExecutorRequest) => {
    const { requestId, type } = request;
    if (type === "dispose") {
      result(requestId, true);
      process.disconnect!();
    } else if (type === "cancel") {
      waiting.delete(requestId);
      send({ type: "result", requestId, ok: false, error: "Cancelled" });
    } else if (type === "invoke") {
      const { method, input } = request;
      const value = { version, input, pid: process.pid };
      switch (method) {
        case "check": result(requestId, check()); break;
        case "exit": process.exit(17); break;
        case "environment": result(requestId, Object.keys(process.env)); break;
        case "delayed": {
          const gate = watch(import.meta.dirname, (_change, file) => {
            if (file !== "finish") return;
            gate.close();
            result(requestId, value);
          });
          send({ type: "event", requestId, value });
          break;
        }
        case "hold":
          waiting.set(requestId, value);
          send({ type: "event", requestId, value });
          break;
        case "finish":
          for (const [id, saved] of waiting) result(id, saved);
          waiting.clear();
          result(requestId, true);
          break;
        case "notify":
          send({ type: "event", requestId, value });
          send({ type: "receipt", requestId, value });
          result(requestId, value);
          break;
        default: result(requestId, value);
      }
    }
  });
}
