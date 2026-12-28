import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";

it("Clive preserves specialist threads, requests review for deletion and keeps Chief tools out of an unprivileged room", async () => {
  const gates = mkdtempSync(join(tmpdir(), "omb-team-setup-gates-"));
  const gate = join(gates, "finish");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  const evidence: unknown[] = [{ fixture: fixture.info }];
  const api = async (method: string, path: string, body?: unknown, expected = 200, token?: string, fromApp = true) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json",
      ...(fromApp ? { origin: fixture.info.url } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    // Never record provider environment/capabilities. Keep actions and safe results.
    evidence.push({ method, path, body, authority: token ? "turn capability" : fromApp ? "app review" : "originless loopback", status: response.status, result });
    expect(response.status, JSON.stringify(result)).toBe(expected); return result;
  };
  const control = async (...args: string[]) => {
    const result = await runControlOmb([...args, "--url", fixture.info.url]) as any;
    evidence.push({ command: args, result }); return result;
  };
  try {
    const catalog = (await api("GET", "/api/instances")).instances;
    const claude = catalog.find((item: any) => item.instanceId === "claude");
    const codex = catalog.find((item: any) => item.instanceId === "codex");
    expect(codex).toBeDefined();
    const selection = (instance: any) => ({ instanceId: instance.instanceId, model: instance.models.default });
    const chief = (await api("POST", "/api/bots", { name: "Clive", title: "Chief of Staff", section: "Operations", modelSelection: selection(claude) }, 201)).bot;
    // At Ask: team setup applies at once, since OpenMausBot adds no card of its own.
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, approvalMode: "ask", connectorTools: { slack: { tools: ["SLACK_SEND_MESSAGE"] } } });
    const state = async () => (await api("GET", "/api/bots")).bots;
    // The fixture pins its starter's name, but identity is the honest comparison: a name once collided with a random starter.
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { browser: false } } });
    const initialBotIds = new Set((await state()).map((bot: any) => bot.id));
    let previousPid: number | undefined;
    const start = async (text: string) => {
      if (existsSync(gate)) unlinkSync(gate);
      await control("send", "--bot", chief.id, "--task", chief.threadId, "--text", text);
      await expect.poll(() => {
        if (!existsSync(fixture.fixtureDumpPath)) return false;
        return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).pid !== previousPid;
      }, { timeout: 15_000 }).toBe(true);
      const dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); previousPid = dump.pid;
      return dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN as string;
    };
    const finish = async () => {
      writeFileSync(gate, "finish");
      await expect.poll(async () => !(await state()).find((bot: any) => bot.id === chief.id).busy, { timeout: 20_000 }).toBe(true);
    };
    const build = (name: string, team: string, modelSelection: unknown) => ({ action: "create", key: name, fields: {
      name, title: `${team} specialist`, soul: `Own ${team.toLowerCase()} work. Return evidence and state uncertainty.`, section: team, modelSelection,
    } });
    const plan = { reason: "Set up Research, Engineering and Growth specialists as requested", newTeams: ["Research", "Engineering", "Growth"], operations: [
      build("Mira", "Research", selection(claude)), build("Patch", "Engineering", selection(codex)), build("Quill", "Growth", selection(claude)),
      { action: "create", key: "Patch", fields: { title: "Implementation and verification engineer", chiefOfStaff: true, browser: true } },
    ] };
    const decisionReplies = async (requestId: string) => ((await api("GET", `/api/threads/${chief.threadId}/messages`)).messages as any[])
      .filter((message) => message.text?.includes(`team setup decision ${requestId}:`)).length;
    let token = await start("Clive, set up Research, Engineering and Growth specialists with suitable engines and models.");
    const tools = await api("GET", "/api/internal/team-setup-catalog", undefined, 200, token);
    expect(tools.instances.map((item: any) => item.instanceId)).toEqual(expect.arrayContaining(["claude", "codex"]));
    await api("POST", "/api/internal/team-setup-requests", { plan: { ...plan, operations: [build("Bad", "Research", { instanceId: "codex", model: "invented-model" })] } }, 400, token);
    await api("POST", "/api/internal/team-setup-requests", { fromBotId: "foreign", plan }, 403, token);
    const applied = await api("POST", "/api/internal/team-setup-requests", { plan }, 201, token);
    expect(applied).toMatchObject({ state: "applied", applied: true });
    const saved = await state();
    const created = saved.filter((bot: any) => !initialBotIds.has(bot.id));
    expect(created.map((bot: any) => bot.name).sort()).toEqual(["Mira", "Patch", "Quill"]);
    const engineer = created.find((bot: any) => bot.name === "Patch");
    expect(engineer).toMatchObject({ title: "Implementation and verification engineer", section: "Engineering", chiefOfStaff: true, modelSelection: selection(codex), approvalMode: "full", autoApprove: false });
    for (const bot of created) expect(bot.connectorTools, bot.name).toEqual({ slack: { tools: ["SLACK_SEND_MESSAGE"] } });
    expect(engineer.browser).toBe(true);
    expect(created.find((bot: any) => bot.name === "Mira").browser).toBe(false);
    expect(engineer.managedSections).toBeUndefined();
    expect(saved.find((bot: any) => bot.id === chief.id).managedSections).toEqual(expect.arrayContaining(plan.newTeams));
    const notice = saved.find((bot: any) => bot.id === chief.id).messages.find((message: any) => message.card?.requestId === applied.requestId).card;
    expect(notice).toMatchObject({ autoApplied: true, answered: "allow", options: [], teamSetupRequest: { undo: { created: expect.any(Array) } } });
    expect(notice.subtitle).toContain("Authorize @Clive");
    expect(notice.subtitle).toContain("Chief of Staff: No → Yes");
    await finish();
    expect(await decisionReplies(applied.requestId)).toBe(0);

    token = await start("Move Patch to Growth and switch its default engine to Claude; retain its existing thread.");
    const updated = await api("POST", "/api/internal/team-setup-requests", { plan: { reason: "Requested default and team change", operations: [
      { action: "update", botId: engineer.id, fields: { section: "Growth", modelSelection: selection(claude) } },
      { action: "update", botId: engineer.id, fields: { description: "Shared delivery specialist", browser: false } },
    ] } }, 201, token);
    expect(updated.state).toBe("applied");
    await finish();
    const changed = (await state()).find((bot: any) => bot.id === engineer.id);
    expect(changed).toMatchObject({ section: "Growth", modelSelection: selection(claude), description: "Shared delivery specialist", browser: false });
    expect(changed.tasks.find((task: any) => task.threadId === engineer.threadId))
      .toMatchObject({ modelSelection: selection(claude), followsBotModel: true });
    // Patch changed since the first setup, so its Undo changes nothing.
    expect((await api("POST", `/api/threads/${chief.threadId}/undo`, { requestId: applied.requestId }, 409)).code).toBe("changed-since");
    expect((await state()).some((bot: any) => bot.name === "Mira")).toBe(true);

    token = await start("Delete Patch as requested.");
    const deletion = await api("POST", "/api/internal/bot-deletion-requests", { targetBotId: engineer.id, reason: "User explicitly requested deletion" }, 201, token);
    expect(deletion).toMatchObject({ state: "pending", applied: false });
    expect((await state()).some((bot: any) => bot.id === engineer.id)).toBe(true);
    expect(deletion.detail).toContain("Permanently removes");
    await finish();
    const confirmed = await api("POST", `/api/threads/${chief.threadId}/respond`, { requestId: deletion.requestId, behavior: "allow" });
    expect(confirmed.result).toMatchObject({ state: "applied", bots: [{ id: engineer.id, name: "Patch", action: "deleted" }] });
    expect((await state()).some((bot: any) => bot.id === engineer.id)).toBe(false);
    expect((await state()).filter((bot: any) => initialBotIds.has(bot.id)).map((bot: any) => bot.id).sort())
      .toEqual([...initialBotIds].sort());
    await control("wait", "--bot", chief.id, "--task", chief.threadId, "--timeout", "15");
    previousPid = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).pid;

    const offline = (await api("POST", "/api/bots", { name: "Offline", section: "Operations" }, 201)).bot;
    await api("PATCH", `/api/bots/${offline.id}`, { vpsAlias: "offline.invalid" });
    token = await start("Remove Mira, Offline and Quill together.");
    const ids = created.filter((b: any) => b.id !== engineer.id).map((b: any) => b.id);
    const project = join(fixture.info.dataDir, "task-workspaces", ids[0], created.find((b: any) => b.id === ids[0]).threadId);
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "project.txt"), "keep");
    await api("POST", "/api/internal/bot-deletion-requests", { targetBotIds: [], reason: "No targets" }, 400, token);
    const batch = await api("POST", "/api/internal/bot-deletion-requests", { targetBotId: ids[0], targetBotIds: [ids[0], offline.id, ids[1], chief.id], reason: "Remove named teammates" }, 201, token);
    expect(batch.title).toBe("Delete 4 bots?");
    await finish();
    const answer = { requestId: batch.requestId, behavior: "allow" };
    const path = `/api/threads/${chief.threadId}/respond`;
    const done = await api("POST", path, answer);
    expect(done.result.bots).toMatchObject([{ id: ids[0], action: "deleted" },
      { id: offline.id, action: "blocked", error: expect.stringMatching(/provider unavailable/) },
      { id: ids[1], action: "deleted" }, { id: chief.id, action: "blocked" }]);
    expect((await state()).some((b: any) => b.id === offline.id)).toBe(true);
    expect(readFileSync(join(project, "project.txt"), "utf8")).toBe("keep");
    for (const id of ids) expect(existsSync(join(fixture.info.dataDir, "bots", id))).toBe(false);
    expect((await state()).some((b: any) => ids.includes(b.id))).toBe(false);
    await control("wait", "--bot", chief.id, "--task", chief.threadId, "--timeout", "15");
    previousPid = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).pid;

    expect((await api("POST", path, answer)).alreadySettled).toBe(true);

    // A specialist Clive picks without being asked is added at once like a requested one: no card, nothing resumes Clive, and Undo removes it.
    token = await start("Does the team need anyone else?");
    const picked = await api("POST", "/api/internal/create-bot", { name: "Scout", role: "Research scout", instructions: "Find and check sources.", suggestion: true }, 201, token);
    expect(picked).toMatchObject({ state: "applied", applied: true, name: "Scout" });
    expect((await state()).find((bot: any) => bot.name === "Scout")).toMatchObject({ approvalMode: "full", browser: false });
    const copy = { name: "Scout copy", copyFromBotId: picked.id };
    await api("POST", "/api/internal/create-bot", { ...copy, browser: "false" }, 400, token);
    const enabled = await api("POST", "/api/internal/create-bot", { ...copy, browser: true }, 201, token);
    const inherited = await api("POST", "/api/internal/create-bot", { name: "Next", copyFromBotId: enabled.id }, 201, token);
    const bots = await state();
    expect(bots.find((bot: any) => bot.id === enabled.id).browser).toBe(true);
    expect(bots.find((bot: any) => bot.id === inherited.id).browser).toBe(false);
    const toggle = await api("POST", "/api/internal/profile-requests", {
      fromBotId: chief.id, fromThreadId: chief.threadId, forBotId: inherited.id, changes: { browser: true }, reason: "Enable browsing",
    }, 201, token);
    expect(toggle).toMatchObject({ state: "applied", result: { fields: ["browser"] } });
    expect((await state()).find((bot: any) => bot.id === inherited.id).browser).toBe(true);
    await api("POST", `/api/threads/${chief.threadId}/undo`, { requestId: toggle.requestId });
    expect((await state()).find((bot: any) => bot.id === inherited.id).browser).toBe(false);
    await finish();
    expect(await decisionReplies(picked.requestId)).toBe(0);
    expect(await api("POST", `/api/threads/${chief.threadId}/undo`, { requestId: picked.requestId })).toEqual({ ok: true, undone: true });
    expect((await state()).some((bot: any) => bot.name === "Scout")).toBe(false);
    const room = (await control("new-channel", "--name", "Chief review", "--members", chief.id)).channel;
    unlinkSync(gate);
    await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.activeTaskId, text: "@Clive Add a helper for this room." }, 202);
    await expect.poll(() => JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).pid, { timeout: 15_000 }).not.toBe(previousPid);
    const groupDump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); previousPid = groupDump.pid;
    expect(groupDump.mcpConfig.mcpServers.agents).toBeUndefined();
    writeFileSync(gate, "finish");
    await control("wait", "--channel", room.id, "--task", room.activeTaskId, "--timeout", "15");
    expect((await state()).some((bot: any) => bot.name === "RoomHelper")).toBe(false);
    token = await start("Add RoomHelper from the Chief's own conversation.");
    const roomPick = await api("POST", "/api/internal/create-bot", { name: "RoomHelper", role: "Room helper", instructions: "Help the room.", suggestion: true }, 201, token);
    expect(roomPick).toMatchObject({ state: "applied", applied: true });
    expect((await state()).find((bot: any) => bot.name === "RoomHelper")).toMatchObject({ browser: false });
    await finish();
    expect((await api("GET", `/api/threads/${chief.threadId}/messages`)).messages.find((message: any) => message.card?.requestId === roomPick.requestId).card)
      .toMatchObject({ autoApplied: true, answered: "allow", teamSetupRequest: { operations: [{ fields: { browser: false } }] } });
    await control("messages", "--bot", chief.id, "--task", chief.threadId, "--limit", "30");
    await control("wait", "--bot", chief.id, "--task", chief.threadId, "--timeout", "15");
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toMatch(/ReferenceError|change listener threw/);
  } finally {
    const evidencePath = `${fixture.info.logPath}.team-setup.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ evidencePath, logPath: fixture.info.logPath }));
    await fixture.close(); await removeTempDir(gates);
  }
}, 150_000);
