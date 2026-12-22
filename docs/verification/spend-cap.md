# Usage accounting

```sh
pnpm exec vitest run server/spend-cap-api.test.ts
```

The isolated fixture checks reported, estimated and missing usage for memory helpers.
With configured prices and a limit below the cost of three fake turns, all three
turns complete and appear in usage. The server reports no budget or billing and
the CSV omits the billable column.

## Unit regressions

```sh
pnpm exec vitest run server/spend.test.ts server/model-prices.test.ts server/prices.ts server/config.test.ts src/components/UsageBudget.test.ts server/usage-ledger.test.ts src/lib/notify.test.ts
```

These cover price precedence and cached-input pricing, month-to-date sums
with the short cache and the just-booked note, inert behaviour without an
entitlement or a cap, the warning threshold, the 409 shape, the saver
persisting `anthropic`, `budgets` and `billing`, the cards rendering only
with their entitlements, the billable column in summaries and CSV, estimated
costs counting against the cap, the list-price table (every entry sourced and
dated, unknown models unpriced, the operator's per-model price winning), and
the once-a-month notices surviving a restart.
