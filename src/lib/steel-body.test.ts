import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BotAvatar } from "../components/Avatar";

it("shows the Doro icon on the built-in avatar without overriding a custom portrait", () => {
  const render = (avatarUrl?: string) => renderToStaticMarkup(createElement(BotAvatar, {
    bot: { name: "DoroBot", color: "chrome", avatarCrop: avatarUrl ? "circle" : "mascot", avatarUrl }, state: "idle", size: 44,
  }));
  expect(render()).toContain('src="/app-icon.svg"');
  expect(render("/api/attachments/portrait.png")).toContain('src="/api/attachments/portrait.png"');
});
