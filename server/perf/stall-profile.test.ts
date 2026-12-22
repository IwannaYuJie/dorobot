import { expect, it, vi } from "vitest";
import { profilePolicy } from "./stall-profile.ts";

it("never starts the inspector under load or re-enters it for the same heartbeat", () => {
  const policy = profilePolicy();
  const allow = vi.fn(() => true);
  expect(policy(123, 147, 10, allow)).toBe("overload");
  expect(policy(123, 1, 10, allow)).toBe("repeat");
  expect(policy(124, 15, 10, allow)).toBe("overload");
  expect(allow).not.toHaveBeenCalled();
  expect(policy(125, 14.99, 10, allow)).toBeUndefined();
  expect(policy(125, 0, 10, allow)).toBe("repeat");
  expect(allow).toHaveBeenCalledTimes(1);
  expect(policy(126, 2, 10, () => false)).toBe("hourly-cap");
});
