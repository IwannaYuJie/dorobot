import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { simpleParser } from "mailparser";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import "../server-line-packs.ts";
import { createExtensionHost } from "../boot/extensions.ts";
import { DATA_DIR } from "../config.ts";
import { EmailError, type MailSubmission } from "../email/client.ts";
import { createEmailHost } from "../email/host.ts";
import { createEmailService } from "../email/service.ts";
import type { EmailToolResult } from "../email/tools.ts";
import { closeMessageDb, getMessageDb } from "../message-db.ts";
import { resetTestDataDir } from "../testing/cleanup.ts";
import { startFakeSmtp, testCertificate, type FakeSmtp } from "../testing/fake-smtp.ts";
import { deliveryId, deliveryLedger } from "./delivery.ts";
import { createExtensionCatalog, probeEntry } from "./extensions/catalog.ts";
import { createMailDelivery } from "./mail-delivery.ts";

const append = vi.hoisted(() => vi.fn(async (_path: string, _raw: Buffer, _flags: string[]) => {}));
vi.mock("imapflow", () => ({ ImapFlow: class {
  on() {}
  async connect() {}
  async logout() {}
  async list() { return [{ path: "Sent", specialUse: "\\Sent" }, { path: "Drafts", specialUse: "\\Drafts" }]; }
  async getMailboxLock() { return { release() {} }; }
  async fetchOne() {
    return { uid: 7, source: Buffer.from("Message-ID: <parent@example.test>\r\nReferences: <root@example.test>\r\n\r\nsaved draft") };
  }
  append = append;
} }));

const root = mkdtempSync(join(tmpdir(), "mail-packages-"));
const first = { kind: "executor", id: "mail", version: "1.0.0" } as const;
const next = { ...first, version: "1.0.1" };
const qq = { ...first, id: "qq" };
const address = "sender@example.test";
const hostname = "smtp.example.test";
const certificate = testCertificate([hostname])!;
const text = { to: ["to@example.test"], subject: "Local sample", text: "Plain copy" };
const ledger = () => deliveryLedger(getMessageDb());
const row = (id: string) => ledger().get(deliveryId({ channel: "mail", target: address }, "call", id));
let extensions: ReturnType<typeof createExtensionHost>;
let smtp: FakeSmtp;

beforeAll(() => {
  for (const key of [first, qq]) execFileSync(process.execPath, ["scripts/build-doro-executor.mjs", key.id, "--out", root]);
  const candidate = join(root, next.id, next.version);
  cpSync(join(root, first.id, first.version), candidate, { recursive: true });
  const file = join(candidate, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...next }));
});
beforeEach(async () => {
  closeMessageDb();
  resetTestDataDir(DATA_DIR);
  append.mockClear();
  smtp = await startFakeSmtp({ certificate, security: "starttls", mechanisms: ["PLAIN"], users: { submission: "outgoing" } });
  extensions = createExtensionHost(DATA_DIR);
  const catalog = createExtensionCatalog(join(DATA_DIR, "extensions"), probeEntry);
  for (const key of [first, next, qq]) catalog.stage(join(root, key.id, key.version), key);
  await extensions.change("activate", first);
});
afterEach(async () => { smtp.close(); await extensions.close(); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(port = smtp.port, secure = false) {
  const guard = vi.fn(async ({ host }: { host: string }) => ({ host: "127.0.0.1", servername: host }));
  const sendMail = vi.fn((input: MailSubmission) => {
    const options = { ...input.options, tls: { ...input.options.tls, ca: certificate.cert } };
    return extensions.sendMail({ ...input, options });
  });
  const deliver = createMailDelivery({ current: extensions.current, sendMail });
  const service = createEmailService({ dataDir: DATA_DIR, publicOnly: false, guard, deliver });
  service.store.put({
    address, username: "inbox", password: "incoming-only", connectedAt: 1,
    imap: { host: "imap.example.test", port: 993, secure: true },
    smtp: { host: hostname, port, secure }, smtpUsername: "submission", smtpPassword: "outgoing",
  });
  const activity = vi.fn();
  const host = createEmailHost({ service, dataDir: DATA_DIR, bot: () => ({ id: "mailbot", name: "Mail" }),
    inRoom: () => false, appendMessage: activity, markOutside() {} });
  const call = (name: string, args: object) => host.handle({ method: "tools/call", params: { name, arguments: args } },
    { botId: "mailbot", threadId: "thread" }, () => {}) as Promise<EmailToolResult>;
  return { guard, service, call, activity, sendMail, deliver };
}

it("sends one threaded MIME message through the selected package, filing identical bytes without a Bcc header", async () => {
  const { call, guard, activity, sendMail } = fixture();
  const logo = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const result = await call("EMAIL_SEND_MESSAGE", { ...text, cc: ["cc@example.test"], bcc: ["bcc@example.test"],
    reply_to_uid: 7, html: '<p>HTML <img src="cid:logo"></p>', inline_images: [{ cid: "logo", data_base64: logo }] });
  expect(result.isError, result.content[0].text).toBeUndefined();
  expect(guard.mock.calls.map(([s]) => s.host)).toEqual(["imap.example.test", hostname, "imap.example.test"]);
  expect(sendMail).toHaveBeenCalledTimes(1);
  const [input] = sendMail.mock.calls[0];
  expect(Object.keys(input).sort()).toEqual(["envelope", "messageId", "options", "raw"]);
  expect(JSON.stringify(input)).not.toContain("incoming-only");
  const to = [...text.to, "cc@example.test", "bcc@example.test"];
  expect(smtp.received).toEqual([{ from: address, to, data: expect.any(String) }]);
  const raw = Buffer.from(input.raw, "base64");
  expect(smtp.received[0].data.trim()).toBe(raw.toString().replaceAll("\r\n", "\n").trim());
  expect(append).toHaveBeenCalledExactlyOnceWith("Sent", raw, ["\\Seen"]);
  const parsed = await simpleParser(raw, { skipImageLinks: true });
  expect(parsed.text?.trim()).toBe(text.text);
  expect(parsed.html).toContain("cid:logo");
  expect(parsed.attachments[0].content).toEqual(Buffer.from(logo, "base64"));
  expect(parsed.bcc).toBeUndefined();
  expect(parsed.inReplyTo).toBe("<parent@example.test>");
  expect(parsed.references).toEqual(["<root@example.test>", "<parent@example.test>"]);
  expect(JSON.parse(result.content[0].text)).toEqual({ account: address, messageId: parsed.messageId, accepted: to, rejected: [], filed: true });
  expect(row(parsed.messageId!)).toMatchObject({ status: "success", attempt: 1 });
  expect(activity).toHaveBeenCalledTimes(1);
});

it("settles before a failed append and never repeats a successful delivery on rollback", async () => {
  const { call, sendMail, deliver } = fixture();
  let status: string | undefined;
  append.mockImplementationOnce(async () => {
    status = row(sendMail.mock.calls[0][0].messageId)?.status;
    throw new Error("Sent offline");
  });
  const answer = await call("EMAIL_SEND_MESSAGE", text);
  expect(status).toBe("success");
  expect(JSON.parse(answer.content[0].text)).toMatchObject({ accepted: text.to, rejected: [], filed: false });
  await extensions.change("activate", next);
  await extensions.change("rollback", first);
  await deliver(sendMail.mock.calls[0][0]);
  expect(sendMail).toHaveBeenCalledTimes(1);
  expect(append).toHaveBeenCalledTimes(1);
  expect(smtp.received).toHaveLength(1);
});

it("keeps guards and account checks before submission and isolates a disabled sender from reads, drafts and QQ", async () => {
  const { service, call, sendMail, guard } = fixture();
  const account = service.store.get(address);
  expect((await call("EMAIL_SEND_MESSAGE", { ...text, to: ["bad\r\nrecipient"] })).isError).toBe(true);
  expect(guard).not.toHaveBeenCalled();
  guard.mockRejectedValueOnce(new EmailError("refused", "refused"));
  await expect(service.sendMessage(account!, guard, text)).rejects.toMatchObject({ fault: "refused" });
  await extensions.change("activate", qq);
  await extensions.change("disable", first);
  expect((await call("EMAIL_SEND_MESSAGE", text)).isError).toBe(true);
  expect(await service.sendTest(address)).toMatchObject({ ok: false });
  expect(sendMail).not.toHaveBeenCalled();
  expect(ledger().unresolved()).toEqual([]);
  expect(service.store.get(address)).toEqual(account);
  expect((await call("EMAIL_LIST_MAILBOXES", {})).content[0].text).toContain("Drafts");
  expect((await call("EMAIL_READ_MESSAGE", { uid: 7, mailbox: "Drafts" })).content[0].text).toContain("saved draft");
  expect(await extensions.invoke("qq", "check", null)).toBe(true);
  await extensions.change("activate", next);
  expect(await service.sendTest(address)).toEqual({ ok: true });
  expect(smtp.received).toEqual([{ from: address, to: [address], data: expect.stringContaining("DoroBot test") }]);
  expect(row(sendMail.mock.calls[0][0].messageId)).toMatchObject({ status: "success", attempt: 1 });
});

it("returns the original lasting sign-in fault without recording a successful send", async () => {
  const { service, sendMail } = fixture();
  service.store.put({ ...service.store.get(address)!, smtpPassword: "other" });
  expect(await service.sendTest(address)).toEqual({ ok: false, error: expect.stringContaining("refused the password") });
  expect(service.store.get(address)?.sendingProblem).toContain("refused the password");
  expect(row(sendMail.mock.calls[0][0].messageId)).toMatchObject({ outcome: "unsent", status: "pending" });
  expect(smtp.received).toHaveLength(0);
  expect(append).not.toHaveBeenCalled();
});

it.each(["partial", "disconnect"])("tracks %s after RCPT replies and the DATA terminator", async mode => {
  let received = 0;
  const receiver = createServer(certificate, socket => {
    socket.on("error", () => {});
    const reply = (line: string) => socket.write(line + "\r\n");
    let buffer = "", data = false;
    reply("220 local ESMTP");
    socket.on("data", chunk => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const line = buffer.slice(0, buffer.indexOf("\r\n"));
        buffer = buffer.slice(line.length + 2);
        if (data) {
          if (line !== ".") continue;
          received++;
          data = false;
          if (mode === "disconnect") return socket.destroy();
          reply("250 queued");
        } else if (line.startsWith("EHLO")) reply("250-local\r\n250 AUTH PLAIN");
        else if (line.startsWith("AUTH")) reply("235 authenticated");
        else if (line.includes("declined@example.test")) reply("550 mailbox unavailable");
        else if (line === "DATA") { data = true; reply("354 continue"); }
        else reply("250 OK");
      }
    });
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    const { call, activity, sendMail, deliver } = fixture((receiver.address() as { port: number }).port, true);
    const result = await call("EMAIL_SEND_MESSAGE", { ...text, cc: ["declined@example.test"] });
    const [input] = sendMail.mock.calls[0];
    if (mode === "partial") {
      expect(JSON.parse(result.content[0].text)).toMatchObject({ messageId: input.messageId, accepted: text.to, rejected: ["declined@example.test"], filed: true });
      expect(row(input.messageId)?.status).toBe("success");
      expect(activity).toHaveBeenCalledTimes(1);
    } else {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("uncertain");
      expect(activity).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      closeMessageDb();
      expect(row(input.messageId)).toMatchObject({ status: "review", outcome: "unknown", attempt: 1 });
      await extensions.change("activate", next);
      await deliver(input);
    }
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(received).toBe(1);
  } finally {
    await new Promise<void>(done => receiver.close(() => done()));
  }
});
