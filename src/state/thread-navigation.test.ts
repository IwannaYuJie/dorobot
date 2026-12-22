import { afterEach, describe, expect, it, vi } from "vitest";
import { setTeamChats } from "./team-chats";
import { botOpensTo, isSingleWindowMainThread, markedThread, openBotRow, openRoomThread, resolveSingleWindowThreadId } from "./thread-navigation";

type Task = { threadId: string; activity?: string; unread?: boolean; busy?: boolean; routineRunId?: string; archivedAt?: number; createdAt?: number; updatedAt?: number };
const chief = (tasks: Task[], threadId = "main", mainThreadId = "main") => ({ id: "cos", threadId, mainThreadId, tasks: [{ threadId: "main", createdAt: 1 }, ...tasks] });
const opened = (bot: ReturnType<typeof chief>, threadsShown: boolean, onScreen = false) => {
  const dispatch = vi.fn();
  openBotRow(dispatch, bot, threadsShown, onScreen);
  return dispatch.mock.calls.map(([action]) => action);
};

afterEach(() => setTeamChats(null));

describe("what a bot's row or tile is marked for", () => {
  it("is what waits on the person first, then an unread reply, then work under way", () => {
    const working = { threadId: "work", busy: true }, unread = { threadId: "reply", unread: true }, waiting = { threadId: "ask", activity: "waiting-on-you" };
    expect(markedThread(chief([working]), false)).toBe("work");
    expect(markedThread(chief([working, unread]), false)).toBe("reply");
    expect(markedThread(chief([working, unread, waiting]), false)).toBe("ask");
  });

  it("is the newest of equals, unless the thread the bot opens to is one of them", () => {
    const older = { threadId: "older", unread: true, updatedAt: 5 }, newer = { threadId: "newer", unread: true, updatedAt: 9 };
    expect(markedThread(chief([older, newer]), false)).toBe("newer");
    expect(markedThread({ ...chief([older, newer]), tasks: [{ threadId: "main", unread: true, createdAt: 1 }, older, newer] }, false)).toBe("main");
  });

  it("is never a routine's run, nor an archived thread unless it waits on the person, as the row's own dot reads them", () => {
    expect(markedThread(chief([{ threadId: "run", busy: true, routineRunId: "r" }]), false)).toBeNull();
    expect(markedThread(chief([{ threadId: "put-away", unread: true, archivedAt: 1 }]), false)).toBeNull();
    expect(markedThread(chief([{ threadId: "put-away", activity: "waiting-on-you", archivedAt: 0 }]), false)).toBe("put-away");
  });

  it("is nothing on a quiet bot", () => {
    expect(markedThread(chief([{ threadId: "quiet" }]), false)).toBeNull();
    expect(markedThread({ id: "x", threadId: "t" } as unknown as ReturnType<typeof chief>, false)).toBeNull();
  });
});

describe("a click on a bot's row or tile", () => {
  const work = { threadId: "work", unread: true };

  it("lands on the thread the dot is about, by the switch alone so the thread left behind stays unread", () => {
    expect(opened(chief([work]), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "work" }]);
  });

  it("selects first while threads are shown, as every thread opener does there", () => {
    expect(opened(chief([work]), true)).toEqual([{ type: "select", id: "cos" }, { type: "switchTask", botId: "cos", threadId: "work" }]);
  });

  it("lands on a thread a teammate's work is running in, and a second click comes back to the main chat", () => {
    const running = { threadId: "work", busy: true };
    expect(opened(chief([running]), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "work" }]);
    expect(opened(chief([running], "work"), false, true)).toEqual([{ type: "switchTask", botId: "cos", threadId: "main" }]);
  });

  it("opens the bot as ever when nothing is marked, or when the main chat itself is what is marked", () => {
    expect(opened(chief([{ threadId: "quiet" }]), false)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened({ ...chief([work]), tasks: [{ threadId: "main", unread: true, createdAt: 1 }, { threadId: "work" }] }, false)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("leaves a team's Cloud alone: there a bot's row is the person's own conversation", () => {
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const bot = { ...chief([work]), tasks: [{ threadId: "mine", private: true, createdAt: 3 }, work] };
    expect(opened(bot as ReturnType<typeof chief>, false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "mine" }]);
  });
});

describe("a hand-off's chip for work in a room", () => {
  const room = { id: "room", threadId: "room-now", tasks: [{ threadId: "room-now" }, { threadId: "room-older" }] };
  const clicked = (comm: { groupId: string; threadId?: string }) => {
    const dispatch = vi.fn();
    openRoomThread(dispatch, comm, [room]);
    return dispatch.mock.calls.map(([action]) => action);
  };

  it("lands on the thread it names, not whichever the room is on", () => {
    expect(clicked({ groupId: "room", threadId: "room-older" })).toEqual([{ type: "select", id: "room" }, { type: "switchGroupTask", groupId: "room", threadId: "room-older" }]);
  });

  it("opens the room when it names no thread, or one the room no longer has", () => {
    expect(clicked({ groupId: "room" })).toEqual([{ type: "select", id: "room" }]);
    expect(clicked({ groupId: "room", threadId: "deleted" })).toEqual([{ type: "select", id: "room" }]);
  });
});

describe("singleWindowMode permanent main window binding", () => {
  it("prefers pinnedMainThreadId if valid, else newest non-routine unarchived active thread, never oldestThread", () => {
    const bot = {
      id: "chief",
      threadId: "legacy-old",
      mainThreadId: "legacy-old",
      singleWindowMode: true,
      tasks: [
        { threadId: "legacy-old", createdAt: 1, updatedAt: 10 },
        { threadId: "routine-latest", routineRunId: "r-1", createdAt: 999, updatedAt: 999 },
        { threadId: "archived-latest", archivedAt: 123, createdAt: 998, updatedAt: 998 },
        { threadId: "active-newest", createdAt: 200, updatedAt: 500 },
      ],
    };
    expect(resolveSingleWindowThreadId(bot)).toBe("active-newest");
    expect(botOpensTo(bot, false)).toBe("active-newest");

    const pinnedBot = { ...bot, pinnedMainThreadId: "legacy-old" };
    expect(resolveSingleWindowThreadId(pinnedBot)).toBe("legacy-old");
    expect(botOpensTo(pinnedBot, false)).toBe("legacy-old");
  });

  it("opens the permanent single window directly even when showThreads is true or another sub-thread is unread", () => {
    const bot = {
      id: "chief",
      threadId: "sub-unread",
      mainThreadId: "main-win",
      pinnedMainThreadId: "main-win",
      singleWindowMode: true,
      tasks: [
        { threadId: "old-0", createdAt: 1, updatedAt: 2 },
        { threadId: "sub-unread", unread: true, createdAt: 10, updatedAt: 20 },
        { threadId: "main-win", createdAt: 50, updatedAt: 100 },
      ],
    };
    const dispatch = vi.fn();
    openBotRow(dispatch, bot, false, false);
    expect(dispatch.mock.calls.map(([a]) => a)).toEqual([
      { type: "switchTask", botId: "chief", threadId: "main-win" },
    ]);
    dispatch.mockReset();
    openBotRow(dispatch, bot, true, false);
    expect(dispatch.mock.calls.map(([a]) => a)).toEqual([
      { type: "select", id: "chief" },
      { type: "switchTask", botId: "chief", threadId: "main-win" },
    ]);
  });

  it.each([false, true])("visits the newest waiting thread and returns on a second click (showThreads=%s)", (shown) => {
    const waiting = { activity: "waiting-on-you", busy: false };
    const bot = { ...chief([
      { threadId: "older", ...waiting, updatedAt: 5 },
      { threadId: "ask", ...waiting, updatedAt: 6 },
      { threadId: "routine", ...waiting, routineRunId: "run", updatedAt: 7 },
      { threadId: "reply", unread: true, updatedAt: 8 },
    ]), singleWindowMode: true, pinnedMainThreadId: "main" };
    const select = shown ? [{ type: "select", id: bot.id }] : [];
    expect(opened(bot, shown)).toEqual([...select, { type: "switchTask", botId: bot.id, threadId: "ask" }]);
    expect(opened({ ...bot, threadId: "ask" }, shown, true)).toEqual([...select, { type: "switchTask", botId: bot.id, threadId: "main" }]);
    bot.tasks[0]!.activity = "waiting-on-you";
    expect(opened(bot, shown)).toEqual([{ type: "select", id: bot.id }]);
  });

  it("keeps working threads and routine waits off the single window", () => {
    const bot = { ...chief([{ threadId: "work", busy: true }, { threadId: "run", routineRunId: "r", activity: "waiting-on-you" }]),
      singleWindowMode: true, pinnedMainThreadId: "main" };
    expect(opened(bot, false)).toEqual([{ type: "select", id: bot.id }]);
  });

  it("identifies only the locked main thread of a singleWindowMode bot via isSingleWindowMainThread", () => {
    const swBot = {
      id: "chief",
      threadId: "main-win",
      mainThreadId: "legacy-main",
      pinnedMainThreadId: "main-win",
      singleWindowMode: true,
      tasks: [
        { threadId: "legacy-main", createdAt: 1, updatedAt: 2 },
        { threadId: "routine-run", routineRunId: "r-1", createdAt: 20, updatedAt: 20 },
        { threadId: "main-win", createdAt: 50, updatedAt: 100 },
      ],
    };
    expect(isSingleWindowMainThread(swBot, "main-win")).toBe(true);
    expect(isSingleWindowMainThread(swBot, "legacy-main")).toBe(false);
    expect(isSingleWindowMainThread(swBot, "routine-run")).toBe(false);
    expect(isSingleWindowMainThread(swBot, "main-win", true)).toBe(false);
    expect(isSingleWindowMainThread({ ...swBot, singleWindowMode: false }, "main-win")).toBe(false);
    expect(isSingleWindowMainThread({ ...swBot, singleWindowMode: undefined }, "main-win")).toBe(false);
    expect(isSingleWindowMainThread(undefined, "main-win")).toBe(false);
    expect(isSingleWindowMainThread(swBot, "")).toBe(false);
  });
});
