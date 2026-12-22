import { useState } from "react";
import { useStore } from "@/state/store";
import { track } from "@/lib/analytics";
import { cornerPopupWaits, firstReplyPending } from "@/lib/corner-popup";
import { useTwoPlaces } from "@/lib/two-places";
import { localDesktopPage } from "./onboarding/WelcomeGate";
import { TwoPlacesCard } from "./TwoPlacesCard";

export function AppNotices({ quiet = false }: { quiet?: boolean }) {
  const { state } = useStore();
  const two = useTwoPlaces();
  const [closed, setClosed] = useState(false);
  if (!localDesktopPage() || !two.suggest || closed || state.cloudHowTo || firstReplyPending(state) !== false
    || cornerPopupWaits(state, null, { quiet, idle: true })) return null;

  const { key, kind } = two.suggest;
  return <TwoPlacesCard key={key} suggest={two.suggest}
    onBring={() => { track("two_places_card", { action: "bring", kind }); return two.accept(key).then(() => setClosed(true)); }}
    onDismiss={() => { track("two_places_card", { action: "not_now", kind }); two.dismiss(key); setClosed(true); }} />;
}
