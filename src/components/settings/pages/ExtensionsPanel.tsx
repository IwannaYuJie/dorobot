import { useEffect, useState } from "react";
import { activeLocale } from "@/lib/i18n";
import { api } from "@/state/api";
import { loadQuickPhrases } from "@/state/quick-phrases";
import type { ExtensionVersion } from "../../../../shared/plugin-api/manifest";
import { SettingsGroup, SettingsRows } from "../../SettingsPrimitives";

interface LocalVersion extends ExtensionVersion {
  selected: boolean;
  archived: boolean;
  draining: boolean;
  uninstalling: boolean;
  refs: number;
  waiting: string[];
  scheduled: string[];
}

type Action = "activate" | "disable" | "rollback" | "uninstall" | "restore";
type Catalog = { extensions: LocalVersion[] };

export function ExtensionsPanel() {
  const [rows, setRows] = useState<LocalVersion[]>();
  const [error, setError] = useState("");
  const zh = activeLocale().startsWith("zh");
  const labels = zh
    ? { activate: "启用", disable: "停用", rollback: "回退到此版本", uninstall: "卸载", restore: "恢复" }
    : { activate: "Enable", disable: "Disable", rollback: "Roll back to this version", uninstall: "Uninstall", restore: "Restore" };

  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<Catalog>("/api/extensions", { signal: controller.signal }).then(({ extensions }) => {
      if (Array.isArray(extensions)) setRows(extensions);
    }).catch(() => {});
    return () => controller.abort();
  }, [refresh]);

  async function change({ id, kind, version }: LocalVersion, action: Action) {
    setError("");
    try {
      const result = await api<Catalog>(`/api/extensions/${encodeURIComponent(id)}/${action}`, {
        method: "POST", body: JSON.stringify({ kind, version }),
      });
      setRows(result.extensions);
      if (kind === "executor" && id === "quick-phrases") void loadQuickPhrases(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (!rows) return null;
  return (
    <SettingsGroup label={zh ? "本地扩展" : "Local extensions"} block="extensions">
      <SettingsRows>
        <div className="flex justify-end px-4 py-2">
          <button type="button" className="ui-button" onClick={() => setRefresh(value => value + 1)}>{zh ? "刷新" : "Refresh"}</button>
        </div>
        {rows.length === 0 && <p className="px-4 py-3 text-sm text-ink-secondary">{zh ? "暂无本地扩展" : "No local extensions"}</p>}
        {rows.map(row => {
          const { id, kind, version, archived, selected, draining, uninstalling, refs, waiting, scheduled } = row;
          const state = archived ? (zh ? "已卸载" : "Uninstalled")
            : draining ? (zh ? "等待执行结束" : "Finishing current work")
            : selected ? (zh ? "已启用" : "Enabled") : (zh ? "未启用" : "Inactive");
          const current = rows.find(item => item.kind === kind && item.id === id && item.selected);
          const actions: Action[] = archived ? ["restore"] : uninstalling ? []
            : selected ? ["disable", "uninstall"]
            : current && version.localeCompare(current.version, "en", { numeric: true }) < 0
              ? ["rollback", "uninstall"] : ["activate", "uninstall"];
          return (
            <div key={`${kind}/${id}/${version}`} data-extension={id} data-version={version}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <div className="font-medium text-ink">{id} · {version}</div>
                <div className="text-ink-secondary">{state} · {zh ? "执行中" : "Running"} {refs}</div>
                {waiting.length > 0 && <div>{zh ? "等待中" : "Waiting"} · {waiting.join(", ")}</div>}
                {scheduled.length > 0 && <div>{zh ? "已排定" : "Scheduled"} · {scheduled.join(", ")}</div>}
              </div>
              <div className="flex flex-wrap gap-2">
                {actions.map(action => (
                  <button type="button" className="ui-button" key={action} data-extension-action={action}
                    onClick={() => void change(row, action)}>{labels[action]}</button>
                ))}
              </div>
            </div>
          );
        })}
        {error && <p className="px-4 py-2 text-sm text-danger" role="alert">{error}</p>}
      </SettingsRows>
    </SettingsGroup>
  );
}
