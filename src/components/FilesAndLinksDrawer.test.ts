import { expect, it } from "vitest";
import { composeMessage, fileAttachment } from "@/lib/composer-attachments";
import type { Message } from "@/state/store";
import { collectFilesAndLinks } from "./FilesAndLinksDrawer";

const row = (id: string, text: string): Message => ({ id, text, at: 1, role: "bot", kind: "text" });

it("uses attachment names and the gallery's file identities, keeping the first message per file", () => {
  const upload = fileAttachment("My notes.txt", "/store/123e4567-e89b-42d3-a456-426614174000.txt", 4);
  const result = collectFilesAndLinks([
    { ...row("u", composeMessage("Review", [upload])), role: "user" },
    { ...row("b", "[same](file://" + upload.path + ") [report](/tmp/report.pdf#page=4)"),
      attachments: [{ kind: "file", path: "/tmp/report.pdf", name: "Report.pdf", mime: "application/pdf" }] },
    row("c", "[same](/tmp/report.pdf) [more](./more%20notes.txt) `[no](./hidden.pdf)`"),
  ]);
  expect(result).toEqual([
    { kind: "file", label: "My notes.txt", messageId: "u" },
    { kind: "file", label: "Report.pdf", messageId: "b" },
    { kind: "file", label: "more notes.txt", messageId: "c" },
  ]);
});

it("keeps balanced parentheses, queries and anchors while trimming punctuation and merging duplicate web addresses", () => {
  const result = collectFilesAndLinks([
    row("a", "见 [资料](https://Example.org/wiki/A_(B))，另见 http://example.org/?q=1#part。"),
    row("b", "https://example.org/wiki/A_(B). <https://example.org/> https://example.org! ftp://example.org https://"),
    row("c", "http://example.org/?q=1#next； [no](mailto:nobody@example.org)"),
  ]);
  expect(result).toEqual([
    { kind: "link", label: "https://Example.org/wiki/A_(B)", messageId: "a" },
    { kind: "link", label: "http://example.org/?q=1#part", messageId: "a" },
    { kind: "link", label: "https://example.org/", messageId: "b" },
    { kind: "link", label: "http://example.org/?q=1#next", messageId: "c" },
  ]);
});
