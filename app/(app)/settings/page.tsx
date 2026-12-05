import { Suspense } from "react";
import { SettingsLoading, SettingsView } from "./settings-view";

/**
 * Settings. The active section lives in `?tab=` (profile, appearance,
 * security, integrations) so each one is linkable; plain `/settings` opens
 * Profile.
 */
export default function SettingsPage() {
  return (
    <Suspense fallback={<SettingsLoading />}>
      <SettingsView />
    </Suspense>
  );
}
