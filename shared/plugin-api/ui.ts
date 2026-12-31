/** Host UI extension interface revision, independent of application and Web release versions. */
export const UI_HOST_API = 1;

/** Built-in catalog location served from the active Web root with no-cache revalidation. */
export const UI_CATALOG_PATH = "/extensions/catalog.json";

/** Immutable versioned asset prefix shared across Web releases under the H1 static root. */
export const UI_EXTENSIONS_ASSET_PREFIX = "/assets/extensions";

/** The six UI extension slots supported by the Web shell. */
export const UI_SLOT_KINDS = [
  "page",
  "chat-head",
  "message",
  "composer",
  "sidebar",
  "settings",
] as const;

export type UiSlotKind = (typeof UI_SLOT_KINDS)[number];
export type UiExtensionKind = "ui";
export type UiDisplayMode = "simple" | "advanced";
export type UiSurfaceKind = "web" | "desktop" | "paired";
export type UiRoleKind = "admin" | "member";

export interface UiExtensionHostApiRange {
  /** Both endpoints are inclusive. */
  min: number;
  max: number;
}

/** Optional display conditions controlling when an extension applies. */
export interface UiExtensionWhen {
  modes?: readonly UiDisplayMode[];
  surfaces?: readonly UiSurfaceKind[];
  roles?: readonly UiRoleKind[];
}

/**
 * Public UI extension manifest entry.
 * Intentionally restricted to id, version, hostApi, kind, slot, entry, styles and when.
 */
export interface UiExtensionManifest {
  id: string;
  version: string;
  hostApi: UiExtensionHostApiRange;
  kind: UiExtensionKind;
  slot: UiSlotKind;
  entry: string;
  styles?: readonly string[];
  when?: UiExtensionWhen;
}

/** Runtime catalog document served at `/extensions/catalog.json`. */
export interface UiExtensionCatalog {
  hostApi: number;
  extensions: readonly UiExtensionManifest[];
}

/** Runtime context used by the shell to evaluate `when` conditions. */
export interface UiExtensionContext {
  mode: UiDisplayMode;
  surface: UiSurfaceKind;
  role?: UiRoleKind;
}

/** Cleanup callback returned by a UI extension's `mount(element, api)` function. */
export type UiDispose = () => void;

/** Module contract exported by every UI extension browser entry. */
export interface UiExtensionModule<Api = unknown> {
  mount(element: HTMLElement, api: Api): UiDispose | void | Promise<UiDispose | void>;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ALLOWED_MANIFEST_KEYS = new Set([
  "id",
  "version",
  "hostApi",
  "kind",
  "slot",
  "entry",
  "styles",
  "when",
]);
const ALLOWED_WHEN_KEYS = new Set(["modes", "surfaces", "roles"]);
const DISPLAY_MODES = new Set<string>(["simple", "advanced"]);
const SURFACE_KINDS = new Set<string>(["web", "desktop", "paired"]);
const ROLE_KINDS = new Set<string>(["admin", "member"]);
const SLOT_SET = new Set<string>(UI_SLOT_KINDS);

export function isUiSlotKind(value: unknown): value is UiSlotKind {
  return typeof value === "string" && SLOT_SET.has(value);
}

export function isValidExtensionId(value: unknown): value is string {
  return typeof value === "string" && SLUG_RE.test(value);
}

export function isValidSemver(value: unknown): value is string {
  return typeof value === "string" && SEMVER_RE.test(value);
}

export function isCompatibleUiHostApi(
  range: unknown,
  hostApi: number = UI_HOST_API,
): range is UiExtensionHostApiRange {
  if (!range || typeof range !== "object" || Array.isArray(range)) return false;
  const { min, max } = range as Record<string, unknown>;
  return (
    Number.isSafeInteger(min) &&
    Number.isSafeInteger(max) &&
    Number.isSafeInteger(hostApi) &&
    (min as number) >= 1 &&
    (min as number) <= (max as number) &&
    hostApi >= (min as number) &&
    hostApi <= (max as number)
  );
}

function isSafeSameOriginPath(value: unknown, extensions: readonly string[], allowRelative: boolean): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//") || value.includes("\\")) return false;
  if (!allowRelative && !value.startsWith("/")) return false;
  const clean = value.split(/[?#]/, 1)[0] ?? "";
  if (clean.split("/").some((segment) => segment === "..")) return false;
  return extensions.some((ext) => clean.endsWith(ext));
}

function validateWhen(value: unknown): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "when must be an object";
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_WHEN_KEYS.has(key)) return `unsupported when field: ${key}`;
  }
  const checkList = (field: string, allowed: Set<string>): string | null => {
    const list = record[field];
    if (list === undefined) return null;
    if (!Array.isArray(list) || list.length === 0 || !list.every((item) => typeof item === "string" && allowed.has(item))) {
      return `invalid when.${field}`;
    }
    return null;
  };
  return (
    checkList("modes", DISPLAY_MODES) ??
    checkList("surfaces", SURFACE_KINDS) ??
    checkList("roles", ROLE_KINDS)
  );
}

export interface ManifestValidationResult {
  ok: boolean;
  manifest?: UiExtensionManifest;
  error?: string;
}

/** Validates a UI extension manifest (either source-relative or catalog root-relative). */
export function validateUiExtensionManifest(
  raw: unknown,
  options: { allowRelativePaths?: boolean; hostApi?: number; checkHostApi?: boolean } = {},
): ManifestValidationResult {
  const { allowRelativePaths = false, hostApi = UI_HOST_API, checkHostApi = true } = options;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "manifest must be an object" };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      return { ok: false, error: `unsupported manifest field: ${key}` };
    }
  }
  if (!isValidExtensionId(record.id)) return { ok: false, error: "invalid id" };
  if (!isValidSemver(record.version)) return { ok: false, error: "invalid version" };
  if (record.kind !== "ui") return { ok: false, error: "kind must be ui" };
  if (!isUiSlotKind(record.slot)) return { ok: false, error: "unsupported slot" };

  if (!record.hostApi || typeof record.hostApi !== "object" || Array.isArray(record.hostApi)) {
    return { ok: false, error: "invalid hostApi" };
  }
  const { min, max } = record.hostApi as Record<string, unknown>;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || (min as number) < 1 || (min as number) > (max as number)) {
    return { ok: false, error: "invalid hostApi range" };
  }
  if (checkHostApi && !isCompatibleUiHostApi(record.hostApi, hostApi)) {
    return { ok: false, error: `incompatible hostApi: host=${hostApi}, range=${min}-${max}` };
  }

  const entryExts = allowRelativePaths ? [".ts", ".js", ".mjs"] : [".js", ".mjs"];
  if (!isSafeSameOriginPath(record.entry, entryExts, allowRelativePaths)) {
    return { ok: false, error: "invalid entry path" };
  }

  if (record.styles !== undefined) {
    if (!Array.isArray(record.styles) || !record.styles.every((item) => isSafeSameOriginPath(item, [".css"], allowRelativePaths))) {
      return { ok: false, error: "invalid styles" };
    }
  }

  const whenError = validateWhen(record.when);
  if (whenError) return { ok: false, error: whenError };

  const manifest: UiExtensionManifest = {
    id: record.id,
    version: record.version,
    hostApi: { min: min as number, max: max as number },
    kind: "ui",
    slot: record.slot,
    entry: record.entry,
    ...(record.styles ? { styles: [...record.styles] } : {}),
    ...(record.when ? { when: record.when as UiExtensionWhen } : {}),
  };
  return { ok: true, manifest };
}

/** Evaluates optional `when` display conditions against the current shell context. */
export function matchesUiCondition(
  when: UiExtensionWhen | undefined,
  context: UiExtensionContext | undefined,
): boolean {
  if (!when) return true;
  if (!context) return true;
  if (when.modes && !when.modes.includes(context.mode)) return false;
  if (when.surfaces && !when.surfaces.includes(context.surface)) return false;
  if (when.roles && (!context.role || !when.roles.includes(context.role))) return false;
  return true;
}
