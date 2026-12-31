import { existsSync } from "node:fs";
import { join } from "node:path";

/** A standalone dist is flat. At a release site only the shell follows the current symlink. */
export function webRoot(staticDir: string, path: string): string {
  if (path.startsWith("/assets/")) return staticDir;
  const current = join(staticDir, "current");
  return existsSync(current) ? current : staticDir;
}
