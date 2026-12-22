import { expect, it } from "vitest";
import { beijingDateKey, beijingParts } from "./impression-date.ts";

it("counts active days at local midnight across a leap day", () => {
  const midnight = Date.parse("2024-02-29T16:00:00Z");
  expect(beijingDateKey(midnight - 1)).toBe("2024-02-29");
  expect(beijingParts(midnight)).toMatchObject({ dateKey: "2024-03-01", minutesOfDay: 0 });
});
