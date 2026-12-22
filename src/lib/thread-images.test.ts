import { describe, expect, it } from "vitest";
import { collectThreadPreviewImages } from "./thread-images";

describe("collectThreadPreviewImages", () => {
  it("extracts and deduplicates user transcript images, bot attachment images, and local markdown images", () => {
    const messages = [
      {
        id: "m1",
        role: "user" as const,
        text: 'See attached:\n<image path="/tmp/u1.png" name="u1.png" />',
        attachments: [{ kind: "image" as const, path: "/tmp/u1.png", mime: "image/png", name: "u1.png" }],
      },
      {
        id: "m2",
        role: "bot" as const,
        text: "Generated diagram:\n\n![Chart](chart.png)\n\nExternal ignored:\n\n![Remote](https://example.com/a.png)",
        attachments: [
          { kind: "image" as const, path: "/tmp/gen-1.webp", mime: "image/webp", name: "gen-1.webp" },
          { kind: "file" as const, path: "/tmp/report.pdf", mime: "application/pdf", name: "report.pdf" },
        ],
      },
    ];

    const images = collectThreadPreviewImages(messages, {
      threadId: "thread-1",
      botId: "bot-1",
      isGroup: false,
    });

    expect(images.map((img) => ({ src: img.src, name: img.name }))).toEqual([
      { src: "/api/attachments/u1.png", name: "u1.png" },
      { src: "/api/attachments/gen-1.webp", name: "gen-1.webp" },
      { src: "/api/threads/thread-1/messages/m2/file?preview=1&ref=20", name: "Chart" },
    ]);
  });
});
