import type { ExecutorEvent, ExecutorValue } from "../../../shared/plugin-api/executor.ts";
import { createExtensionCatalog } from "./catalog.ts";
import { startExecutor, type InvokeOptions } from "./process.ts";
import { extensionSelection } from "./selection.ts";

type Worker = ReturnType<typeof startExecutor>;
interface Running {
  worker: Worker;
  refs: number;
  version: string;
  id: string;
}

const key = (id: string, version: string) => ({ kind: "executor" as const, id, version });

export function createExtensionRuntime(root: string) {
  const running = new Map<string, Running>();
  const children = new Set<Worker>();
  const selection = extensionSelection(root);
  const candidates = new Map<string, symbol>();
  let closing = false;

  function start(entry: string) {
    const worker = startExecutor(entry);
    children.add(worker);
    void worker.closed.then(() => children.delete(worker));
    return worker;
  }

  const catalog = createExtensionCatalog(root, async ({ entry }) => {
    const worker = start(entry);
    const deadline = setTimeout(() => void worker.dispose(), 5000);
    let clean: boolean;
    try {
      if (await worker.invoke("check", null) !== true) throw new Error("Extension check failed");
    } finally {
      clearTimeout(deadline);
      clean = await worker.dispose();
    }
    if (!clean) throw new Error("Extension startup did not complete");
  });

  async function activate(id: string, version: string) {
    if (closing) throw new Error("Extension runtime closing");
    const candidate = Symbol();
    candidates.set(id, candidate);
    try {
      await catalog.check(key(id, version));
      if (candidates.get(id) !== candidate) throw new Error("Extension selection changed");
      selection.select("executor", id, version);
    } finally {
      if (candidates.get(id) === candidate) candidates.delete(id);
    }
  }

  function disable(id: string) {
    candidates.delete(id);
    catalog.disable("executor", id);
  }

  function acquire(id: string) {
    if (closing) throw new Error("Extension runtime closing");
    const version = catalog.current("executor", id);
    if (!version) throw new Error("Extension disabled: " + id);
    const { entry } = catalog.installed(key(id, version));
    let live = running.get(entry);
    if (!live) {
      const worker = start(entry);
      live = { worker, refs: 0, id, version };
      running.set(entry, live);
      void worker.closed.then(() => {
        if (running.get(entry)?.worker === worker) running.delete(entry);
      });
    }
    const instance = live;
    function release() {
      if (--instance.refs !== 0) return;
      if (running.get(entry) === instance) running.delete(entry);
      void instance.worker.dispose();
    }
    instance.refs++;
    return { instance, release };
  }

  async function invoke(id: string, method: string, input: ExecutorValue, options: InvokeOptions = {}) {
    options.signal?.throwIfAborted();
    const { instance, release } = acquire(id);
    const onEvent = async (event: ExecutorEvent) => {
      instance.refs++;
      try { await options.onEvent?.(event); }
      finally { release(); }
    };
    try {
      return await instance.worker.invoke(method, input, { signal: options.signal, onEvent });
    } finally {
      release();
    }
  }

  function status() {
    return [...running.values()].map(({ id, version, refs, worker }) => ({ id, version, refs, pid: worker.pid }));
  }

  async function idle() {
    await Promise.all([...children].map(worker => worker.closed));
  }

  async function close() {
    closing = true;
    candidates.clear();
    const deadline = setTimeout(() => {
      for (const worker of children) void worker.dispose();
    }, 6000);
    try { await idle(); }
    finally { clearTimeout(deadline); }
  }

  return {
    stage: (source: string, id: string, version: string) => catalog.stage(source, key(id, version)),
    current: (id: string) => catalog.current("executor", id),
    activate, rollback: activate, disable, invoke, status, idle, close,
  };
}
