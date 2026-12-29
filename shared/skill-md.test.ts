import { expect, it } from "vitest";
import { parseSkillMd, yamlFrontmatterValue } from "./skill-md.ts";

it("round-trips CR, CRLF and literal backslashes in a single YAML line", () => {
  const description = "First\rSecond\r\nThird\\r";
  const encoded = yamlFrontmatterValue(description);
  expect(encoded).not.toMatch(/[\r\n]/);
  expect(parseSkillMd(`---\nname: round-trip\ndescription: ${encoded}\n---\n`)).toMatchObject({ description });
});
