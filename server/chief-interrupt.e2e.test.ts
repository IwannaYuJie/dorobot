import { grantFixture } from "./testing/turn-access-fixture.ts";
// End-to-end verification of Chief-of-Staff interrupt_bot on the real server + scripted MCP agent:
// 1. Flow A (mode="stop"): Chief aborts a managed specialist's running delegated task, receives a
//    pre-interrupt progress snapshot, does NOT trigger the user Stop lock, immediately re-dispatches
//    with coordinate_bots(rework=true), and completes cleanly with zero incident reports.
// 2. Flow B (mode="intervene"): Chief aborts and immediately redirects with new_message in one call.
// 3. Authority boundaries:
//    - Non-Chief peer does not see interrupt_bot in tools/list and is rejected (403) if calling it.
//    - User-started 1:1 direct chat with a specialist cannot be interrupted by Chief (403) and finishes normally.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { CHIEF_STOPPED_TURN_NAME, PERSON_STOPPED_TURN_NAME } from "../shared/client-cancel.ts";
import { DIRECT_CHAT_REFUSAL } from "./chief-interrupt.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

const SETTLED = "Your downstream room requests have settled.";

it("Flow A (mode=stop): aborts delegated task, returns snapshot, allows immediate re-dispatch, files zero incidents", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init?: { method?: string; body?: string }) => request(path, init ?? {}, session.info.url) as Promise<any>;
  try {
    const chief = (await cli("new-bot", "--name", "ChiefLead")).bot;
    const spec = (await cli("new-bot", "--name", "SpecWorker")).bot;
    grantFixture(session.info.dataDir, { botId: spec.id }, ["mcp:agents:list_room_targets"]);
    await api(`/api/bots/${chief.id}`, { method: "PATCH", body: JSON.stringify({ chiefOfStaff: true }) });

    const planPath = join(session.info.dataDir, "room-plan.json");
    const slowStarted = join(session.info.dataDir, "slow-started");

    writeFileSync(planPath, JSON.stringify({
      [chief.id]: {
        script: [
          {
            key: "DISPATCH_EXPENSIVE",
            match: ["START_EXPENSIVE_JOB"],
            steps: [{
              tool: "coordinate_bots",
              arguments: { bot_ids: [spec.id], message: "SLOW_EXPENSIVE: run heavy audit", thread: "standing" },
            }],
            reply: "Dispatched heavy audit to SpecWorker.",
          },
          {
            key: "STOP_AND_REDISPATCH",
            match: ["ABORT_AND_SWITCH_MODEL"],
            steps: [
              {
                tool: "interrupt_bot",
                arguments: { bot_id: spec.id, reason: "Model too expensive, switching before retry", mode: "stop" },
              },
              {
                tool: "coordinate_bots",
                arguments: { bot_ids: [spec.id], message: "FAST_CHEAP: run lightweight audit", thread: "standing", rework: true },
              },
            ],
            reply: "Interrupted heavy audit and re-dispatched lightweight audit.",
          },
          {
            key: "CHIEF_FINAL",
            match: [SETTLED, "FAST_CHEAP_RESULT_OK"],
            reply: "ALL_DONE_LIGHTWEIGHT",
          },
        ],
      },
      [spec.id]: {
        script: [
          {
            key: "SLOW_EXPENSIVE",
            match: ["SLOW_EXPENSIVE"],
            readyFile: slowStarted,
            progress: "Scanning chapter 1 on expensive model...",
            delayMs: 30_000,
            reply: "SHOULD_NOT_FINISH_EXPENSIVE",
          },
          {
            key: "FAST_CHEAP",
            match: ["FAST_CHEAP"],
            reply: "FAST_CHEAP_RESULT_OK",
          },
        ],
      },
    }));

    const evidence = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
      ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages as any[];
    const said = async (threadId: string, text: string) => (await messages(threadId)).some((m) => m.text === text);
    const handoff = (substr: string) => readHandoffs(session.info.dataDir).find((n) => n.parentId && n.text.includes(substr));

    // 1. User triggers Chief to delegate expensive job
    await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "START_EXPENSIVE_JOB");
    await expect.poll(() => existsSync(slowStarted), { timeout: 20_000 }).toBe(true);
    const slowNode = handoff("SLOW_EXPENSIVE")!;
    expect(slowNode.status).toBe("running");

    // 2. User tells Chief to abort and re-dispatch
    await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "ABORT_AND_SWITCH_MODEL");
    await expect.poll(() => said(chief.activeTaskId, "ALL_DONE_LIGHTWEIGHT"), { timeout: 30_000 }).toBe(true);

    // 3. Verify Chief's tools/list includes interrupt_bot and interrupt_bot returned snapshot
    const stopTurn = evidence().find((t) => t.planKey === "STOP_AND_REDISPATCH");
    expect(stopTurn).toBeTruthy();
    const chiefTools = (stopTurn.evidence[0]?.result?.tools ?? []).map((t: any) => t.name);
    expect(chiefTools).toContain("interrupt_bot");

    const interruptStep = stopTurn.evidence.find((e: any) => e.step?.tool === "interrupt_bot");
    expect(interruptStep?.response?.result?.isError).toBeFalsy();
    const interruptText = (interruptStep?.response?.result?.content ?? []).map((c: any) => c.text).join("\n");
    expect(interruptText).toContain("Interrupted");
    expect(interruptText).toContain("SpecWorker");
    expect(interruptText).toContain("user stop lock NOT set");
    expect(interruptText).toContain("Scanning chapter 1 on expensive model...");
    expect(interruptText).not.toContain("the target bot was not interrupted");
    expect(interruptText).toContain("Model too expensive");

    // Re-dispatch step succeeded (no STOPPED_AGAIN lock!)
    const redispatchStep = stopTurn.evidence.find((e: any) => e.step?.tool === "coordinate_bots");
    expect(redispatchStep?.response?.result?.isError).toBeFalsy();

    // 4. Verify runtime handoff records
    const slowAfter = handoff("SLOW_EXPENSIVE")!;
    expect(slowAfter.status).toBe("cancelled");
    expect(slowAfter.stoppedBy).toMatchObject({
      kind: "chief",
      botId: chief.id,
      botName: "ChiefLead",
      reason: "Model too expensive, switching before retry",
    });
    const fastAfter = handoff("FAST_CHEAP")!;
    expect(fastAfter.status).toBe("completed");

    // 5. Verify specialist transcript has Chief interrupt activity row, NOT user Stop, NOT error
    const specMsgs = await messages(slowAfter.threadId);
    const chiefStopRow = specMsgs.find((m) => m.kind === "activity" && m.tool?.name === CHIEF_STOPPED_TURN_NAME);
    expect(chiefStopRow).toBeTruthy();
    expect(chiefStopRow.chiefInterrupt).toMatchObject({
      botId: chief.id,
      botName: "ChiefLead",
      reason: "Model too expensive, switching before retry",
    });
    expect(chiefStopRow.chiefInterrupt.intervened).toBeFalsy();
    expect(specMsgs.some((m) => m.kind === "activity" && m.tool?.name === PERSON_STOPPED_TURN_NAME)).toBe(false);
    expect(specMsgs.some((m) => m.text === "SHOULD_NOT_FINISH_EXPENSIVE")).toBe(false);

    // 6. Verify ZERO incident reports filed in Chief's "Problems to look at"
    const chiefTasks = (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === chief.id).tasks as any[];
    const incidentThreads = chiefTasks.filter((t) => String(t.title ?? "").includes("Problems to look at"));
    expect(incidentThreads).toHaveLength(0);
  } finally {
    await session.close();
  }
}, 120_000);

it("Flow B (mode=intervene): aborts and immediately redirects specialist in a single call", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init?: { method?: string; body?: string }) => request(path, init ?? {}, session.info.url) as Promise<any>;
  try {
    const chief = (await cli("new-bot", "--name", "ChiefLead")).bot;
    const spec = (await cli("new-bot", "--name", "SpecWorker")).bot;
    grantFixture(session.info.dataDir, { botId: spec.id }, ["mcp:agents:list_room_targets"]);
    await api(`/api/bots/${chief.id}`, { method: "PATCH", body: JSON.stringify({ chiefOfStaff: true }) });

    const planPath = join(session.info.dataDir, "room-plan.json");
    const slowStarted = join(session.info.dataDir, "intervene-started");

    writeFileSync(planPath, JSON.stringify({
      [chief.id]: {
        script: [
          {
            key: "DISPATCH_OLD",
            match: ["RUN_OLD_DIRECTION"],
            steps: [{
              tool: "coordinate_bots",
              arguments: { bot_ids: [spec.id], message: "OLD_PLAN: deep crawl", thread: "standing" },
            }],
            reply: "Sent OLD_PLAN.",
          },
          {
            key: "DO_INTERVENE",
            match: ["PIVOT_NOW"],
            steps: [{
              tool: "interrupt_bot",
              arguments: {
                bot_id: spec.id,
                reason: "Requirements changed",
                mode: "intervene",
                new_message: "NEW_PLAN: quick summary only",
              },
            }],
            reply: "Intervened and redirected SpecWorker.",
          },
          {
            key: "INTERVENE_SETTLED",
            match: [SETTLED, "NEW_PLAN_DONE"],
            reply: "INTERVENE_FLOW_COMPLETE",
          },
        ],
      },
      [spec.id]: {
        script: [
          {
            key: "OLD_PLAN",
            match: ["OLD_PLAN"],
            readyFile: slowStarted,
            delayMs: 30_000,
            reply: "OLD_PLAN_SHOULD_NOT_FINISH",
          },
          {
            key: "NEW_PLAN",
            match: ["NEW_PLAN"],
            reply: "NEW_PLAN_DONE",
          },
        ],
      },
    }));

    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages as any[];
    const said = async (threadId: string, text: string) => (await messages(threadId)).some((m) => m.text === text);
    const handoff = (substr: string) => readHandoffs(session.info.dataDir).find((n) => n.parentId && n.text.includes(substr));

    await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "RUN_OLD_DIRECTION");
    await expect.poll(() => existsSync(slowStarted), { timeout: 20_000 }).toBe(true);

    await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "PIVOT_NOW");
    await expect.poll(() => said(chief.activeTaskId, "INTERVENE_FLOW_COMPLETE"), { timeout: 30_000 }).toBe(true);

    const oldNode = handoff("OLD_PLAN")!;
    expect(oldNode.status).toBe("cancelled");
    expect(oldNode.stoppedBy).toMatchObject({
      kind: "chief",
      botId: chief.id,
      reason: "Requirements changed",
      intervened: true,
    });
    expect(handoff("NEW_PLAN")?.status).toBe("completed");

    const specMsgs = await messages(oldNode.threadId);
    const row = specMsgs.find((m) => m.kind === "activity" && m.tool?.name === CHIEF_STOPPED_TURN_NAME);
    expect(row?.chiefInterrupt?.intervened).toBe(true);
  } finally {
    await session.close();
  }
}, 120_000);

it("Authority boundaries: non-Chief peer hidden/403 & user 1:1 direct chat strictly protected (403)", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init?: { method?: string; body?: string }) => request(path, init ?? {}, session.info.url) as Promise<any>;
  try {
    const chief = (await cli("new-bot", "--name", "ChiefLead")).bot;
    const peerA = (await cli("new-bot", "--name", "PeerA")).bot;
    grantFixture(session.info.dataDir, { botId: peerA.id }, ["mcp:agents:list_room_targets"]);
    const peerB = (await cli("new-bot", "--name", "PeerB")).bot;
    grantFixture(session.info.dataDir, { botId: peerB.id }, ["mcp:agents:list_room_targets"]);
    await api(`/api/bots/${chief.id}`, { method: "PATCH", body: JSON.stringify({ chiefOfStaff: true }) });

    const planPath = join(session.info.dataDir, "room-plan.json");
    const directStarted = join(session.info.dataDir, "direct-started");
    const directGate = join(session.info.dataDir, "direct-gate");

    writeFileSync(planPath, JSON.stringify({
      [peerA.id]: {
        script: [
          {
            key: "PEER_TRY_INTERRUPT",
            match: ["TRY_UNAUTHORIZED_INTERRUPT"],
            steps: [{
              tool: "interrupt_bot",
              arguments: { bot_id: peerB.id, reason: "Unauthorized peer attempt" },
              expectError: true,
            }],
            reply: "PEER_REJECTED_AS_EXPECTED",
          },
        ],
      },
      [peerB.id]: {
        script: [
          {
            key: "DIRECT_USER_CHAT",
            match: ["USER_PRIVATE_1V1"],
            readyFile: directStarted,
            gateFile: directGate,
            reply: "DIRECT_1V1_COMPLETED_UNTOUCHED",
          },
        ],
      },
      [chief.id]: {
        script: [
          {
            key: "CHIEF_TRY_DIRECT",
            match: ["TRY_INTERRUPT_DIRECT_1V1"],
            steps: [{
              tool: "interrupt_bot",
              arguments: { bot_id: peerB.id, thread_id: peerB.activeTaskId, reason: "Attempting direct chat interrupt" },
              expectError: true,
            }],
            reply: "DIRECT_REFUSED_AS_EXPECTED",
          },
        ],
      },
    }));

    const evidence = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
      ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages as any[];
    const said = async (threadId: string, text: string) => (await messages(threadId)).some((m) => m.text === text);

    // 1. Non-Chief peer A tries interrupt_bot -> hidden from tools/list AND rejected
    await cli("send", "--bot", peerA.id, "--task", peerA.activeTaskId, "--text", "TRY_UNAUTHORIZED_INTERRUPT");
    await expect.poll(() => said(peerA.activeTaskId, "PEER_REJECTED_AS_EXPECTED"), { timeout: 20_000 }).toBe(true);
    const peerTurn = evidence().find((t) => t.planKey === "PEER_TRY_INTERRUPT");
    const peerTools = (peerTurn.evidence[0]?.result?.tools ?? []).map((t: any) => t.name);
    expect(peerTools).not.toContain("interrupt_bot");

    // 2. User starts a direct 1:1 chat with PeerB; Chief tries to interrupt PeerB's direct thread -> 403 refusal
    await cli("send", "--bot", peerB.id, "--task", peerB.activeTaskId, "--text", "USER_PRIVATE_1V1");
    await expect.poll(() => existsSync(directStarted), { timeout: 20_000 }).toBe(true);

    await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "TRY_INTERRUPT_DIRECT_1V1");
    await expect.poll(() => said(chief.activeTaskId, "DIRECT_REFUSED_AS_EXPECTED"), { timeout: 20_000 }).toBe(true);

    const chiefTurn = evidence().find((t) => t.planKey === "CHIEF_TRY_DIRECT");
    const refusedStep = chiefTurn.evidence.find((e: any) => e.step?.tool === "interrupt_bot");
    expect(refusedStep?.response?.result?.isError).toBe(true);
    const refusedText = (refusedStep?.response?.result?.content ?? []).map((c: any) => c.text).join("\n");
    expect(refusedText).toContain(DIRECT_CHAT_REFUSAL);

    // Release PeerB's 1:1 chat gate -> verify it completes completely untouched!
    writeFileSync(directGate, "go");
    await expect.poll(() => said(peerB.activeTaskId, "DIRECT_1V1_COMPLETED_UNTOUCHED"), { timeout: 20_000 }).toBe(true);
  } finally {
    await session.close();
  }
}, 120_000);
