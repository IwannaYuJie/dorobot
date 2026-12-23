export function createBotBroadcasts(sendBot: (id: string) => void) {
  const pending = new Set<string | (() => void)>();
  let scheduled: NodeJS.Immediate | undefined;
  let closed = false;

  function flush() {
    if (!scheduled) return;
    clearImmediate(scheduled);
    scheduled = undefined;
    const batch = [...pending];
    pending.clear();
    for (const event of batch) {
      if (typeof event === "string") sendBot(event);
      else event();
    }
  }

  return {
    changed(id: string) {
      if (closed) return sendBot(id);
      pending.add(id);
      scheduled ??= setImmediate(flush);
    },
    ordered(send: () => void) {
      if (scheduled) pending.add(send);
      else send();
    },
    flush,
    close() {
      closed = true;
      flush();
    },
  };
}
