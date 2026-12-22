import { useRef, useState } from "react";
import { CornerUpLeft, FileText, Link2, X } from "lucide-react";
import { useDrawerDismiss } from "@/hooks/use-drawer-dismiss";
import { safeHttpUrl } from "@/lib/app-links";
import { splitTranscriptCitations } from "@/lib/citations";
import { attachmentBasename, splitTranscriptAttachments } from "@/lib/composer-attachments";
import { t } from "@/lib/i18n";
import { botLineText } from "@/lib/transcript-derivations";
import type { Message } from "@/state/store";
import { stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard";
import { collectMessageFiles, fileIdentity, splitMessageAttachments } from "./AttachmentGallery";

type Entry = { kind: "file" | "link"; label: string; messageId: string };

function linkText(raw: string) {
  let parentheses = 0, brackets = 0;
  let end = 0;
  for (const char of raw) {
    if (char === "(") parentheses++;
    if (char === "[") brackets++;
    if ((char === ")" && --parentheses < 0) || (char === "]" && --brackets < 0)) break;
    end += char.length;
  }
  return raw.slice(0, end).replace(/[.,;:!?*]+$/u, "");
}

export function collectFilesAndLinks(messages: readonly Message[]): Entry[] {
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.kind !== "text") continue;
    const raw = botLineText(message);
    const user = message.role === "user" ? splitTranscriptAttachments(splitTranscriptCitations(raw).display) : null;
    const text = user?.display ?? stripLeakedSystemHarnessMessages(raw);
    const attached = splitMessageAttachments(message.attachments);
    const files = [...(user?.files ?? []), ...(user?.images ?? []), ...attached.files,
      ...attached.images.map(path => ({ path, name: attachmentBasename(path) }))];
    if (text.includes("[") || text.includes("<file:")) files.push(...collectMessageFiles(text));
    for (const file of files) {
      const key = fileIdentity(file.path);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ kind: "file", label: file.name, messageId: message.id });
    }
    for (const [rawUrl] of text.matchAll(/https?:\/\/[^\s<>"'`，。；！？、（）【】“”‘’]+/giu)) {
      const label = linkText(rawUrl);
      const key = safeHttpUrl(label);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      entries.push({ kind: "link", label, messageId: message.id });
    }
  }
  return entries;
}

export function FilesAndLinksDrawer({ messages, hasMore, onJump, onClose }: {
  messages: readonly Message[];
  hasMore?: boolean;
  onJump: (id: string) => void;
  onClose: () => void;
}) {
  const drawer = useRef<HTMLElement>(null);
  useDrawerDismiss(drawer, onClose);
  const [snapshot] = useState(() => ({ entries: collectFilesAndLinks(messages), hasMore }));
  return (
    <>
      <div aria-hidden="true" className="doro-drawer-scrim" onClick={onClose} />
      <aside ref={drawer} data-doro-side-drawer="files-and-links" aria-label={t("chat.filesAndLinks")}
        className="doro-side-drawer flex h-full w-[min(23rem,100vw)] shrink-0 flex-col border-s border-hairline bg-panel text-ink">
        <header className="flex items-center gap-2 border-b border-hairline px-4 py-3">
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold">{t("chat.filesAndLinks")}</h2>
          <button type="button" className="rounded-lg p-2 text-ink-secondary hover:bg-raised" aria-label={t("common.close")} onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        {snapshot.hasMore && <p className="px-4 pt-3 text-[12px] text-ink-secondary">{t("chat.filesAndLinks.loaded")}</p>}
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {!snapshot.entries.length && <p className="p-2 text-[13px] text-ink-secondary">{t("chat.filesAndLinks.empty")}</p>}
          {snapshot.entries.map(({ kind, label, messageId }, index) => (
            <button key={index} type="button" title={label} onClick={() => onJump(messageId)}
              className="flex w-full items-center gap-2 rounded-lg p-2 text-left text-[13px] hover:bg-raised">
              {kind === "file" ? <FileText size={16} className="shrink-0" /> : <Link2 size={16} className="shrink-0" />}
              <span dir="auto" className="min-w-0 flex-1 truncate">{label}</span>
              <CornerUpLeft size={14} className="shrink-0 text-ink-secondary" />
            </button>
          ))}
        </div>
      </aside>
    </>
  );
}
