/** hermes-agent's ACP `/steer` (acp_adapter/commands.py `_cmd_steer`; from 0.22.3 the gateway's `session.steer`,
 * acp_adapter/gateway_commands.py) hands the text to the running turn, which reads it after its current tool batch or
 * before its next model call, and answers with one of these lines. After "No active turn" Hermes runs the text as its
 * next prompt before it answers the `/steer` prompt. */
const HERMES_STEER_ANSWERS = [
  ["⏩ Steer queued for the active turn:", "accepted"],
  ["No active turn — queued for the next turn.", "accepted"],
  ["⚠️ Steer failed:", "refused"],
] as const;

export function hermesSteerAnswer(chunk: string): "accepted" | "refused" | null {
  return HERMES_STEER_ANSWERS.find(([line]) => chunk.startsWith(line))?.[1] ?? null;
}
