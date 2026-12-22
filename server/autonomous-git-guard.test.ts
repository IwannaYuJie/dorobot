import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ensureNoMainPushGuardDir, isAutonomousNoMainPushTurn, prependGuardPath } from "./autonomous-git-guard.ts";

const temps: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    try {
      chmodSync(join(dir, "bin-guards", "no-main-push"), 0o755);
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("isAutonomousNoMainPushTurn", () => {
  it("enables guard only for unattended autonomous sources", () => {
    for (const automationSource of ["schedule", "webhook", "app_event", "limit_reset"]) {
      expect(isAutonomousNoMainPushTurn({ automationSource })).toBe(true);
    }
  });

  it("never enables guard for interactive user turns or manual runs", () => {
    expect(isAutonomousNoMainPushTurn(undefined)).toBe(false);
    expect(isAutonomousNoMainPushTurn({})).toBe(false);
    expect(isAutonomousNoMainPushTurn({ automationSource: "manual" })).toBe(false);
    expect(isAutonomousNoMainPushTurn({ automationSource: "startup" })).toBe(false);
    expect(isAutonomousNoMainPushTurn({ automationSource: "api" })).toBe(false);
  });
});

describe("prependGuardPath & ACP envFingerprint isolation", () => {
  it("prepends once without duplication and yields distinct fingerprints that restore cleanly on interactive turns", () => {
    const baseEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp/home" };
    const guardDir = "/srv/agent-data/bin-guards/no-main-push";
    const guardedPath = prependGuardPath(baseEnv.PATH, guardDir);
    expect(guardedPath).toBe(`${guardDir}:/usr/local/bin:/usr/bin:/bin`);
    expect(prependGuardPath(guardedPath, guardDir)).toBe(guardedPath);

    const fp = (env: Record<string, string>) =>
      createHash("sha256").update(JSON.stringify(env)).digest("hex").slice(0, 16);
    const interactiveFp = fp(baseEnv);
    const autonomousFp = fp({ ...baseEnv, PATH: guardedPath });
    const restoredFp = fp(baseEnv);

    expect(autonomousFp).not.toBe(interactiveFp);
    expect(restoredFp).toBe(interactiveFp);
  });
});

describe("ensureNoMainPushGuardDir POSIX git wrapper", () => {
  function setupRepos() {
    const runtimeDir = makeTemp("omb-git-guard-rt-");
    const guardDir = ensureNoMainPushGuardDir(runtimeDir);
    const bare = makeTemp("omb-git-guard-bare-");
    const work = makeTemp("omb-git-guard-work-");

    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", work]);
    execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", work, "remote", "add", "origin", bare]);
    writeFileSync(join(work, "a.txt"), "v1\n");
    execFileSync("git", ["-C", work, "add", "a.txt"]);
    execFileSync("git", ["-C", work, "commit", "-m", "init"]);
    execFileSync("git", ["-C", work, "push", "-u", "origin", "main"]);

    writeFileSync(join(work, "a.txt"), "v2\n");
    execFileSync("git", ["-C", work, "commit", "-am", "second"]);

    const guardedEnv = {
      ...process.env,
      PATH: prependGuardPath(process.env.PATH, guardDir),
    };

    const runGuarded = (args: string[], cwd = work) => {
      try {
        const stdout = execFileSync("git", args, { cwd, env: guardedEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { ok: true as const, status: 0, stdout, stderr: "" };
      } catch (err: any) {
        return {
          ok: false as const,
          status: err.status as number,
          stdout: String(err.stdout ?? ""),
          stderr: String(err.stderr ?? ""),
        };
      }
    };

    return { guardDir, bare, work, runGuarded };
  }

  it("installs read-only 0555 dir and executable 0555 wrapper", () => {
    const runtimeDir = makeTemp("omb-git-guard-perm-");
    const guardDir = ensureNoMainPushGuardDir(runtimeDir);
    expect(statSync(guardDir).mode & 0o777).toBe(0o555);
    expect(statSync(join(guardDir, "git")).mode & 0o777).toBe(0o555);
  });

  it("blocks direct/refspec/HEAD/bare/force/mirror/all/delete pushes to main or master", () => {
    const { work, runGuarded } = setupRepos();

    const blockedCases: Array<[string[], string?]> = [
      [["push", "origin", "main"]],
      [["push", "origin", "master"]],
      [["push", "origin", "HEAD:main"]],
      [["push", "origin", "HEAD:refs/heads/master"]],
      [["push", "origin", "HEAD"]],
      [["push"]],
      [["push", "origin"]],
      [["-C", work, "push"], tmpdir()],
      [["push", "--force", "origin", "feat/x"]],
      [["push", "-f", "origin", "feat/x"]],
      [["push", "--force-with-lease", "origin", "feat/x"]],
      [["push", "-fu", "origin", "feat/x"]],
      [["push", "origin", "+HEAD:feat/x"]],
      [["push", "--mirror", "origin"]],
      [["push", "--all", "origin"]],
      [["push", "--delete", "origin", "main"]],
      [["push", "-d", "origin", "master"]],
      [["push", "origin", ":main"]],
      [["push", "--repo=origin", "main"]],
    ];

    for (const [args, cwd] of blockedCases) {
      const res = runGuarded(args, cwd);
      expect(res.ok, `expected blocked for: git ${args.join(" ")}`).toBe(false);
      expect(res.status, `expected exit 126 for: git ${args.join(" ")}`).toBe(126);
      expect(res.stderr).toContain("AUTONOMOUS_GIT_GUARD: blocked");
    }
  });

  it("blocks bare push from a feature branch whose upstream tracks main, while allowing normal feat/* pushes and non-push git commands", () => {
    const { work, runGuarded } = setupRepos();

    // Non-push commands pass straight through
    const statusRes = runGuarded(["status", "--short"]);
    expect(statusRes.ok).toBe(true);

    // Feature branch tracking origin/main: bare push must be blocked
    execFileSync("git", ["-C", work, "checkout", "-b", "feat/tracks-main", "--track", "origin/main"]);
    const bareTracked = runGuarded(["push"]);
    expect(bareTracked.ok).toBe(false);
    expect(bareTracked.status).toBe(126);
    expect(bareTracked.stderr).toContain("AUTONOMOUS_GIT_GUARD: blocked");

    // Explicit push to feature branch succeeds
    const featPush = runGuarded(["push", "-u", "origin", "feat/safe-branch"]);
    expect(featPush.ok).toBe(false); // local branch name doesn't exist yet; push HEAD:feat/safe-branch next
    const featRefspecPush = runGuarded(["push", "origin", "HEAD:feat/safe-branch"]);
    expect(featRefspecPush.ok).toBe(true);

    // Checkout feat/safe-branch and bare push works
    execFileSync("git", ["-C", work, "checkout", "-b", "feat/safe-branch"]);
    writeFileSync(join(work, "b.txt"), "feature\n");
    execFileSync("git", ["-C", work, "add", "b.txt"]);
    execFileSync("git", ["-C", work, "commit", "-m", "feat"]);
    const bareFeat = runGuarded(["push", "-u", "origin", "feat/safe-branch"]);
    expect(bareFeat.ok).toBe(true);
  });
});
