import type { ContextPart, ContextSurface, RecallPlan, RecallRequest, RecallSection, SkillPart } from "../../shared/plugin-api/context.ts";
import type { createExtensionCatalog } from "../host/extensions/catalog.ts";
import { startExecutor } from "../host/extensions/process.ts";
import { buildSystemPrompt, sectionPhase } from "../system-prompt.ts";

export function knowledgeParts(surface: ContextSurface, input: {
  memory: string;
  skillsIndex: string;
  instructions?: readonly SkillPart[];
}): ContextPart[] {
  const { memory, skillsIndex, instructions = [] } = input;
  return [
    surface === "room"
      ? { id: "memory", label: "Memory", text: memory ? `\n${memory.trim()}` : "", surface }
      : { id: "memory", label: "Memory", text: memory },
    { id: "skills", label: "Skills index", text: skillsIndex },
    ...instructions,
  ];
}

export function turnSections(surface: ContextSurface, input: {
  persona: string;
  soul: string;
  parts: readonly ContextPart[];
  agents?: Parameters<typeof buildSystemPrompt>[3];
  settings?: Omit<NonNullable<Parameters<typeof buildSystemPrompt>[4]>, "surface">;
}) {
  const prompt = buildSystemPrompt(input.persona, input.soul, input.parts, input.agents, { ...input.settings, surface });
  const sections = prompt.sections.map(part => Object.freeze({ ...part, phase: sectionPhase(part) }));
  return Object.freeze({ ...prompt, surface, sections: Object.freeze(sections) });
}

type Catalog = Pick<ReturnType<typeof createExtensionCatalog>, "current" | "installed">;
type Lookup = (query: string, conversations: boolean, signal: AbortSignal) => Promise<string>;

export async function recallSection(
  catalog: Catalog,
  request: RecallRequest,
  lookup: Lookup,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RecallSection | undefined> {
  let worker: ReturnType<typeof startExecutor> | undefined;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const { signal } = controller;
  const deadline = setTimeout(stop, options.timeoutMs ?? 3000);
  try {
    if (options.signal?.aborted) return;
    const version = catalog.current("executor", "recall");
    if (!version) return;
    const { entry } = catalog.installed({ kind: "executor", id: "recall", version });
    options.signal?.addEventListener("abort", stop, { once: true });
    const cancelled = new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    worker = startExecutor(entry);
    const { surface, conversations } = request;
    const plan = await Promise.race([worker.invoke("recall", request, { signal }), cancelled]) as RecallPlan | null | undefined;
    if (!plan?.query || signal.aborted || !catalog.current("executor", "recall")) return;
    const history = surface === "direct" && conversations && plan.scope === "notes-and-conversations";
    const text = await Promise.race([lookup(plan.query, history, signal), cancelled, worker.closed]);
    if (!text || signal.aborted || !catalog.current("executor", "recall")) return;
    return Object.freeze({ id: plan.id, version, text, bytes: Buffer.byteLength(text) });
  } catch {
    return;
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", stop);
    await worker?.dispose();
  }
}
