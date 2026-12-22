import { useLayoutEffect, useRef, useState } from "react";
import { Switch } from "./SettingsPrimitives";
import type { PlanExtra } from "../../shared/codex-quota";
import type { useCodexQuota } from "@/state/codex-quota";
import { t } from "@/lib/i18n";
import { QuotaOrb, BucketRow, formatQuotaCountdown, QuotaFooter } from "./QuotaPrimitives";

function DetailRows({ windows, now }: { windows: PlanExtra[]; now: number }) {
  return windows.map((item, index) => {
    const label = item.label === "5-hour" ? t("quota.fiveHourRemaining")
      : item.label === "Weekly" ? t("quota.weeklyRemaining") : item.label;
    return <BucketRow key={index} label={label} bucket={item} now={now} />;
  });
}

export function CodexQuotaWidget({ quota }: { quota: ReturnType<typeof useCodexQuota> }) {
  const { snapshot, now, loading, failed, refresh, cooldownRemainingMs } = quota;
  const usage = snapshot?.usage;
  const stale = snapshot?.stale || (failed && usage);
  return (
    <div data-codex-quota-popover className="flex max-h-[68dvh] flex-col gap-2.5">
      <div className="flex shrink-0 items-center gap-2">
        <QuotaOrb fiveHourPercent={usage?.fiveHour.remainingPercent} weeklyPercent={usage?.weekly.remainingPercent}
          loading={loading && !snapshot} size={28} />
        <span className="text-[14px] font-semibold text-ink">{t("codexQuota.title")}</span>
        {usage?.plan && <span className="truncate rounded-full bg-inset px-2 py-0.5 text-[11px] text-ink-secondary">{usage.plan}</span>}
        {stale && <span className="text-[11px] text-warning">{t("quota.staleBadge")}</span>}
      </div>
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]">
        {!usage && <p role="status" className="text-[12px] text-ink-secondary">
          {loading ? t("quota.capsuleLoading") : snapshot?.status === "unauthenticated" ? t("codexQuota.login") : t("codexQuota.unavailable")}
        </p>}
        {usage && (usage.fiveHour.available || usage.weekly.available) && (
          <div className="flex flex-col gap-2 rounded-xl border border-accent/35 bg-accent/[0.04] px-3 py-2.5">
            {usage.fiveHour.available && <BucketRow label={t("quota.fiveHourRemaining")} bucket={usage.fiveHour} now={now} />}
            {usage.weekly.available && <BucketRow label={t("quota.weeklyRemaining")} bucket={usage.weekly} now={now} />}
          </div>
        )}
        {snapshot?.creditsAvailable && <CreditPanel quota={quota} />}
        {usage && usage.models.length > 0 && (
          <section aria-label={t("planUsage.byModel")} className="flex flex-col gap-2">
            <h3 className="text-[12px] font-medium text-ink-secondary">{t("planUsage.byModel")}</h3>
            {usage.models.map(model => (
              <div key={model.name} className="flex flex-col gap-2 rounded-xl border border-hairline/40 bg-inset/45 px-3 py-2.5">
                <h4 className="text-[13px] font-medium text-ink">{model.name}</h4>
                <DetailRows windows={model.windows} now={now} />
              </div>
            ))}
          </section>
        )}
        {usage && usage.extra.length > 0 && (
          <section aria-label={t("codexQuota.extra")} className="flex flex-col gap-2 rounded-xl border border-hairline/40 bg-inset/45 px-3 py-2.5">
            <h3 className="text-[13px] font-medium text-ink">{t("codexQuota.extra")}</h3>
            <DetailRows windows={usage.extra} now={now} />
          </section>
        )}
      </div>
      <QuotaFooter codex fetchedAt={snapshot?.fetchedAt} now={now} refreshing={loading} cooldownRemainingMs={cooldownRemainingMs} onRefresh={refresh} />
    </div>
  );
}

function CreditPanel({ quota }: { quota: ReturnType<typeof useCodexQuota> }) {
  const { credits: { data, busy, failed, request }, now } = quota;
  const [confirm, setConfirm] = useState<string>();
  const next = data?.next && data.next.expiresAt > now ? data.next : null;
  const date = next ? new Date(next.expiresAt).toLocaleString(document.documentElement.lang || undefined, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }) : "";
  const key = next && JSON.stringify([data?.account, next.creditId, next.expiresAt]);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (key && key === confirm) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [key, confirm]);
  const error = data?.error === "login" ? t("codexQuota.login") : data?.error === "switched" ? t("codexQuota.switched")
    : data?.error || failed ? t("codexQuota.error") : null;
  return <div ref={panel} data-reset-credits className="flex flex-col gap-1.5 rounded-xl border border-hairline/50 bg-inset/45 px-3 py-2.5 text-[12px] text-ink-secondary">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <h3 className="text-[13px] font-semibold text-ink">{t("codexQuota.cards")}</h3>
      {data?.account && !error && <span>{t("codexQuota.counts", { held: data.held, available: data.applicable ?? "—" })}</span>}
    </div>
    {error ? <p role="status" className="text-warning">{error}</p> : !data ? <p>{t("codexQuota.loading")}</p> :
      next && <p className="text-balance">{t("codexQuota.expiry", { date, time: formatQuotaCountdown(new Date(next.expiresAt).toISOString(), now) ?? "—" })}</p>}
    {data?.account && <>
      <div className="flex items-center justify-between gap-2 text-ink">
        <span>{t("codexQuota.auto")}</span>
        <Switch aria-label={t("codexQuota.auto")} checked={data.autoRedeemBeforeExpiry} disabled={busy || (!!error && !data.autoRedeemBeforeExpiry)}
          onClick={() => { setConfirm(undefined); void request({ account: data.account, enabled: !data.autoRedeemBeforeExpiry }); }} />
      </div>
      {next && !error && (key === confirm && data.canRedeem ? <>
        <p className="text-ink">{t("codexQuota.confirm", { id: next.creditId.slice(-6), date })}</p>
        {data.applicable === 0 && <p className="text-warning">{t("codexQuota.try")}</p>}
        <div className="flex gap-2">
          <button type="button" className="min-h-8 flex-1 rounded-lg bg-control text-ink" disabled={busy} onClick={() => setConfirm(undefined)}>{t("common.cancel")}</button>
          <button type="button" data-confirm-credit className="min-h-8 flex-1 rounded-lg bg-accent text-accent-ink" disabled={busy}
            onClick={() => { setConfirm(undefined); void request({ account: data.account, ...next }); }}>{t("codexQuota.yes")}</button>
        </div>
      </> : <button type="button" data-use-credit className="min-h-8 rounded-lg bg-accent/10 font-medium text-accent-text disabled:opacity-50"
        disabled={busy || !data.canRedeem} onClick={() => setConfirm(key ?? undefined)}>{t("codexQuota.use")}</button>)}
      {data.last && <p role="status">{t(`codexQuota.${data.last}`)}</p>}
    </>}
  </div>;
}
