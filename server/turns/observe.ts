import type { RuntimeEvent, RuntimeEventListener } from "../contracts.ts";
import type { EventBus } from "../harness/bus.ts";
import { RetiredTurnRegistry } from "../turn-dispatch-guard.ts";
import { type createTurnSettlement, replyKey, turnKey } from "./settle.ts";

type Bus = Pick<EventBus, "subscribe">;
type Ignore = (event: RuntimeEvent) => boolean;

export function observeTurnEnds(bus: Bus, ignore: Ignore, watchdog: RuntimeEventListener, endMemory: (threadId: string) => void) {
  const completed = new RetiredTurnRegistry();
  const endedMemory = new RetiredTurnRegistry();
  bus.subscribe((event) => {
    if (ignore(event)) return;
    if (event.type === "turn.completed") {
      const key = turnKey(event);
      if (completed.has(key)) return;
      completed.retire(key);
    }
    watchdog(event);
  });
  bus.subscribe((event) => {
    if (event.type !== "turn.completed" && event.type !== "session.exited") return;
    if (ignore(event)) return;
    const key = turnKey(event);
    if (endedMemory.has(key)) return;
    endedMemory.retire(key);
    endMemory(event.threadId);
  });
}

export function observeTurnFold(
  bus: Bus, ignore: Ignore, settlement: ReturnType<typeof createTurnSettlement>,
  trace: RuntimeEventListener, fold: RuntimeEventListener,
) {
  bus.subscribe((event) => {
    if (!ignore(event) && !settlement.alreadyApplied(event)) trace(event);
  });
  bus.subscribe((event) => {
    if (!ignore(event)) settlement.apply(event, fold);
  });
}

export function observeRoomTurn(bus: Bus, options: {
  threadId: string;
  turnId: () => string | undefined;
  ignore: Ignore;
  observe: RuntimeEventListener;
  text: (text: string) => void;
  complete: (event: Extract<RuntimeEvent, { type: "turn.completed" }>) => void;
}) {
  const seen = new Set<string>();
  const unsubscribe = bus.subscribe((event) => {
    if (event.threadId !== options.threadId || options.ignore(event)) return;
    const id = options.turnId();
    if (id && event.turnId && id !== event.turnId) return;
    options.observe(event);
    if (event.type === "item.completed" && event.itemType === "assistant_text") {
      const key = replyKey(event);
      if (seen.has(key)) return;
      seen.add(key);
      options.text(event.text);
    } else if (event.type === "turn.completed") {
      unsubscribe();
      options.complete(event);
    }
  });
  return unsubscribe;
}

export function afterCommit(send: () => void | Promise<void>) {
  const failed = (error: unknown) => console.warn("turn notification failed", error);
  try {
    void send()?.catch(failed);
  } catch (error) {
    failed(error);
  }
}
