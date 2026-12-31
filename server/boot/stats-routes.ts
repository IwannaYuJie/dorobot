import type { Viewer, VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { createCodexQuotaRoutes } from "../routes/codex-quota.ts";
import type { createSessionStatsRoutes } from "../routes/session-stats.ts";

type CodexDeps = Parameters<typeof createCodexQuotaRoutes>[0];
type SessionDeps = Parameters<typeof createSessionStatsRoutes>[0];

export function createStatsRouteDeps(host: {
  desktopManaged: boolean;
  configs: CodexDeps["configs"];
  snapshot: CodexDeps["snapshot"];
  ownerAdminRefusal: CodexDeps["refusal"];
  sessionStats: SessionDeps["engine"];
  threadOwner: SessionDeps["owner"];
  sessionStatsTarget: SessionDeps["target"];
  sessionStatsRefusal: SessionDeps["refusal"];
  viewerFor(auth: RequestAuth): Viewer;
  visibleTo(viewer: Viewer): Pick<VisibleSet, "bot" | "group">;
}) {
  return {
    codex: {
      desktopManaged: host.desktopManaged,
      configs: host.configs, snapshot: host.snapshot, refusal: host.ownerAdminRefusal,
    } satisfies CodexDeps,
    session: {
      engine: host.sessionStats,
      owner: host.threadOwner,
      target: host.sessionStatsTarget,
      refusal: host.sessionStatsRefusal,
      visible: (auth, owner) => {
        const visible = host.visibleTo(host.viewerFor(auth));
        return "bot" in owner ? visible.bot(owner.bot) : visible.group(owner.group);
      },
    } satisfies SessionDeps,
  };
}
