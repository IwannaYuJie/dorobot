import { useContext, useMemo } from "react";
import { navigationSlotContext, useNavigationState } from "@/shell/navigation";
import type { SettingsPageId } from "../settings-index";
import { SettingsShellContext } from "../settings-shell";
import { AccountPage, PlanPage } from "./AccountPages";
import { AppPage, AppearancePage, GeneralPage } from "./AppPages";
import { DataPage, ImportExportPage, InstallationsPage, PeoplePage, SpendingPage, VaultPage } from "./DataPages";
import { ImpressionProfilePage } from "./ImpressionProfilePage";
import { PhonePage } from "./PhonePage";
import { AiPage, BotsPage, DesktopsPage, OverviewPage } from "./PlacePages";

const PAGES: Record<SettingsPageId, () => React.ReactNode> = {
  overview: OverviewPage,
  phone: PhonePage,
  ai: AiPage,
  bots: BotsPage,
  desktops: DesktopsPage,
  vault: VaultPage,
  usage: SpendingPage,
  transfer: ImportExportPage,
  data: DataPage,
  people: PeoplePage,
  installations: InstallationsPage,
  account: AccountPage,
  impression: ImpressionProfilePage,
  plan: PlanPage,
  app: AppPage,
  general: GeneralPage,
  appearance: AppearancePage,
};

export function SettingsPageBody({ page }: { page: SettingsPageId }) {
  const shell = useContext(SettingsShellContext);
  const navContext = useMemo(
    () => (shell ? navigationSlotContext(shell.ctx) : undefined),
    [shell?.ctx.advanced, shell?.ctx.client, shell?.ctx.desktop],
  );
  const navigation = useNavigationState(navContext);
  const Page = PAGES[page];
  if (page === "appearance") {
    const lookIds = navigation.lookEntries.map((entry) => entry.id).join(",");
    const lookTerms = navigation.lookEntries.flatMap((entry) => entry.synonyms ?? []).join(",");
    return (
      <div
        className="contents"
        data-navigation-source={navigation.source}
        data-navigation-version={navigation.version ?? "builtin"}
        data-navigation-look-ids={lookIds}
        data-navigation-look-terms={lookTerms}
      >
        <AppearancePage lookEntries={navigation.lookEntries} />
      </div>
    );
  }
  return <Page />;
}
