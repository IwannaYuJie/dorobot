/** A single completion from a saved compatible instance. No tool is executed. */
export type CompatToolProbe =
  | { status: "tool" }
  | { status: "text" }
  | { status: "failed"; reason: "configuration" | "timeout" | "request" | "incomplete" | "invalid-call" };
