import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const env = { ...process.env };
if (process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage")) {
  env.NODE_OPTIONS = [env.NODE_OPTIONS, "--no-experimental-webstorage"].filter(Boolean).join(" ");
}
for (const name of ["AGENT_DATA_DIR", "OMB_DATA_DIR", "OPENMAUSBOT_HOME", "OMB_TEST_HOME"]) delete env[name];
const result = spawnSync(process.execPath, [resolve(root, "node_modules/vitest/vitest.mjs"), ...process.argv.slice(2)], {
  cwd: root, env, stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
