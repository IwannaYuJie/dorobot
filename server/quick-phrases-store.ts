import { invoke } from "./host/phrase-document.ts";
import { runPhraseCommand } from "./boot/phrase-routes.ts";

async function command(dataDir: string, method: string, body?: unknown) {
  const result = await runPhraseCommand(dataDir, invoke, method, body);
  if (result.body.error) throw Object.assign(new Error(result.body.error), { status: result.status, code: result.body.code });
  return result.body;
}

export async function listQuickPhrases(dataDir: string) {
  return (await command(dataDir, "GET")).phrases!;
}

export async function createQuickPhrase(dataDir: string, input: { title?: unknown; content?: unknown }) {
  const { phrase, phrases } = await command(dataDir, "POST", input);
  return { phrase: phrase!, phrases: phrases! };
}

export async function reorderQuickPhrases(dataDir: string, ids: unknown) {
  return (await command(dataDir, "PUT", { ids })).phrases!;
}
