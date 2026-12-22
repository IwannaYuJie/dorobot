import { mock } from "node:test";
import { ImapFlow } from "imapflow";

const client = ImapFlow.prototype;
mock.method(client, "connect", async () => {});
mock.method(client, "logout", async () => {});
mock.method(client, "list", async () => []);
mock.method(client, "getMailboxLock", async () => ({ release() {} }));
mock.method(client, "fetchOne", async uid => ({
  uid: Number(uid), source: Buffer.from("Subject: Alert\r\n\r\nFixture alert"),
}));
