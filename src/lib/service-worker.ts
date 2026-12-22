// Registers the lightweight App Shell + content-hashed /assets/* Service Worker.
// Skips Electron desktop shell (window.ogb) and insecure origins; errors degrade silently.

export function shouldRegisterServiceWorker(
  win: { location?: { protocol?: string; hostname?: string }; ogb?: unknown } | undefined = typeof window === "undefined" ? undefined : window,
  nav: { serviceWorker?: { register?: unknown } } | undefined = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  if (!win || !nav?.serviceWorker || typeof nav.serviceWorker.register !== "function") return false;
  if (win.ogb) return false;
  const protocol = win.location?.protocol ?? "";
  const hostname = win.location?.hostname ?? "";
  if (protocol === "https:") return true;
  return protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]");
}

export function registerAppServiceWorker(): void {
  if (!shouldRegisterServiceWorker()) return;
  const register = () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch(() => {});
  };
  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}
