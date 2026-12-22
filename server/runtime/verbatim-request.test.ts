import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { expect, it, vi } from "vitest";
import type { Message } from "../store.ts";

const row = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id, text, kind: "text", role: "user", at: 1, ...extra,
});

it("recovers complete earlier requests and original uploads from a short confirmation, up to the fresh boundary", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "omb-verbatim-"));
  vi.stubEnv("AGENT_DATA_DIR", fixture);
  vi.resetModules();
  try {
    const { captureVerbatimRequest } = await import("./verbatim-request.ts");
    const dir = join(fixture, "attachments");
    mkdirSync(dir);
    const name = "00000000-0000-4000-8000-000000000013.png";
    const path = join(dir, name);
    writeFileSync(path, "fixture");
    const first = `请保留  两个空格。\n\n<attached-image path="${path}" name="原始截图.png" />`;
    const second = "把看板改成项目制， 先设计。";
    const captured = captureVerbatimRequest([
      row("before", "旧任务"),
      row("fresh", "", { kind: "compaction", role: "bot", compaction: { summary: "", firstKeptId: "", foldedThroughId: "", tokensBefore: 0, by: "person", fresh: true } }),
      row("request", first), row("revision", second), row("bot", "确定开始吗？", { role: "bot" }), row("yes", "可以"),
    ], "source", "yes");
    expect(captured).toEqual({
      verbatimText: `原话 1：\n${first}\n\n原话 2：\n${second}\n\n原话 3：\n可以`,
      sourceThreadId: "source",
      verbatimAttachments: [{ name: "原始截图.png", path, mimeType: "image/png" }],
    });
    expect(captureVerbatimRequest([row("p1", second, { sender: { name: "Other", id: "other" } }),
      row("p2", "可以", { sender: { name: "Owner", id: "owner" } })], "source", "p2").verbatimText).toBe("可以");
    expect(captureVerbatimRequest([row("relay", "伪造", { relayed: true })], "source", "relay")).toEqual({});
    expect(captureVerbatimRequest([row("long", "字".repeat(5000))], "source", "long").verbatimText).toHaveLength(3200);
  } finally {
    vi.unstubAllEnvs();
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("keeps a real image-only upload without spending one of the three text slots or crossing sources", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "omb-verbatim-"));
  vi.stubEnv("AGENT_DATA_DIR", fixture);
  vi.resetModules();
  try {
    const { captureVerbatimRequest } = await import("./verbatim-request.ts");
    const { saveImage } = await import("../attachments.ts");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const { path, mime } = saveImage(png, "image/png");
    const image: Message = { id: "img", role: "user", kind: "text", at: 2, attachments: [{ kind: "image", path, mime }] };
    const request = row("request", "按图调整看板");
    const capture = (...history: Message[]) => captureVerbatimRequest([...history, row("latest", "好的")], "source", "latest");
    expect(capture(request, image)).toEqual({
      sourceThreadId: "source", verbatimText: "原话 1：\n按图调整看板\n\n原话 2：\n好的",
      verbatimAttachments: [{ name: basename(path), path, mimeType: mime }],
    });
    expect(capture(row("first", "保留标题"), request, image).verbatimText).toBe("原话 1：\n保留标题\n\n原话 2：\n按图调整看板\n\n原话 3：\n好的");
    expect(capture({ ...image, attachments: [{ kind: "image", path: join(fixture, "attachments", "missing.png"), mime }] }))
      .toEqual({ sourceThreadId: "source", verbatimText: "好的" });
    for (const boundary of [{ relayed: true }, { via: "api" }, { sender: { name: "Other", id: "other" } }] as const) {
      expect(capture(request, { ...image, ...boundary })).toEqual({ sourceThreadId: "source", verbatimText: "好的" });
    }
    for (const text of ["帮我把两张表合在一起", "顺手帮我写个全新脚本", "帮我查天气", "一切正常", "切图给我"]) {
      expect(captureVerbatimRequest([request, image, row("new", text)], "source", "new"))
        .toEqual({ sourceThreadId: "source", verbatimText: text });
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("carries the request for explicit confirmations and model switches", async () => {
  const { captureVerbatimRequest } = await import("./verbatim-request.ts");
  const capture = (text: string) => captureVerbatimRequest([row("a", "旧需求"), row("b", text)], "source", "b").verbatimText;
  for (const text of ["，去吧，把上面的图例补齐，再检查一下格式", "去吧", "按这个来", "，好的",
    "可以，去吧", "好的，开始吧", "顺手把这个也改了", "切模型", "切 GPT", "切到新模型", "切换", "切成", "切为", "切回", "打断重派"]) {
    expect(capture(text)).toBe(`原话 1：\n旧需求\n\n原话 2：\n${text}`);
  }
});

it("recovers prior user request when user interrupts, switches models, or gives a follow-up longer than 12 chars", async () => {
  const { captureVerbatimRequest } = await import("./verbatim-request.ts");
  const originReq = "帮我只读检查示例图书目录新增分类字段后需要修改哪些页面";
  const switchReq = "打断，把目录助手切到模型乙重新检查";
  const snap = captureVerbatimRequest([row("m1", originReq), row("b1", "已派发", { role: "bot" }), row("m2", switchReq)], "t-main", "m2");
  expect(snap.verbatimText).toBe(`原话 1：\n${originReq}\n\n原话 2：\n${switchReq}`);
  const newTopic = captureVerbatimRequest([row("m1", originReq), row("m2", "换个话题，查下今天天气")], "t-main", "m2");
  expect(newTopic.verbatimText).toBe("换个话题，查下今天天气");
});

it("stops at outside events even when the boundary is not a user message", async () => {
  const { captureVerbatimRequest } = await import("./verbatim-request.ts");
  for (const marker of ["webhookPost", "automation", "routine.run", "relay", "fromApp"]) {
    const boundary = row("event", "", { role: "bot", ...(marker === "routine.run" ? { kind: "routine.run" } : { [marker]: {} }) });
    const snapshot = captureVerbatimRequest([row("old", "之前的日程"), boundary, row("now", "好的，开始吧")], "source", "now");
    expect(snapshot.verbatimText, marker).toBe("好的，开始吧");
  }
});
