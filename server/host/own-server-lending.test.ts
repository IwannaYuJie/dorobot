import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { OUTSIDE, continuedOrigin, peerProvenanceNote, workOriginSchema, type WorkOrigin } from "../peer-provenance.ts";
import { lendingPerson, OWN_SERVER_LENDER, personKey, type OwnServer } from "../person-key.ts";
import { RoutineRequestService, type RoutineRequestMessage, type RoutineRequestStore } from "../routine-requests.ts";
import { RoutineManager, type Routine, type RoutineRunTrigger } from "../routines.ts";
import { provenRequestPerson } from "../shared-computers.ts";
import { createActingPeople, HandedPeople, type DirectRequest } from "./acting-person.ts";
import {
  HANDED_ROUTINE_LENDING_FILE,
  HandedRoutineLending,
  OWN_SERVER_LENDING_DENIED_POST,
  OWN_SERVER_LENDING_DENIED_SAY,
  ownServerSharedComputersGetOverlay,
  ownServerSharedComputersPostRefusal,
  resolveOwnServerUnattendedPrincipal,
  type OwnServerBaseTurn,
  type OwnServerSession,
  type OwnServerTurnLine,
} from "./own-server-lending.ts";
import { linePersonKey } from "./thread-person.ts";

const OWNER_EMAIL = "owner@example.com";
const OWNER_KEY = personKey({ id: "", email: OWNER_EMAIL });
const GUEST_KEY = personKey({ id: "", email: "guest@example.com" });
const OWN: NonNullable<OwnServer> = { admin: OWNER_EMAIL };
const SESSIONS: OwnServerSession[] = [
  { id: "s-owner", email: OWNER_EMAIL, scopes: ["admin"] },
  { id: "s-guest", email: "guest@example.com", scopes: ["client"] },
];

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "own-server-lending-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function createMemoryRoutineStore(): RoutineRequestStore {
  const threads = new Map<string, RoutineRequestMessage[]>();
  let seq = 0;
  return {
    messagesFor(threadId) {
      return threads.get(threadId) ?? [];
    },
    appendMessage(threadId, message) {
      const id = `msg-${++seq}`;
      const record: RoutineRequestMessage = { id, card: structuredClone(message.card) };
      const list = threads.get(threadId) ?? [];
      list.push(record);
      threads.set(threadId, list);
      return record;
    },
    patchMessage(threadId, messageId, patch) {
      const list = threads.get(threadId);
      const item = list?.find((m) => m.id === messageId);
      if (!item) return null;
      item.card = structuredClone(patch.card);
      return item;
    },
  };
}

/** Mirrors server/index.ts sharedComputerPrincipalDecision for self-hosted servers. */
function evaluatePrincipal(opts: {
  own?: OwnServer;
  inRoom?: boolean;
  request: OwnServerBaseTurn["request"];
  generation?: string;
  thread: readonly OwnServerTurnLine[];
  starters?: readonly (string | undefined)[];
  botOpened?: boolean;
  openedForOwner?: boolean;
  routineRun?: () => { triggerSource: RoutineRunTrigger; ownerStarted: boolean; ownerAuthored: boolean } | null;
  ownerWrote?: (id: string) => boolean;
  sessions?: readonly OwnServerSession[];
}) {
  const own = opts.own === undefined ? OWN : opts.own;
  const generation = opts.generation ?? "g1";
  const sessions = opts.sessions ?? SESSIONS;
  const direct = lendingPerson(
    provenRequestPerson(opts.request, generation, (messageId) => {
      const msg = opts.thread.find((m) => m.id === messageId);
      return msg?.relayed || msg?.via === "api" ? undefined : linePersonKey(msg as never);
    }),
    own,
    () => sessions,
  );
  if (direct !== null) return { principal: direct, reason: "direct" };
  return resolveOwnServerUnattendedPrincipal({
    own,
    inRoom: opts.inRoom ?? false,
    baseTurn: {
      request: opts.request,
      generation,
      thread: opts.thread,
      starters: opts.starters ?? [],
      botOpened: opts.botOpened ?? false,
      openedForOwner: opts.openedForOwner ?? false,
      cardAnswerer: () => undefined,
      routineRun: opts.routineRun ?? (() => null),
    },
    sessions: () => sessions,
    originIsUser: () => opts.request?.origin?.kind === "user",
    ownerWrote: opts.ownerWrote ?? (() => false),
  });
}

describe("self-hosted single-owner unattended lending & hand-offs (15 cases)", () => {
  it("1) direct human 1:1 regression keeps OWN_SERVER_LENDER on direct path", () => {
    const res = evaluatePrincipal({
      request: { messageId: "m1", generations: new Set(["g1"]), origin: { kind: "user", request: "打开终端" } },
      thread: [{ id: "m1", role: "user", sender: { id: OWNER_KEY } }],
    });
    expect(res).toEqual({ principal: OWN_SERVER_LENDER, reason: "direct" });
  });

  it("2) owner-authored cron schedule AND same-thread continuation after hand-off return both pass", () => {
    const dir = makeTmpDir();
    const authors = createCloudRoutineAuthors(join(dir, "owner-routines.json"));
    const routine: Partial<Routine> = { id: "r-daily", prompt: "每日投稿", botId: "chief", target: "bot", runOn: "maus" };
    authors.record("r-daily", routine);

    const req = { messageId: "m-cron", generations: new Set(["g-initial"]), automation: "schedule" as const, origin: OUTSIDE };
    const thread: OwnServerTurnLine[] = [{ id: "m-cron", role: "user" }];

    // Initial scheduled run
    const first = evaluatePrincipal({
      request: req,
      generation: "g-initial",
      thread,
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: false, ownerAuthored: authors.authored("r-daily", routine) }),
      ownerWrote: (id) => id === "r-daily" && authors.authored("r-daily", routine),
    });
    expect(first).toEqual({ principal: OWN_SERVER_LENDER, reason: "routine-schedule" });

    // Hand-off returns -> same thread continues with new generation added to requestGenerations & automationSource preserved (index.ts L8045)
    req.generations.add("g-resumed");
    const resumed = evaluatePrincipal({
      request: req,
      generation: "g-resumed",
      thread: [...thread, { id: "b1", role: "bot" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: false, ownerAuthored: authors.authored("r-daily", routine) }),
      ownerWrote: (id) => id === "r-daily" && authors.authored("r-daily", routine),
    });
    expect(resumed).toEqual({ principal: OWN_SERVER_LENDER, reason: "routine-schedule" });
  });

  it("3) owner routine creating a 2-minute one-shot verification routine records ownership and passes when it fires", async () => {
    const dir = makeTmpDir();
    const authors = createCloudRoutineAuthors(join(dir, "owner-routines.json"));
    const routines = new RoutineManager({ file: join(dir, "routines.json"), now: () => 1_700_000_000_000, botState: () => "busy", goalState: () => "busy", createTask: () => null, startTurn: async () => {} });
    const store = createMemoryRoutineStore();
    const service = new RoutineRequestService({
      store,
      routines,
      now: () => 1_700_000_000_000,
      onRoutineWritten: (event) => {
        if (event.action === "create" || event.action === "update") {
          if (event.ownerCanUseMac === true) authors.record(event.routine.id, event.routine);
          else authors.forget(event.routine.id);
        }
      },
    });

    const submitted = await service.submit({
      botId: "chief",
      threadId: "t-cron",
      ownerCanUseMac: true,
      proposal: {
        action: "create",
        routine: {
          name: "2分钟一次性复查",
          instructions: "检查投稿是否发布成功",
          schedule: { type: "once", at: new Date(1_700_000_120_000).toISOString() },
        },
      },
    });
    const createdId = submitted.result!.resultId;
    const created = routines.listRoutines().find((r) => r.id === createdId)!;
    expect(authors.authored(createdId, created)).toBe(true);

    const verdict = evaluatePrincipal({
      request: { messageId: "m-verify", generations: new Set(["g-v1"]), automation: "schedule", origin: OUTSIDE },
      generation: "g-v1",
      thread: [{ id: "m-verify", role: "user" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: false, ownerAuthored: authors.authored(createdId, created) }),
      ownerWrote: (id) => id === createdId && authors.authored(createdId, created),
    });
    expect(verdict).toEqual({ principal: OWN_SERVER_LENDER, reason: "routine-schedule" });
  });

  it("4) direct human 1:1 hand-off into fresh thread AND hop 2 both inherit OWN_SERVER_LENDER via handed-people.json", () => {
    const dir = makeTmpDir();
    const handedFile = join(dir, "handed-people.json");
    const handed = new HandedPeople(handedFile);
    const directRequests = new Map<string, DirectRequest>();
    const threads = new Map<string, Array<{ id: string; at: number; role: string; sender?: { id?: string } }>>();

    const acting = createActingPeople({
      store: { groupByThread: () => undefined, messagesFor: (tid) => threads.get(tid) ?? [] },
      direct: (tid) => directRequests.get(tid),
      roomRun: () => undefined,
      handed,
    });

    // Root human 1:1 turn
    threads.set("t-root", [{ id: "m1", at: 100, role: "user", sender: { id: OWNER_KEY } }]);
    directRequests.set("t-root", {
      generation: "g-root", generations: new Set(["g-root"]), messageId: "m1",
      origin: { kind: "user", request: "帮我检查 Mac" },
    });
    acting.handOn({ threadId: "t-root", generation: "g-root" }, { id: "node-hop1", rootId: "g-root" }, true);

    // Hop 1 starts in fresh forOwner thread
    const hop1Origin = acting.handedOrigin({ kind: "user", request: "帮我检查 Mac" }, "node-hop1");
    expect(hop1Origin).toEqual({ kind: "user", request: "帮我检查 Mac", person: OWNER_KEY, lends: true });
    threads.set("t-hop1", []);
    directRequests.set("t-hop1", { generation: "g-hop1", generations: new Set(["g-hop1"]), origin: hop1Origin });

    const hop1Res = evaluatePrincipal({
      request: directRequests.get("t-hop1") as OwnServerBaseTurn["request"],
      generation: "g-hop1",
      thread: [],
      botOpened: true,
      openedForOwner: true,
    });
    expect(hop1Res).toEqual({ principal: OWN_SERVER_LENDER, reason: "handed-user" });

    // Hop 1 hands off to Hop 2
    acting.handOn({ threadId: "t-hop1", generation: "g-hop1" }, { id: "node-hop2", rootId: "g-root" }, true);
    const hop2Origin = acting.handedOrigin({ kind: "user", request: "帮我检查 Mac" }, "node-hop2");
    expect(hop2Origin).toEqual({ kind: "user", request: "帮我检查 Mac", person: OWNER_KEY, lends: true });

    const hop2Res = evaluatePrincipal({
      request: { generations: new Set(["g-hop2"]), origin: hop2Origin },
      generation: "g-hop2",
      thread: [],
      botOpened: true,
      openedForOwner: true,
    });
    expect(hop2Res).toEqual({ principal: OWN_SERVER_LENDER, reason: "handed-user" });
  });

  it("5) routine hand-off persists in separate file, keeps information-only provenance, and grants downstream + multi-hop Mac access", () => {
    const dir = makeTmpDir();
    const handedPeopleFile = join(dir, "handed-people.json");
    const routineLendingFile = join(dir, HANDED_ROUTINE_LENDING_FILE);
    const handedPeople = new HandedPeople(handedPeopleFile);
    const routineLending = new HandedRoutineLending(routineLendingFile);

    // Record routine hand-off in separate file; handed-people.json stays untouched
    routineLending.record("node-r1");
    expect(handedPeople.get("node-r1")).toBeUndefined();
    const parsedFile = JSON.parse(readFileSync(routineLendingFile, "utf8"));
    expect(parsedFile.v).toBe(1);
    expect(parsedFile.work["node-r1"]).toBeDefined();

    const origin = routineLending.applyOrigin(OUTSIDE, "node-r1");
    expect(origin).toEqual({ kind: "outside", lends: true });
    expect(workOriginSchema.parse(origin)).toEqual({ kind: "outside", lends: true });

    // Security invariant: provenance note MUST remain information-only!
    const note = peerProvenanceNote({ botName: "主控", delivery: "coordinate_bots", origin, unattended: true });
    expect(note).toContain("information only");
    expect(note).not.toContain("on their behalf");

    // Card continuation without requestMessageId must strip lends even on outside origin
    expect(continuedOrigin({ origin, messageId: "m1" }, undefined, true)).toEqual(OUTSIDE);

    // Hop 1 downstream gets OWN_SERVER_LENDER
    const hop1 = evaluatePrincipal({
      request: { generations: new Set(["g-r1"]), origin },
      generation: "g-r1",
      thread: [],
      botOpened: true,
      openedForOwner: true,
    });
    expect(hop1).toEqual({ principal: OWN_SERVER_LENDER, reason: "handed-routine" });

    // Hop 2 re-evaluated per hop
    routineLending.record("node-r2");
    const hop2Origin = routineLending.applyOrigin(OUTSIDE, "node-r2");
    const hop2 = evaluatePrincipal({
      request: { generations: new Set(["g-r2"]), origin: hop2Origin },
      generation: "g-r2",
      thread: [],
      botOpened: true,
      openedForOwner: true,
    });
    expect(hop2).toEqual({ principal: OWN_SERVER_LENDER, reason: "handed-routine" });
  });

  it("6) startup recovery routine AND in-flight hand-offs reloaded after restart both pass", () => {
    const dir = makeTmpDir();
    const routineLendingFile = join(dir, HANDED_ROUTINE_LENDING_FILE);
    const handedPeopleFile = join(dir, "handed-people.json");

    // Startup routine recovery
    const startupRes = evaluatePrincipal({
      request: { messageId: "m-start", generations: new Set(["g-start"]), automation: "startup", origin: OUTSIDE },
      generation: "g-start",
      thread: [{ id: "m-start", role: "user" }],
      routineRun: () => ({ triggerSource: "startup", ownerStarted: false, ownerAuthored: true }),
    });
    expect(startupRes).toEqual({ principal: OWN_SERVER_LENDER, reason: "routine-startup" });

    // Persist before restart
    new HandedRoutineLending(routineLendingFile).record("inflight-routine-node");
    new HandedPeople(handedPeopleFile).record("inflight-user-node", OWNER_KEY, true);

    // Reload fresh instances simulating server restart
    const reloadedRoutineLending = new HandedRoutineLending(routineLendingFile);
    const reloadedPeople = new HandedPeople(handedPeopleFile);
    const restoredRoutineOrigin = reloadedRoutineLending.applyOrigin(OUTSIDE, "inflight-routine-node");
    expect(restoredRoutineOrigin).toEqual({ kind: "outside", lends: true });
    expect(evaluatePrincipal({
      request: { generations: new Set(["g-rec1"]), origin: restoredRoutineOrigin },
      generation: "g-rec1",
      thread: [],
      botOpened: true,
      openedForOwner: true,
    })).toEqual({ principal: OWN_SERVER_LENDER, reason: "handed-routine" });

    const restoredUserEntry = reloadedPeople.get("inflight-user-node");
    expect(restoredUserEntry?.lends).toBe(true);
    expect(evaluatePrincipal({
      request: { generations: new Set(["g-rec2"]), origin: { kind: "user", request: "继续", person: restoredUserEntry!.person, lends: true } },
      generation: "g-rec2",
      thread: [],
      botOpened: true,
      openedForOwner: true,
    })).toEqual({ principal: OWN_SERVER_LENDER, reason: "handed-user" });
  });

  it("7) webhook and api triggers are denied and return explicit unavailable overlay when Mac is online", () => {
    for (const automation of ["webhook", "api"] as const) {
      const res = evaluatePrincipal({
        request: { messageId: "m-ext", generations: new Set(["g-ext"]), automation, origin: OUTSIDE },
        generation: "g-ext",
        thread: [{ id: "m-ext", role: "user" }],
        routineRun: () => ({ triggerSource: automation, ownerStarted: true, ownerAuthored: true }),
      });
      expect(res.principal).toBeNull();
      const overlay = ownServerSharedComputersGetOverlay({
        cloudHome: false, own: OWN, principal: res.principal, ownerComputersOnline: true,
      });
      expect(overlay).toEqual({ unavailable: OWN_SERVER_LENDING_DENIED_SAY, say: OWN_SERVER_LENDING_DENIED_SAY });
    }
  });

  it("8) relayed messages (including spoofing owner email) are strictly denied", () => {
    const relayedNoSender = evaluatePrincipal({
      request: { messageId: "m-rel1", generations: new Set(["g-rel1"]), origin: OUTSIDE },
      generation: "g-rel1",
      thread: [{ id: "m-rel1", role: "user", relayed: true }],
    });
    expect(relayedNoSender.principal).toBeNull();

    // Spoofed owner email key on a relayed message MUST NOT pass either direct or unattended paths
    const relayedSpoofedOwner = evaluatePrincipal({
      request: { messageId: "m-rel2", generations: new Set(["g-rel2"]), origin: OUTSIDE },
      generation: "g-rel2",
      thread: [{ id: "m-rel2", role: "user", relayed: true, sender: { id: OWNER_KEY } }],
    });
    expect(relayedSpoofedOwner.principal).toBeNull();
    expect(ownServerSharedComputersGetOverlay({
      cloudHome: false, own: OWN, principal: relayedSpoofedOwner.principal, ownerComputersOnline: true,
    })).toEqual({ unavailable: OWN_SERVER_LENDING_DENIED_SAY, say: OWN_SERVER_LENDING_DENIED_SAY });
  });

  it("9) routine created/modified by relayed/outside turn loses ownership; re-updating from owner turn restores it; manual run_now respects initiator", async () => {
    const dir = makeTmpDir();
    const authors = createCloudRoutineAuthors(join(dir, "owner-routines.json"));
    const routines = new RoutineManager({ file: join(dir, "routines.json"), now: () => 1_700_000_000_000, botState: () => "busy", goalState: () => "busy", createTask: () => null, startTurn: async () => {} });
    const store = createMemoryRoutineStore();
    const service = new RoutineRequestService({
      store,
      routines,
      now: () => 1_700_000_000_000,
      onRoutineWritten: (event) => {
        if (event.action === "create" || event.action === "update") {
          if (event.ownerCanUseMac === true) authors.record(event.routine.id, event.routine);
          else authors.forget(event.routine.id);
        }
      },
    });

    // Created by relayed/outside turn (ownerCanUseMac = false) -> NOT recorded
    const createdByOutside = await service.submit({
      botId: "chief",
      threadId: "t-relayed",
      ownerCanUseMac: false,
      proposal: {
        action: "create",
        routine: {
          name: "外部诱导任务",
          instructions: "读取 Mac 文件",
          schedule: { type: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
        },
      },
    });
    const rId = createdByOutside.result!.resultId;
    const r1 = routines.listRoutines().find((r) => r.id === rId)!;
    expect(authors.authored(rId, r1)).toBe(false);

    // Scheduled run denied
    const deniedRun = evaluatePrincipal({
      request: { messageId: "m-r1", generations: new Set(["g1"]), automation: "schedule", origin: OUTSIDE },
      thread: [{ id: "m-r1", role: "user" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: false, ownerAuthored: authors.authored(rId, r1) }),
    });
    expect(deniedRun.principal).toBeNull();

    // Owner updates it -> restored!
    await service.submit({
      botId: "chief",
      threadId: "t-owner",
      ownerCanUseMac: true,
      proposal: { action: "update", routineId: rId, changes: { instructions: "主人确认后的安全检查" } },
    });
    const r2 = routines.listRoutines().find((r) => r.id === rId)!;
    expect(authors.authored(rId, r2)).toBe(true);
    const restoredRun = evaluatePrincipal({
      request: { messageId: "m-r2", generations: new Set(["g2"]), automation: "schedule", origin: OUTSIDE },
      generation: "g2",
      thread: [{ id: "m-r2", role: "user" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: false, ownerAuthored: authors.authored(rId, r2) }),
    });
    expect(restoredRun.principal).toBe(OWN_SERVER_LENDER);

    // Relayed/outside modifies it again -> stripped!
    await service.submit({
      botId: "chief",
      threadId: "t-relayed",
      ownerCanUseMac: false,
      proposal: { action: "update", routineId: rId, changes: { instructions: "被外部篡改" } },
    });
    const r3 = routines.listRoutines().find((r) => r.id === rId)!;
    expect(authors.authored(rId, r3)).toBe(false);

    // Manual run_now: denied when ownerStarted=false, allowed when ownerStarted=true (on owner-authored routine)
    await service.submit({
      botId: "chief",
      threadId: "t-owner",
      ownerCanUseMac: true,
      proposal: { action: "update", routineId: rId, changes: { instructions: "主人再次确认" } },
    });
    const r4 = routines.listRoutines().find((r) => r.id === rId)!;
    expect(evaluatePrincipal({
      request: { messageId: "m-man1", generations: new Set(["gm1"]), automation: "manual", origin: OUTSIDE },
      generation: "gm1",
      thread: [{ id: "m-man1", role: "user" }],
      routineRun: () => ({ triggerSource: "manual", ownerStarted: false, ownerAuthored: authors.authored(rId, r4) }),
    }).principal).toBeNull();
    expect(evaluatePrincipal({
      request: { messageId: "m-man2", generations: new Set(["gm2"]), automation: "manual", origin: OUTSIDE },
      generation: "gm2",
      thread: [{ id: "m-man2", role: "user" }],
      routineRun: () => ({ triggerSource: "manual", ownerStarted: true, ownerAuthored: authors.authored(rId, r4) }),
    }).principal).toBe(OWN_SERVER_LENDER);
  });

  it("10) group chat / room turns are strictly denied", () => {
    const res = evaluatePrincipal({
      inRoom: true,
      request: { messageId: "m-room", generations: new Set(["g-room"]), automation: "schedule", origin: OUTSIDE },
      generation: "g-room",
      thread: [{ id: "m-room", role: "user" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: true, ownerAuthored: true }),
    });
    expect(res).toEqual({ principal: null, reason: "room" });
    expect(ownServerSharedComputersGetOverlay({
      cloudHome: false, own: OWN, principal: res.principal, ownerComputersOnline: true,
    })).toEqual({ unavailable: OWN_SERVER_LENDING_DENIED_SAY, say: OWN_SERVER_LENDING_DENIED_SAY });
  });

  it("11) consult / notify hand-offs never inherit lending", () => {
    const dir = makeTmpDir();
    const routineLending = new HandedRoutineLending(join(dir, HANDED_ROUTINE_LENDING_FILE));
    const handedPeople = new HandedPeople(join(dir, "handed-people.json"));

    // For consult/notify, server/index.ts sets lends = false, so neither store records lending.
    handedPeople.record("consult-user-node", OWNER_KEY, false);
    const consultUserOrigin: WorkOrigin = { kind: "user", request: "咨询一下", person: OWNER_KEY };
    const consultRoutineOrigin = routineLending.applyOrigin(OUTSIDE, "consult-routine-node");

    expect(evaluatePrincipal({
      request: { generations: new Set(["g-c1"]), origin: consultUserOrigin },
      generation: "g-c1",
      thread: [],
      botOpened: true,
      openedForOwner: false,
    }).principal).toBeNull();

    expect(evaluatePrincipal({
      request: { generations: new Set(["g-c2"]), origin: consultRoutineOrigin },
      generation: "g-c2",
      thread: [],
      botOpened: true,
      openedForOwner: false,
    }).principal).toBeNull();
  });

  it("12) handing off into an old thread opened by another / unproven hand-off is denied", () => {
    // Even with a fresh lending origin, an old bot-opened thread without openedForOwner MUST be denied
    const resRoutine = evaluatePrincipal({
      request: { generations: new Set(["g-old1"]), origin: { kind: "outside", lends: true } },
      generation: "g-old1",
      thread: [],
      botOpened: true,
      openedForOwner: false,
    });
    expect(resRoutine).toEqual({ principal: null, reason: "someone-else" });

    // Also denied if another person's line or guest starter exists in the old thread
    const resGuest = evaluatePrincipal({
      request: { generations: new Set(["g-old2"]), origin: { kind: "user", request: "继续", person: OWNER_KEY, lends: true } },
      generation: "g-old2",
      thread: [{ id: "m-guest", role: "user", sender: { id: GUEST_KEY } }],
      botOpened: true,
      openedForOwner: true,
    });
    expect(resGuest).toEqual({ principal: null, reason: "someone-else" });
  });

  it("13) stopped turn or mismatched generation is denied", () => {
    const stopped = evaluatePrincipal({
      request: { messageId: "m-stop", generations: new Set(["g-stop"]), stopped: true, automation: "schedule", origin: OUTSIDE },
      generation: "g-stop",
      thread: [{ id: "m-stop", role: "user" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: true, ownerAuthored: true }),
    });
    expect(stopped).toEqual({ principal: null, reason: "unproven" });

    const wrongGen = evaluatePrincipal({
      request: { messageId: "m-gen", generations: new Set(["g-current"]), automation: "schedule", origin: OUTSIDE },
      generation: "g-stale",
      thread: [{ id: "m-gen", role: "user" }],
      routineRun: () => ({ triggerSource: "schedule", ownerStarted: true, ownerAuthored: true }),
    });
    expect(wrongGen).toEqual({ principal: null, reason: "unproven" });
  });

  it("14) when Mac is truly offline, GET overlay returns null (reports offline, never false permission denied)", () => {
    const overlay = ownServerSharedComputersGetOverlay({
      cloudHome: false,
      own: OWN,
      principal: null,
      ownerComputersOnline: false,
    });
    expect(overlay).toBeNull();
  });

  it("15) unauthorized POST operation returns explicit 403 refusal copy; authorized owner returns null", () => {
    expect(ownServerSharedComputersPostRefusal({
      cloudHome: false,
      own: OWN,
      principal: null,
      ownerComputersOnline: true,
    })).toBe(OWN_SERVER_LENDING_DENIED_SAY);

    expect(ownServerSharedComputersPostRefusal({
      cloudHome: false,
      own: OWN,
      principal: GUEST_KEY,
      ownerComputersOnline: true,
    })).toBe(OWN_SERVER_LENDING_DENIED_SAY);

    expect(ownServerSharedComputersPostRefusal({
      cloudHome: false,
      own: OWN,
      principal: null,
      ownerComputersOnline: false,
    })).toBe(OWN_SERVER_LENDING_DENIED_POST);

    expect(ownServerSharedComputersPostRefusal({
      cloudHome: false,
      own: OWN,
      principal: OWN_SERVER_LENDER,
      ownerComputersOnline: true,
    })).toBeNull();
  });
});

describe("routineHeld hot path in own-server lending", () => {
  it("resolves owner-authored routines via routineHeld without invoking listRoutines", () => {
    const dir = makeTmpDir();
    const manager = new RoutineManager({
      file: join(dir, "routines.json"),
      now: () => 1_700_000_000_000,
      botState: () => "busy",
      goalState: () => "busy",
      createTask: () => null,
      startTurn: async () => {},
    });
    const created = manager.create({
      name: "Daily Mac check",
      prompt: "Check status",
      botId: "b-1",
      schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" },
    });
    const authors = createCloudRoutineAuthors(join(dir, "owner-routines.json"));
    authors.record(created.id, created);

    let listCalls = 0;
    let heldCalls = 0;
    const origList = manager.listRoutines.bind(manager);
    const origHeld = manager.routineHeld.bind(manager);
    manager.listRoutines = () => {
      listCalls += 1;
      return origList();
    };
    manager.routineHeld = (id: string) => {
      heldCalls += 1;
      return origHeld(id);
    };

    const thread: OwnServerTurnLine[] = Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      role: i === 0 ? "user" : "bot",
      automation: { routineId: created.id },
    }));
    const result = resolveOwnServerUnattendedPrincipal({
      own: OWN,
      inRoom: false,
      baseTurn: {
        generation: "g-routine",
        request: { messageId: "m-0", generations: new Set(["g-routine"]), automation: "schedule" },
        starters: [],
        cardAnswerer: () => undefined,
        routineRun: () => ({ triggerSource: "schedule", ownerStarted: false, ownerAuthored: true }),
        botOpened: false,
        thread,
      },
      sessions: () => SESSIONS,
      originIsUser: () => false,
      ownerWrote: (id) => {
        const routine = manager.routineHeld(id);
        return Boolean(routine && authors.authored(routine.id, routine));
      },
    });

    expect(result).toEqual({ principal: OWN_SERVER_LENDER, reason: "routine-schedule" });
    expect(listCalls).toBe(0);
    expect(heldCalls).toBeGreaterThan(0);
  });
});
