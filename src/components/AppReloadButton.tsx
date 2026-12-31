import { RotateCw } from "lucide-react";
import { useState } from "react";
import { reloadApp } from "@/lib/app-reload";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStoreRef } from "@/state/store-ref";

export function AppReloadButton({ className }: { className: string }) {
  const store = useStoreRef();
  const [busy, setBusy] = useState(false);
  const label = t("app.reload");
  return (
    <button
      type="button"
      data-app-reload
      className={cn(className, "disabled:opacity-50")}
      title={label}
      aria-label={label}
      aria-busy={busy}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void reloadApp(store.state);
      }}
    >
      <RotateCw size={16} aria-hidden="true" className={busy ? "animate-spin motion-reduce:animate-none" : undefined} />
    </button>
  );
}
