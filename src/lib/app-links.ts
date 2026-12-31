export const APP_NAME = "DoroBot";
export const APP_REPOSITORY = "https://github.com/IwannaYuJie/dorobot";
export const DOCS_URL = `${APP_REPOSITORY}/tree/main/docs`;
export const HELP_CENTER_URL = DOCS_URL;
export const APPROVAL_LEVELS_URL = `${APP_REPOSITORY}/blob/main/docs/approval-levels.md`;
export const PASSKEY_HELP_URL = "https://docs.openmausbot.com/docs/troubleshooting/google-sign-in-cloud-browser";
export const FEEDBACK_URL = "https://discord.gg/9Wb8MEpXRs";
export const RELEASES_URL = `${APP_REPOSITORY}/releases`;
export const PRICING_URL = "https://www.openmausbot.com/pricing";
export const CLOUD_PLAN_URL = "https://cloud.openmausbot.com/cloud";
export function withSource(url: string, source: string): string {
  const target = new URL(url);
  target.searchParams.set("src", source);
  return target.href;
}
export const LICENSE_URL = `${APP_REPOSITORY}/blob/main/LICENSE`;

export function appVersion(): string {
  return typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
}

export function displayVersion(host = appVersion(), web = typeof __WEB_VERSION__ === "string" ? __WEB_VERSION__ : appVersion()): string {
  return host === web || web === "dev" ? host : `${host} · Web ${web}`;
}

export function desktopAppVersion(): string {
  return (typeof window !== "undefined" && window.ogb?.app?.version) || appVersion();
}

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
};

export function platformLabel(platform?: string): string | null {
  return (platform && PLATFORM_NAMES[platform]) ?? null;
}

/** A server-supplied link the page may follow: web addresses only, so a `javascript:` or `data:` value cannot run here. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export async function openExternalLink(url: string): Promise<void> {
  if (window.ogb?.openExternal) {
    await window.ogb.openExternal(url);
    return;
  }
  // In a browser nothing checks this for us, so the desktop's rule (electron/app-permissions.mjs externalLinkUrl) applies
  // here too: a web address, an email draft or an Obsidian note, never `javascript:` or `data:`.
  const safe = browserLink(url);
  if (safe) window.open(safe, "_blank", "noopener,noreferrer");
}

/** A link this page may open: a web address (a path resolves against the page, as `window.open` would), or `mailto:` and
 * `obsidian:` as the desktop app allows. */
function browserLink(url: string): string | null {
  if (/^\s*(?:mailto|obsidian):/i.test(url)) return url.trim();
  try {
    return safeHttpUrl(new URL(url, window.location?.href).href);
  } catch {
    return null;
  }
}

/** A browser hands a mailto: link to its own mail app; the desktop app's window may not navigate to one, so main opens it. */
export async function openEmailDraft(url: string): Promise<void> {
  if (window.ogb) return openExternalLink(url);
  window.location.href = url;
}
