export type MeetingPlatform = "meet" | "teams" | "jitsi";

export type MeetingLink = { ok: true; platform: MeetingPlatform; url: string } | { ok: false; error: string };

export const ZOOM_NOT_SUPPORTED = "Unsupported calendar meeting link.";
const NOT_A_MEETING = "That doesn't look like a Google Meet, Microsoft Teams or Jitsi meeting link.";
const MEET_CODE = /^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i;
const JITSI_HOSTS = /(^|\.)jit\.si$|^8x8\.vc$|^meet\.systemli\.org$|(^|\.)jitsi\./i;

export function parseMeetingLink(raw: string): MeetingLink {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: NOT_A_MEETING };
  }
  if (url.protocol !== "https:" || url.username || url.password) return { ok: false, error: NOT_A_MEETING };
  const host = url.hostname.toLowerCase();
  if (/(^|\.)zoom\.(us|com)$|(^|\.)zoomgov\.com$/.test(host)) return { ok: false, error: ZOOM_NOT_SUPPORTED };
  if (host === "meet.google.com") {
    return MEET_CODE.test(url.pathname) || url.pathname.startsWith("/lookup/") ? { ok: true, platform: "meet", url: url.toString() } : { ok: false, error: NOT_A_MEETING };
  }
  if (host === "teams.microsoft.com" || host === "teams.live.com" || host === "teams.cloud.microsoft") {
    return /^\/(l\/meetup-join|meet|v2|_#\/l\/meetup-join)/i.test(url.pathname) || /meetup-join/i.test(url.hash)
      ? { ok: true, platform: "teams", url: url.toString() } : { ok: false, error: NOT_A_MEETING };
  }
  if (JITSI_HOSTS.test(host) && /^\/[^/]+\/?$/.test(url.pathname)) return { ok: true, platform: "jitsi", url: url.toString() };
  return { ok: false, error: NOT_A_MEETING };
}

/** The first Meet, Teams or Jitsi link in free text, such as a calendar event's description. */
export function findMeetingLink(text: string | undefined): string | null {
  for (const match of (text ?? "").matchAll(/https:\/\/[^\s<>"')\]]+/g)) {
    const link = match[0].replace(/[.,;]+$/, "");
    if (parseMeetingLink(link).ok) return link;
  }
  return null;
}
