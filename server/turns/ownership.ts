import { randomUUID } from "node:crypto";
import {
  PendingTurnCancellations, ProviderTurnGenerationRegistry, RetiredTurnRegistry, guardTurnDispatch, isTurnEventQuarantined,
} from "../turn-dispatch-guard.ts";
import type { TurnOwner } from "../turn-resources.ts";

export function createTurnOwnership(endBindings: (threadId: string, generation: string) => void) {
  const activeInternalGenerationByThread = new Map<string, string>();
  const directTurnGenerationByThread = new Map<string, string>();
  const providers = new ProviderTurnGenerationRegistry();
  const retiredProviderTurns = new RetiredTurnRegistry();
  const claimedIds = new RetiredTurnRegistry();
  const pendingCancelledProviderHandshakes = new PendingTurnCancellations();

  // Stop may still need the final event to settle the old request. Retire its id on replacement.
  function startDirect(owner: TurnOwner, previousTurnId?: string | null) {
    if (previousTurnId) retiredProviderTurns.retire(previousTurnId);
    directTurnGenerationByThread.set(owner.threadId, owner.generation);
  }

  function guardDirectDispatch<T>(owner: TurnOwner, started: Promise<T>, cancelled: () => boolean, interrupt: () => Promise<void>) {
    return guardTurnDispatch(started, cancelled, async () => {
      // The adapter interrupts by thread, so a delayed ACK may only stop its own generation.
      if (directTurnGenerationByThread.get(owner.threadId) === owner.generation) await interrupt();
    });
  }

  function beginInternalCapabilityGeneration(threadId: string, generation: string = randomUUID()) {
    const previous = activeInternalGenerationByThread.get(threadId);
    if (previous) revokeInternalCapabilityGeneration(threadId, previous);
    activeInternalGenerationByThread.set(threadId, generation);
    return generation;
  }

  function revokeInternalCapabilityGeneration(threadId: string, generation: string) {
    if (activeInternalGenerationByThread.get(threadId) !== generation) return;
    activeInternalGenerationByThread.delete(threadId);
    providers.deleteGeneration(threadId, generation);
    endBindings(threadId, generation);
  }

  function claimProviderId(turnId: string) {
    if (claimedIds.has(turnId) || retiredProviderTurns.has(turnId)) return false;
    claimedIds.retire(turnId);
    return true;
  }

  function bindInternalCapabilityToProviderTurn(threadId: string, generation: string, turnId?: string) {
    if (!turnId || activeInternalGenerationByThread.get(threadId) !== generation) return;
    // Some providers publish the terminal event before acknowledging the dispatch.
    if (!providers.bind(threadId, generation, turnId)) revokeInternalCapabilityGeneration(threadId, generation);
  }

  function revokeInternalCapabilityForProviderEvent(event: { threadId: string; turnId?: string }) {
    if (!event.turnId) return;
    const owner = providers.complete(event.threadId, event.turnId);
    if (owner) revokeInternalCapabilityGeneration(owner.threadId, owner.generation);
  }

  function ignoreProviderEvent(event: { threadId: string; turnId?: string }) {
    return isTurnEventQuarantined(pendingCancelledProviderHandshakes, retiredProviderTurns, event);
  }

  function clearGenerations() {
    activeInternalGenerationByThread.clear();
    providers.clear();
  }

  return {
    activeInternalGenerationByThread, directTurnGenerationByThread, retiredProviderTurns,
    pendingCancelledProviderHandshakes, startDirect, guardDirectDispatch, beginInternalCapabilityGeneration,
    revokeInternalCapabilityGeneration, claimProviderId, bindInternalCapabilityToProviderTurn,
    revokeInternalCapabilityForProviderEvent, ignoreProviderEvent, clearGenerations,
  };
}
