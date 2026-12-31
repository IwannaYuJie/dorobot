import type { RecallPlan, RecallRequest } from "../../shared/plugin-api/context.ts";

export function invoke(method: string, request: RecallRequest): RecallPlan | null {
  if (method !== "recall") throw new Error("Unknown recall method");
  const query = request.message.trim();
  if (!query) return null;
  const conversations = request.surface === "direct" && request.conversations;
  return { id: "auto-recall", query, scope: conversations ? "notes-and-conversations" : "notes" };
}

export function check() {
  return invoke("recall", { surface: "room", message: "example", conversations: true })?.scope === "notes";
}
