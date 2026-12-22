import { setTimeout as delay } from "node:timers/promises";

export async function sharedRead<T>(args: Record<string, unknown>, send: () => Promise<T>): Promise<T> {
  const read = typeof args.action === "string" && ["list", "read_file", "list_files", "computer_tools"].includes(args.action)
    || (args.action === "computer_call" && typeof args.tool_name === "string" && ["get_desktop_state", "get_window_state", "list_windows", "list_apps",
      "get_screen_size", "get_cursor_position", "get_session_state"].includes(args.tool_name));
  for (const backoff of [150, 400]) {
    try { return await send(); }
    catch (error) {
      const cause = error instanceof Error ? error.cause : null;
      const code = (cause as NodeJS.ErrnoException)?.code ?? (error as NodeJS.ErrnoException)?.code;
      const unsent = code === "ECONNREFUSED" || code === "UND_ERR_CONNECT_TIMEOUT";
      if (!unsent && !(read && (code === "ECONNRESET" || code === "UND_ERR_SOCKET" ||
          (error instanceof TypeError && error.message === "fetch failed")))) throw error;
      await delay(backoff);
    }
  }
  return send();
}
