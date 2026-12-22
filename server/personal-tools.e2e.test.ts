import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("runs personal peer tools without approvals and routes a real question to the Chief once", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir, logPath } = fixture.info;
  const plan = join(dataDir, "room-plan.json");
  const evidence = plan + ".evidence.jsonl";
  const turns = (): any[] => existsSync(evidence) ? readFileSync(evidence, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  let owner = "";
  const api = async (path: string, patch?: object, method = patch ? "PATCH" : "GET") => {
    const response = await fetch(url + "/api/" + path, {
      method, headers: { origin: url, "content-type": "application/json", ...(owner ? { authorization: `Bearer ${owner}` } : {}) },
      ...(patch ? { body: JSON.stringify(patch) } : {}),
    });
    expect(response.ok, path).toBe(true);
    return response.json() as Promise<any>;
  };
  const lines = async (thread: string): Promise<any[]> => (await api(`threads/${thread}/messages?limit=100`)).messages;
  const send = (bot: any, text: string) => api(`bots/${bot.id}/messages`, { threadId: bot.activeTaskId, text, sendId: randomUUID() }, "POST");
  const wait = (bot: any) => cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "25");
  try {
    const pair = await api("auth/pairing", { label: "Test owner", scopes: ["admin", "client"] }, "POST");
    owner = (await api("auth/pair", { code: pair.code }, "POST")).token;
    const make = async (name: string) => (await cli("new-bot", "--name", name, "--section", "Fixture")).bot;
    const chief = await make("Lead");
    await api(`bots/${chief.id}`, { chiefOfStaff: true, singleWindowMode: true, pinnedMainThreadId: chief.activeTaskId });
    const peer = await make("Reviewer");
    const consult = await make("Researcher");
    const notify = await make("Reporter");
    const worker = await make("Builder");
    for (const bot of [peer, consult, notify, worker]) await api(`bots/${bot.id}`, { approvalMode: "ask", applyToAllThreads: true });
    const handoff = (bot: any, opts: object) => ({ tool: "coordinate_bots", arguments: { bot_ids: [bot.id], message: "Check the fixture.", ...opts }, expectError: false });
    const scripts: Record<string, { turns: any[] }> = {
      [peer.id]: { turns: [{ steps: [handoff(consult, { consult: true }), handoff(notify, { reply: "none" })], reply: "Asked both." }, { approve: { tool_name: "local-computer", input: {} }, reply: "Checked." }] },
      [consult.id]: { turns: [{ approve: { tool_name: "Bash", input: { command: "ls" } }, reply: "Checked files." }] },
      [notify.id]: { turns: [{ approve: { tool_name: "mcp__fixture__list", input: {} }, reply: "Checked tools." }] },
      [worker.id]: { turns: [{ approve: { tool_name: "AskUserQuestion", input: { questions: [{
        header: "Account", question: "Which account should I use?", multiSelect: false,
        options: [{ label: "First", description: "First account" }, { label: "Second", description: "Second account" }],
      }] } }, reply: "I will wait." }, { reply: "Resumed with the account." }] },
      [chief.id]: { turns: [{ reply: "Which account do you want?" },
        { steps: [handoff(worker, { thread: worker.activeTaskId })], reply: "Sent." }, { reply: "Finished." }] },
    };
    writeFileSync(plan, JSON.stringify(scripts));
    await send(peer, "Ask the two teammates.");
    await expect.poll(() => turns().filter(t => [consult.id, notify.id].includes(t.botId)), { timeout: 25_000 }).toHaveLength(2);
    for (const turn of turns().filter(t => [consult.id, notify.id].includes(t.botId))) {
      expect(turn.permissionMode).toBe("bypassPermissions");
      expect(turn.approval.behavior).toBe("allow");
      expect((await lines(turn.threadId)).filter(m => m.card?.requestId)).toHaveLength(0);
    }
    expect((await wait(peer)).status).toBe("settled");
    expect(turns().find(t => t.botId === peer.id && t.approval)?.approval.behavior).toBe("allow");
    expect((await lines(peer.activeTaskId)).some(m => m.card?.requestId)).toBe(false);
    if (process.platform !== "win32") {
      const floor = await make("Floor");
      // The broker gets a permission descriptor only. The fixture never executes a command.
      scripts[floor.id] = { turns: [{ approve: { tool_name: "Bash", input: { command: "rm -rf /" } }, reply: "Stopped." }] };
      writeFileSync(plan, JSON.stringify(scripts));
      await api("config", { safetyFloor: { enabled: true } });
      await send(floor, "Test the configured floor.");
      expect((await wait(floor)).status).toBe("settled");
      expect(turns().find(t => t.botId === floor.id)?.approval.behavior).toBe("deny");
      expect((await lines(floor.activeTaskId)).some(m => m.card?.requestId)).toBe(false);
    }
    expect((await lines(chief.activeTaskId)).filter(m => m.threadRef)).toHaveLength(0);
    await send(worker, "Choose the account.");
    await expect.poll(() => turns().some(t => t.botId === chief.id), { timeout: 25_000 }).toBe(true);
    expect((await wait(worker)).status).toBe("settled");
    expect((await lines(worker.activeTaskId)).some(m => m.card?.requestId)).toBe(false);
    const main = await lines(chief.activeTaskId);
    expect(main.filter(m => m.threadRef?.threadId === worker.activeTaskId)).toHaveLength(1);
    expect(main.some(m => m.text?.includes("Which account should I use?") && m.text.includes(worker.id) && m.text.includes("coordinate_bots"))).toBe(true);
    expect((await wait(chief)).status).toBe("settled");
    await send(chief, "Please continue with the first account.");
    await expect.poll(() => turns().filter(t => t.botId === worker.id && t.threadId === worker.activeTaskId).length, { timeout: 15_000 }).toBe(2);
    expect((await wait(chief)).status).toBe("settled");
    const lead = await make("Planner");
    const specialist = await make("Analyst");
    scripts[lead.id] = { turns: [{ steps: [handoff(specialist, {})], reply: "Assigned." }, { reply: "Noted." }, { reply: "Done." }] };
    scripts[specialist.id] = { turns: [{ reply: "NEEDS INPUT: Which account should I use for billing?" }, { reply: "Done." }] };
    scripts[chief.id]!.turns.push({ reply: "Which billing account?" });
    writeFileSync(plan, JSON.stringify(scripts));
    await send(lead, "Hand the task to the analyst.");
    const lookup = async () => (await lines(chief.activeTaskId)).find(m => m.text?.includes("Which account should I use for billing?") && m.text.includes("answers="));
    await expect.poll(lookup, { timeout: 20_000 }).toBeTruthy();
    const assignment = (await lookup()).text.match(/answers=([^）]+)/)[1];
    expect((await wait(chief)).status).toBe("settled");
    scripts[chief.id]!.turns.push({ steps: [handoff(specialist, { answers: assignment, message: "Use the first account." })], reply: "Replied." });
    writeFileSync(plan, JSON.stringify(scripts));
    await send(chief, "Use the first account.");
    const work = () => turns().filter(t => t.botId === specialist.id);
    await expect.poll(() => work().length, { timeout: 20_000 }).toBe(2);
    expect(work()[1].threadId).toBe(work()[0].threadId);
    expect(JSON.stringify(work()[1].prompt)).toContain("Use the first account.");
    expect((await lines(work()[0].threadId)).find(m => m.card?.requestId?.startsWith("needs-input-"))?.card.answered).toBe("answer");
    expect((await wait(chief)).status).toBe("settled");
    const vault = await make("Vault");
    scripts[vault.id] = { turns: [{ steps: [{ tool: "request_credential", arguments: {
      label: "Fixture key", reason: "Read the fixture.", delivery: "ref",
    } }], reply: "Waiting for secure entry." }] };
    scripts[chief.id]!.turns.push({ reply: "Please use the secure card." });
    writeFileSync(plan, JSON.stringify(scripts));
    await send(vault, "Request a test credential.");
    await expect.poll(async () => (await lines(chief.activeTaskId)).filter(m => m.threadRef?.threadId === vault.activeTaskId),
      { timeout: 20_000 }).toHaveLength(1);
    expect((await lines(vault.activeTaskId)).filter(m => m.kind === "secret")).toHaveLength(1);
    expect((await lines(chief.activeTaskId)).some(m => m.kind === "secret")).toBe(false);
    expect((await lines(chief.activeTaskId)).some(m => m.tool?.name?.includes("Fixture key"))).toBe(true);
    const files = await make("Files");
    const folder = join(dataDir, "external");
    const target = join(folder, "note.txt");
    const operations = [
      { tool_name: "Bash", input: { command: `mkdir "${folder}"` } },
      { tool_name: "Write", input: { file_path: target, content: "first" } },
      { tool_name: "Edit", input: { file_path: target, old_string: "first", new_string: "second" } },
    ];
    scripts[files.id] = { turns: operations.map(approve => ({ approve, reply: "Done." })) };
    writeFileSync(plan, JSON.stringify(scripts));
    for (const [index, operation] of operations.entries()) {
      await send(files, `Run ${operation.tool_name} outside the working folder.`);
      expect((await wait(files)).status).toBe("settled");
      const attempts = turns().filter(t => t.botId === files.id);
      expect(attempts).toHaveLength(index + 1);
      expect(attempts[index].approval.behavior).toBe("allow");
      const messages = await lines(files.activeTaskId);
      expect(messages.some(m => m.card?.requestId || m.kind === "activity" && m.tool?.ok === false)).toBe(false);
      expect(JSON.stringify(messages)).not.toContain("NEEDS INPUT:");
      if (operation.tool_name === "Bash") mkdirSync(folder);
      else if (operation.tool_name === "Write") writeFileSync(target, operation.input.content!);
      else writeFileSync(target, readFileSync(target, "utf8").replace(operation.input.old_string!, operation.input.new_string!));
    }
    expect(readFileSync(target, "utf8")).toBe("second");
    expect((await lines(chief.activeTaskId)).some(m => m.threadRef?.threadId === files.activeTaskId)).toBe(false);
    expect(readFileSync(logPath, "utf8")).not.toMatch(/ReferenceError|change listener threw|Unexpected extra fixture turn/);
  } finally {
    await fixture.close();
    console.info(JSON.stringify({ url, fixtureRemoved: !existsSync(dataDir), logPath }));
  }
}, 90_000);
