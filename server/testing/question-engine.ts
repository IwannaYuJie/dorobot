// Add a scripted ACP instance to a disposable home before relaunching it.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";
import { verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../../scripts/control-omb.ts";
import { waitForExit } from "./cleanup.ts";

export function questionEngine(home: string, botId: string, mode: "question" | "permission" = "question", dataDir = join(home, ".openmausbot")) {
  const file = join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.instances.questions = {
    driver: "grokAgent", config: { cli: join(import.meta.dirname, "fake-acp-cli.ts"), fullAuto: false },
    environment: { FAKE_ACP_GROK_VERSION: "1.0.41", FAKE_ACP_SESSION_MODELS: "fake-model", FAKE_ACP_MODELS: "fake-model",
      FAKE_ACP_MODE: mode === "question" ? "ask-question" : "permission",
      [`FAKE_ACP_${mode.toUpperCase()}_PLAN`]: join(home, "room-plan.json"), [`FAKE_ACP_${mode.toUpperCase()}_BOT`]: botId },
  };
  writeFileSync(file, JSON.stringify(config));
  return { instanceId: "questions", model: "fake-model" };
}

export async function restartWithAcp(fixture: VerificationServer, botId: string, mode: "question" | "permission") {
  const { dataDir, logPath, url } = fixture.info;
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const modelSelection = questionEngine(dataDir, botId, mode, dataDir);
  const env = verificationServerEnvironment(process.env, dataDir, Number(new URL(url).port));
  const log = openSync(logPath, "a", 0o600);
  const server = spawn(process.execPath, verificationServerArgs(env), { cwd: join(import.meta.dirname, "../.."), env, stdio: ["ignore", log, log] });
  closeSync(log);
  const close = () => waitForExit(server, { signal: "SIGTERM" });
  try {
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
    return { modelSelection, close };
  } catch (error) {
    await close();
    throw error;
  }
}
