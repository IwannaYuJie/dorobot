import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageInlineProgram, type StartCommand } from "./mcp-inline-start.ts";

const CONFIG_NAME = /^OMB_(?:GATE|REMOTE_MCP)_CONFIG_[a-f0-9]{64}$/;

/** Only the private record of a mount can be a file reference. A box binds that file read-only until the parent exits. */
export function readPrivateConfig(raw: string | undefined): unknown {
  const value = JSON.parse(raw ?? "");
  const file = value?.configFile;
  if (typeof file !== "string") return value;
  if (!/[\\/]omb-mcp-config-[a-f0-9-]{36}[\\/]\d+\.json$/.test(file)) throw new Error("Invalid MCP configuration file");
  const data = readFileSync(file, "utf8");
  try { unlinkSync(file); } catch (error) {
    if (!["EBUSY", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  return JSON.parse(data);
}

/** Each spawn owns its files, including when two launches have identical settings. Nothing is written while queued. */
export function mcpLaunchFiles() {
  const folder = join(tmpdir(), `omb-mcp-config-${randomUUID()}`);
  const files = new Map<string, string>();
  const store = (value: string) => {
    const file = join(folder, `${files.size}.json`);
    files.set(file, value);
    return file;
  };
  return {
    inline<T extends StartCommand>(server: T): T {
      const staged = stageInlineProgram(server, store);
      return staged === server ? server : { ...server, args: staged.args };
    },
    moveConfigs(env: NodeJS.ProcessEnv) {
      const records = Object.entries(env).flatMap(([key, value]) =>
        value && CONFIG_NAME.test(key) ? [{ key, value, bytes: Buffer.byteLength(value) }] : []);
      let total = records.reduce((sum, row) => sum + row.bytes, 0);
      for (const { key, value, bytes } of records.sort((a, b) => b.bytes - a.bytes)) {
        if (bytes <= 30_000 && total <= 300_000) break;
        env[key] = JSON.stringify({ configFile: store(value) });
        total -= bytes;
      }
    },
    start<T extends ChildProcess>(spawn: (ro: string[]) => T): T {
      if (!files.size) return spawn([]);
      mkdirSync(folder, { mode: 0o700 });
      const remove = () => {
        process.off("exit", remove);
        try { rmSync(folder, { recursive: true, force: true }); } catch {}
      };
      process.once("exit", remove);
      try {
        for (const [path, value] of files) writeFileSync(path, value, { flag: "wx", mode: 0o600 });
        const child = spawn([...files.keys()]);
        child.once("exit", remove).once("error", () => { if (!child.pid) remove(); });
        return child;
      } catch (error) {
        remove();
        throw error;
      }
    },
  };
}
