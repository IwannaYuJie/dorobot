import { resetTestDataDir } from "./testing/cleanup.ts";
import { canManage, canReach } from "./peer-roster.ts";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOVE_BOT_FIELDS, moveKindsRoute, type MoveKindsDeps } from "./cloud-send-kinds.ts";
import { chiefLevel, readTeamRolesWith } from "./chief-level.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { defaultBotPatchRefusal, ensureDefaultBot } from "./default-bot.ts";
import * as mdb from "./message-db.ts";
import { Store, type BotRecord } from "./store.ts";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { createBrief } from "./host/brief.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const placeMausBots = (store: Store) => store.bots.filter((bot) => bot.defaultBot && !bot.defaultBot.person);
const intros = (store: Store, bot: BotRecord) => (bot.tasks ?? []).flatMap((task) => store.messagesFor(task.threadId)).filter((message) => message.helperIntro);
const boot = (store: Store) => ensureDefaultBot(store, { dataDir: DATA_DIR });
/** Who the daily brief comes from, as the server picks it. */
const briefChief = (store: Store) => createBrief({ store, dataDir: DATA_DIR, hosted: false, watching: () => true, mainThread: (id) => store.bot(id)?.threadId,
  threadBusy: () => false, notify: () => {}, runs: () => [], needsYou: () => [], engineName: () => "Claude", hostTimeZone: () => "UTC", language: () => undefined, session: () => null,
  address: () => undefined, failRun: () => {}, keep: () => {}, items: () => null }).chief();
/** A new install from before MausBot was marked: its first bot was MausBot in silver, made its Chief. */
function seededBefore(store: Store): BotRecord {
  const seeded = store.createBot({ name: "MausBot", color: "silver" });
  store.setChiefOfStaff(seeded.id);
  return seeded;
}

describe("DoroBot, every person's helper", () => {
  beforeEach(() => resetTestDataDir(DATA_DIR));
  afterEach(() => readTeamRolesWith(() => null));

  it("gives a fresh install one DoroBot, its Chief, in chrome, without a setup message", () => {
    const store = new Store(selection);
    store.seedIfEmpty();
    boot(store);
    boot(store);
    const again = new Store(selection);
    again.seedIfEmpty();
    boot(again);
    expect(again.bots).toHaveLength(1);
    const maus = placeMausBots(again)[0]!;
    expect(maus).toMatchObject({ name: "DoroBot", color: "chrome", chiefOfStaff: true, defaultBot: {} });
    expect(intros(again, maus)).toHaveLength(0);
  });

  it("leaves a Team Cloud member's DoroBot uncrowned: only its person's own requests reach a bot everyone sees, and it manages none", () => {
    const store = new Store(selection);
    store.seedIfEmpty({ defaultBot: false });
    const own = ensureDefaultBot(store, { dataDir: DATA_DIR, person: "ada@acme.test", team: "Acme" })!;
    expect(own.chiefOfStaff).toBeFalsy();
    const fox = store.createBot({ name: "Fox", reportsTo: "ada@acme.test" } as never);
    expect(canReach(own, fox)).toBe(false);
    expect(canManage(own, fox)).toBe(false);
  });

  it("gives an existing install without one a DoroBot once on update, beside its Chief, which stays exactly as it was", () => {
    const store = new Store(selection);
    const chief = store.createBot({ name: "Pixel" });
    store.setChiefOfStaff(chief.id);
    store.createBot({ name: "Writer", title: "Writer", soul: "Write." });
    const before = structuredClone(store.bot(chief.id));
    const maus = boot(store)!;
    expect(maus).toMatchObject({ name: "DoroBot", color: "chrome", defaultBot: {} });
    expect(maus.chiefOfStaff).toBeFalsy();
    expect(chiefLevel(maus)).toBe(true);
    expect(store.bot(chief.id)).toEqual(before);
    expect(intros(store, maus)).toHaveLength(0);
    const restarted = new Store(selection);
    boot(restarted);
    expect(placeMausBots(restarted).map((bot) => bot.id)).toEqual([maus.id]);
    expect(restarted.bots).toHaveLength(3);
    expect(restarted.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([chief.id]);
  });

  it("adopts a new install's renamed DoroBot with its history instead of making another, without opening a new conversation", () => {
    const store = new Store(selection);
    const seeded = seededBefore(store);
    const first = seeded.threadId;
    store.appendMessage(first, { role: "user", kind: "text", text: "Book my flights." });
    store.patchBot(seeded.id, { name: "Jarvis" });
    const history = store.messagesFor(first).map((message) => message.id);
    store.createBot({ name: "Writer" });
    const adopted = boot(store)!;
    expect(adopted.id).toBe(seeded.id);
    expect(adopted).toMatchObject({ name: "Jarvis", color: "chrome", chiefOfStaff: true, defaultBot: {} });
    expect(store.bots).toHaveLength(2);
    expect(history).toHaveLength(2);
    expect(store.messagesFor(first).map((message) => message.id)).toEqual(history);
    expect(adopted.threadId).toBe(first);
    boot(new Store(selection));
    expect(intros(new Store(selection), new Store(selection).bot(seeded.id)!)).toHaveLength(0);
  });

  it("keeps the colour the person gave an adopted DoroBot", () => {
    const store = new Store(selection);
    const seeded = seededBefore(store);
    store.patchBot(seeded.id, { color: "blue" });
    expect(boot(store)).toMatchObject({ id: seeded.id, color: "blue" });
  });

  it("makes DoroBot the Chief of a place that has none, so the brief has someone to come from", () => {
    const store = new Store(selection);
    store.createBot({ name: "Pixel" });
    const maus = boot(store)!;
    expect(store.bot(maus.id)?.chiefOfStaff).toBe(true);
    expect(briefChief(store)?.id).toBe(maus.id);
    expect(intros(store, maus)).toHaveLength(0);
  });

  it("makes an adopted DoroBot the Chief when its place has none left", () => {
    const store = new Store(selection);
    const seeded = seededBefore(store);
    store.setChiefOfStaff(null);
    expect(store.bot(seeded.id)?.chiefOfStaff).toBeFalsy();
    expect(boot(store)?.id).toBe(seeded.id);
    expect(store.bot(seeded.id)?.chiefOfStaff).toBe(true);
    expect(briefChief(store)?.id).toBe(seeded.id);
  });

  it("leaves a place's own Chief as the Chief, and the brief comes from DoroBot, which says so", () => {
    const store = new Store(selection);
    const chief = store.createBot({ name: "Clive" });
    store.setChiefOfStaff(chief.id);
    const maus = boot(store)!;
    expect(store.bot(maus.id)?.chiefOfStaff).toBeFalsy();
    expect(briefChief(store)?.id).toBe(maus.id);
    expect(intros(store, maus)).toHaveLength(0);
  });

  it("keeps a DoroBot Chief hidden from the sidebar working as the Chief", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    store.patchBot(maus.id, { sidebarHidden: true });
    const restarted = new Store(selection);
    boot(restarted);
    expect(restarted.bot(maus.id)).toMatchObject({ chiefOfStaff: true, sidebarHidden: true });
    expect(briefChief(restarted)?.id).toBe(maus.id);
  });

  it("shows a hidden DoroBot again after a profile rename or a department move", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    const hiddenAfter = (change: () => unknown) => {
      store.patchBot(maus.id, { sidebarHidden: true });
      change();
      return store.bot(maus.id)?.sidebarHidden;
    };
    expect(hiddenAfter(() => store.patchBotProfile(maus.id, { title: "Helper" }))).toBe(true);
    expect(hiddenAfter(() => store.patchBotProfile(maus.id, { name: "Nova" }))).toBe(false);
    expect(hiddenAfter(() => store.setBotsSection([maus.id], "Work"))).toBe(false);
    expect(hiddenAfter(() => store.setBotsSection([maus.id], "Work"))).toBe(true);
    expect(hiddenAfter(() => store.updateTeamMembers("Work", [], [maus.id]))).toBe(false);
    expect(hiddenAfter(() => store.updateTeamMembers("Work", [maus.id], []))).toBe(false);
  });

  it("shows a hidden DoroBot again after its department is deleted or a reviewed setup renames it", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    store.setBotsSection([maus.id], "Work");
    store.patchBot(maus.id, { sidebarHidden: true });
    expect(store.deleteSection("Work")).toBeUndefined();
    expect(store.bot(maus.id)?.sidebarHidden).toBe(false);
    store.patchBot(maus.id, { sidebarHidden: true });
    store.applyTeamSetup({ version: 1, requestId: "setup-rename", botId: maus.id, threadId: maus.threadId,
      reason: "Requested", createdAt: 1, requesterRevision: "fixture", newTeams: [], operations: [
        { action: "update", botId: maus.id, fields: { name: "Nova" } },
      ] });
    expect(store.bot(maus.id)).toMatchObject({ name: "Nova", sidebarHidden: false });
  });

  it("knows a renamed DoroBot by its mark: no second one on update, Chief tools kept", () => {
    const store = new Store(selection);
    store.createBot({ name: "Writer" });
    const chief = store.createBot({ name: "Clive" });
    store.setChiefOfStaff(chief.id);
    const maus = boot(store)!;
    store.patchBot(maus.id, { name: "Jarvis", color: "blue" });
    const restarted = new Store(selection);
    boot(restarted);
    expect(placeMausBots(restarted).map((bot) => [bot.id, bot.name])).toEqual([[maus.id, "Jarvis"]]);
    expect(chiefLevel(restarted.bot(maus.id))).toBe(true);
    expect(restarted.bots).toHaveLength(3);
  });

  it("never takes a first bot that is not a new install's DoroBot: it gets a DoroBot beside it", () => {
    const store = new Store(selection);
    const pixel = store.createBot({ name: "Pixel" });
    const maus = boot(store)!;
    expect(maus.id).not.toBe(pixel.id);
    expect(store.bot(pixel.id)?.defaultBot).toBeUndefined();
  });

  it("keeps user history on restart without an intro", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    store.appendMessage(maus.threadId, { role: "user", kind: "text", text: "What can you do?" });
    expect(store.messagesFor(maus.threadId).map((m) => m.role)).toEqual(["user"]);
    for (let restart = 0; restart < 2; restart++) boot(new Store(selection));
    const after = new Store(selection);
    expect(intros(after, after.bot(maus.id)!)).toHaveLength(0);
  });

  it("never counts its intro as something that needs the person", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    expect(intros(store, maus)).toHaveLength(0);
    expect(mdb.attentionRows(0).filter((row) => row.kind === "options")).toEqual([]);
  });

  it("is hidden, never deleted or archived, and a hidden DoroBot is never made again", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    const other = store.createBot({ name: "Writer" });
    expect(() => store.deleteBot(maus.id)).toThrow(/DoroBot can't be deleted or archived/);
    expect(store.bot(maus.id)).toBeTruthy();
    expect(defaultBotPatchRefusal(maus, { hidden: true })).toMatch(/Show DoroBot in the sidebar/);
    expect(defaultBotPatchRefusal(other, { sidebarHidden: true })).toMatch(/Only DoroBot/);
    expect(defaultBotPatchRefusal(maus, { sidebarHidden: "yes" })).toBe("sidebarHidden must be true or false");
    expect(defaultBotPatchRefusal(maus, { sidebarHidden: true })).toBeNull();
    store.patchBot(maus.id, { sidebarHidden: true });
    const restarted = new Store(selection);
    boot(restarted);
    expect(placeMausBots(restarted).map((bot) => [bot.id, bot.sidebarHidden])).toEqual([[maus.id, true]]);
    restarted.patchBot(maus.id, { sidebarHidden: false });
    expect(new Store(selection).bot(maus.id)?.sidebarHidden).toBe(false);
  });

  it("demotes to a regular bot on defaultBot: null, then it can be deleted", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    const other = store.createBot({ name: "Writer" });
    expect(defaultBotPatchRefusal(maus, { defaultBot: {} })).toMatch(/only be cleared/);
    expect(defaultBotPatchRefusal(maus, { defaultBot: null })).toBeNull();
    expect(defaultBotPatchRefusal(other, { defaultBot: null })).toBeNull();
    store.patchBot(maus.id, { defaultBot: undefined });
    expect(store.bot(maus.id)?.defaultBot).toBeUndefined();
    expect(() => store.deleteBot(maus.id)).not.toThrow();
    expect(store.bot(maus.id)).toBeNull();
  });

  it("is never made twice for one place, even once its mark is gone", () => {
    const store = new Store(selection);
    const maus = boot(store)!;
    store.patchBot(maus.id, { defaultBot: undefined });
    expect(boot(store)).toBeNull();
    expect(store.bots).toHaveLength(1);
  });

  it("keeps the oldest when two are marked", () => {
    const store = new Store(selection);
    const first = boot(store)!;
    const second = store.createBot({ name: "DoroBot 2" });
    store.patchBot(second.id, { defaultBot: {} });
    expect(boot(store)?.id).toBe(first.id);
    expect(placeMausBots(store).map((bot) => bot.id)).toEqual([first.id]);
  });

  it("gives each Team Cloud member their own private DoroBot, and the team no DoroBot of its own", () => {
    const store = new Store(selection);
    store.seedIfEmpty({ defaultBot: false });
    expect(store.bots).toHaveLength(1);
    expect(store.bots[0]).toMatchObject({ chiefOfStaff: true });
    expect(store.bots[0]?.defaultBot).toBeUndefined();
    const ada = ensureDefaultBot(store, { dataDir: DATA_DIR, person: "Ada@Example.com", team: "Acme" })!;
    const bea = ensureDefaultBot(store, { dataDir: DATA_DIR, person: "bea@example.com", team: "Acme" })!;
    expect(ensureDefaultBot(store, { dataDir: DATA_DIR, person: "ada@example.com", team: "Acme" })?.id).toBe(ada.id);
    expect(ada).toMatchObject({ name: "DoroBot", defaultBot: { person: "ada@example.com" }, visibility: { people: ["ada@example.com"] } });
    expect(bea).toMatchObject({ defaultBot: { person: "bea@example.com" }, visibility: { people: ["bea@example.com"] } });
    expect(ada.chiefOfStaff).toBeFalsy();
    expect(intros(store, ada)).toHaveLength(0);
    expect(store.bots).toHaveLength(3);
  });

  it("holds a Chief's tools, never more than its member: a User's DoroBot holds none", () => {
    const store = new Store(selection);
    const place = boot(store)!;
    const member = ensureDefaultBot(store, { dataDir: DATA_DIR, person: "user@example.com", team: "Acme" })!;
    const admin = ensureDefaultBot(store, { dataDir: DATA_DIR, person: "admin@example.com", team: "Acme" })!;
    const tools = (bot: BotRecord) => availableTools(catalogProfileFromEnv({ OMB_CHIEF_OF_STAFF: chiefLevel(bot) ? "1" : "0", OMB_BOT_ID: bot.id })).map((tool) => tool.name);
    expect(tools(place)).toEqual(expect.arrayContaining(["create_bot", "propose_team_setup", "retry_thread", "manage_room"]));
    expect([chiefLevel(member), chiefLevel(admin)]).toEqual([false, false]);
    readTeamRolesWith((email) => email === "admin@example.com" ? "admin" : email === "user@example.com" ? "member" : null);
    expect([chiefLevel(member), chiefLevel(admin)]).toEqual([false, true]);
    expect(tools(member)).not.toContain("create_bot");
    expect(tools(admin)).toContain("create_bot");
  });

  describe("moves", () => {
    const OWNER = { person: "p_owner0000000000000000", name: "Amit" };
    const deps = (store: Store): MoveKindsDeps => ({ dataDir: DATA_DIR, store, routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null,
      claudeCodeSkills: () => [], instanceExists: () => true, owner: () => OWNER, ownRoutine: () => {} } as unknown as MoveKindsDeps);
    async function arrive(store: Store, id: string, record: Record<string, unknown>, computer?: string, extra: Record<string, unknown> = {}) {
      let status = 0;
      await moveKindsRoute(deps(store), { path: "/api/cloud-send/kind", method: "PUT", url: new URL("http://127.0.0.1/api/cloud-send/kind"), auth: {} as never, req: {} as never,
        res: { setHeader() {} } as never, json: ((_res: unknown, code: number) => { status = code; }) as never,
        readBody: (async () => ({ v: 1, key: `bot:${id}`, dataDir: "/Users/amit/.openmausbot", record, ...(computer ? { computer } : {}), ...extra })) as never });
      return status;
    }
    const fields = (bot: Record<string, unknown>) => Object.fromEntries(MOVE_BOT_FIELDS.map((name) => [name, bot[name] ?? null]));

    it("leaves My Cloud exactly one DoroBot when this computer's arrives: My Cloud's unused one is archived, whatever order the Chief comes in", async () => {
      const cloud = new Store(selection);
      cloud.seedIfEmpty();
      boot(cloud);
      const starter = placeMausBots(cloud)[0]!;
      const arrivingMaus = cloud.createBot({ name: "DoroBot" }, { id: "desk-maus-000001", seedMessages: false });
      expect(await arrive(cloud, arrivingMaus.id, fields({ defaultBot: {}, sidebarHidden: true, welcomed: true }))).toBe(200);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([arrivingMaus.id]);
      expect(cloud.bot(arrivingMaus.id)).toMatchObject({ sidebarHidden: true, welcomed: true });
      expect(cloud.bot(starter.id)).toMatchObject({ chiefOfStaff: true });
      expect(cloud.bot(starter.id)?.hidden).toBeFalsy();
      const pixel = cloud.createBot({ name: "Pixel" }, { id: "desk-chief-00001", seedMessages: false });
      expect(await arrive(cloud, pixel.id, fields({ chiefOfStaff: true }))).toBe(200);
      expect(cloud.bot(starter.id)).toMatchObject({ hidden: true });
      expect(cloud.bot(starter.id)?.defaultBot).toBeUndefined();
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([pixel.id]);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([arrivingMaus.id]);
    });

    it("still makes one DoroBot on My Cloud when this computer's arrives renamed and with its own picture", async () => {
      const cloud = new Store(selection);
      cloud.seedIfEmpty();
      boot(cloud);
      const starter = placeMausBots(cloud)[0]!;
      cloud.patchBot(starter.id, { name: "Starter" });
      const arriving = cloud.createBot({ name: "Jarvis" }, { id: "desk-maus-000003", seedMessages: false });
      cloud.patchBot(arriving.id, { avatarUrl: "/api/attachments/jarvis.png", avatarCrop: "circle" });
      expect(await arrive(cloud, arriving.id, fields({ defaultBot: {}, welcomed: true }))).toBe(200);
      expect(placeMausBots(cloud).map((bot) => [bot.id, bot.name, bot.avatarUrl])).toEqual([[arriving.id, "Jarvis", "/api/attachments/jarvis.png"]]);
      expect(cloud.bot(starter.id)?.defaultBot).toBeUndefined();
    });

    it("keeps a My Cloud DoroBot someone already used as the DoroBot, and the arriving one becomes an ordinary bot named for its computer (email 1a1c22b6)", async () => {
      const cloud = new Store(selection);
      cloud.seedIfEmpty();
      const theirs = boot(cloud)!;
      cloud.appendMessage(theirs.threadId, { role: "user", kind: "text", text: "Hi" });
      const arriving = cloud.createBot({ name: "DoroBot" }, { id: "desk-maus-000002", seedMessages: false });
      expect(await arrive(cloud, arriving.id, fields({ defaultBot: {}, sidebarHidden: true }), "Amit's MacBook")).toBe(200);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([theirs.id]);
      expect(cloud.bot(theirs.id)).toMatchObject({ name: "DoroBot", chiefOfStaff: true });
      expect(cloud.bot(theirs.id)?.hidden).toBeFalsy();
      const moved = cloud.bot(arriving.id)!;
      expect(moved).toMatchObject({ name: "DoroBot (from Amit's MacBook)" });
      expect([moved.defaultBot, moved.sidebarHidden, moved.hidden]).toEqual([undefined, undefined, undefined]);
      expect(defaultBotPatchRefusal(moved, { hidden: true })).toBeNull();
      expect(defaultBotPatchRefusal(cloud.bot(theirs.id), { hidden: true })).toContain("can't be deleted or archived");
      expect(boot(cloud)?.id).toBe(theirs.id);
      // A Mac MausBot that was the Chief there doesn't take the crown from the one kept here.
      const chief = cloud.createBot({ name: "DoroBot" }, { id: "desk-maus-000006", seedMessages: false });
      expect(await arrive(cloud, chief.id, fields({ defaultBot: {}, chiefOfStaff: true }), "Amit's MacBook")).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([theirs.id]);
      // Nor on a later pass that sends only its Chief fields: the computer it comes from says it is the MausBot there.
      expect(await arrive(cloud, chief.id, { chiefOfStaff: true, managedSections: ["General"] }, "Amit's MacBook", { sourceDefault: true })).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([theirs.id]);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([theirs.id]);
      // Nor from a Chief here that is not the MausBot.
      const lee = cloud.createBot({ name: "Lee" }, { id: "cloud-lee-000008", seedMessages: false });
      cloud.setChiefOfStaff(lee.id);
      const third = cloud.createBot({ name: "DoroBot" }, { id: "desk-maus-000009", seedMessages: false });
      expect(await arrive(cloud, third.id, fields({ defaultBot: {}, chiefOfStaff: true, managedSections: ["General"] }), "Amit's MacBook")).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([lee.id]);
      // A Chief that is not a MausBot takes the crown.
      const ada = cloud.createBot({ name: "Ada" }, { id: "desk-ada-000007", seedMessages: false });
      expect(await arrive(cloud, ada.id, { chiefOfStaff: true }, "Amit's MacBook")).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([ada.id]);
    });

    it("keeps a used DoroBot here and leaves a renamed arriving one its own name, or names an unknown computer plainly", async () => {
      const cloud = new Store(selection);
      const theirs = boot(cloud)!;
      cloud.patchBot(theirs.id, { soul: "Answer in French." });
      const jarvis = cloud.createBot({ name: "Jarvis" }, { id: "desk-maus-000004", seedMessages: false });
      expect(await arrive(cloud, jarvis.id, fields({ defaultBot: {} }), "Amit's MacBook")).toBe(200);
      expect(cloud.bot(jarvis.id)).toMatchObject({ name: "Jarvis" });
      expect(cloud.bot(jarvis.id)?.defaultBot).toBeUndefined();
      const unnamed = cloud.createBot({ name: "DoroBot" }, { id: "desk-maus-000005", seedMessages: false });
      expect(await arrive(cloud, unnamed.id, fields({ defaultBot: {} }))).toBe(200);
      expect(cloud.bot(unnamed.id)).toMatchObject({ name: "DoroBot (from another computer)" });
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([theirs.id]);
    });

    it("comes home to exactly the one DoroBot My Cloud had, and makes none", () => {
      const cloud = new Store(selection);
      cloud.seedIfEmpty();
      const mausOnCloud = boot(cloud)!;
      cloud.patchBot(mausOnCloud.id, { name: "Jarvis", sidebarHidden: true });
      const backup = readFileSync(join(DATA_DIR, "bots.json"), "utf8");
      for (const file of ["bots.json", "default-bot.json"]) rmSync(join(DATA_DIR, file), { force: true });
      const desk = new Store(selection);
      desk.seedIfEmpty();
      boot(desk);
      rmSync(join(DATA_DIR, "bots.json"));
      writeFileSync(join(DATA_DIR, "bots.json"), backup);
      const home = new Store(selection);
      home.seedIfEmpty();
      boot(home);
      expect(home.bots.map((bot) => bot.id)).toEqual([mausOnCloud.id]);
      expect(placeMausBots(home)[0]).toMatchObject({ name: "Jarvis", sidebarHidden: true });
    });
  });
});
