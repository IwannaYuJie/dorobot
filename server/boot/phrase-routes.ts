import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExecutorValue } from "../../shared/plugin-api/executor.ts";
import type { QuickPhrase } from "../../shared/quick-phrases.ts";
import type { QuickPhraseRouteDeps } from "../routes/quick-phrases.ts";

export type PhraseExecutor = (method: string, input: {
  document: ExecutorValue; body?: unknown; id?: string;
}) => Promise<PhraseReply> | PhraseReply;

export interface PhraseReply {
  status: number;
  body: { phrases?: QuickPhrase[]; phrase?: QuickPhrase; error?: string; code?: string; max?: number; ok?: boolean };
  document?: { version: number; phrases: QuickPhrase[] };
}

const queues = new Map<string, Promise<unknown>>();

function serialize<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(dataDir) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.then(() => undefined, () => undefined);
  queues.set(dataDir, tail);
  void tail.finally(() => {
    if (queues.get(dataDir) === tail) queues.delete(dataDir);
  });
  return next;
}

export function runPhraseCommand(dataDir: string, execute: PhraseExecutor, method: string, body?: unknown, id?: string) {
  return serialize(dataDir, async () => {
    const file = join(dataDir, "quick-phrases.json");
    let document: ExecutorValue = null;
    try {
      document = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const reply = await execute(method, { document, body, id });
    if (reply.document) {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await writeFile(temp, JSON.stringify(reply.document, null, 2) + "\n", { mode: 0o600 });
      await rename(temp, file);
    }
    return reply;
  });
}

export function createPhraseRouteDeps(
  dataDir: string, broadcast: QuickPhraseRouteDeps["broadcast"], execute?: PhraseExecutor,
): QuickPhraseRouteDeps {
  return { dataDir, broadcast, ...(execute && { execute }) };
}
