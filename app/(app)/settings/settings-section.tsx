import type { SettingsSectionMeta } from "./settings-sections";

/** Card styling shared by every settings card, matching the rest of the app. */
export const SETTINGS_CARD_CLASS = "border border-border/80 shadow-xs";

/** One settings panel: a titled, described section holding a stack of cards. */
export function SettingsSection({
  section,
  children,
}: {
  section: SettingsSectionMeta;
  children: React.ReactNode;
}) {
  const titleId = `settings-${section.id}-title`;
  return (
    <section
      id={`settings-${section.id}`}
      aria-labelledby={titleId}
      className="flex w-full max-w-4xl min-w-0 flex-col gap-4 sm:gap-5"
    >
      <header className="flex flex-col gap-1 border-b border-border/80 pb-4">
        <h2
          id={titleId}
          tabIndex={-1}
          className="text-lg font-semibold tracking-tight outline-none"
        >
          {section.label}
        </h2>
        <p className="text-sm text-pretty text-muted-foreground">
          {section.description}
        </p>
      </header>
      {children}
    </section>
  );
}
