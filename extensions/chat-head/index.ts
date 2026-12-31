import type { UiDispose } from "../../shared/plugin-api/ui.ts";

export interface ChatHeadAvatarSnapshot {
  readonly mode: "image" | "mascot";
  readonly url: string | null;
  readonly fallbackUrl: string | null;
  readonly statusKey: string;
  readonly crop: "mascot" | "circle" | "rounded" | "square";
  readonly radius: string;
  readonly zoom: number;
  readonly focusX: number;
  readonly focusY: number;
  readonly alt: string;
  readonly initials: string;
  readonly color: string;
  readonly status: string;
}

export interface ChatHeadPrivacySnapshot {
  readonly kind: "private" | "ownHelper" | "shared";
  readonly label: string;
}

export interface ChatHeadSnapshot {
  readonly title: string;
  readonly conversation: string | null;
  readonly avatar: ChatHeadAvatarSnapshot;
  readonly activityCount: number;
  readonly activityLabel: string | null;
  readonly privacy: ChatHeadPrivacySnapshot | null;
  readonly open: boolean;
  readonly ariaLabel: string;
  readonly tooltip: string;
  readonly controlsId: string | null;
}

export interface ChatHeadApi {
  snapshot(): ChatHeadSnapshot;
  subscribe(listener: (snapshot: ChatHeadSnapshot) => void): () => void;
  toggleProfile(): void;
  mountAvatar?(container: HTMLElement): UiDispose;
}

const EXTENSION_VERSION = "1.0.0";
const SVG_NS = "http://www.w3.org/2000/svg";

function createSvgIcon(paths: readonly string[], size: number, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const CHEVRON_PATHS = ["m9 18 6-6-6-6"];
const PRIVACY_PATHS: Record<ChatHeadPrivacySnapshot["kind"], readonly string[]> = {
  private: ["M7 11V7a5 5 0 0 1 10 0v4", "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z"],
  ownHelper: ["M18 20a6 6 0 0 0-12 0", "M12 14a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z"],
  shared: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M22 21v-2a4 4 0 0 0-3-3.87", "M16 3.13a4 4 0 0 1 0 7.75"],
};

function createMascotSvg(color: string, label: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  svg.setAttribute("class", "doro-ext-chathead-mascot-svg");
  const body = document.createElementNS(SVG_NS, "circle");
  body.setAttribute("cx", "12");
  body.setAttribute("cy", "12");
  body.setAttribute("r", "10.5");
  body.setAttribute("fill", `var(--identity-${color}, var(--color-accent))`);
  const leftEye = document.createElementNS(SVG_NS, "circle");
  leftEye.setAttribute("cx", "9");
  leftEye.setAttribute("cy", "10.5");
  leftEye.setAttribute("r", "1.6");
  leftEye.setAttribute("fill", "#ffffff");
  const rightEye = document.createElementNS(SVG_NS, "circle");
  rightEye.setAttribute("cx", "15");
  rightEye.setAttribute("cy", "10.5");
  rightEye.setAttribute("r", "1.6");
  rightEye.setAttribute("fill", "#ffffff");
  svg.append(body, leftEye, rightEye);
  return svg;
}

export function mount(element: HTMLElement, api: ChatHeadApi): UiDispose {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "doro-ext-chathead-pill";
  button.setAttribute("data-chathead-pill", "");
  button.setAttribute("data-chathead-extension", "chat-head");
  button.setAttribute("data-chathead-version", EXTENSION_VERSION);
  button.setAttribute("data-tour", "bot-pill");

  const hostManagedAvatar = typeof api.mountAvatar === "function";
  const avatarEl = document.createElement("span");
  avatarEl.className = hostManagedAvatar ? "doro-ext-chathead-avatar-slot" : "doro-ext-chathead-avatar";

  const titleEl = document.createElement("span");
  titleEl.className = "doro-ext-chathead-title";
  titleEl.setAttribute("dir", "auto");

  const sepEl = createSvgIcon(CHEVRON_PATHS, 12, "doro-ext-chathead-sep");
  const convEl = document.createElement("span");
  convEl.className = "doro-ext-chathead-conversation";
  convEl.setAttribute("data-chathead-conversation", "");
  convEl.setAttribute("dir", "auto");

  const privacyEl = document.createElement("span");
  privacyEl.className = "doro-ext-chathead-privacy";

  const dotEl = document.createElement("span");
  dotEl.className = "doro-ext-chathead-elsewhere";
  dotEl.setAttribute("role", "img");
  dotEl.setAttribute("data-chathead-elsewhere", "");

  const chevronWrap = document.createElement("span");
  chevronWrap.className = "doro-ext-chathead-chevron";
  chevronWrap.setAttribute("aria-hidden", "true");
  chevronWrap.setAttribute("data-chathead-chevron", "");
  chevronWrap.append(createSvgIcon(CHEVRON_PATHS, 12, "doro-ext-chathead-sep"));

  button.append(avatarEl, titleEl, sepEl, convEl, privacyEl, dotEl, chevronWrap);
  element.append(button);

  const unmountAvatar = hostManagedAvatar ? api.mountAvatar!(avatarEl) : null;
  let lastAvatarSourceKey = "";
  const failedUrls = new Set<string>();
  let currentSnap = api.snapshot();

  const renderStandaloneAvatar = (snap: ChatHeadSnapshot) => {
    const sourceKey = `${snap.avatar.url ?? ""}|${snap.avatar.fallbackUrl ?? ""}`;
    if (sourceKey !== lastAvatarSourceKey) {
      lastAvatarSourceKey = sourceKey;
      failedUrls.clear();
    }
    const activeUrl =
      snap.avatar.mode !== "image"
        ? null
        : snap.avatar.url && !failedUrls.has(snap.avatar.url)
          ? snap.avatar.url
          : snap.avatar.fallbackUrl && !failedUrls.has(snap.avatar.fallbackUrl)
            ? snap.avatar.fallbackUrl
            : null;

    avatarEl.replaceChildren();
    if (activeUrl) {
      avatarEl.className = "doro-ext-chathead-avatar doro-ext-chathead-avatar-picture";
      avatarEl.setAttribute("data-avatar", "picture");
      avatarEl.setAttribute("data-avatar-kind", "bot");
      avatarEl.setAttribute("data-status-avatar", snap.avatar.statusKey);
      avatarEl.style.borderRadius = snap.avatar.radius;
      const img = document.createElement("img");
      const origin = `${snap.avatar.focusX * 100}% ${snap.avatar.focusY * 100}%`;
      img.src = activeUrl;
      img.alt = snap.avatar.alt;
      img.width = 24;
      img.height = 24;
      img.draggable = false;
      img.decoding = "async";
      img.loading = "lazy";
      img.className = "doro-ext-chathead-avatar-img";
      img.style.objectPosition = origin;
      img.style.transform = snap.avatar.zoom === 1 ? "" : `scale(${snap.avatar.zoom})`;
      img.style.transformOrigin = origin;
      img.addEventListener(
        "error",
        () => {
          failedUrls.add(activeUrl);
          renderStandaloneAvatar(currentSnap);
        },
        { once: true },
      );
      avatarEl.append(img);
      return;
    }

    avatarEl.className = "doro-ext-chathead-avatar doro-ext-chathead-avatar-mascot";
    avatarEl.setAttribute("data-avatar", "mascot");
    avatarEl.setAttribute("data-avatar-kind", "bot");
    avatarEl.removeAttribute("data-status-avatar");
    avatarEl.style.borderRadius = "";
    avatarEl.append(createMascotSvg(snap.avatar.color, snap.title));
  };

  const render = (snap: ChatHeadSnapshot) => {
    currentSnap = snap;
    button.title = snap.tooltip;
    button.setAttribute("aria-label", snap.ariaLabel);
    button.setAttribute("aria-expanded", String(snap.open));
    if (snap.controlsId) button.setAttribute("aria-controls", snap.controlsId);
    else button.removeAttribute("aria-controls");

    if (!hostManagedAvatar) {
      renderStandaloneAvatar(snap);
    }

    titleEl.textContent = snap.title;

    if (snap.conversation) {
      sepEl.style.display = "";
      convEl.style.display = "";
      convEl.textContent = snap.conversation;
    } else {
      sepEl.style.display = "none";
      convEl.style.display = "none";
      convEl.textContent = "";
    }

    privacyEl.replaceChildren();
    if (snap.privacy) {
      privacyEl.style.display = "";
      privacyEl.setAttribute("data-chathead-privacy", snap.privacy.kind);
      privacyEl.title = snap.privacy.label;
      const sr = document.createElement("span");
      sr.className = "sr-only";
      sr.textContent = snap.privacy.label;
      privacyEl.append(createSvgIcon(PRIVACY_PATHS[snap.privacy.kind], 13, "doro-ext-chathead-privacy-icon"), sr);
    } else {
      privacyEl.style.display = "none";
      privacyEl.removeAttribute("data-chathead-privacy");
      privacyEl.removeAttribute("title");
    }

    if (snap.activityCount > 0 && snap.activityLabel) {
      dotEl.style.display = "";
      dotEl.setAttribute("aria-label", snap.activityLabel);
    } else {
      dotEl.style.display = "none";
      dotEl.removeAttribute("aria-label");
    }

    chevronWrap.style.display = !snap.open && !snap.conversation ? "" : "none";
  };

  const onClick = () => api.toggleProfile();
  button.addEventListener("click", onClick);
  render(api.snapshot());
  const unsubscribe = api.subscribe(render);

  return () => {
    unsubscribe();
    unmountAvatar?.();
    button.removeEventListener("click", onClick);
    button.remove();
  };
}
