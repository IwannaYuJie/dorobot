import type { RequestAuth } from "../request-auth.ts";

type Target = { id: string; busy?: boolean; section?: string };
export function configurationBusy(
  bots: readonly Target[], auth: RequestAuth, scope: { botId?: string; sections?: readonly string[]; global?: boolean },
  inRoom: (id: string) => unknown = () => false,
) {
  const local = !scope.global && auth.kind === "session" && auth.scopes.includes("admin") && !auth.threadScope &&
    auth.via !== "ticket" && !auth.session.token && !auth.session.owner && !auth.session.teamRole;
  return bots.some(bot => (!local || bot.id === scope.botId || scope.sections?.includes(bot.section ?? "")) &&
    (bot.busy || !!inRoom(bot.id)));
}
