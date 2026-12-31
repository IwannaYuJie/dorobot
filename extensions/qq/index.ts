export interface ProactiveQqAlertInput {
  token: string;
  prefix: string;
  eventId: string;
  title: string;
  body: string;
  level?: "info" | "warn" | "error";
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ProactiveQqAlertResult {
  ok: boolean;
  httpStatus?: number;
  error?: string;
}

export async function sendProactiveQqAlert(input: ProactiveQqAlertInput): Promise<ProactiveQqAlertResult> {
  const token = String(input.token ?? "").trim();
  const prefix = String(input.prefix ?? "").trim();
  if (!token || !prefix || !input.url) {
    return { ok: false, error: "qq_notify_unconfigured" };
  }
  const eventId = `${prefix}:${input.eventId.replace(/[^A-Za-z0-9:._-]/g, "").slice(0, 48)}`;
  const title = String(input.title ?? "").trim().slice(0, 80) || "DoroBot";
  const body = String(input.body ?? "").trim().slice(0, 220);
  if (!body) {
    return { ok: false, error: "qq_notify_empty_body" };
  }
  const fetchFn = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, input.timeoutMs ?? 10_000));
  timer.unref?.();
  try {
    const res = await fetchFn(input.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        event_id: eventId,
        title,
        body,
        level: input.level ?? "info",
      }),
      signal: controller.signal,
    });
    return { ok: res.ok, httpStatus: res.status, ...(res.ok ? {} : { error: `http_${res.status}` }) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export function check() { return true; }

export async function invoke(method: string, input: ProactiveQqAlertInput) {
  if (method !== "send") throw new Error("Unknown notification operation");
  const result = await sendProactiveQqAlert(input);
  if (result.httpStatus === 202) return { outcome: "accepted" };
  if (result.ok) return { outcome: "success" };
  const unsent = result.error === "qq_notify_unconfigured" || result.error === "qq_notify_empty_body";
  return { outcome: unsent ? "unsent" : "unknown", result: result.error };
}
