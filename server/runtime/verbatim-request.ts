import { lstatSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { ATTACHMENTS_DIR } from "../attachments.ts";
import { sinceFreshStart } from "../fresh-start.ts";
import { decodeAttachmentAttribute, messageAttachmentName, mimeFor } from "../message-file.ts";
import { redactSecretsInText } from "../redact.ts";
import type { Message } from "../store.ts";
import type { PassedFile } from "../host/handoff-files.ts";
import type { Origin } from "./types.ts";

export const VERBATIM_MAX = 3_200;
type Snapshot = Pick<Origin, "verbatimText" | "verbatimAttachments" | "sourceThreadId">;
const CONFIRMATION = /^(?:可以|好(?:的|呀|嘞)?|行(?:的)?|没问题|确认|同意|搞吧|开干|开始|继续|动手|go ahead|yes|ok(?:ay)?|sure|👍)(?:[，,。!！\s]*(?:去吧|开始吧|动手吧|开干吧))?[\s。.!！～~]*$/iu;
const FOLLOW_UP = /(?:^(?:去吧|按这个来)(?:[，,。.!！、：:～~\s]|$)|打断|重派|重跑|重试|重新|继续|接着|切(?:换|成|到|为|回|\s*(?:模型|GPT))|改(?:成|为|用)|换(?:个|成|为|用)|别审|不用审|直接(?:做|干|改|上|跑|开|执行)|按刚才|按上面|刚才那个|上面那个|^顺手(?:把)?(?:这个|那个|上面[的那这]?个?|刚才的)(?:也|再)?(?:改|做|修|处理)|interrupt|switch|retry|continue|resume|go ahead)/iu;
const NEW_TOPIC = /^(?:换个(?:话题|任务)|新任务|另一件事|(?:next|new) (?:task|topic))(?:[：:，,\s]|$)/iu;
const ATTACHMENT_LINE = /^<attached-(?:image|file)[\t ]+path="([^"\r\n]*)"(?:[\t ]+name="[^"\r\n]*")?[\t ]*\/>$/gmu;

function isDirectUserMessage(message: Message): boolean {
  return message.role === "user" && message.kind === "text" && !message.peerAsk && !message.relayed && !message.aside
    && message.via !== "api" && !message.automation && !message.fromApp && !message.roomRequest;
}

function ownLine(message: Message): boolean {
  return isDirectUserMessage(message) && typeof message.text === "string" && message.text.trim().length > 0;
}

export function verbatimUpload(file: NonNullable<Origin["verbatimAttachments"]>[number]): PassedFile | undefined {
  if (!file.path) return undefined;
  const uploaded = /^\/api\/attachments\/([\w.-]+)$/.exec(file.path)?.[1];
  const path = uploaded ? join(ATTACHMENTS_DIR, uploaded) : resolve(file.path);
  // Only regular files from the shared upload store travel across bot folder boundaries.
  if (dirname(path) !== resolve(ATTACHMENTS_DIR)) return undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return undefined;
    const mime = file.mimeType && /^[\w.+-]+\/[\w.+-]+$/u.test(file.mimeType) ? file.mimeType : mimeFor(path);
    return { name: file.name, path, mime, kind: mime.startsWith("image/") ? "image" : "file", bytes: stat.size };
  } catch {
    return undefined;
  }
}

function attachmentsFor(message: Message): NonNullable<Origin["verbatimAttachments"]> {
  const fromText = [...(message.text ?? "").matchAll(ATTACHMENT_LINE)].flatMap(match => {
    const path = decodeAttachmentAttribute(match[1]!);
    const name = messageAttachmentName(message.text!, path);
    return name ? [{ path, name, mimeType: mimeFor(path) }] : [];
  });
  return [...(message.attachments ?? []).map(file => ({
    name: "name" in file && file.name ? file.name : basename(file.path), path: file.path, mimeType: file.mime,
  })), ...fromText].flatMap(file => {
    const upload = verbatimUpload(file);
    return upload ? [{ name: upload.name, path: upload.path, mimeType: upload.mime }] : [];
  });
}

export function captureVerbatimRequest(path: readonly Message[], sourceThreadId: string, requestMessageId: string): Snapshot {
  const messages = sinceFreshStart(path);
  const at = messages.findLastIndex(message => message.id === requestMessageId);
  const latest = messages[at];
  if (!latest || !ownLine(latest)) return {};

  const selected = [latest];
  const attachmentOnly: Message[] = [];
  const latestText = (latest.text ?? "").trim().replace(/^[，,。.!！、：:～~\s]+/u, "");
  const shouldIncludePrior = !NEW_TOPIC.test(latestText) && (CONFIRMATION.test(latestText) || FOLLOW_UP.test(latestText));
  if (shouldIncludePrior) {
    const sender = latest.sender?.id ?? latest.sender?.name;
    for (let index = at - 1; selected.length < 3 && index >= 0; index--) {
      const message = messages[index]!;
      if (message.webhookPost || message.automation || message.kind === "routine.run" || message.relay || message.fromApp) break;
      if (message.role !== "user") continue;
      if (!isDirectUserMessage(message) || (message.sender?.id ?? message.sender?.name) !== sender) break;
      const msgText = (message.text ?? "").trim();
      if (!msgText) {
        if (message.attachments?.length) attachmentOnly.unshift(message);
        continue;
      }
      selected.unshift(message);
      if (NEW_TOPIC.test(msgText)) break;
    }
  }

  const format = (lines: Message[]) => lines.length === 1 ? (lines[0]?.text ?? "")
    : lines.map((message, index) => `原话 ${index + 1}：\n${message.text ?? ""}`).join("\n\n");
  while (selected.length > 1 && format(selected).length > VERBATIM_MAX) selected.shift();
  const verbatimText = redactSecretsInText(format(selected)).slice(0, VERBATIM_MAX).replace(/[\uD800-\uDBFF]$/u, "");
  const attachments = new Map([...attachmentOnly, ...selected].flatMap(attachmentsFor).map(file => [file.path, file]));
  return { verbatimText, sourceThreadId, ...(attachments.size ? { verbatimAttachments: [...attachments.values()] } : {}) };
}
