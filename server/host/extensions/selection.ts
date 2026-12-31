import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActiveExtensions, ExtensionKind } from "../../../shared/plugin-api/manifest.ts";

export function extensionSelection(root: string) {
  const file = join(root, "active.json");

  function read(): ActiveExtensions {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { ui: {}, executor: {} };
  }

  function current(kind: ExtensionKind, id: string): string | undefined {
    const selected = read()[kind];
    return Object.hasOwn(selected, id) ? selected[id] : undefined;
  }

  function select(kind: ExtensionKind, id: string, version?: string) {
    const active = read();
    if (version === undefined) delete active[kind][id];
    else active[kind][id] = version;
    mkdirSync(root, { recursive: true });
    const temp = mkdtempSync(join(root, ".select-"));
    try {
      const next = join(temp, "active.json");
      writeFileSync(next, JSON.stringify(active, null, 2) + "\n");
      renameSync(next, file);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  return { read, current, select };
}
