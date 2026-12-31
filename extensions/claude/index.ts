import { serveProprietary } from "../../server/host/extensions/proprietary-provider.ts";

export const check = serveProprietary("claudeAgent", async () =>
  (await import("../../server/drivers/claude.ts")).ClaudeDriver);
