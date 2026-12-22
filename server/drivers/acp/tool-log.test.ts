import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK, redactAllSecretsInText, redactSecrets, redactTailForLog } from "../../redact.ts";
import { ToolResults } from "../../tool-results.ts";
import { callTool } from "../agents-call.ts";
import { sanitizeAcpToolMessage } from "./tool-log.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeToolUpdate(text: string) {
  return {
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call_update",
        rawOutput: text,
      },
    },
  };
}

describe("C1 redaction before truncation & held-secret chaining", () => {
  const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const PEM = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAnFakeSecretKeyBodyLineOne1234567890abcdef",
    "MIIEowIBAAKCAQEAnFakeSecretKeyBodyLineTwo0987654321fedcba",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const VAULT_SECRET = "vault-top-secret-password-987654321";

  it("redacts a JWT split directly across the 64KB tail truncation edge", () => {
    const tailPad = "x".repeat(63_850);
    const payload = "a".repeat(2_000) + " " + JWT + " " + tailPad;
    const out = sanitizeAcpToolMessage(makeToolUpdate(payload)) as any;
    const logged: string = out.params.update.rawOutput;
    expect(logged).toContain("[Earlier output truncated]");
    expect(logged).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(logged).not.toContain("eyJzdWIiOiIxMjM0NTY3ODkwIn0");
    expect(logged).toContain("«redacted");
  });

  it("redacts a PEM private key split directly across the 64KB tail truncation edge", () => {
    const tailPad = "y".repeat(63_850);
    const payload = "p".repeat(4_000) + "\n" + PEM + "\n" + tailPad;
    const out = sanitizeAcpToolMessage(makeToolUpdate(payload)) as any;
    const logged: string = out.params.update.rawOutput;
    expect(logged).not.toContain("FakeSecretKeyBodyLineOne");
    expect(logged).not.toContain("FakeSecretKeyBodyLineTwo");
    expect(logged).toContain("redacted");
  });

  it("redacts a Bearer token and a Vault held secret crossing the 64KB edge", () => {
    cleanups.push(addHeldSecretScrubber((s) => s.replaceAll(VAULT_SECRET, HELD_SECRET_MASK)));
    const bearer = "Bearer sk-live-secret-token-abcdef1234567890";
    const tailPad = "z".repeat(63_850);
    const payload1 = "h".repeat(1_000) + " " + bearer + " " + tailPad;
    const logged1 = (sanitizeAcpToolMessage(makeToolUpdate(payload1)) as any).params.update.rawOutput as string;
    expect(logged1).not.toContain("abcdef1234567890");
    expect(logged1).toContain("«redacted");

    const payload2 = "h".repeat(1_000) + " " + VAULT_SECRET + " " + tailPad;
    const logged2 = (sanitizeAcpToolMessage(makeToolUpdate(payload2)) as any).params.update.rawOutput as string;
    expect(logged2).not.toContain("987654321");
    expect(logged2).not.toContain(VAULT_SECRET);
    expect(logged2).toContain(HELD_SECRET_MASK);
  });

  it("handles multi-megabyte strings safely without leaking secrets at the tail edge", () => {
    cleanups.push(addHeldSecretScrubber((s) => s.replaceAll(VAULT_SECRET, HELD_SECRET_MASK)));
    const bigPrefix = "m".repeat(1_200_000);
    const tailPad = "n".repeat(64_000 - 30);
    const start = Date.now();
    const { text, truncated } = redactTailForLog(bigPrefix + "\n" + PEM + "\n" + JWT + "\n" + VAULT_SECRET + "\n" + tailPad, 64_000);
    expect(Date.now() - start).toBeLessThan(1_500);
    expect(truncated).toBe(true);
    expect(text).not.toContain("FakeSecretKeyBodyLineTwo");
    expect(text).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(text).not.toContain("987654321");
    expect(text).toContain(HELD_SECRET_MASK);
  });

  it("chains scrubHeldSecrets inside redactAllSecretsInText, redactSecrets, and ToolResults", () => {
    cleanups.push(addHeldSecretScrubber((s) => s.replaceAll(VAULT_SECRET, HELD_SECRET_MASK)));
    expect(redactAllSecretsInText(`leak=${VAULT_SECRET} bearer=Bearer tok_secret_1234567890`)).not.toContain(VAULT_SECRET);
    const redactedObj = redactSecrets({ note: `val ${VAULT_SECRET}`, nested: [{ name: "info", value: VAULT_SECRET }] }) as any;
    expect(JSON.stringify(redactedObj)).not.toContain(VAULT_SECRET);

    const store = new ToolResults();
    const saved = store.save({ botId: "b1", threadId: "t1" }, `output ${VAULT_SECRET} ${JWT}`);
    const read = store.read({ botId: "b1", threadId: "t1" }, saved.id, 0);
    expect(read?.text).not.toContain(VAULT_SECRET);
    expect(read?.text).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(read?.text).toContain(HELD_SECRET_MASK);
  });

  it("redacts assignment_status result head before slicing", async () => {
    cleanups.push(addHeldSecretScrubber((v) => v.replaceAll(VAULT_SECRET, HELD_SECRET_MASK)));
    const longResult = "a".repeat(1980) + " " + JWT + " " + VAULT_SECRET + " " + "b".repeat(500);
    const out = await callTool("assignment_status", { id: "as_1" }, {
      botId: "b1",
      threadId: "t1",
      externalRuntime: false,
      sharedComputers: false,
      client: {
        api: async () => ({}),
        apiResponse: async () => ({
          ok: true,
          status: 200,
          body: {
            assignment: { id: "as_1", status: "completed", outcome: "done", botName: "Worker", result: longResult },
          },
        }),
      } as any,
    });
    expect(out.text).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(out.text).not.toContain(VAULT_SECRET);
    expect(out.text).toContain("redacted");
  });
});
