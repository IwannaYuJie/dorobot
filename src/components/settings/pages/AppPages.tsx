import { Fragment, useState } from "react";
import { Plus } from "lucide-react";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { ExtensionsPanel } from "./ExtensionsPanel";
import { AboutDialog } from "../../AboutDialog";
import { SelfUpdateSettings } from "../../SelfUpdateSettings";
import { ClassicLayoutRow, ChatWidthRow, FontRow, SidebarToolsLayoutRow } from "../../AppearanceSelectRows";
import {
  ColorUserBubblesRow, FollowUpRow, LanguageRow, PinnedCirclesRow, SendKeyRow, ShowThreadsRow,
  ToolCallsRow, UniversalPinsRow,
} from "../../AppSettingsRows";
import { ChromeRailRow } from "../../ChromeRailToggle";
import { ConnectedWorkspacesSettings } from "../../ConnectedWorkspacesSettings";
import { CustomThemesSettings } from "../../CustomThemesSettings";
import { DiagnosticsRow } from "../../DiagnosticsRow";
import { NotificationRows } from "../../NotificationSettingsRows";
import { OpenAtLoginRow } from "../../OpenAtLoginRow";
import { PinnedPanelsSettings } from "../../PinnedPanelsSettings";
import { RemoteComputerSection } from "../../RemoteComputerSection";
import { SettingRow, SettingsGroup, SettingsLinkRow, SettingsRows, Switch } from "../../SettingsPrimitives";
import { SkinPicker } from "../../SkinPicker";
import { StickersSettingsRow } from "../../StickersSettingsRow";
import { TalkShortcutRow } from "../../TalkShortcutRow";
import { useSkinChoice, ThemeRow } from "../../ThemeRow";
import { WindowFrameRow } from "../../WindowFrameRow";
import { resolveSkin, SKINS } from "@/lib/skins";
import { activeLocale } from "@/lib/i18n";
import { selectThemePackage, useThemePackages } from "@/shell/theme-package";
import { useSettingsShell } from "../settings-shell";
import { PlaceBadge } from "../SettingsNav";
import { InertRow } from "../inert";
import { useOtherPlaces } from "../settings-context";
import { appearanceLookEntries, SETTINGS_INDEX, type SettingsIndexEntry } from "../settings-index";

/** A row this page can't change because it lives on This computer: not on the app's own home page (main's home:page). */
const elsewhere = (bridge: unknown, ctx: { desktop: boolean; here: boolean; home: boolean; client: boolean }) => ctx.desktop && !ctx.client && !ctx.here && !ctx.home && !bridge;

export function AppPage() {
  const { ctx } = useSettingsShell();
  const { dispatch } = useStore();
  const [about, setAbout] = useState(false);
  const desk = ctx.desktop && !ctx.client;
  return <>
    <SelfUpdateSettings />
    {ctx.admin && !ctx.client && <ExtensionsPanel />}
    {/* Simple keeps language and notifications here, since General is an Advanced page. */}
    {!ctx.advanced && (
      <SettingsGroup label={t("settings.app.languageNotifications")} block="typing">
        <SettingsRows selectWidth={208}>
          <LanguageRow simple />
          <NotificationRows simple />
        </SettingsRows>
      </SettingsGroup>
    )}
    {/* Your computers is Advanced: in Simple the rail switches places, and the page stays one window tall. */}
    {ctx.desktop && ctx.advanced && (window.ogb?.environments
      ? <ConnectedWorkspacesSettings label={t("settings.app.computers")} description={t("settings.app.computersLine")} />
      : !ctx.client && <PlacesFromHere />)}
    {ctx.desktop && ctx.advanced && <RemoteComputerSection hideWhenUnavailable legacyOnly />}
    <SettingsGroup label={t("sidebar.menu.helpShort")} block="help">
      <SettingsRows>
        {ctx.advanced && <SettingsLinkRow title={t("sidebar.menu.shortcuts")} onClick={() => { dispatch({ type: "toggleAppSettings", open: false }); dispatch({ type: "toggleShortcuts", open: true }); }} />}
        {desk && ctx.advanced && (window.ogb?.exportDiagnostics ? <DiagnosticsRow simple /> : <InertRow title={t("settings.app.diagnostics")}
          control={<button type="button" className="ui-button" tabIndex={-1}>{t("settings.diagnostics.export")}</button>} />)}
        <div data-settings-block="about" className="contents">
          <SettingsLinkRow title={t("settings.app.about", { app: productName() })} onClick={() => setAbout(true)} />
        </div>
      </SettingsRows>
    </SettingsGroup>
    <AboutDialog open={about} onClose={() => setAbout(false)} />
  </>;
}

/** A Cloud's page in the desktop window: the places list reads the rail through the workspaces bridge, which works on
 * every page; only the environments on this computer need This computer's own page. */
function PlacesFromHere() {
  const { place } = useSettingsShell();
  const others = useOtherPlaces("app");
  const workspaces = window.ogb?.workspaces;
  if (!workspaces) return null;
  return <>
    <SettingsGroup label={t("settings.app.computers")} description={t("settings.app.computersLine")} block="your-computers">
      <SettingsRows icons>
        <SettingRow title={place.name} leading={<PlaceBadge place={place} size={24} />} subtitle={t("servers.managed")}>
          <span className="text-[13px] leading-5 text-ink-secondary">{t("servers.current")}</span>
        </SettingRow>
        {others.map((other) => (
          <SettingRow key={other.key} title={other.name} leading={<PlaceBadge place={{ kind: other.kind === "computer" ? "computer" : "cloud", name: other.name, color: other.color }} size={24} />}
            subtitle={other.kind === "computer" ? t("servers.localHint") : undefined}>
            <button type="button" className="ui-button" data-place-switch={other.key} onClick={other.open}>{t("servers.switch")}</button>
          </SettingRow>
        ))}
        {workspaces.add && <SettingsLinkRow title={t("connect.title")} leading={<span className="flex size-8 items-center justify-center rounded-full bg-ink/[0.05] text-ink-secondary"><Plus size={18} strokeWidth={1.75} aria-hidden="true" /></span>}
          onClick={() => void workspaces.add?.("address")} data={{ "data-server-connect": "" }} />}
      </SettingsRows>
    </SettingsGroup>
    <SettingsGroup label={t("connectedWorkspaces.localTitle")} block="environments">
      <SettingsRows><InertRow title={t("connectedWorkspaces.newEnvironment")} /></SettingsRows>
    </SettingsGroup>
  </>;
}

export function GeneralPage() {
  const { ctx, place, go } = useSettingsShell();
  return <>
    <SettingsGroup label={t("settings.simple.group.typing")} block="typing">
      <SettingsRows selectWidth={208}>
        <LanguageRow simple />
        <SendKeyRow simple />
        <FollowUpRow simple />
        {window.ogb?.talkShortcut ? <TalkShortcutRow /> : elsewhere(window.ogb?.talkShortcut, ctx) && ctx.cloud ? <InertRow title={t("settings.search.talk")} control={<span className="text-[13px] leading-5 text-ink-secondary">{t("settings.general.talkOff")}</span>} /> : null}
      </SettingsRows>
    </SettingsGroup>
    <SettingsGroup label={t("notifications.title")} block="notifications"
      footnote={!ctx.client && <>{t("settings.general.awayEmails")}{" "}<button type="button" className="cursor-pointer text-accent-text hover:underline" onClick={() => go("bots", "about-you")}>{`${place.name} › ${t("settings.page.bots")}`}</button></>}>
      <SettingsRows><NotificationRows simple /></SettingsRows>
    </SettingsGroup>
    {ctx.desktop && !ctx.client && (
      <SettingsGroup label={t("settings.general.startup")} block="startup">
        <SettingsRows>{window.ogb?.openAtLogin ? <OpenAtLoginRow simple /> : <InertRow title={t("settings.openAtLogin.title")} control={<Switch checked={false} tabIndex={-1} aria-label={t("settings.openAtLogin.title")} />} />}</SettingsRows>
      </SettingsGroup>
    )}
  </>;
}

function ThemePickerRow({ open, onToggle, title }: { open: boolean; onToggle: () => void; title?: string }) {
  const choice = useSkinChoice();
  const current = SKINS.find((skin) => skin.id === resolveSkin(choice))?.name;
  return (
    <SettingRow title={title ?? t("settings.theme.title")} subtitle={choice === "system" ? t("settings.simple.themes.followHint") : current}>
      <button type="button" className="ui-button" aria-expanded={open} data-settings-themes="" onClick={onToggle}>{t(open ? "settings.appearance.hideThemes" : "settings.simple.themes.browse")}</button>
    </SettingRow>
  );
}

function ThemePackageRows() {
  const { ctx } = useSettingsShell();
  const { packages, state } = useThemePackages({
    mode: ctx.advanced ? "advanced" : "simple",
    surface: ctx.client ? "paired" : ctx.desktop ? "desktop" : "web",
  });
  if (packages.length === 0) return null;
  const zh = activeLocale().startsWith("zh");
  return (
    <>
      {packages.map((pkg) => {
        const active = state.appliedId === pkg.id;
        const hasError = state.selectedId === pkg.id && Boolean(state.error);
        const label = pkg.id === "reading-look" ? (zh ? "阅读外观" : "Reading look") : pkg.id;
        const subtitle = hasError
          ? state.error!
          : active
            ? (zh ? `已启用 · v${pkg.version}` : `Active · v${pkg.version}`)
            : (zh ? `独立外观包 · v${pkg.version}` : `Standalone look package · v${pkg.version}`);
        return (
          <SettingRow key={pkg.id} title={label} subtitle={subtitle}>
            <button
              type="button"
              className={active ? "ui-button ui-button-primary" : "ui-button"}
              aria-pressed={active}
              data-theme-package-toggle={pkg.id}
              data-theme-package-version={pkg.version}
              data-theme-package-error={hasError ? state.error! : undefined}
              disabled={state.loading}
              onClick={() => void selectThemePackage(active ? null : pkg.id)}
            >
              {active ? (zh ? "停用" : "Disable") : (zh ? "启用" : "Enable")}
            </button>
          </SettingRow>
        );
      })}
    </>
  );
}

export function AppearancePage({ lookEntries }: { lookEntries?: readonly SettingsIndexEntry[] } = {}) {
  const { ctx, place, go, anchor } = useSettingsShell();
  const [themes, setThemes] = useState(anchor === "themes");
  const resolvedLookEntries = appearanceLookEntries(lookEntries ?? SETTINGS_INDEX);
  const lookBlock = resolvedLookEntries[0]?.anchor ?? "look";
  const lookTitleKey = resolvedLookEntries[0]?.sectionKey ?? "settings.appearance.look";
  return <>
    <SettingsGroup label={t(lookTitleKey)} block={lookBlock}>
      <SettingsRows>
        {resolvedLookEntries.map((entry) => {
          switch (entry.id) {
            case "light-dark":
              return (
                <Fragment key={entry.id}>
                  <div data-settings-item={entry.id} className="contents">
                    <ThemeRow simple title={t(entry.labelKey)} />
                  </div>
                  <ClassicLayoutRow />
                </Fragment>
              );
            case "theme":
              return (
                <Fragment key={entry.id}>
                  <div data-settings-item={entry.id} className="contents">
                    <ThemePickerRow title={t(entry.labelKey)} open={themes} onToggle={() => setThemes((open) => !open)} />
                  </div>
                  {themes && <div data-settings-block="themes" className="p-4"><SkinPicker /></div>}
                </Fragment>
              );
            case "bubbles":
              return (
                <div key={entry.id} data-settings-item={entry.id} className="contents">
                  <ColorUserBubblesRow simple title={t(entry.labelKey)} />
                </div>
              );
          }
        })}
        <ThemePackageRows />
        {!ctx.client && <SettingsLinkRow title={t("placeLook.sidebarColor")} value={place.name} badge={<PlaceBadge place={place} size={14} />} onClick={() => go("overview", "sidebar")} data={{ "data-settings-door": "sidebar-color" }} />}
      </SettingsRows>
    </SettingsGroup>
    <CustomThemesSettings />
    <SettingsGroup label={t("settings.appearance.chat")} block="chat">
      <SettingsRows>
        {!ctx.client && <ToolCallsRow />}
        {!ctx.client && <StickersSettingsRow />}
        {ctx.advanced && <ChatWidthRow />}
        {ctx.advanced && <FontRow />}
      </SettingsRows>
    </SettingsGroup>
    {/* Simple keeps the Look card and Tool calls; the window's layout is Advanced. */}
    {ctx.advanced && <SettingsGroup label={t("settings.appearance.layout")} block="appearance">
      <SettingsRows>
        <ChromeRailRow />
        <WindowFrameRow />
        {ctx.advanced && <ShowThreadsRow />}
        {ctx.advanced && <SidebarToolsLayoutRow />}
        {ctx.advanced && <PinnedCirclesRow />}
        {ctx.advanced && <UniversalPinsRow />}
      </SettingsRows>
    </SettingsGroup>}
    {ctx.advanced && <PinnedPanelsSettings />}
  </>;
}
