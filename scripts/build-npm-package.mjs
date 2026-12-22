// Assemble the `openmausbot` npm package: the self-contained server bundle,
// the built UI, the bundled skills and the CLI, with a package.json of its
// own. `dorobot serve` then needs Node 24+ and nothing else.
//
//   pnpm build:server && pnpm exec vite build && node scripts/build-npm-package.mjs
//   cd release/npm && npm pack        # or npm publish --access public
import { copyFileSync, cpSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "release", "npm");
const app = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

for (const required of ["dist-server/index.js", "dist-server/openmausbot.js", "dist/index.html"]) {
  if (!existsSync(join(root, required))) {
    console.error(`missing ${required}: run \`pnpm build:server && pnpm exec vite build\` first`);
    process.exit(1);
  }
}

if (existsSync(join(root, "enterprise")) || globSync("{dist,dist-server,release/npm}/**/enterprise", { cwd: root }).length) {
  throw new Error("Unexpected enterprise/ in source, build or npm package");
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
// Ship only what runs: the esbuild bundles at the top of dist-server (index.js, the workers, every spawned proxy, the
// rag worker, ...) plus their data files. tsc's loose per-module output under dist-server/server, shared and packages
// is a build step for bundle-server.mjs; nothing at runtime resolves into it (proxy-paths.ts anchors at the bundle).
const LOOSE_TSC_OUTPUT = new Set(["server", "shared", "packages"].map((dir) => join(root, "dist-server", dir)));
cpSync(join(root, "dist-server"), join(out, "dist-server"), { recursive: true, filter: (src) => !LOOSE_TSC_OUTPUT.has(src) });
cpSync(join(root, "dist"), join(out, "dist"), { recursive: true });
if (existsSync(join(root, "skills"))) cpSync(join(root, "skills"), join(out, "skills"), { recursive: true });
for (const file of ["LICENSE", "LICENSE-APACHE", "NOTICE"]) copyFileSync(join(root, file), join(out, file));
const notices = ["third_party/*/*", "src/assets/whop/*", "src/data/given-names/*"];
for (const file of globSync(notices, { cwd: root })) {
  if (!/LICENSE|NOTICE|OFL-|README\.md$|SBOM\.|UPSTREAM_COMMIT$|about\.toml$/.test(file)) continue;
  cpSync(join(root, file), join(out, file.replace(/^src/, "third_party")));
}

// The bin lives next to the bundle so serverEntry() finds index.js by path.
writeFileSync(join(out, "cli.js"), `#!/usr/bin/env node\nimport "./dist-server/openmausbot.js";\n`);

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: "openmausbot",
      version: app.version,
      description: "Run the DoroBot server anywhere and pair your devices to it",
      license: app.license,
      type: "module",
      bin: { dorobot: "cli.js", openmausbot: "cli.js" },
      // Never bundled, so npm installs them beside the server: DuckDB and
      // resvg are native addons that npm picks per platform from their
      // optional packages, and the 1Password SDK reads its WebAssembly core
      // from beside itself.
      dependencies: {
        "@1password/sdk": app.dependencies["@1password/sdk"],
        "@duckdb/node-api": app.dependencies["@duckdb/node-api"],
        "@resvg/resvg-js": app.dependencies["@resvg/resvg-js"],
        "@huggingface/transformers": app.dependencies["@huggingface/transformers"],
      },
      files: ["cli.js", "dist-server", "dist", "skills", "third_party", "LICENSE", "LICENSE-APACHE", "NOTICE", "README.md"],
      engines: { node: ">=24" },
      repository: { type: "git", url: "https://github.com/local/agent-workspace.git" },
      homepage: "https://github.com/local/agent-workspace#readme",
      keywords: ["openmausbot", "agents", "self-hosted", "server"],
    },
    null,
    2,
  ) + "\n",
);

writeFileSync(
  join(out, "README.md"),
  `# DoroBot

Run with Node.js 24 or newer in the unpacked package directory.

    node cli.js serve --no-open
    node cli.js pair

If you installed the release archive globally, use dorobot serve and dorobot pair.
For a custom port add --port PORT to both commands. Keep the existing data directory when upgrading.

See LICENSE, LICENSE-APACHE and NOTICE for licensing and attribution.
`,
);
if (globSync("**/enterprise", { cwd: out }).length) throw new Error("Unexpected enterprise/ in npm package");
console.log(`npm package assembled at ${out} (openmausbot@${app.version})`);
