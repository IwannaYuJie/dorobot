import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createBotSettingsRoutes } from "./bot-settings.ts";
import type { BotRecord } from "../store.ts";
import type { WireBot } from "../../shared/wire.ts";

const GIF_OK = "/api/attachments/11111111-1111-4111-8111-111111111111.gif";
const GIF_MISSING = "/api/attachments/99999999-9999-4999-8999-999999999999.gif";

function makeBot(): BotRecord {
  return {
    id: "bot-1",
    threadId: "t-1",
    name: "demo",
    title: "Chief",
    description: "",
    notifications: true,
    color: "pink",
    unread: false,
    createdAt: 1_700_000_000_000,
    modelSelection: { instanceId: "default", model: "gemini" },
    resumeCursors: {},
  };
}

describe("PATCH /api/bots/:id/profile statusAvatars validation", () => {
  const setup = (body: unknown, existingUrls: Set<string>) => {
    const bot = makeBot();
    const patchBotProfile = vi.fn((_id: string, patch: Record<string, unknown>) => ({ ...bot, ...patch }) as BotRecord);
    const json = vi.fn((_res: ServerResponse, status: number, payload: unknown) => ({ status, payload }));
    const handler = createBotSettingsRoutes({
      store: {
        bot: () => bot,
        patchBot: vi.fn(),
        patchBotProfile,
      } as never,
      cfg: {} as never,
      registry: { get: () => undefined } as never,
      commandAllowlist: { add: vi.fn(), remove: vi.fn() } as never,
      commandAllowlistDrivers: new Set(),
      cloudHome: false,
      cloudOwnerProfileFields: ["name", "title", "description", "soul", "notifications"],
      hostedModels: {} as never,
      supportsApprovalMode: {} as never,
      directTurnBots: { get: () => undefined },
      broadcast: vi.fn(),
      notificationListed: (() => false) as never,
      wireBot: (b: BotRecord) => b as unknown as WireBot,
      cloudOwnerSession: () => true,
      storedAvatarExists: (url: string) => existingUrls.has(url),
      requestedTaskBot: () => bot,
      threadBusy: () => false,
      activeGroupTurnForBot: () => null,
      checkedModelSelection: vi.fn() as never,
      engineSwitchNeedsAsk: () => false,
      readCursor: () => ({}),
      canManageCommandAllowlist: () => true,
      commandAllowlistResponse: vi.fn() as never,
      cardAnswerRefusal: () => null,
    });
    const invoke = () =>
      handler({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL("http://localhost/api/bots/bot-1/profile"),
        path: "/api/bots/bot-1/profile",
        method: "PATCH",
        auth: { kind: "loopback", scopes: ["admin", "client"] },
        json: json as never,
        readBody: async () => body,
      });
    return { invoke, patchBotProfile, json };
  };

  it("rejects missing statusAvatars attachments with 400 and accepts existing stored GIFs", async () => {
    const existing = new Set([GIF_OK]);
    const bad = setup({ statusAvatars: { working: GIF_MISSING } }, existing);
    await bad.invoke();
    expect(bad.json).toHaveBeenCalledWith(expect.anything(), 400, { error: "statusAvatars must reference existing stored images" });
    expect(bad.patchBotProfile).not.toHaveBeenCalled();

    const good = setup({ statusAvatars: { working: GIF_OK } }, existing);
    await good.invoke();
    expect(good.patchBotProfile).toHaveBeenCalledWith("bot-1", { statusAvatars: { working: GIF_OK } });
    expect(good.json).toHaveBeenCalledWith(expect.anything(), 200, expect.objectContaining({ bot: expect.anything() }));
  });
});
