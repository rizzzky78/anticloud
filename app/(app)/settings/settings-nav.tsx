"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import {
  SETTINGS_SECTIONS,
  settingsHref,
  type SettingsSectionId,
} from "./settings-sections";

/**
 * Section navigation: a horizontally scrollable strip on narrow containers,
 * a sticky vertical list with summaries once the content area is wide.
 */
export function SettingsNav({ active }: { active: SettingsSectionId }) {
  return (
    <nav
      aria-label="Settings sections"
      className="min-w-0 @3xl/main:sticky @3xl/main:top-20"
    >
      <ul
        className={cn(
          // Narrow: edge-to-edge scroll strip under the page header.
          "-mx-4 flex snap-x gap-1 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:-mx-6 sm:px-6 [&::-webkit-scrollbar]:hidden",
          // Wide: plain vertical list.
          "@3xl/main:mx-0 @3xl/main:flex-col @3xl/main:overflow-visible @3xl/main:px-0 @3xl/main:pb-0",
        )}
      >
        {SETTINGS_SECTIONS.map(({ id, label, description, icon: Icon }) => {
          const current = id === active;
          return (
            <li key={id} className="shrink-0 snap-start">
              <Link
                href={settingsHref(id)}
                scroll={false}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "group flex min-h-10 items-center gap-2 rounded-full border px-3.5 py-2 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
                  "@3xl/main:min-h-0 @3xl/main:items-start @3xl/main:gap-3 @3xl/main:rounded-lg @3xl/main:border-transparent @3xl/main:px-3 @3xl/main:py-2.5 @3xl/main:whitespace-normal",
                  current
                    ? "border-primary/30 bg-primary/10 text-primary @3xl/main:border-transparent"
                    : "border-border/80 bg-card text-muted-foreground hover:bg-muted hover:text-foreground @3xl/main:bg-transparent",
                )}
              >
                <Icon
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0 @3xl/main:mt-0.5",
                    current ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
                  )}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span>{label}</span>
                  <span
                    className={cn(
                      "hidden text-xs leading-snug font-normal @3xl/main:block",
                      current ? "text-primary/80" : "text-muted-foreground",
                    )}
                  >
                    {description}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
