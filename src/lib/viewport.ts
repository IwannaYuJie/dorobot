// Syncs visualViewport metrics into CSS custom properties so mobile browsers
// (especially iOS Safari & WKWebView) keep the chat composer pinned above the
// software keyboard instead of letting 100dvh push the viewport off-screen.

export interface ViewportMetrics {
  readonly height: number;
  readonly keyboardInset: number;
  readonly keyboardOpen: boolean;
}

export function computeViewportMetrics(
  innerHeight: number,
  vvHeight: number | undefined,
  vvOffsetTop: number | undefined,
): ViewportMetrics {
  const safeInner = Number.isFinite(innerHeight) && innerHeight > 0 ? Math.round(innerHeight) : 0;
  const safeVv = Number.isFinite(vvHeight) && (vvHeight ?? 0) > 0 ? Math.round(vvHeight!) : safeInner;
  const safeTop = Number.isFinite(vvOffsetTop) && (vvOffsetTop ?? 0) > 0 ? Math.round(vvOffsetTop!) : 0;
  const keyboardInset = Math.max(0, safeInner - safeVv - safeTop);
  return {
    height: safeVv,
    keyboardInset,
    keyboardOpen: keyboardInset > 80,
  };
}

export function installVisualViewportSync(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const vv = window.visualViewport;
  const root = document.documentElement;
  let rafId: number | null = null;

  const apply = () => {
    rafId = null;
    const metrics = computeViewportMetrics(window.innerHeight, vv?.height, vv?.offsetTop);
    if (metrics.height > 0) {
      root.style.setProperty("--doro-vvh", `${metrics.height}px`);
    }
    root.style.setProperty("--doro-keyboard-inset", `${metrics.keyboardInset}px`);
    if (metrics.keyboardOpen) {
      root.dataset.keyboardOpen = "true";
      // Prevent iOS Safari / WKWebView from leaving the document scrolled past the top bar.
      if (window.scrollY > 0) window.scrollTo(0, 0);
    } else {
      delete root.dataset.keyboardOpen;
    }
  };

  const schedule = () => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(apply);
  };

  apply();
  vv?.addEventListener("resize", schedule);
  vv?.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule, { passive: true });
  window.addEventListener("orientationchange", schedule, { passive: true });

  return () => {
    if (rafId !== null) window.cancelAnimationFrame(rafId);
    vv?.removeEventListener("resize", schedule);
    vv?.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("orientationchange", schedule);
  };
}
