import { join } from "node:path";
import type { TriggerSource } from "../../shared/plugin-api/source.ts";
import type { DueRule } from "../host/due-rule.ts";
import type { DeliveryReceipt } from "../../shared/plugin-api/delivery.ts";
import type { ExecutorValue } from "../../shared/plugin-api/executor.ts";
import type { ExtensionVersion } from "../../shared/plugin-api/manifest.ts";
import type { MailReply, MailSubmission } from "../email/client.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import { sourcePackages } from "../drivers/catalog.ts";
import { compatDrivers } from "../host/extensions/provider.ts";
import { createExtensionRuntime } from "../host/extensions/runtime.ts";
import { sourceWebhookParser, type WebhookParser } from "../webhook-ingress.ts";
import { QUICK_PHRASES_MAX } from "../../shared/quick-phrases.ts";
import { createPhraseRouteDeps, type PhraseExecutor, type PhraseReply } from "./phrase-routes.ts";

export interface ExtensionReference {
  id: string;
  version?: string;
  waiting?: string[];
  scheduled?: string[];
}

export function createExtensionHost(dataDir: string, references: () => ExtensionReference[] = () => []) {
  const automation: { dueRule?: DueRule; source?: TriggerSource } = {};
  const root = join(dataDir, "extensions");
  const runtime = createExtensionRuntime(root);
  const catalog = createExtensionCatalog(root, probeEntry);
  const retiring = new Set<string>();
  const token = (id: string, version: string) => id + "/" + version;

  function list() {
    const running = runtime.status();
    const affected = references();
    return catalog.inventory().map(row => {
      const { kind, id, version, selected } = row;
      const refs = kind === "executor" ? running.find(r => r.id === id && r.version === version)?.refs ?? 0 : 0;
      const linked = kind === "executor" ? affected.filter(r => r.id === id && (!r.version || r.version === version)) : [];
      return {
        ...row, refs, draining: !selected && refs > 0,
        uninstalling: kind === "executor" && retiring.has(token(id, version)),
        waiting: linked.flatMap(r => r.waiting ?? []), scheduled: linked.flatMap(r => r.scheduled ?? []),
      };
    });
  }

  async function invoke(id: string, method: string, input: ExecutorValue) {
    const version = runtime.current(id);
    try {
      return await runtime.invoke(id, method, input);
    } finally {
      if (version && retiring.has(token(id, version))
        && !runtime.status().some(r => r.id === id && r.version === version)) {
        catalog.uninstall({ kind: "executor", id, version });
        retiring.delete(token(id, version));
      }
    }
  }

  async function change(action: string, key: ExtensionVersion) {
    const { kind, id, version } = key;
    const current = catalog.current(kind, id);
    switch (action) {
      case "activate":
      case "rollback":
        if (kind === "executor") {
          await runtime[action](id, version);
          retiring.delete(token(id, version));
        } else await catalog[action](key);
        break;
      case "disable":
        if (current !== version) throw new Error("Version is not active");
        if (kind === "executor") runtime.disable(id);
        else catalog.disable(kind, id);
        break;
      case "uninstall":
        if (kind === "executor" && runtime.status().some(r => r.id === id && r.version === version)) {
          if (current === version) runtime.disable(id);
          retiring.add(token(id, version));
        } else catalog.uninstall(key);
        break;
      case "restore": catalog.restore(key); break;
      default: throw new Error("Unknown extension action");
    }
  }

  const parseWebhook: WebhookParser = async input => {
    if (import.meta.url.endsWith(".ts") && !runtime.current("webhook")
      && !catalog.versions().some(row => row.kind === "executor" && row.id === "webhook")) {
      return sourceWebhookParser(input);
    }
    try {
      return await invoke("webhook", "parse", input) as Awaited<ReturnType<WebhookParser>>;
    } catch {
      throw Object.assign(new Error("Webhook parser unavailable."), { status: 503 });
    }
  };

  const phrases: PhraseExecutor = async (method, input) => {
    if (!runtime.current("quick-phrases")) {
      if (import.meta.url.endsWith(".ts") && method === "GET" && input.document === null && !catalog.versions().length) {
        return { status: 200, body: { phrases: [], max: QUICK_PHRASES_MAX } };
      }
      return { status: 503, body: { error: "Quick phrases unavailable.", code: "extension_disabled" } };
    }
    try {
      return await invoke("quick-phrases", method, input as ExecutorValue) as unknown as PhraseReply;
    } catch {
      return { status: 503, body: { error: "Quick phrases unavailable.", code: "extension_unavailable" } };
    }
  };

  return {
    compat: {
      current: () => runtime.current("compat"),
      drivers: () => compatDrivers(root, sourcePackages(root) ? join(import.meta.dirname, "../../extensions/compat") : undefined),
    },
    contextCatalog: { current: catalog.current, installed: catalog.installed },
    root, automation, list, change, invoke, parseWebhook, current: runtime.current, close: runtime.close,
    async sendMail(input: MailSubmission) {
      return await invoke("mail", "send", input) as MailReply;
    },
    async sendQq(input: { token: string; prefix: string; eventId: string; title: string; body: string; url?: string; timeoutMs?: number }) {
      return await invoke("qq", "send", input) as Pick<DeliveryReceipt, "outcome" | "result">;
    },
    phraseRoutes: (broadcast: Parameters<typeof createPhraseRouteDeps>[1]) => createPhraseRouteDeps(dataDir, broadcast, phrases),
  };
}
