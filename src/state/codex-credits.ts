import { useCallback, useEffect, useRef, useState } from "react";
import type { ResetCredit, ResetCredits } from "../../shared/codex-quota";
import { api } from "./api";

export function useCodexCredits(id: string | undefined, login: string, open: boolean, updateQuota: () => void) {
  const identity = JSON.stringify([id, login]);
  const [record, setRecord] = useState<{ identity: string; data?: ResetCredits; failed?: boolean; busy?: boolean }>();
  const current = record?.identity === identity ? record : undefined;
  const sequence = useRef(0);
  const writing = useRef(false);
  const quota = useRef(updateQuota);
  const previous = useRef<string>("");
  useEffect(() => { quota.current = updateQuota; });
  const request = useCallback(async (action?: "refresh" | { account: string; enabled: boolean } | ({ account: string } & ResetCredit)) => {
    if (!id || writing.current) return;
    const seq = ++sequence.current;
    const post = action && action !== "refresh" ? action : null;
    if (post) {
      writing.current = true;
      setRecord(prev => prev && { ...prev, busy: true });
    }
    try {
      const url = "/api/codex/reset-credits";
      const data = post
        ? await api<ResetCredits>(url + ("enabled" in post ? "/auto" : "/use"), { method: "POST", body: JSON.stringify({ instanceId: id, ...post }) })
        : await api<ResetCredits>(url + "?instanceId=" + encodeURIComponent(id) + (action ? "&refresh=1" : ""), { background: true });
      if (sequence.current !== seq) return;
      setRecord({ identity, data });
      const result = JSON.stringify([data.account, data.last, data.next?.creditId, data.error]);
      if (result !== previous.current && (data.last === "changed" || data.last === "reset" || data.last === "syncing" || data.error === "switched")) quota.current();
      previous.current = result;
    } catch {
      if (sequence.current === seq) setRecord({ identity, failed: true });
    } finally {
      if (sequence.current === seq) writing.current = false;
    }
  }, [id, identity]);
  useEffect(() => {
    setRecord(undefined);
    writing.current = false;
    return () => { sequence.current++; };
  }, [identity]);
  useEffect(() => {
    if (!id || !open) return;
    void request();
    const timer = window.setInterval(() => { void request(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [id, open, request]);
  return { ...current, request };
}
