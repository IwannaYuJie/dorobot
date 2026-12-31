import type { Session } from "./host/session-executor.ts";
import { TurnResources, type TurnOwner } from "./turn-resources.ts";

/** Leases expire if Electron crashes. */
const LEASE_EXPIRY_MS = 40_000;
const HOST = "computer:host";
const SHARED = "shared:";

/** Said when another bot's turn on this computer holds its screen. Never a person: a person at this computer is noticed by
 * the desktop itself, from its own keyboard and mouse. */
export function hostScreenBusyText(holder?: string): string {
  return `${holder ? `Another bot on this computer, ${holder},` : "Another bot on this computer"} is using its screen right now, so this call was not performed. ` +
    "It is not a person. 屏幕正被其他任务使用。本次操作未执行，请等该任务释放屏幕。";
}

type ViewSessions = { open(resource: string, owner: TurnOwner): Session | undefined; release(owner: TurnOwner, resource?: string): void };
type SharedComputerLease = { timer: NodeJS.Timeout; session?: Session };

/** Keeps this desktop's own bot turns and a lent screen call from the person's Cloud from using the screen at once. */
export class SharedComputerControl {
  private leases = new Map<string, SharedComputerLease>();
  private resources: TurnResources;
  private holderName: (owner: TurnOwner) => string | undefined;
  private sessions?: ViewSessions;
  constructor(resources: TurnResources, holderName: (owner: TurnOwner) => string | undefined = () => undefined, sessions?: ViewSessions) {
    this.sessions = sessions;
    this.resources = resources; this.holderName = holderName;
  }
  /** Undefined when the screen is now this call's; otherwise the plain reason it is not. */
  acquire(id: string): string | undefined {
    const owner = { threadId: `${SHARED}${id}`, generation: id };
    // The desktop runs one lent call at a time, so an older lent call's lease is always stale: a newer call frees it.
    const holder = this.resources.holder(HOST);
    if (holder?.threadId.startsWith(SHARED) && holder.generation !== id) this.release(holder.generation);
    if (!this.resources.claim(HOST, owner)) {
      const blocker = this.resources.blocker(HOST, owner);
      this.release(id);
      return hostScreenBusyText(blocker && this.holderName(blocker));
    }
    const previous = this.leases.get(id)?.session;
    let session: Session | undefined;
    try {
      session = this.sessions?.open(HOST, owner);
    } catch (error) {
      this.resources.releaseOne(HOST, owner);
      throw error;
    }
    this.arm(id, session);
    if (session && session !== previous) {
      void session.closed.then(() => {
        if (this.leases.get(id)?.session === session) this.release(id);
      });
    }
    return undefined;
  }
  /** A heartbeat for a pending operation: never loses its own screen. */
  renew(id: string) {
    const lease = this.leases.get(id);
    if (lease) this.arm(id, lease.session);
  }
  frame(id: string, picture: { png: string; format: string }) {
    const session = this.leases.get(id)?.session;
    if (!session) throw new Error("No active view transport");
    return session.invoke("frame", picture);
  }
  private arm(id: string, session?: Session) {
    clearTimeout(this.leases.get(id)?.timer);
    const timer = setTimeout(() => {
      if (this.leases.get(id)?.timer === timer) this.release(id);
    }, LEASE_EXPIRY_MS);
    this.leases.set(id, { timer, session });
  }
  release(id: string) {
    const lease = this.leases.get(id);
    if (lease) { clearTimeout(lease.timer); this.leases.delete(id); }
    if (lease?.session) void lease.session.release();
    else if (lease) {
      const owner = { threadId: `${SHARED}${id}`, generation: id };
      this.sessions?.release(owner, HOST);
      this.resources.release(owner);
    }
  }
  close() { for (const id of this.leases.keys()) this.release(id); }
}
