export type ContextSurface = "preview" | "direct" | "room";

/** A named contribution to the system prompt. Unscoped parts are shared by all surfaces. */
export type ContextPart = {
  id: string;
  label: string;
  text: string;
  version?: string;
  skillId?: string;
  surface?: ContextSurface;
  enabled?: boolean;
  phase?: "stable" | "volatile";
};

export type SkillPart = ContextPart & {
  id: "skill-instructions";
  skillId: string;
  version: string;
};

/** Only the host resolves a lookup against the turn's accessible notes and conversations. */
export type RecallRequest = {
  surface: ContextSurface;
  message: string;
  conversations: boolean;
};

/** A deferred message section. Its text comes from one scoped host lookup, never from the package. */
export type RecallPlan = {
  id: "auto-recall";
  query: string;
  scope: "notes" | "notes-and-conversations";
};

/** Kept outside the system prompt and supplied to withRecalled once, before the turn message. */
export type RecallSection = Readonly<{
  id: RecallPlan["id"];
  version: string;
  text: string;
  bytes: number;
}>;
