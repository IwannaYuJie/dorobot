// Async CJK webfont loader for Doro Paper look.
// Splitting Noto Serif SC and LXGW WenKai out of the initial CSS removes ~460 KB of
// render-blocking @font-face declarations from first paint; system Kai/Songti fonts
// render text immediately and upgrade seamlessly once idle.

let fontsPromise: Promise<void> | null = null;

export function loadDoroCjkFonts(): Promise<void> {
  if (fontsPromise) return fontsPromise;
  fontsPromise = Promise.all([
    import("@fontsource-variable/noto-serif-sc"),
    import("lxgw-wenkai-webfont/lxgwwenkai-regular.css"),
    import("lxgw-wenkai-webfont/lxgwwenkai-bold.css"),
  ])
    .then(() => undefined)
    .catch(() => {
      fontsPromise = null;
    });
  return fontsPromise;
}

export function scheduleDoroCjkFontsLoad(): () => void {
  if (typeof window === "undefined") return () => {};
  let cancelled = false;
  const run = () => {
    if (!cancelled) void loadDoroCjkFonts();
  };
  type IdleWin = Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  const win = window as IdleWin;
  if (typeof win.requestIdleCallback === "function") {
    const id = win.requestIdleCallback(run, { timeout: 1500 });
    return () => {
      cancelled = true;
      win.cancelIdleCallback?.(id);
    };
  }
  const timer = window.setTimeout(run, 180);
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}
