import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

let home: string | undefined;

/** The home the data folder lives under. Under vitest, with HOME still the real one, a temp folder instead, so a test
 * never reads, migrates or deletes the person's own data. */
export function dataHome(): string {
  if (home !== undefined) return home;
  const real = homedir();
  home = process.env.VITEST !== undefined && real === userInfo().homedir ? mkdtempSync(join(tmpdir(), "agent-test-home-")) : real;
  return home;
}

export function checkedDataDir(dir: string): string {
  const vitest = process.env.VITEST !== undefined;
  if (!vitest && process.env.NODE_ENV !== "test") return dir;
  if (vitest && !process.env.OMB_TEST_HOME &&
      (process.env.AGENT_DATA_DIR || process.env.OPENMAUSBOT_HOME || process.env.OMB_DATA_DIR)) {
    throw new Error("Refusing inherited test data directory without the Vitest setup file.");
  }
  const temp = realpathSync(tmpdir());
  const target = resolve(dir);
  let parent = target;
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  const canonical = resolve(realpathSync(parent), relative(parent, target));
  if (!canonical.startsWith(temp + sep)) {
    throw new Error("Test data directory must be inside the system temporary directory.");
  }
  return dir;
}
