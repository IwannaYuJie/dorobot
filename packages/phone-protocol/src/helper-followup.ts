export interface HelperFollowupFacts {
  /** "own": an AI of the person's own answers; "backup": only the free backup model works; "none": no AI yet. */
  ai: "own" | "backup" | "none";
  /** The apps every bot here can use, by name. */
  apps: string[];
  /** The person's other bots, and the routines running here, when it looked. */
  bots: number;
  routines: number;
  /** On a team, for someone who can't connect an AI: the name of the person who does; empty until the team's owner has
   * opened the team. */
  connects?: string;
}

export interface HelperFollowupField {
  helperFollowup?: HelperFollowupFacts;
}
