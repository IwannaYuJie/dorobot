import { describe, expect, it } from "vitest";
import { teamSetupDecisionText, type TeamSetupRequest } from "./team-setup.ts";

const request = (result: TeamSetupRequest["result"]): TeamSetupRequest => ({
  version: 1, requestId: "req-1", botId: "chief", threadId: "t1", reason: "", createdAt: 0, requesterRevision: "r",
  operations: [], newTeams: [], ...(result ? { result } : {}),
});

describe("teamSetupDecisionText", () => {
  it("reports created and updated bots without provisioning advice", () => {
    const text = teamSetupDecisionText(request({ state: "applied", newTeams: [], bots: [
      { id: "b1", name: "Pixel", action: "created" },
      { id: "b2", name: "Covered", action: "created" },
      { id: "b3", name: "Old", action: "updated" },
    ] }));
    expect(text).toContain("team setup decision req-1:");
    expect(text).toContain("Pixel");
  });

  it("keeps the result and the existing thread models for either decision", () => {
    const denied = teamSetupDecisionText(request({ state: "denied", newTeams: [], bots: [{ id: "b1", name: "Pixel", action: "created" }] }));
    const covered = teamSetupDecisionText(request({ state: "applied", newTeams: [], bots: [{ id: "b1", name: "Pixel", action: "created" }] }));
    for (const text of [denied, covered]) {
      expect(text).not.toContain("no cloud computer");
      expect(text.endsWith("Existing thread models were not changed.")).toBe(true);
    }
  });
});
