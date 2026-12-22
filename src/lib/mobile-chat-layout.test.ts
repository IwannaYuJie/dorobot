import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const doroCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../doro.css"), "utf8");

function extractMobileTranscriptBlock(source: string): string {
  const marker = '@media (max-width: 767.98px) {';
  let idx = source.indexOf(marker);
  while (idx !== -1) {
    let depth = 0;
    let end = source.indexOf("{", idx);
    for (let i = end; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    const block = source.slice(idx, end);
    if (block.includes('[data-look="bot-bubble"]')) return block;
    idx = source.indexOf(marker, end);
  }
  return "";
}

describe("mobile chat message layout (doro.css)", () => {
  const block = extractMobileTranscriptBlock(doroCss);

  it("scopes mobile message stacking strictly to phone widths (< 768px)", () => {
    expect(block).toContain("@media (max-width: 767.98px)");
    expect(block).not.toMatch(/\[data-skin="/);
  });

  it("stacks bot, user, and tabled reply rows vertically so side chrome cannot squeeze bubbles", () => {
    expect(block).toContain('[data-look="message-bot"] > div:has(> [data-look="bot-bubble"])');
    expect(block).toContain('[data-look="message-user"] > div:has(> [data-look="user-bubble"])');
    expect(block).toContain("[data-reply-blocks]");
    expect(block).toContain("flex-direction: column;");
  });

  it("hides hover-only side timestamps on phones", () => {
    expect(block).toMatch(/\[data-look="message-bot"\] > div:has\(> \[data-look="bot-bubble"\]\) > span\.tabular-nums[\s\S]*?display:\s*none;/);
    expect(block).toMatch(/\[data-look="message-user"\] > div:has\(> \[data-look="user-bubble"\]\) > span\.tabular-nums[\s\S]*?display:\s*none;/);
  });

  it("removes hidden message actions from horizontal/vertical flow while keeping DOM listeners mounted", () => {
    expect(block).toMatch(/\[data-testid="message-actions"\]:not\(\[data-shown="true"\]\)\s*\{[^}]*position:\s*absolute;[^}]*height:\s*0;[^}]*overflow:\s*hidden;/);
  });

  it("reveals tapped/focused message actions neatly below the bubble aligned to its side", () => {
    expect(block).toMatch(/\[data-testid="message-actions"\]\[data-shown="true"\]\s*\{[^}]*order:\s*2;/);
    expect(block).toMatch(/\[data-look="message-bot"\] \[data-testid="message-actions"\]\[data-shown="true"\]\s*\{[^}]*align-self:\s*flex-start;/);
    expect(block).toMatch(/\[data-look="message-user"\] \[data-testid="message-actions"\]\[data-shown="true"\]\s*\{[^}]*align-self:\s*flex-end;/);
  });

  it("gives AI replies full safe column width without horizontal overflow", () => {
    expect(block).toMatch(/\[data-look="message-bot"\] \[data-look="bot-bubble"\],\s*\[data-look="message-bot"\] \[data-look="bot-bubble"\] \[data-reply-bubble\]\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
  });

  it("caps user bubbles at 85% right-aligned without constraining inline editors", () => {
    expect(block).toMatch(/\[data-look="message-user"\] \[data-look="user-bubble"\]\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*85%;/);
  });

  it("keeps Paper / Paper night 2em book paragraph indent scoped to those skins", () => {
    expect(doroCss).toMatch(/\[data-look="bot-bubble"\] \.chat-md > p\s*\{\s*text-indent:\s*2em;\s*\}/);
  });
});
