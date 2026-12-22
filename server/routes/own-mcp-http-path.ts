export const OWN_MCP_HTTP_PATH = "/api/internal/mcp-http/";
/** The agents server's settings (AGENTS_MCP_ENV), base64url JSON with neutral keys. */
export const AGENTS_ENV_HEADER = "x-agent-context";

/** Brand-free wire keys for AGENTS_MCP_ENV so HTTP MCP headers never expose OMB_* or product names. */
export const AGENTS_CONTEXT_KEYS = {
  OMB_BOT_ID: "botId",
  OMB_THREAD_ID: "threadId",
  OMB_EXTERNAL_RUNTIME: "externalRuntime",
  OMB_CHIEF_OF_STAFF: "chiefOfStaff",
  OMB_SKILL_AUTHORING_ENABLED: "skillAuthoring",
  OMB_MEMORY_ENABLED: "memory",
  OMB_SHARED_COMPUTERS_ENABLED: "sharedComputers",
  OMB_CLOUD_HOME: "cloudHome",
  OMB_VOICE_NOTES: "voiceNotes",
  OMB_X_RESEARCH: "extResearch",
  OMB_RESEARCH: "research",
  OMB_TEAM_PEOPLE: "teamPeople",
  OMB_MAUSBOT: "primaryAssistant",
  OMB_COMPUTER_SELECTION: "computerSelection",
  OMB_ROOM: "room",
  OMB_IMAGE_GENERATION: "imageGeneration",
  OMB_MEETINGS: "meetings",
  OMB_APP_HOSTING: "appHosting",
  OMB_TOOLS_OFF: "toolsOff",
  OMB_AGENTS_TOOL_BRIDGE: "toolBridge",
  OMB_TOOL_LIMIT: "toolLimit",
} as const;

export const AGENTS_CONTEXT_ENV_BY_KEY: Record<string, keyof typeof AGENTS_CONTEXT_KEYS> = Object.fromEntries(
  Object.entries(AGENTS_CONTEXT_KEYS).map(([envKey, wireKey]) => [wireKey, envKey as keyof typeof AGENTS_CONTEXT_KEYS]),
);

export function encodeAgentsContextHeader(env: Record<string, string | undefined>, keys: readonly (keyof typeof AGENTS_CONTEXT_KEYS)[]): string {
  const payload: Record<string, string> = {};
  for (const key of keys) {
    if (!Object.hasOwn(AGENTS_CONTEXT_KEYS, key)) {
      throw new Error(`Unmapped agents context key: ${String(key)}`);
    }
    const value = env[key];
    if (value !== undefined) payload[AGENTS_CONTEXT_KEYS[key]] = value;
  }
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}
