import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("limits local workers and honors environment and CLI overrides", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { parseCLI, resolveConfig } from "vitest/node";
    const counts = [];
    for (const [env, args] of [[null, ""], ["1", ""], ["1", "--maxWorkers=2"]]) {
      if (env) process.env.OMB_VITEST_WORKERS = env;
      else delete process.env.OMB_VITEST_WORKERS;
      const { options } = parseCLI("vitest run " + args);
      counts.push((await resolveConfig(options)).vitestConfig.maxWorkers);
    }
    console.log(JSON.stringify(counts));
  `], { encoding: "utf8" });
  expect(JSON.parse(output.trim())).toEqual([2, 1, 2]);
});
