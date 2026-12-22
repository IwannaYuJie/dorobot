import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import type { CloudPlanView } from "@/lib/cloud-plan";

export function proOfferAvailable(_account: CloudAccountState | null): boolean {
  return false;
}

export function useCloudPlan(): { view: CloudPlanView; account: CloudAccountState | null } | null {
  return null;
}

export function ProSettingsCard() {
  return null;
}

export function CloudPlanRow(_props: { place: "account" | "plan"; usage?: unknown; upgrade?: unknown }) {
  return null;
}

export function CloudPlanFootnote() {
  return null;
}

export function ProCompareRow() {
  return null;
}
