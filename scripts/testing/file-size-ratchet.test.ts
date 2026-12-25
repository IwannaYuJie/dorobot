// Every source file over 1,000 lines is listed here with its line count, and
// a count may only go down: a PR that grows one of these files, or adds a new
// file over 1,000 lines, fails here. A PR that shrinks a file leaves its number
// alone: scripts/tighten-ratchets.mjs lowers the numbers (and drops files under
// 1,000 lines) at each release, so two such PRs never conflict here. The split program
// (server/host/README.md) moves server/index.ts into modules of under 1,500
// lines; nothing new may exceed HARD_CAP, and the files listed above the cap
// are the ones that program takes apart. Tests, fixtures, goldens and
// vendored code are not counted.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const HARD_CAP = 2000;
const LISTED_FROM = 1000;

const LINES: Record<string, number> = {
  "server/index.ts": 17136,
  "src/state/store.tsx": 3654,
  "electron/main.mjs": 3192,
  "server/store.ts": 2486,
  "server/impression-profile.ts": 2235,
  "server/drivers/claude.ts": 2070,
  "server/drivers/acp/core.ts": 1750,
  "server/drivers/codex.ts": 1747,
  "src/components/ChatView.tsx": 1735,
  "src/components/ComputerPanel.tsx": 1726,
  "src/components/Sidebar.tsx": 1653,
  "server/routines.ts": 1666,
  "src/components/RoutineCalendarPage.tsx": 1622,
  "server/routine-requests.ts": 1492,
  "src/components/LocalComputerSection.tsx": 1031,
  "scripts/mcp-server.ts": 1411,
  "server/skills.ts": 1379,
  "server/config.ts": 1356,
  "src/components/CursorAvatar.tsx": 1325,
  "server/vps-computer.ts": 1287,
  "src/components/AttachmentPreview.tsx": 1286,
  "src/components/Composer.tsx": 1237,
  "server/message-db.ts": 1250,
  "server/drivers/agents-call.ts": 1187,
  "server/task-board.ts": 1185,
  "src/components/GroupView.tsx": 1166,
  "server/container-computer.ts": 1158,
  "src/state/session-stats.ts": 1105,
  "src/components/PhoneSetupFlow.tsx": 1088,
  "server/session-stats.ts": 1072,
  "src/components/ChatMarkdown.tsx": 1070,
  "src/components/settings/pages/ImpressionProfilePage.tsx": 1062,
  "server/cli.ts": 1055,
  "server/plan-usage.ts": 1038,
  "server/drivers/openai-chat.ts": 1042,
  "src/components/ModelPicker.tsx": 1039,
  "server/composio.ts": 1038,
  "server/drivers/pi.ts": 1038,
  "packages/phone-protocol/src/wire.ts": 1018,
  "electron/computer-sharing.mjs": 1001,
};

function sourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "server", "shared", "packages", "src", "scripts", "evals", "electron", "companion"], { cwd: ROOT, encoding: "utf8" });
  return out.split("\n").filter((file) => /\.(ts|tsx|mjs|cjs)$/.test(file))
    .filter((file) => !file.includes(".test.") && !file.includes("/testing/") && !file.includes("goldens") && !file.startsWith("electron/vendor/"));
}

const count = (file: string) => readFileSync(new URL(file, ROOT), "utf8").split("\n").length - 1;

describe("source files stay a readable size", () => {
  it("no listed file grows, and no new file over 1,000 lines goes unlisted", () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const file of sourceFiles()) {
      const lines = count(file);
      const pinned = LINES[file];
      if (pinned !== undefined) {
        seen.add(file);
        if (lines > pinned) problems.push(`${file} grew to ${lines} lines (listed at ${pinned}): move code out, do not add here`);
      } else if (lines > LISTED_FROM) {
        problems.push(lines > HARD_CAP
          ? `${file} is ${lines} lines, over the ${HARD_CAP}-line cap: split it`
          : `${file} is ${lines} lines: a new file over ${LISTED_FROM} lines needs a line here and a reason in the PR`);
      }
    }
    expect(problems, "See server/host/README.md").toEqual([]);
  });
});
