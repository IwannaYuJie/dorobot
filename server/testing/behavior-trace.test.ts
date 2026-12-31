import { beforeAll, expect, it } from "vitest";

import { collectBehaviorTrace } from "./behavior-trace.ts";
import baseline from "./fixtures/doro-behavior.json" with { type: "json" };

let first: Awaited<ReturnType<typeof collectBehaviorTrace>>;
let second: typeof first;

beforeAll(async () => {
  first = await collectBehaviorTrace();
  second = await collectBehaviorTrace();
  expect(Object.keys(baseline)).toHaveLength(7);
  expect(Object.keys(first)).toStrictEqual(Object.keys(baseline));
  expect(Object.keys(second)).toStrictEqual(Object.keys(baseline));
}, 240_000);

it.each(Object.entries(baseline))("replays %s against BASE in two fresh homes", (name, expected) => {
  expect(first[name], "first capture").toStrictEqual(expected);
  expect(second[name], "second capture").toStrictEqual(expected);
});
