import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createExtensionCatalog, probeEntry } from "../server/host/extensions/catalog.ts";

export async function release(command, { root, target, kind, id, version, "host-api": api }) {
  const key = { kind, id, version };
  const catalog = createExtensionCatalog(resolve(command === "stage" ? target : root), probeEntry, api === undefined ? undefined : Number(api));
  switch (command) {
    case "stage": catalog.stage(resolve(root, id, version), key); break;
    case "check": await catalog.check(key); break;
    case "activate":
    case "rollback": await catalog[command](key); break;
    case "disable": catalog.disable(kind, id); break;
    case "uninstall": catalog.uninstall(key); break;
    case "restore": catalog.restore(key); break;
    default: throw new Error("Expected stage, check, activate, disable, rollback, uninstall or restore");
  }
  return { command, ...key, active: catalog.current(kind, id) ?? null };
}

if (import.meta.main) {
  const { positionals: [command], values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(["root", "target", "kind", "id", "version", "host-api"].map(k => [k, { type: "string" }])),
  });
  console.log(JSON.stringify(await release(command, values)));
}
