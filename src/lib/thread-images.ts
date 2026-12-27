import { fromMarkdown } from "mdast-util-from-markdown";
import { windowsPathDestinations } from "../../shared/markdown-windows-paths";
import { splitTranscriptCitations } from "@/lib/citations";
import {
  attachmentBasename,
  splitTranscriptAttachments,
  type TranscriptImageAttachment,
} from "@/lib/composer-attachments";
import { markdownImageName } from "@/lib/markdown-image";
import {
  canonicalDownloadFilename,
  messageImagePreviewUrl,
  previewImage,
  type PreviewImage,
} from "@/lib/attachment-preview";
import type { Message } from "@/state/store";

const WINDOWS_PATH = /^[a-zA-Z]:[\\/]/;

function localMarkdownImagePath(href?: string): string | null {
  if (!href) return null;
  if (/^file:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (url.username || url.password || url.port || url.search || url.hash) return null;
      const path = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname !== "localhost") return `//${url.hostname}${path}`;
      return /^\/[a-z]:[\\/]/i.test(path) ? path.slice(1) : (path.startsWith("/") || WINDOWS_PATH.test(path) ? path : null);
    } catch {
      return null;
    }
  }
  if (href.startsWith("\\\\")) return href;
  if (href.startsWith("//")) return null;
  if (href.startsWith("/") || WINDOWS_PATH.test(href)) return href;
  if (href.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(href)) return null;
  return href;
}

type MdNode = {
  type: string;
  url?: string;
  alt?: string;
  position?: { start?: { offset?: number } };
  children?: MdNode[];
};

function collectMarkdownImages(
  text: string,
  threadId: string,
  messageId: string,
): PreviewImage[] {
  if (!text.includes("![")) return [];
  const tree = fromMarkdown(text, { mdastExtensions: [windowsPathDestinations] }) as MdNode;
  const collected: PreviewImage[] = [];
  const stack: MdNode[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "image" && typeof node.url === "string") {
      const filePath = localMarkdownImagePath(node.url);
      const offset = node.position?.start?.offset;
      if (filePath && typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) {
        const src = messageImagePreviewUrl({ threadId, messageId }, offset);
        const name = markdownImageName(node.url, node.alt);
        collected.push({
          src,
          name,
          downloadUrl: src,
          downloadName: canonicalDownloadFilename({ fallback: name, source: filePath }),
        });
      }
    }
    if (node.children?.length) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push(node.children[i]!);
      }
    }
  }
  return collected;
}

type ImageMessage = Pick<Message, "id" | "role" | "text" | "attachments">;

type TextImage = TranscriptImageAttachment | PreviewImage;

const textImages = new WeakMap<object, {
  role: string;
  text: string;
  id: string;
  threadId: string;
  images: readonly TextImage[];
}>();

function imagesInText(message: ImageMessage, text: string, threadId: string): readonly TextImage[] {
  const { role, id } = message;
  const cached = textImages.get(message);
  if (cached?.role === role && cached.text === text &&
    (role === "user" || (cached.id === id && cached.threadId === threadId))) {
    return cached.images;
  }

  let images: readonly TextImage[] = [];
  if (role === "user") {
    images = splitTranscriptAttachments(splitTranscriptCitations(text).display).images;
  } else if (threadId && id && !id.startsWith("optimistic-")) {
    images = collectMarkdownImages(text, threadId, id);
  }
  textImages.set(message, { role, text, id, threadId, images });
  return images;
}

export function collectThreadPreviewImages(
  messages: readonly ImageMessage[],
  context: { threadId: string; botId?: string; isGroup?: boolean },
): PreviewImage[] {
  const result: PreviewImage[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: PreviewImage | null) => {
    if (!item || !item.src || seen.has(item.src)) return;
    seen.add(item.src);
    result.push(item);
  };

  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      if (attachment.kind === "image" || attachment.kind === undefined) {
        pushUnique(
          previewImage(
            attachment.path,
            attachment.name || attachmentBasename(attachment.path),
          ),
        );
      }
    }

    const text = message.text ?? "";
    if (!text) continue;

    for (const image of imagesInText(message, text, context.threadId)) {
      pushUnique("path" in image
        ? previewImage(image.path, image.name || attachmentBasename(image.path))
        : { ...image });
    }
  }

  return result;
}
