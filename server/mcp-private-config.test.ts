import { ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { mcpLaunchFiles, readPrivateConfig } from "./mcp-private-config.ts";

describe("private MCP launch files", () => {
  const key = "OMB_REMOTE_MCP_CONFIG_" + "b".repeat(64);
  const record = { OMB_REMOTE_MCP_SERVER: "disposable".repeat(20000) };
  const prepare = () => {
    const files = mcpLaunchFiles();
    const env = { [key]: JSON.stringify(record) };
    files.moveConfigs(env);
    const file = JSON.parse(env[key]).configFile as string;
    expect(existsSync(file)).toBe(false);
    return { files, env, file };
  };

  it("keeps simultaneous launches separate and unlinks each record when read", () => {
    const one = prepare(), two = prepare();
    const a = one.files.start(() => new ChildProcess());
    const b = two.files.start(() => new ChildProcess());
    try {
      expect(one.file).not.toBe(two.file);
      if (process.platform !== "win32") {
        expect(statSync(dirname(one.file)).mode & 0o777).toBe(0o700);
        expect(statSync(one.file).mode & 0o777).toBe(0o600);
      }
      expect(readPrivateConfig(one.env[key])).toEqual(record);
      expect(existsSync(one.file)).toBe(false);
      expect(readPrivateConfig(two.env[key])).toEqual(record);
      expect(existsSync(two.file)).toBe(false);
    } finally {
      a.emit("exit", 0);
      b.emit("exit", 0);
    }
    expect(existsSync(dirname(one.file))).toBe(false);
    expect(existsSync(dirname(two.file))).toBe(false);
  });

  it("removes unread records and programs if spawning fails", () => {
    const { files, file } = prepare();
    const tool = files.inline({ command: "node", args: ["-e", "//" + "x".repeat(200000)] });
    expect(() => files.start(paths => {
      expect(paths).toEqual([file, tool.args.at(-1)]);
      expect(paths.every(path => existsSync(path))).toBe(true);
      throw new Error("failed launch");
    })).toThrow("failed launch");
    expect(existsSync(dirname(file))).toBe(false);
  });

  it("moves enough small records to fit the combined limit and leaves ordinary variables alone", () => {
    const files = mcpLaunchFiles();
    const inputs = Object.fromEntries(Array.from({ length: 20 }, (_, n) =>
      ["OMB_GATE_CONFIG_" + n.toString(16).padStart(64, "0"), JSON.stringify({ data: "x".repeat(20000) })]));
    const env = { ...inputs, OTHER: "z".repeat(40000) };
    files.moveConfigs(env);
    expect(env.OTHER).toBe("z".repeat(40000));
    const child = files.start(paths => {
      expect(paths).toHaveLength(6);
      return new ChildProcess();
    });
    try {
      for (const [name, value] of Object.entries(inputs)) expect(readPrivateConfig((env as NodeJS.ProcessEnv)[name])).toEqual(JSON.parse(value));
    } finally { child.emit("exit", 0); }
  });
});
