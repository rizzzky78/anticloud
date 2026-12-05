import { CircleUser, Palette, Plug, ShieldCheck, type LucideIcon } from "lucide-react";

export type SettingsSectionId = "profile" | "appearance" | "security" | "integrations";

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  label: string;
  /** One-line summary shown in the wide navigation and as the section intro. */
  description: string;
  icon: LucideIcon;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: "profile",
    label: "Profile",
    description: "Your picture, name and account details.",
    icon: CircleUser,
  },
  {
    id: "appearance",
    label: "Appearance",
    description: "Color mode and palettes for light and dark.",
    icon: Palette,
  },
  {
    id: "security",
    label: "Security",
    description: "Password, two-factor and signed-in devices.",
    icon: ShieldCheck,
  },
  {
    id: "integrations",
    label: "Integrations",
    description: "Services connected to your account.",
    icon: Plug,
  },
];

export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "profile";

function isSectionId(value: string | null): value is SettingsSectionId {
  return !!value && SETTINGS_SECTIONS.some((s) => s.id === value);
}

/**
 * Section for the current URL: `?tab=<id>` when valid; the Google consent
 * round-trip (`?drive=…`) lands on Integrations; otherwise the default.
 */
export function resolveSettingsSection(
  params: Pick<URLSearchParams, "get" | "has">,
): SettingsSectionId {
  const tab = params.get("tab");
  if (isSectionId(tab)) return tab;
  if (params.has("drive")) return "integrations";
  return DEFAULT_SETTINGS_SECTION;
}

export function settingsHref(id: SettingsSectionId): string {
  return `/settings?tab=${id}`;
}
