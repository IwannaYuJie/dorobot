import type { ExecutorValue } from "../../shared/plugin-api/executor.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";
import { createExtensionCatalog, probeEntry } from "./extensions/catalog.ts";
import { startExecutor } from "./extensions/process.ts";

export interface Session {
  readonly resource: string;
  readonly version: string;
  readonly pid: number | undefined;
  readonly closed: Promise<void>;
  assertCurrent(): void;
  invoke(method: string, input: ExecutorValue): Promise<ExecutorValue>;
  release(): Promise<void>;
}

export type SessionExecutor = ReturnType<typeof createSessionExecutor>;

export function createSessionExecutor(root: string, resources: TurnResources) {
  const catalog = createExtensionCatalog(root, probeEntry);
  const active = new Map<string, { owner: TurnOwner; session?: Session }>();
  const children = new Set<Promise<void>>();

  function openIfEnabled(resource: string, owner: TurnOwner): Session | undefined {
    if (!resources.owns(resource, owner)) throw new Error("This turn does not own the session");
    const holder = resources.holder(resource)!;
    const previous = active.get(resource);
    if (previous?.owner === holder) return previous.session;
    if (previous) void previous.session?.release();

    const id = resource.startsWith("browser:") ? "browser-session" : "view-transport";
    const version = catalog.current("executor", id);
    if (!version) {
      active.set(resource, { owner: holder });
      return;
    }
    const { entry } = catalog.installed({ kind: "executor", id, version });
    const worker = startExecutor(entry);

    function assertCurrent() {
      if (active.get(resource)?.session !== session || resources.holder(resource) !== holder) throw new Error("Session released");
    }

    function detach() {
      if (active.get(resource)?.session !== session) return;
      active.delete(resource);
      if (resources.holder(resource) === holder) resources.releaseOne(resource, holder);
    }

    const session: Session = {
      resource, version, pid: worker.pid,
      closed: worker.closed.then(detach),
      assertCurrent,
      async invoke(method, input) {
        assertCurrent();
        const result = await worker.invoke(method, input);
        assertCurrent();
        return result;
      },
      release() {
        detach();
        void worker.dispose();
        return session.closed;
      },
    };
    active.set(resource, { owner: holder, session });
    children.add(session.closed);
    void session.closed.then(() => children.delete(session.closed));
    return session;
  }

  function open(resource: string, owner: TurnOwner) {
    const session = openIfEnabled(resource, owner);
    if (!session) {
      active.delete(resource);
      throw new Error("Extension disabled: " + (resource.startsWith("browser:") ? "browser-session" : "view-transport"));
    }
    return session;
  }

  function release(owner: TurnOwner, resource?: string) {
    for (const [key, binding] of active) {
      if (resource !== undefined && key !== resource) continue;
      if (binding.owner.threadId === owner.threadId && binding.owner.generation === owner.generation) {
        if (binding.session) void binding.session.release();
        else active.delete(key);
      }
    }
  }

  async function frame(resource: string, owner: TurnOwner, picture: { png: string; format: string }) {
    const session = openIfEnabled(resource, owner);
    if (!session) return picture;
    const value = await session.invoke("frame", picture);
    if (!value || typeof value !== "object" || Array.isArray(value) || value.type !== "frame" ||
      typeof value.data !== "string" || typeof value.format !== "string") throw new Error("Invalid view frame");
    return { png: value.data, format: value.format };
  }

  async function close() {
    for (const { session } of active.values()) void session?.release();
    active.clear();
    await Promise.all(children);
  }

  return { open, openIfEnabled, frame, release, close };
}
