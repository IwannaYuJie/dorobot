import { afterEach, describe, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { readUsage } from "./usage-ledger.ts";

describe("usage on the open-source server", () => {
  let session: VerificationServer;

  afterEach(async () => {
    await session?.close();
  });

  const control = (args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const api = (path: string, init: RequestInit = {}) => fetch(`${session.info.url}${path}`, init);
  const put = (body: unknown) => api("/api/config", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const send = (botId: string, text: string) => api(`/api/bots/${encodeURIComponent(botId)}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });

  it.each([
    { name: "missing usage stays unpriced", metadata: {}, costUsd: null, costSource: undefined },
    { name: "reported zero stays reported", metadata: { total_cost_usd: 0 }, costUsd: 0, costSource: "reported" },
    { name: "tokens without cost are estimated", metadata: { usage: { input_tokens: 10, output_tokens: 5 } }, costUsd: 0.0000035, costSource: "estimated" },
  ])("memory helper accounting: $name", async ({ metadata, costUsd, costSource }) => {
    session = await launchVerificationServer({ ...process.env,
      FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({ type: "result", result: '{"moves":[]}', ...metadata }),
    });
    const { bot } = await control(["new-bot", "--name", "Helper usage"]);
    expect((await api(`/api/bots/${bot.id}/memory/file`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "MEMORY.md", text: "- 2026-01-01 · Prefers concise replies\n" }),
    })).status).toBe(200);
    expect((await api(`/api/bots/${bot.id}/memory/tidy`, { method: "POST" })).status).toBe(200);
    const rows = () => readUsage(session.info.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date() });
    await expect.poll(rows).toHaveLength(1);
    expect(rows()[0]!.costUsd).toBe(costUsd);
    expect(rows()[0]!.costSource).toBe(costSource);
  }, 60_000);

  it("accounts for turns without applying configured licensed limits or prices", async () => {
    session = await launchVerificationServer({});
    expect(await (await api("/api/edition")).json()).toEqual({ edition: "oss", features: [] });
    expect((await put({ budgets: { monthlyUsd: 0.015, warnAtPercent: 50 }, billing: { currency: "USD", prices: { default: { inputPerMillion: 1000, outputPerMillion: 2000 } } } })).status).toBe(200);
    const created = await control(["new-bot", "--name", "Cap probe"]);
    const botId = created.bot.id as string;

    for (const text of ["first", "second", "third"]) {
      expect((await send(botId, text)).status).toBeLessThan(300);
      expect(await control(["wait", "--bot", botId, "--timeout", "30"])).toMatchObject({ status: "settled" });
    }
    const usage = await (await api("/api/usage?groupBy=bot")).json();
    expect(usage).toMatchObject({ budget: null, billing: null, total: { turns: 3 } });
    expect((await (await api("/api/usage.csv")).text()).split("\n")[0]).not.toContain("billable_usd");
  }, 90_000);
});
