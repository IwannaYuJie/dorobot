import { expect, it, vi } from "vitest";
import { sharedRead } from "./shared-read.ts";
import { desktopHistory, type ChatContentPart } from "./chat-images.ts";
import { requestSize } from "./chat-size-limit.ts";
import { responsesRequest } from "./openai-responses.ts";

it("folds only desktop images before both serializers and size accounting", () => {
  const append = desktopHistory();
  const image = (url: string) => ({ type: "image_url" as const, image_url: { url } });
  const content: ChatContentPart[] = [image("upload")];
  for (let i = 0; i < 10; i++) {
    append(content, [image("desktop-" + i)], true);
    if (i === 4) append(content, [image("generated"), image("other")]);
  }
  const messages = [{ role: "user" as const, content }];
  expect(requestSize(messages).images).toBe(5);
  const responses = responsesRequest({ messages, model: "test", replay: () => undefined, summaries: false, tools: [] });
  for (const body of [messages, responses]) {
    const json = JSON.stringify(body);
    expect(json.match(/较早桌面截图已折叠/g)).toHaveLength(8);
    expect(json.match(/desktop-\d/g)).toEqual(["desktop-8","desktop-9"]);
    for (const source of ["upload","generated","other"]) expect(json).toContain(source);
  }
});

it.each(["ECONNRESET", "UND_ERR_SOCKET", "fetch failed"])("retries read on %s twice", async code => {
  const send = vi.fn().mockRejectedValueOnce(Object.assign(new TypeError(code), { code }))
    .mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue("ok");
  expect(await sharedRead({ action: "computer_call", tool_name: "get_desktop_state" }, send)).toBe("ok");
  expect(send).toHaveBeenCalledTimes(3);
});
it.each(["click", "run_steps", "launch_app", "type_text"])("never replays %s", async tool_name => {
  const send = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
  await expect(sharedRead({ action: "computer_call", tool_name }, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
