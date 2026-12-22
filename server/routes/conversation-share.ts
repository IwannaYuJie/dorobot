// Only the signed-in owner can share a private conversation, even with an admin.
import { z } from "zod";

import { atLeast, type BotAccessLevel } from "../../shared/bot-access.ts";
import { memberAudience, type Audience } from "../audience.ts";
import type { CloudTeam, TeamRole } from "../cloud-team.ts";
import type { PersonInbox } from "../host/person-inbox.ts";
import { NO_SUCH_CONVERSATION } from "../host/team-private.ts";
import type { ConversationShare, ConversationShares } from "../host/conversation-shares.ts";
import type { Notification } from "../../shared/notification.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const SHARE = /^\/api\/bots\/([\w-]{1,128})\/tasks\/([\w-]{1,128})\/share$/;

const shareBody = z.object({ with: z.union([z.literal("team"), z.object({ email: z.string().email().max(320) })]) });

export interface ConversationShareDeps {
  team: CloudTeam | null;
  store(): Pick<Store, "bot" | "taskByThread" | "messagesFor" | "onChange">;
  shares: ConversationShares;
  starter(threadId: string): string | undefined;
  audienceOf(threadId: string): Audience;
  /** Whether this session may read the conversation (VisibleSet.thread). */
  sees(auth: RequestAuth, threadId: string): boolean;
  /** A teammate's level on a bot, as their own session would have it. */
  levelFor(person: { email: string; role: TeamRole }, botId: string): BotAccessLevel;
  /** The team's current members. */
  people(): ReadonlyArray<{ email: string; role: TeamRole }>;
  /** What a person is called: the name they chose, else their address. */
  nameOf(email: string): string;
  /** The language a person reads the server's lines in. */
  language(person: string): string | undefined;
  busy(botId: string, threadId: string): boolean;
  /** Routines whose home is this conversation (routine-home.ts). */
  routinesIn(threadId: string): number;
  /** The conversation now runs in another audience: its next turn opens a new engine session with the whole history. */
  audienceChanged(botId: string, threadId: string): void;
  /** Each person's copy of the bot goes out again. */
  changed(botId: string): void;
  inbox(): Pick<PersonInbox, "keepOne">;
  /** Whether this person has the conversation open in a window now (host/team-presence-host.ts). */
  looking(email: string, threadId: string): boolean;
  notify(notification: Notification): void;
  /** The bot a conversation belongs to. */
  botOf(threadId: string): string | undefined;
  /** The conversation becomes this person's own (thread-starters.ts handTo). */
  handTo(threadId: string, person: string): void;
}

type Me = { email: string; person: string };

function signedIn(auth: RequestAuth): Me | null {
  if (auth.kind !== "session" || auth.session.membershipAuthority !== "team" || !auth.session.email) return null;
  return { email: auth.session.email.trim().toLowerCase(), person: personKey(auth.session) };
}

export function createConversationSharing(deps: ConversationShareDeps): { routes: RouteHandler; personLeft(person: string): void } {
  const sharedAs = (share: ConversationShare | undefined) => {
    if (!share) return null;
    if (share.with === "team") return "team" as const;
    const email = deps.people().find((person) => personKey({ id: "", email: person.email }) === share.with)?.email;
    return email ? { email, name: deps.nameOf(email) } : null;
  };
  const nameOfShare = (share: ConversationShare) => {
    const as = sharedAs(share);
    return as && as !== "team" ? as.name : "someone";
  };
  const canChat = (person: { email: string; role: TeamRole }, botId: string) => atLeast(deps.levelFor(person, botId), "chat");

  const routes: RouteHandler = async ({ req, res, path, method, auth, json, readBody }) => {
    const share = SHARE.exec(path);
    if (!share) return PASS;
    const me = deps.team ? signedIn(auth) : null;
    if (!me) return json(res, 404, { error: "not found" });
    const store = deps.store();
    const bot = store.bot(share[1]!);
    if (!bot) return json(res, 404, userError("serverError.bot.missing"));

    if (method !== "GET" && method !== "POST") return PASS;
    const threadId = share[2]!;
    const task = store.taskByThread(bot.id, threadId);
    if (!task || !deps.sees(auth, threadId)) return json(res, 404, { error: NO_SUCH_CONVERSATION });
    if (bot.defaultBot) return json(res, 409, userError("serverError.share.ownBot"));
    const current = deps.shares.get(threadId);
    if (current?.with === "team") return json(res, 409, userError("serverError.share.alreadyTeam"));
    const mine = deps.starter(threadId) === me.person && (current ? current.owner === me.person : deps.audienceOf(threadId) === memberAudience(me.person));
    if (!mine) return json(res, 403, userError("serverError.share.notYours"));
    const eligible = () => deps.people().filter((person) => person.email !== me.email && canChat(person, bot.id))
      .map((person) => ({ email: person.email, name: deps.nameOf(person.email) })).sort((a, b) => a.name.localeCompare(b.name));
    if (method === "GET") return json(res, 200, { shared: sharedAs(current), people: eligible() });

    const parsed = shareBody.safeParse(await readBody(req));
    if (!parsed.success) return json(res, 400, { error: "with must be \"team\" or { email }" });
    const wanted = parsed.data.with;
    const recipient = wanted === "team" ? null : deps.people().find((person) => person.email === wanted.email.trim().toLowerCase());
    if (wanted !== "team") {
      if (!recipient || recipient.email === me.email) return json(res, 409, userError("serverError.share.notTeammate", { name: wanted.email }));
      if (current) {
        return current.with === personKey({ id: "", email: recipient.email }) ? json(res, 200, { shared: sharedAs(current) })
          : json(res, 409, userError("serverError.share.alreadyWith", { name: nameOfShare(current) }));
      }
      if (!canChat(recipient, bot.id)) return json(res, 409, userError("serverError.share.cantUse", { name: deps.nameOf(recipient.email), bot: bot.name }));
    }
    if (deps.busy(bot.id, threadId)) return json(res, 409, userError("serverError.share.busy", { bot: bot.name }));
    if (deps.routinesIn(threadId) > 0) return json(res, 409, userError("serverError.share.routine"));

    const to = recipient ? personKey({ id: "", email: recipient.email }) : "team";
    const saved = deps.shares.share(threadId, me.person, to);
    deps.audienceChanged(bot.id, threadId);
    deps.changed(bot.id);
    if (recipient) tell(to, bot, threadId, "server.share.withYouTitle", "server.share.withYou", { name: deps.nameOf(me.email), title: task.title || bot.name, bot: bot.name }, { name: deps.nameOf(me.email), email: me.email });
    return json(res, 200, { shared: sharedAs(saved) });
  };

  function personLeft(person: string): void {
    for (const { threadId, to } of deps.shares.personLeft(person)) {
      deps.handTo(threadId, to);
      const botId = deps.botOf(threadId);
      if (botId) deps.audienceChanged(botId, threadId);
    }
  }

  if (deps.team) deps.store().onChange((change) => { if (change.type === "message") handedBackAndForth(change.threadId, change.message); });
  return { routes, personLeft };

  /** The one line in `to`'s inbox about this conversation, and one notification linking it when the line is new. */
  function tell(to: string, bot: BotRecord, threadId: string, titleKey: ServerLineKey, textKey: ServerLineKey, params: Record<string, string>, from: { name: string; email?: string; botId?: string }): void {
    const language = deps.language(to);
    const heading = serverLine(language, titleKey, params);
    const kept = deps.inbox().keepOne(to, {
      kind: "message", from, origin: { botId: bot.id, threadId },
      text: serverLine(language, textKey, params), title: heading, notify: "mention",
    });
    if (kept?.created) deps.notify({ kind: "mention", botId: bot.id, botName: bot.name, threadId, title: heading, body: params.title ?? "", forPerson: to, ...(bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}) });
  }

  /** A conversation shared with one person goes back and forth: what one of the two writes, or the bot answers them,
   * waits in the other's inbox while they don't have it open. */
  function handedBackAndForth(threadId: string, message: Message): void {
    const readers = deps.shares.readers(threadId);
    const botId = readers && deps.botOf(threadId);
    const bot = botId ? deps.store().bot(botId) : undefined;
    const task = bot && deps.store().taskByThread(bot.id, threadId);
    if (!readers || !bot || !task) return;
    const personLine = (line: Message) => line.role === "user" && !line.peerAsk && !line.relay && readers.includes(line.sender?.id ?? "");
    const writer = personLine(message) ? message.sender!.id : message.role === "bot" && message.kind === "text" && !message.inbox
      ? deps.store().messagesFor(threadId).findLast(personLine)?.sender?.id : undefined;
    const to = writer && readers.find((person) => person !== writer);
    const people = deps.people();
    const email = (key: string) => people.find((person) => personKey({ id: "", email: person.email }) === key)?.email;
    const toEmail = to ? email(to) : undefined, writerEmail = writer ? email(writer) : undefined;
    if (!to || !toEmail || !writerEmail || deps.looking(toEmail, threadId)) return;
    const params = { name: deps.nameOf(writerEmail), title: task.title || bot.name, bot: bot.name };
    if (message.role === "user") tell(to, bot, threadId, "server.share.wroteTitle", "server.share.wrote", params, { name: params.name, email: writerEmail });
    else tell(to, bot, threadId, "server.share.answeredTitle", "server.share.answered", params, { name: bot.name, botId: bot.id });
  }
}
