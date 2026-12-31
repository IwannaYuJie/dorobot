import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, resolve as absolute } from "node:path";
import type { ExecutorEvent, ExecutorRequest, ExecutorResponse, ExecutorValue } from "../../../shared/plugin-api/executor.ts";

export interface InvokeOptions {
  signal?: AbortSignal;
  onEvent?: (event: ExecutorEvent) => void | Promise<void>;
}

interface Pending {
  resolve: (value: ExecutorValue) => void;
  reject: (error: Error) => void;
  onEvent?: InvokeOptions["onEvent"];
}

export function startExecutor(entry: string) {
  const child = fork(absolute(entry), [], {
    cwd: dirname(entry), env: {}, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const pending = new Map<string, Pending>();
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  let disposing: string | undefined;
  let disposed = false;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;

  function fail(error: Error) {
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  }

  function send(request: ExecutorRequest) {
    child.send(request, (error: Error | null) => {
      if (error) pending.get(request.requestId)?.reject(error);
    });
  }

  function receive(message: ExecutorResponse) {
    const job = pending.get(message.requestId);
    if (message.type === "result") {
      if (message.requestId === disposing) disposed = message.ok;
      if (message.ok) job?.resolve(message.value);
      else job?.reject(new Error(message.error));
      pending.delete(message.requestId);
    } else if (job?.onEvent) {
      Promise.resolve().then(() => job.onEvent?.(message)).catch(error => console.warn("Extension event failed", error));
    }
  }

  child.on("message", receive);
  child.on("error", fail);
  child.once("close", (code, signal) => {
    ended = true;
    clearTimeout(timer);
    child.off("message", receive);
    child.off("error", fail);
    fail(new Error("Extension exited: " + (signal ?? code)));
    finish();
  });

  async function invoke(method: string, input: ExecutorValue, options: InvokeOptions = {}) {
    if (ended || disposing) throw new Error("Extension has stopped");
    const { signal, onEvent } = options;
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const cancel = () => send({ type: "cancel", requestId });
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await new Promise<ExecutorValue>((resolve, reject) => {
        pending.set(requestId, { resolve, reject, onEvent });
        send({ type: "invoke", requestId, method, input });
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
      pending.delete(requestId);
    }
  }

  async function dispose() {
    if (!ended && !disposing) {
      disposing = randomUUID();
      timer = setTimeout(() => child.kill("SIGKILL"), 1000);
      if (child.connected) send({ type: "dispose", requestId: disposing });
    }
    await closed;
    return disposed && child.exitCode === 0;
  }

  return { pid: child.pid, invoke, dispose, closed };
}
