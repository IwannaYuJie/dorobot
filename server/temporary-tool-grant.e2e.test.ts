import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";

it("lends only the proxy to a fresh assignment from a paired owner and retires it on revoke", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "hang" });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown, bearer?: string, status = 200) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json",
      ...(bearer ? { authorization: "Bearer " + bearer } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json() as any;
    expect(response.status, path + " " + (data.error ?? "")).toEqual(status);
    return data;
  };
  const bot = async (name: string) => (await runControlOmb(["new-bot", "--name", name, "--url", url]) as any).bot;
  const launch = async () => {
    const match = () => {
      if (!existsSync(fixture.fixtureDumpPath)) return;
      const text = readFileSync(fixture.fixtureDumpPath, "utf8");
      if (!text.trim().endsWith("}")) return;
      rmSync(fixture.fixtureDumpPath);
      return JSON.parse(text).mcpConfig.mcpServers;
    };
    const observed = watch(dataDir, { signal: AbortSignal.timeout(15_000) });
    try {
      const first = match();
      if (first) return first;
      for await (const event of observed) {
        if (event.filename && fixture.fixtureDumpPath.endsWith(event.filename)) {
          const value = match();
          if (value) return value;
        }
      }
      throw new Error("Missing provider launch");
    } finally { await observed.return?.(); }
  };
  try {
    const chief = await bot("Chief"), helper = await bot("Reviewer");
    const pairing = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const owner = (await api("POST", "/api/auth/pair", { code: pairing.code, label: "Owner phone" })).token;
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true });
    await api("PATCH", "/api/bots/" + helper.id, { toolScope: { deny: ["mcp:vps:*"] } });
    const catalog = join(dataDir, "tools.json");
    const calls = join(dataDir, "calls.json");
    writeFileSync(catalog, JSON.stringify([{ name: "host_info", inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] } }]));
    await api("POST", "/api/mcp/servers", { name: "vps", command: process.execPath,
      args: ["--experimental-strip-types", fileURLToPath(new URL("./testing/fake-mcp-server.ts", import.meta.url))],
      env: { FAKE_MCP_TOOLS_FILE: catalog, FAKE_MCP_CALL_FILE: calls } }, undefined, 201);
    await api("PATCH", "/api/mcp/servers/vps", { enabled: true });
    await api("POST", "/api/bots/" + chief.id + "/messages", { text: "Check the fixture", threadId: chief.activeTaskId, sendId: "owner-direct-1234567" }, owner, 202);
    const issuer = (await launch()).agents.env.OMB_COMMS_TOKEN;
    const grant = { allow: ["mcp:vps:host_info"], targets: ["sample-host"] };
    const request = { botIds: [helper.id], message: "Check fixture data", thread: "new", temporary_tool_grant: grant };
    const receipt = await api("POST", "/api/internal/coordinate-bots", request, issuer);
    const threadId = receipt.receipts[0].threadId;
    expect(threadId).not.toBe(helper.activeTaskId);
    const servers = await launch();
    expect(JSON.stringify(servers.vps).includes("FAKE_MCP_")).toBe(false);
    const upstream = JSON.parse(servers.vps.env.OMB_GATE_UPSTREAM);
    const spec = JSON.parse(upstream.env.OMB_REMOTE_MCP_SERVER);
    expect(spec.url).toBe(url + "/api/internal/temporary-tools/vps");
    const token = spec.headers.authorization.slice(7);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "host_info", arguments: { alias: "sample-host" } } };
    expect((await api("POST", "/api/internal/temporary-tools/vps", body, token)).result.content).toHaveLength(1);
    expect(JSON.parse(readFileSync(calls, "utf8"))).toEqual(body.params);
    const read = async () => ((await api("GET", "/api/bots", undefined, owner)).bots as WireBot[]).find(row => row.id === helper.id)!;
    const view = await read();
    expect(view.toolScope).toEqual({ deny: ["mcp:vps:*"] });
    expect(view.tasks?.find(task => task.threadId === threadId)?.toolGrant).toMatchObject(grant);
    expect(JSON.stringify(view).includes("policyFingerprint")).toBe(false);
    await api("POST", "/api/internal/coordinate-bots", request, issuer, 409);
    const path = "/api/bots/" + helper.id + "/tasks/" + threadId;
    await api("PATCH", path, { temporaryToolGrant: {} }, owner, 400);
    await api("POST", path + "/tool-grant/revoke", {}, undefined, 403);
    await api("POST", path + "/tool-grant/revoke", {}, owner);
    await api("POST", path + "/tool-grant/revoke", {}, owner);
    await api("POST", "/api/internal/temporary-tools/vps", body, token, 401);
    expect((await read()).tasks?.find(task => task.threadId === threadId)?.toolGrant).toBeUndefined();
  } finally { await fixture.close(); }
}, 60_000);
