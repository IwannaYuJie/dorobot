import type { AutoVmClaimTable } from "../auto-vm-claims.ts";
import { TurnResources, type TurnOwner } from "../turn-resources.ts";

export function createTurnRelease(
  cancelAsks: (threadId: string, generation: string) => void,
  stopScreenPoller: (botId: string, threadId: string) => void,
  releaseSessions?: (owner: TurnOwner) => void,
) {
  const turnResources = new TurnResources();
  const turnResourceOwners = new Map<string, TurnOwner>();
  const turnComputerResources = new Map<string, { owner: TurnOwner; resource: string }>();
  const teamComputerTurns = new Map<string, { owner: TurnOwner; computerId: string; botId: string }>();
  const settlingResourceOwners = new Map<string, string>();
  const autoVmClaims: AutoVmClaimTable = new Map();

  function beginResources(threadId: string, generation: string): TurnOwner {
    const previous = turnResourceOwners.get(threadId);
    if (previous && previous.generation !== generation) releaseTurnResources(previous);
    const owner = { threadId, generation };
    turnResourceOwners.set(threadId, owner);
    return owner;
  }

  function currentOwner(owner: TurnOwner) {
    return turnResourceOwners.get(owner.threadId)?.generation === owner.generation;
  }

  function releaseTurnComputer(owner: TurnOwner) {
    const { threadId, generation } = owner;
    releaseSessions?.(owner);
    turnResources.release(owner);
    if (turnComputerResources.get(threadId)?.owner.generation === generation) turnComputerResources.delete(threadId);
    if (teamComputerTurns.get(threadId)?.owner.generation === generation) teamComputerTurns.delete(threadId);
  }

  function releaseTurnResources(owner: TurnOwner | undefined) {
    if (!owner) return;
    const { threadId, generation } = owner;
    if (autoVmClaims.get(threadId)?.owner.generation === generation) autoVmClaims.delete(threadId);
    try {
      if (currentOwner(owner)) cancelAsks(threadId, generation);
    } finally {
      if (settlingResourceOwners.get(threadId) === generation) settlingResourceOwners.delete(threadId);
      const team = teamComputerTurns.get(threadId);
      releaseTurnComputer(owner); // Also removes this owner's waiters on every resource.
      if (currentOwner(owner)) turnResourceOwners.delete(threadId);
      if (team?.owner.generation === generation) stopScreenPoller(team.botId, threadId);
    }
  }

  return {
    turnResources, turnResourceOwners, turnComputerResources, teamComputerTurns, settlingResourceOwners,
    autoVmClaims, beginResources, currentOwner, releaseTurnResources, releaseTurnComputer,
  };
}
