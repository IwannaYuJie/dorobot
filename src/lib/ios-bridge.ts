// Lightweight optional bridge for the native DoroBot iOS WKWebView shell.
// In ordinary browsers all calls are safe no-ops with zero runtime overhead.

import { resumeLiveEvents } from "./live-events";

export type IosHapticStyle = "light" | "medium" | "heavy" | "success" | "selection";

export const IOS_HAPTICS_STORAGE_KEY = "omb-ios-haptics";

interface WebKitMessageHandler {
  postMessage: (body: unknown) => void;
}

interface DoroIosWindow extends Window {
  webkit?: {
    messageHandlers?: {
      doroHaptic?: WebKitMessageHandler;
    };
  };
  __doroIosBridge?: {
    reconnectLiveEvents: () => void;
    version: string;
  };
}

export function isIosHapticsEnabled(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage === undefined ? (typeof localStorage === "undefined" ? null : localStorage) : storage;
    const raw = store?.getItem(IOS_HAPTICS_STORAGE_KEY);
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

export function triggerIosHaptic(style: IosHapticStyle = "light"): boolean {
  if (typeof window === "undefined") return false;
  if (!isIosHapticsEnabled()) return false;
  const handler = (window as DoroIosWindow).webkit?.messageHandlers?.doroHaptic;
  if (!handler || typeof handler.postMessage !== "function") return false;
  try {
    handler.postMessage({ style });
    return true;
  } catch {
    return false;
  }
}

export function installDoroIosBridge(): void {
  if (typeof window === "undefined") return;
  const win = window as DoroIosWindow;
  win.__doroIosBridge = {
    version: "1",
    reconnectLiveEvents: () => {
      resumeLiveEvents();
    },
  };
}
