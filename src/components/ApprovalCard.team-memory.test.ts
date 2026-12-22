import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import type { Message } from "@/state/store";

const { ApprovalCard } = await import("./ApprovalCard");

const saved: Message = {
  id: "applied-card", role: "bot", kind: "options", at: 1,
  card: {
    title: "Remember", subtitle: "Person: Ada Lovelace — Runs the payroll review.", options: [], answered: "allow", dismissed: true,
    autoApplied: true, requestId: "memory-request", tool: "propose_team_memory",
    teamMemoryRequest: { section: "", entryId: "e", kind: "person", revision: "v1" },
  },
};
const render = (message = saved) => renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Luna" }, message, threadId: "thread-1" }));

it("renders a historical change without Undo even when it has a revision", () => {
  const html = render();
  expect(html).toContain("Luna saved to department memory: Person: Ada Lovelace");
  expect(html.match(/<button/g)).toHaveLength(1);
  expect(html).toContain(">Details<");
  expect(html).not.toContain(">Undo<");
});

it("renders an unanswered historical proposal as inactive with no actions", () => {
  const html = render({ ...saved, card: { ...saved.card!, answered: undefined, autoApplied: false, dismissed: false, options: ["Approve", "Deny"] } });
  expect(html).toContain("No answer in time");
  expect(html).toContain("Ada Lovelace");
  expect(html).not.toContain("<button");
});

it("历史卡片不进入待处理列表，只有真实审批会锁输入", async () => {
  const { pendingApprovals, blocksComposer } = await import("./PendingApproval");
  const live = { ...saved, card: { title: "Test", subtitle: "Details", options: [], tool: "Bash", requestId: "open" } };
  const notices = [{ teamMemoryRequest: saved.card!.teamMemoryRequest }, { quotaSwitch: {} }, { profileRequest: {} }];
  const messages = notices.map(extra => ({ ...live, card: { ...live.card, ...extra } } as Message));
  messages.push({ ...live, inbox: { kind: "result", from: { name: "Job" } } });
  const items = pendingApprovals([...messages, saved, live]);
  expect(items).toHaveLength(4);
  expect(items.some(row => row.message.card?.teamMemoryRequest)).toBe(false);
  expect(items.filter(blocksComposer).map(row => row.message)).toEqual([live]);
});
