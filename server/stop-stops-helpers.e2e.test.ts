import { grantFixture } from "./testing/turn-access-fixture.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

it("stops the person’s current turn and the waiting routine with its teammates in the same chat", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") =>
    request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const post = (await cli("new-bot", "--name", "Post")).bot;
    grantFixture(session.info.dataDir, { botId: post.id }, ["agents:coordinate_bots"]);
    const cos = (await cli("new-bot", "--name", "Chief of staff")).bot;
    grantFixture(session.info.dataDir, { botId: cos.id }, ["mcp:agents:list_room_targets"]);
    const research = (await cli("new-bot", "--name", "Research")).bot;
    grantFixture(session.info.dataDir, { botId: research.id }, ["mcp:agents:list_room_targets"]);
    const planPath = join(session.info.dataDir, "room-plan.json");
    const started = join(session.info.dataDir, "helpers-started");
    const personal = join(session.info.dataDir, "person-started");
    writeFileSync(planPath, JSON.stringify({
      [post.id]: { script: [
        { key: "S1", match: ["S1-JOB"], steps: [{ arguments: { bot_ids: [cos.id, research.id], message: "S1-ASK: find the mailbox settings" } }], reply: "S1: asked two teammates." },
        { key: "person", match: ["S2-JOB"], readyFile: personal, gateFile: join(session.info.dataDir, "hold"), reply: "S2: not reached." },
      ] },
      [cos.id]: { script: [{ key: "S1-ASK", match: ["S1-ASK"], readyFile: started, delayMs: 8_000, reply: "S1-ASK late: the settings are in the old notes." }] },
      [research.id]: { script: [{ key: "S1-ASK", match: ["S1-ASK"], delayMs: 8_000, reply: "S1-ASK late: the host is imap.example.test." }] },
    }));
    const evidence = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
      ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages as any[];
    const busy = async (id: string) => ((await api("/api/bots?messages=0", undefined, "GET")).bots as any[]).find((bot) => bot.id === id)?.busy;
    const helpers = () => readHandoffs(session.info.dataDir).filter((node) => node.parentId);

    const { routine } = await api("/api/routines", { name: "Mail", prompt: "S1-JOB: fetch my mail", botId: post.id, schedule: { type: "limit_reset", engine: "claude" } });
    const { run } = await api(`/api/routines/${routine.id}/run`, {});
    const state = async () => (await api("/api/routines")).runs.find((row: any) => row.id === run.id);
    await expect.poll(state, { timeout: 20_000 }).toMatchObject({ threadId: post.activeTaskId, status: "waiting" });
    await expect.poll(() => existsSync(started) && helpers().every((node) => node.status === "running"), { timeout: 20_000 }).toBe(true);
    expect(helpers()).toHaveLength(2);

    await cli("send", "--bot", post.id, "--task", post.activeTaskId, "--text", "S2-JOB: write a draft");
    await expect.poll(() => existsSync(personal), { timeout: 15_000 }).toBe(true);
    await cli("interrupt", "--bot", post.id, "--task", post.activeTaskId);
    expect((await state()).status).toBe("cancelled");
    await expect.poll(() => busy(post.id), { timeout: 10_000 }).toBeFalsy();
    expect(readHandoffs(session.info.dataDir).filter(node => !node.parentId && node.threadId === post.activeTaskId).map(node => node.status))
      .toEqual(["cancelled", "cancelled"]);
    await expect.poll(() => helpers().map((node) => node.status), { timeout: 5_000 }).toEqual(["cancelled", "cancelled"]);
    await expect.poll(async () => (await busy(cos.id)) || (await busy(research.id)), { timeout: 10_000 }).toBeFalsy();
    expect((await messages(post.activeTaskId)).some((row) => /still working; open to stop it too/.test(row.tool?.name ?? "")), "no pill: nothing was left running").toBe(false);

    // Past the moment the helpers would have answered: nothing lands, and the asking chat never resumes.
    await new Promise((resolve) => setTimeout(resolve, 9_000));
    for (const node of helpers()) expect((await messages(node.threadId)).some((row) => /late:/.test(row.text ?? ""))).toBe(false);
    expect(evidence().filter((turn) => turn.botId === post.id && turn.resumed)).toEqual([]);
    expect((await messages(post.activeTaskId)).some(row => /S2: not reached/.test(row.text ?? ""))).toBe(false);
    expect(helpers().map((node) => node.status)).toEqual(["cancelled", "cancelled"]);
  } finally {
    await session.close();
  }
}, 90_000);
