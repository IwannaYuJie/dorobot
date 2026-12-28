// Schema 1 launchers compare only the integer build. New clients compare versions directly.
export function releaseBuild(version) {
  const legacy = /-doro\.(\d+)(?:$|[+-])/.exec(version.trim());
  if (legacy) return Number(legacy[1]);
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return 0;
  const [, major, minor, patch] = match.map(Number);
  return major * 100_000_000 + minor * 10_000 + patch;
}
