export type TaskBoardItemKind = "project" | "thread" | "manual";
export type TaskBoardStatus = "active" | "needs_input" | "completed" | "archived";
export type TaskBoardPhase =
  | "planning"
  | "running"
  | "queued"
  | "verifying"
  | "needs_input"
  | "completed"
  | "failed"
  | "manual";

export interface TaskBoardAssigneeChip {
  assignmentId?: string;
  parentAssignmentId?: string | null;
  role?: "lead" | "specialist";
  depth?: number;
  botId: string;
  botName: string;
  botColor?: string;
  botAvatarUrl?: string | null;
  threadId: string;
  groupId?: string;
  state: "running" | "queued" | "needs_input" | "waiting" | "completed" | "failed" | "cancelled";
  startedAt?: number;
  lastActivityAt: number;
  summary?: string;
  /** Set when this specialist assignment was interrupted/redirected by a Chief of Staff (distinct from user Stop or error). */
  interruptedByChief?: { botId?: string; botName: string; reason?: string; intervened?: boolean };
}

export interface TaskBoardProgressStep {
  completed: number;
  total: number;
}

export interface TaskBoardProjectAttachment {
  name: string;
  url?: string;
  mimeType?: string;
  path?: string;
}

export interface TaskBoardProjectIteration {
  round: number;
  requestedAt: number;
  userPrompt: string;
  summary?: string;
  completedAt?: number | null;
}

export interface TaskBoardItem {
  id: string;
  kind: TaskBoardItemKind;
  status: TaskBoardStatus;
  phase: TaskBoardPhase;
  title: string;
  customTitle: string | null;
  taskBrief: string;
  progressText: string;
  progressStep: TaskBoardProgressStep | null;
  summary: string;
  manualNote: string;
  publisherBotId: string | null;
  publisherBotName: string | null;
  publisherBotColor?: string;
  publisherBotAvatarUrl?: string | null;
  originThreadId: string | null;
  groupId: string | null;
  groupName?: string | null;
  pinned: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  completedAt: number | null;
  assignees: TaskBoardAssigneeChip[];
  assignmentCount: number;
  projectSlug?: string | null;
  versionTag?: string | null;
  chiefBotId?: string | null;
  chiefMainThreadId?: string | null;
  leadBotId?: string | null;
  leadBotName?: string | null;
  leadBotColor?: string;
  leadBotAvatarUrl?: string | null;
  leadThreadId?: string | null;
  verbatimRequest?: string;
  verbatimAttachments?: TaskBoardProjectAttachment[];
  specPath?: string | null;
  specExcerpt?: string;
  verificationSummary?: string;
  iterations?: TaskBoardProjectIteration[];
}

export interface TaskBoardResponse {
  items: TaskBoardItem[];
  counts: {
    active: number;
    needsInput: number;
    completed: number;
    archived: number;
  };
  updatedAt: number;
}

const ASSIGNEE_STATE_PRIORITY: Record<TaskBoardAssigneeChip["state"], number> = {
  running: 0,
  needs_input: 1,
  queued: 2,
  waiting: 3,
  failed: 4,
  completed: 5,
  cancelled: 6,
};

/**
 * Deduplicates assignee chips by botId (falling back to botName/threadId) so a card renders at most
 * one pill per specialist bot. Highest activity priority wins (running > needs_input > queued >
 * waiting > failed > completed > cancelled); ties break by most recent lastActivityAt.
 */
export function deduplicateAssigneeChips(chips: readonly TaskBoardAssigneeChip[]): TaskBoardAssigneeChip[] {
  const byBot = new Map<string, TaskBoardAssigneeChip>();
  for (const chip of chips) {
    const key = chip.botId || chip.botName || chip.threadId;
    const existing = byBot.get(key);
    if (!existing) {
      byBot.set(key, chip);
      continue;
    }
    const nextRank = ASSIGNEE_STATE_PRIORITY[chip.state] ?? 99;
    const curRank = ASSIGNEE_STATE_PRIORITY[existing.state] ?? 99;
    const wins = nextRank < curRank
      || (nextRank === curRank && chip.lastActivityAt > existing.lastActivityAt);
    if (wins) {
      byBot.set(key, {
        ...chip,
        ...(chip.summary?.trim() ? {} : existing.summary?.trim() ? { summary: existing.summary } : {}),
      });
    } else if (!existing.summary?.trim() && chip.summary?.trim()) {
      byBot.set(key, { ...existing, summary: chip.summary });
    }
  }
  return [...byBot.values()];
}
