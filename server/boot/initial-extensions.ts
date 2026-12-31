import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";

const bundled = join(import.meta.dirname, "..", "extensions");
const target = join(DATA_DIR, "extensions");
const prepare = join(bundled, "prepare.mjs");
if (existsSync(prepare) && !existsSync(join(target, "active.json"))) {
  execFileSync(process.execPath, [prepare, "--set", "initial", "--root", bundled, "--install", target]);
}
