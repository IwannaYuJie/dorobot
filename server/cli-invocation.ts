export function cliPrefix(env: NodeJS.ProcessEnv = process.env, script = process.argv[1] ?? ""): string {
  const fixed = env.OMB_CLI_PREFIX?.trim();
  if (fixed && fixed !== "npx openmausbot") return fixed;
  if (env.npm_lifecycle_event === "omb") return "pnpm omb";
  if (env.npm_lifecycle_event === "dorobot") return "pnpm dorobot";
  if (script.endsWith("/cli.js") && !script.includes("node_modules")) return "node cli.js";
  return "dorobot";
}

/** `dorobot <rest>` the way this CLI was started. */
export function cliCommand(rest: string, env?: NodeJS.ProcessEnv, script?: string): string {
  return `${cliPrefix(env, script)} ${rest}`;
}
