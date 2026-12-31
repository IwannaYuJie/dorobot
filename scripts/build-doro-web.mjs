import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { build } from "vite";
import { checkVersion, hashes, releaseFile, report, verifyWeb, webManifest } from "./doro-web-release.mjs";

const { values: { version, out } } = parseArgs({
  options: { version: { type: "string" }, out: { type: "string" } },
});
checkVersion(version);
const root = resolve(import.meta.dirname, "..");
const output = resolve(out);
for (const dir of ["dist", "dist-server"]) {
  if (output === join(root, dir) || output.startsWith(join(root, dir) + sep)) {
    throw new Error("Use a separate --out directory for the Web release");
  }
}

const gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
mkdirSync(dirname(output), { recursive: true });
const temp = mkdtempSync(join(dirname(output), ".web-"));
try {
  await build({
    root, logLevel: "warn",
    define: { __WEB_VERSION__: JSON.stringify(version) },
    build: { outDir: temp, emptyOutDir: false, manifest: true, reportCompressedSize: false },
  });
  const manifest = webManifest(temp, version, gitHead);
  for (const [path, hash] of Object.entries(hashes(join(root, "public")))) {
    if (manifest.files[path] !== hash) throw new Error("Incomplete public copy: " + path);
  }
  writeFileSync(join(temp, releaseFile), JSON.stringify(manifest, null, 2) + "\n");
  const checked = verifyWeb(temp, version);
  if (existsSync(output) && readdirSync(output).length) {
    if (verifyWeb(output, version).manifest.webBuild !== manifest.webBuild) {
      throw new Error("Web version already exists with different content: " + version);
    }
  } else {
    renameSync(temp, output);
  }
  console.log(JSON.stringify(report("build", checked)));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
