import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export async function buildExecutor(id, out) {
  if (!out || !id || !/^[a-zA-Z0-9][\w.-]*$/.test(id)) throw new Error("Expected <id> --out <directory>");
  const source = resolve(import.meta.dirname, "../extensions", id);
  const manifest = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8"));
  if (manifest.kind !== "executor" || manifest.id !== id || !/^\d+\.\d+\.\d+$/.test(manifest.version)
    || manifest.entry !== "index.mjs") throw new Error("Invalid executor manifest");
  const dir = resolve(out, id, manifest.version);
  mkdirSync(dir, { recursive: true });
  await build({
    stdin: {
      resolveDir: source,
      contents: `
        import { check, invoke } from "./index.ts";
        export { check };
        if (process.send) process.on("message", async ({ type, requestId, method, input }) => {
          const reply = (result) => process.send({ type: "result", requestId, ...result });
          if (type === "dispose") {
            reply({ ok: true, value: true });
            process.disconnect();
          } else if (type === "invoke") {
            try {
              const value = method === "check" ? await check() : await invoke(method, input);
              reply({ ok: true, value });
            } catch (error) {
              reply({ ok: false, error: error.message });
            }
          }
        });
      `,
    },
    platform: "node", target: "node22", format: "esm", bundle: true, outfile: join(dir, manifest.entry),
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return dir;
}

if (import.meta.main) {
  const { positionals: [id], values: { out } } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
  console.log(await buildExecutor(id, out));
}
