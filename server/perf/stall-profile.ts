export function profilePolicy() {
  let lastBeat: number | undefined;
  return (beat: number, load: number, cpus: number, allow: () => boolean) => {
    if (beat === lastBeat) return "repeat";
    lastBeat = beat;
    if (load >= cpus * 1.5) return "overload";
    return allow() ? undefined : "hourly-cap";
  };
}
