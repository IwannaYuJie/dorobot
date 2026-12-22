export const BOOKMARK_TARGET_KINDS = ["message", "quote", "link", "media"] as const;
export type BookmarkTargetKind = (typeof BOOKMARK_TARGET_KINDS)[number];

export const BOOKMARK_COLORS = ["amber", "emerald", "sky", "rose"] as const;
export type BookmarkColor = (typeof BOOKMARK_COLORS)[number];

export interface BookmarkRecord {
  id: string;
  threadId: string;
  botId: string;
  isGroup: boolean;
  messageId: string | null;
  detached: boolean;
  targetKind: BookmarkTargetKind;
  color: BookmarkColor;
  quoteExact: string | null;
  quotePrefix: string | null;
  quoteSuffix: string | null;
  offsetStart: number | null;
  offsetEnd: number | null;
  linkUrl: string | null;
  linkTitle: string | null;
  mediaRef: string | null;
  mediaThumb: string | null;
  note: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export interface BookmarkMediaRef {
  kind: "image" | "file" | "video" | "audio";
  path: string;
  name: string;
  mimeType?: string;
  previewUrl?: string;
  messageId?: string;
  threadId?: string;
}

export interface BookmarkTagCount {
  tag: string;
  count: number;
}

export interface BookmarkBotCount {
  botId: string;
  isGroup: boolean;
  count: number;
}

export interface BookmarkListResponse {
  items: BookmarkRecord[];
  total: number;
  tags: BookmarkTagCount[];
  sources: BookmarkBotCount[];
  countsByKind: Record<BookmarkTargetKind, number>;
}
