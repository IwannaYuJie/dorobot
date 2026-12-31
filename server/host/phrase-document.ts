import type { QuickPhrase } from "../../shared/quick-phrases.ts";
import type { PhraseExecutor } from "../boot/phrase-routes.ts";

const source = new URL("../../extensions/quick-phrases/index.ts", import.meta.url);
export const { parsePhraseDocument, phraseDocument, invoke }: {
  parsePhraseDocument: (raw: unknown) => QuickPhrase[];
  phraseDocument: (phrases: QuickPhrase[]) => { version: 1; phrases: QuickPhrase[] };
  invoke: PhraseExecutor;
} = await import(source.href);
