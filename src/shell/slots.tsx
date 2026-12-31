import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  UI_CATALOG_PATH,
  UI_HOST_API,
  type UiDispose,
  type UiExtensionContext,
  type UiExtensionManifest,
  type UiSlotKind,
} from "../../shared/plugin-api/ui";
import {
  acquireExtensionStyles,
  defaultUiCatalogStore,
  loadUiExtensionModule,
  selectUiExtensions,
  type UiCatalogSnapshot,
  type UiCatalogStore,
  type UiModuleLoaderOptions,
} from "./catalog";

interface UiCatalogContextValue {
  store: UiCatalogStore;
  loader?: UiModuleLoaderOptions;
}

const UiCatalogContext = createContext<UiCatalogContextValue>({
  store: defaultUiCatalogStore,
});

export function UiCatalogProvider({
  children,
  store = defaultUiCatalogStore,
  catalogUrl = UI_CATALOG_PATH,
  hostApi = UI_HOST_API,
  autoLoad = true,
  loader,
}: {
  children?: ReactNode;
  store?: UiCatalogStore;
  catalogUrl?: string;
  hostApi?: number;
  autoLoad?: boolean;
  loader?: UiModuleLoaderOptions;
}) {
  useEffect(() => {
    if (!autoLoad) return;
    if (store.getSnapshot().status !== "idle") return;
    void store.load({ url: catalogUrl, hostApi, fetchImpl: loader?.fetchImpl });
  }, [autoLoad, catalogUrl, hostApi, loader?.fetchImpl, store]);

  const value = useMemo<UiCatalogContextValue>(() => ({ store, loader }), [store, loader]);
  return <UiCatalogContext.Provider value={value}>{children}</UiCatalogContext.Provider>;
}

export function useUiCatalog(): UiCatalogSnapshot {
  const { store } = useContext(UiCatalogContext);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useUiCatalogLoader(): UiModuleLoaderOptions | undefined {
  return useContext(UiCatalogContext).loader;
}

export function useUiSlotEntries(
  slot: UiSlotKind,
  context?: UiExtensionContext,
  extensionId?: string,
): UiExtensionManifest[] {
  const snapshot = useUiCatalog();
  return useMemo(
    () => selectUiExtensions(snapshot.entries, slot, context, extensionId),
    [snapshot.entries, slot, context?.mode, context?.surface, context?.role, extensionId],
  );
}

export function useUiSlotEntry(
  slot: UiSlotKind,
  context?: UiExtensionContext,
  extensionId?: string,
): UiExtensionManifest | null {
  return useUiSlotEntries(slot, context, extensionId)[0] ?? null;
}

export interface UiSlotProps<Api = unknown> {
  slot: UiSlotKind;
  extensionId?: string;
  context?: UiExtensionContext;
  api: Api;
  fallback: ReactNode;
  className?: string;
  onStatusChange?: (status: "fallback" | "mounted" | "error", detail?: string) => void;
}

/**
 * Mounts a single catalog-backed UI extension into one of the six shell slots.
 * Any load, MIME, hostApi, or runtime failure isolates to this slot and renders `fallback`.
 */
export function UiSlot<Api = unknown>({
  slot,
  extensionId,
  context,
  api,
  fallback,
  className,
  onStatusChange,
}: UiSlotProps<Api>) {
  const { loader } = useContext(UiCatalogContext);
  const entry = useUiSlotEntry(slot, context, extensionId);
  const hostRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const statusCbRef = useRef(onStatusChange);
  statusCbRef.current = onStatusChange;

  const entryKey = entry ? `${entry.id}@${entry.version}:${entry.entry}` : null;
  const [state, setState] = useState<{
    key: string | null;
    phase: "fallback" | "mounting" | "mounted" | "error";
    detail?: string;
  }>({
    key: null,
    phase: "fallback",
  });

  useLayoutEffect(() => {
    if (state.phase === "mounting") return;
    statusCbRef.current?.(state.phase, state.detail);
  }, [state]);

  useEffect(() => {
    if (!entry || !entryKey) {
      setState({ key: null, phase: "fallback" });
      return;
    }

    let cancelled = false;
    let dispose: UiDispose | null = null;
    let releaseStyles: (() => void) | null = null;

    setState({ key: entryKey, phase: "mounting" });

    void (async () => {
      try {
        const activeLoader = loaderRef.current;
        const [modResult, stylesResult] = await Promise.allSettled([
          loadUiExtensionModule<Api>(entry, activeLoader),
          acquireExtensionStyles(entry, activeLoader),
        ]);
        const stylesCleanup = stylesResult.status === "fulfilled" ? stylesResult.value : null;
        if (cancelled) {
          stylesCleanup?.();
          return;
        }
        if (modResult.status === "rejected") {
          stylesCleanup?.();
          throw modResult.reason;
        }
        if (stylesResult.status === "rejected") {
          throw stylesResult.reason;
        }
        releaseStyles = stylesCleanup;
        const mod = modResult.value;
        const container = hostRef.current;
        if (!container) {
          releaseStyles?.();
          releaseStyles = null;
          return;
        }
        container.replaceChildren();
        const result = await mod.mount(container, apiRef.current);
        if (result !== undefined && typeof result !== "function") {
          throw new Error(`extension ${entry.id}@${entry.version} mount() must return a dispose function or void`);
        }
        if (cancelled) {
          if (typeof result === "function") {
            try { result(); } catch { /* isolated on unmount */ }
          }
          container.replaceChildren();
          releaseStyles?.();
          releaseStyles = null;
          return;
        }
        dispose = typeof result === "function" ? result : null;
        setState({ key: entryKey, phase: "mounted" });
      } catch (error) {
        if (cancelled) return;
        const container = hostRef.current;
        if (container) container.replaceChildren();
        releaseStyles?.();
        releaseStyles = null;
        const reason = error instanceof Error ? error.message : String(error);
        setState({ key: entryKey, phase: "error", detail: reason });
      }
    })();

    return () => {
      cancelled = true;
      if (dispose) {
        try { dispose(); } catch { /* isolated on unmount */ }
        dispose = null;
      }
      if (hostRef.current) hostRef.current.replaceChildren();
      if (releaseStyles) {
        releaseStyles();
        releaseStyles = null;
      }
    };
  }, [entryKey]);

  const mounted = Boolean(entry && entryKey && state.key === entryKey && state.phase === "mounted");
  const failed = Boolean(entry && entryKey && state.key === entryKey && state.phase === "error");

  if (!entry) {
    return <>{fallback}</>;
  }

  return (
    <>
      {!mounted && fallback}
      {!failed && (
        <div
          ref={hostRef}
          data-ui-slot={slot}
          data-ui-extension={`${entry.id}@${entry.version}`}
          data-ui-slot-state={mounted ? "mounted" : "mounting"}
          className={className}
          style={mounted ? undefined : { display: "none" }}
        />
      )}
    </>
  );
}
