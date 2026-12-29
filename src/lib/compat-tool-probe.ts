// Formatting and validation for manual tool-calling probes on saved OpenAI-compatible instances.
import type { CompatToolProbe } from "../../shared/compat-tool-probe";
import { t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import type { InstanceInfo } from "@/state/store";

export interface CompatToolProbeSummary {
  status: CompatToolProbe["status"];
  tone: "success" | "warning" | "danger";
  title: string;
  detail: string;
  reason?: string;
}

const FAILED_REASONS = new Set(["configuration", "timeout", "request", "incomplete", "invalid-call"]);

/** Deduplicated saved model IDs for an OpenAI-compatible instance, default first when present. */
export function compatProbeModels(
  server: Pick<InstanceInfo, "models"> & { managedModels?: readonly string[] },
): string[] {
  const ordered: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !ordered.includes(trimmed)) ordered.push(trimmed);
  };
  add(server.models?.default);
  for (const id of server.managedModels ?? []) add(id);
  for (const option of server.models?.options ?? []) add(option.id);
  return ordered;
}

export function isCompatToolProbeResponse(value: unknown): value is CompatToolProbe {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  if (raw.status === "tool" || raw.status === "text") return true;
  return raw.status === "failed" && typeof raw.reason === "string" && raw.reason.length > 0;
}

export function describeCompatToolProbe(result: CompatToolProbe): CompatToolProbeSummary {
  if (result.status === "tool") {
    return {
      status: "tool",
      tone: "success",
      title: t("apiInstances.toolTest.result.tool"),
      detail: t("apiInstances.toolTest.result.toolDetail"),
    };
  }
  if (result.status === "text") {
    return {
      status: "text",
      tone: "warning",
      title: t("apiInstances.toolTest.result.text"),
      detail: t("apiInstances.toolTest.result.textDetail"),
    };
  }
  const reason = result.reason;
  const detail = !FAILED_REASONS.has(reason)
    ? t("apiInstances.toolTest.reason.unknown")
    : reason === "configuration"
      ? t("apiInstances.toolTest.reason.configuration")
      : reason === "timeout"
        ? t("apiInstances.toolTest.reason.timeout")
        : reason === "request"
          ? t("apiInstances.toolTest.reason.request")
          : reason === "incomplete"
            ? t("apiInstances.toolTest.reason.incomplete")
            : t("apiInstances.toolTest.reason.invalidCall");
  return {
    status: "failed",
    tone: "danger",
    title: t("apiInstances.toolTest.result.failed"),
    detail,
    reason,
  };
}

export function compatToolProbeErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return error.message || t("apiInstances.toolTest.readOnly");
    if (error.status === 404) return t("apiInstances.toolTest.notFound");
    if (error.message) return error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return t("apiInstances.toolTest.requestFailed");
}
