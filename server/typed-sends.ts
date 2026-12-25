// The sends a person typed themselves, noted at the one route that can tell: a paired session or the desktop's own page,
// and no button press, app or relay. Only these can call a skill past the start of a message, so a webhook, an app's words
// or another bot's shell on this machine never can. Bound to the thread and the words: a bot that reads a person's sendId
// in a transcript cannot lend it to words of its own. In memory on purpose: a queued line that outlives a restart only
// falls back to the start-of-message rule.
import { createHash } from "node:crypto";

import { personKey } from "./person-key.ts";
import { trustedGrantOwner, type RequestAuth } from "./request-auth.ts";
import { createPhoneSends } from "./phones/sends.ts";

const sends = createPhoneSends();
const proof = (threadId: string, sendId: string, text: string): string =>
  createHash("sha256").update(JSON.stringify([threadId, sendId, text])).digest("base64");

export function noteTypedSend(threadId: string, sendId: string, text: string): void {
  sends.note(proof(threadId, sendId, text));
}

/** What the person typed themselves among a turn's own lines; empty when they typed none of them. */
export function typedWords(threadId: string, lines: ReadonlyArray<{ sendId?: string; text?: string }>): string {
  return lines
    .filter((line) => line.sendId !== undefined && line.text !== undefined && sends.has(proof(threadId, line.sendId, line.text)))
    .map((line) => line.text)
    .join("\n\n");
}

// Object identity stays inside the host, including the in-memory queue. A deserialized
// retry, even with exactly the same message, cannot mint another request.
const grantInputs = new WeakMap<object, string>();
const devices = new WeakMap<object, string>();
export function inputDevice(trigger?: object) { return trigger && devices.get(trigger); }
export function noteGrantInput(trigger: object, botId: string, threadId: string, sendId: string | undefined, text: string, device?: string) {
  if (device) devices.set(trigger, device);
  grantInputs.set(trigger, proof(threadId, JSON.stringify([botId, sendId]), text));
}

export function noteOwnerInput(auth: RequestAuth, desktopManaged: boolean, trigger: object,
  botId: string, threadId: string, sendId: string | undefined, text: string) {
  if (!trustedGrantOwner(auth, desktopManaged)) return;
  noteGrantInput(trigger, botId, threadId, sendId, text,
    auth.kind === "session" && !auth.session.token && !auth.session.teamRole && !auth.session.owner
      ? personKey({ id: auth.session.id }) : undefined);
}

export function takeGrantInput(trigger: object | undefined, botId: string, threadId: string, line: { sendId?: string; text?: string }): boolean {
  if (!trigger) return false;
  const expected = grantInputs.get(trigger);
  grantInputs.delete(trigger);
  devices.delete(trigger);
  return expected !== undefined && line.text !== undefined && expected === proof(threadId, JSON.stringify([botId, line.sendId]), line.text);
}

type QueuedLine = { messageId: string; trigger?: object; text: string; prompt: string; sendId?: string; sender?: { id?: string }; queuedAt: number };
type QueueProof = { v: 2; device: string; fingerprint: string };
function queueFingerprint(botId: string, threadId: string, item: QueuedLine, device: string) {
  return proof(threadId, JSON.stringify([botId, item.messageId, item.sendId, item.sender?.id, device, item.queuedAt, item.prompt]), item.text);
}

/** Only an admitted, pending host queue row can cross a restart. No client-supplied receipt is accepted. */
export function queuedGrant(botId: string, threadId: string, item: QueuedLine): QueueProof | undefined {
  const device = inputDevice(item.trigger);
  if (!device || !item.sender?.id || !takeGrantInput(item.trigger, botId, threadId, item)) return;
  return { v: 2, device, fingerprint: queueFingerprint(botId, threadId, item, device) };
}

type QueuedSend = QueuedLine & { ownerProof?: QueueProof };
export function restoreGrant(botId: string, threadId: string, item: QueuedSend, group: readonly QueuedSend[] = [item]) {
  const p = item.ownerProof;
  if (!item.trigger || !p || p.v !== 2 || !/^p_[\w-]{22}$/.test(p.device) ||
    group[0] !== item || !group.every(row => row.ownerProof?.v === 2 && row.ownerProof.device === p.device &&
      row.sender?.id === item.sender?.id && row.ownerProof.fingerprint === queueFingerprint(botId, threadId, row, p.device))) return;
  const last = group.at(-1)!;
  noteGrantInput(item.trigger, botId, threadId, last.sendId, last.text, p.device);
}
