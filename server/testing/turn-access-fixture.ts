import { join } from "node:path";
import { setBotAccess } from "../host/turn-access.ts";

type Subject = { botId: string; routineId?: never } | { routineId: string; botId?: never };
type Grant = string[] | { allow: string[]; targets?: string[]; directories?: { alias: string; root: string }[] };

export function grantFixture(dataDir: string, subject: Subject, grant: Grant) {
  const file = join(dataDir, "turn-access.json");
  const key = { bot_id: subject.botId, routine_id: subject.routineId };
  const previous = setBotAccess(file, true, { ...key, action: "get" });
  setBotAccess(file, true, { ...key, action: "set", access: Array.isArray(grant) ? { allow: grant } : grant });
  return function restore() {
    setBotAccess(file, true, previous ? { ...key, action: "set", access: previous } : { ...key, action: "clear" });
  };
}
