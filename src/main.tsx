import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  previewBrowserSignIn, readSessionState, rememberTeamSignIn, takeBrowserSignInFromLocation, takePairingCodeFromLocation, takeInvitedEmailFromLocation,
} from "./lib/session";
import { bootstrapBrand, productName } from "./lib/brand";
import { t } from "./lib/i18n";
import { loadPageLanguage } from "./lib/language-preference";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { applyChatWidth, readChatWidth } from "./lib/chat-width";
import { applyFont, readFont } from "./lib/fonts";
import { applySoftwareRendering } from "./lib/software-rendering";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import { settleInterfaceMode } from "./lib/new-look";
import { BrowserSignInPage } from "./pair/BrowserSignInPage";
import { PairPage, TeamLeftPage } from "./pair/PairPage";
import { TEAM_LEFT_REFUSAL } from "../shared/cloud-hints";
import { HomeScreen, SignedOutAtHome } from "./components/HomeScreen";
import { PageBoundary } from "./components/PageBoundary";
import { endedBeforeReload, forgetEndedSession } from "./lib/session-ended";
import "./styles.css";
import "./doro.css";
import { settleDoroLook } from "./lib/doro-look";
import { scheduleDoroCjkFontsLoad } from "./lib/doro-cjk-fonts";
import { installVisualViewportSync } from "./lib/viewport";
import { installDoroIosBridge } from "./lib/ios-bridge";
import { registerAppServiceWorker } from "./lib/service-worker";
import { startStaleChunkGuard } from "./lib/stale-chunk";

// Before first paint; settleInterfaceMode must run before applySkin writes omb-skin.
settleInterfaceMode();
settleDoroLook();
applySkinChoice(readSkinChoice());
applyFont(readFont());
applySoftwareRendering();
applyChatWidth(readChatWidth());
startTheme();
installVisualViewportSync();
installDoroIosBridge();
registerAppServiceWorker();
const pageLanguage = loadPageLanguage();

// The app is its own chunk, so these pages don't parse it. Everywhere else its fetch starts now, alongside the session
// read, instead of after it. A failed fetch renders as a throw, so PageBoundary offers a reload.
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer"]);
// A chunk the server no longer serves (a redeploy mid-session) reloads the tab instead of leaving it on the error page.
startStaleChunkGuard();
const loadApp = () => import("./App").catch((error: unknown) => ({ default: (): never => { throw error; } }));
const appPage = PAGES_WITHOUT_THE_APP.has(location.pathname) ? null : loadApp();

/** A team's name as its server describes itself to anyone (the descriptor's label), null when it can't say. */
const teamName = () => fetch("/.well-known/openmausbot/environment").then((res) => res.json() as Promise<{ label?: unknown; capabilities?: { cloudTeam?: unknown } }>)
  .then((descriptor) => (descriptor.capabilities?.cloudTeam === true && typeof descriptor.label === "string" ? descriptor.label : null), () => null);

async function chooseRoot(): Promise<ReactNode> {
  const home = window.ogb?.home;
  if (location.pathname === "/home" && home) return <HomeScreen bridge={home} manage={window.ogb?.cloudPlan?.manage} />;
  if (location.pathname === "/pair") {
    const signIn = takeBrowserSignInFromLocation();
    if (signIn) {
      const preview = await previewBrowserSignIn(signIn);
      await pageLanguage;
      return preview ? <BrowserSignInPage credential={signIn} owner={preview.owner} team={preview.team} /> : <PairPage initialCode={null} reason={t("pair.browser.signInFailed")} />;
    }
    return <PairPage initialCode={takePairingCodeFromLocation()} initialEmail={takeInvitedEmailFromLocation()} />;
  }
  const session = await readSessionState();
  if (session.kind === "unauthenticated") {
    await pageLanguage;
    if (session.error === TEAM_LEFT_REFUSAL) return <TeamLeftPage team={await teamName()} />;
    const pair = <PairPage initialCode={null} reason={endedBeforeReload() ? t("pair.sessionEnded") : session.error} />;
    return home ? <SignedOutAtHome bridge={home} fallback={pair} /> : pair;
  }
  forgetEndedSession();
  if (session.kind === "session") rememberTeamSignIn(session.teamSignIn);
  if (session.kind === "loopback" && session.trust === "service") {
    await pageLanguage;
    return <PairPage initialCode={null} reason={t("pair.serviceTrust")} />;
  }
  if (location.pathname === "/desktop-viewer") {
    const { DesktopViewer } = await import("./components/DesktopViewer");
    return <DesktopViewer />;
  }
  const { default: App } = await (appPage ?? loadApp());
  void loadTheme();
  return <App />;
}

function BootSkeleton() {
  return (
    <div className="doro-boot-skeleton" data-boot-skeleton="react" aria-busy="true">
      <aside className="doro-boot-sidebar" aria-hidden="true">
        <div className="doro-boot-bar" style={{ width: "58%" }} />
        <div className="doro-boot-bar" style={{ width: "86%", marginTop: 10 }} />
        <div className="doro-boot-bar" style={{ width: "74%" }} />
        <div className="doro-boot-bar" style={{ width: "80%" }} />
        <div className="doro-boot-bar" style={{ width: "66%" }} />
      </aside>
      <main className="doro-boot-main" aria-hidden="true">
        <div className="doro-boot-bar" style={{ width: "36%", maxWidth: 220 }} />
        <div className="doro-boot-bar" style={{ width: "78%", maxWidth: 520, marginTop: 16 }} />
        <div className="doro-boot-bar" style={{ width: "62%", maxWidth: 440 }} />
        <div className="doro-boot-composer" />
      </main>
    </div>
  );
}

// Start brand fetch in the background (updates title/icon/accent when resolved without blocking first paint).
document.title = productName();
void bootstrapBrand();

const rootReady = Promise.all([chooseRoot(), pageLanguage]).then(([root]) => root);

function BootRoot() {
  const [rootNode, setRootNode] = useState<ReactNode | null>(null);
  const [bootError, setBootError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const cancelFonts = scheduleDoroCjkFontsLoad();
    void rootReady.then(
      (node) => {
        if (active) setRootNode(node);
      },
      (error: unknown) => {
        if (active) setBootError(error);
      },
    );
    return () => {
      active = false;
      cancelFonts();
    };
  }, []);

  if (bootError) throw bootError;
  return rootNode ? <>{rootNode}</> : <BootSkeleton />;
}

// Mount immediately on the very first frame so users see a clean paper skeleton instead of a blank screen.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PageBoundary>
      <BootRoot />
    </PageBoundary>
  </StrictMode>,
);
