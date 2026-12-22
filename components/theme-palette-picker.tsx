"use client";

import { useState } from "react";
import { useTheme } from "next-themes";
import { Check, Laptop, Moon, Sun } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  DEFAULT_PALETTE,
  THEME_PALETTES,
  applyPalette,
  readPalette,
  type ThemeMode,
  type ThemePalette,
} from "@/lib/theme-palettes";
import { useClientValue, useMounted } from "@/hooks/use-client-value";

const MODES = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Laptop },
] as const;

/** Miniature app shell rendered with the palette's own tokens. */
function PalettePreview({ mode, id }: { mode: ThemeMode; id: string }) {
  return (
    <div
      data-preview={`${mode}-${id}`}
      aria-hidden
      className="flex h-16 w-full overflow-hidden rounded-md border bg-background text-foreground"
    >
      <div className="flex w-1/3 flex-col gap-1 border-r border-sidebar-border bg-sidebar p-1.5">
        <span className="h-1.5 w-3/4 rounded-full bg-sidebar-primary" />
        <span className="h-2 w-full rounded-full bg-sidebar-accent" />
        <span className="h-1.5 w-2/3 rounded-full bg-muted-foreground/30" />
      </div>
      <div className="flex flex-1 flex-col gap-1 p-1.5">
        <div className="flex flex-1 flex-col justify-center gap-1 rounded-sm border bg-card px-1.5">
          <span className="h-1.5 w-4/5 rounded-full bg-foreground/70" />
          <span className="h-1.5 w-1/2 rounded-full bg-muted-foreground/40" />
        </div>
        <div className="flex gap-1">
          <span className="h-2 w-1/2 rounded-sm bg-primary" />
          <span className="h-2 w-1/3 rounded-sm bg-accent" />
        </div>
      </div>
    </div>
  );
}

function PaletteGroup({
  mode,
  selected,
  active,
  onSelect,
}: {
  mode: ThemeMode;
  selected: string;
  active: boolean;
  onSelect: (id: string) => void;
}) {
  const Icon = mode === "light" ? Sun : Moon;
  const title = mode === "light" ? "Light theme" : "Dark theme";
  return (
    <section className="space-y-2.5">
      <div className="flex items-center gap-2">
        <Icon aria-hidden className="size-4 text-muted-foreground" />
        <h4 id={`palette-${mode}`} className="text-sm font-medium">
          {title}
        </h4>
        {active && (
          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
            Active
          </Badge>
        )}
      </div>
      <div
        role="radiogroup"
        aria-labelledby={`palette-${mode}`}
        className="grid grid-cols-2 gap-2 @md/main:grid-cols-3 @3xl/main:grid-cols-3 @5xl/main:grid-cols-4"
      >
        {THEME_PALETTES[mode].map((p: ThemePalette) => {
          const checked = selected === p.id;
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={checked}
              title={p.description}
              onClick={() => onSelect(p.id)}
              className={cn(
                "group relative flex cursor-pointer flex-col gap-1.5 rounded-lg border p-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                checked
                  ? "border-primary ring-1 ring-primary/30"
                  : "border-border hover:bg-muted/40",
              )}
            >
              <PalettePreview mode={mode} id={p.id} />
              <span className="flex items-center justify-between gap-1 px-0.5">
                <span
                  className={cn(
                    "truncate text-xs font-medium",
                    checked ? "text-primary" : "text-foreground",
                  )}
                >
                  {p.label}
                </span>
                {checked && <Check className="size-3.5 shrink-0 text-primary" />}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Appearance controls: color mode (light/dark/system) plus an independent
 * palette for each mode, so "System" can switch between two chosen palettes.
 */
export function ThemePalettePicker() {
  const { theme, resolvedTheme, setTheme } = useTheme();
  const mounted = useMounted();
  // <html> attributes are set pre-hydration; a pick made here overrides them.
  const light = useClientValue(() => readPalette("light"), DEFAULT_PALETTE);
  const dark = useClientValue(() => readPalette("dark"), DEFAULT_PALETTE);
  const [picked, setPicked] = useState<Partial<Record<ThemeMode, string>>>({});
  const palettes: Record<ThemeMode, string> = { light, dark, ...picked };

  const select = (mode: ThemeMode, id: string) => {
    applyPalette(mode, id);
    setPicked((prev) => ({ ...prev, [mode]: id }));
  };

  const currentMode = mounted ? theme : undefined;

  return (
    <div className="space-y-6">
      <div
        role="radiogroup"
        aria-label="Color mode"
        className="grid grid-cols-3 gap-2 @xl/main:max-w-md"
      >
        {MODES.map(({ value, label, icon: Icon }) => {
          const checked = currentMode === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={checked}
              onClick={() => setTheme(value)}
              className={cn(
                "flex min-h-14 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border py-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                checked
                  ? "border-primary bg-primary/8 text-primary ring-1 ring-primary/30"
                  : "border-border bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
              )}
            >
              <Icon className="size-4" />
              {label}
            </button>
          );
        })}
      </div>

      {(["light", "dark"] as const).map((mode) => (
        <PaletteGroup
          key={mode}
          mode={mode}
          selected={palettes[mode]}
          active={mounted && resolvedTheme === mode}
          onSelect={(id) => select(mode, id)}
        />
      ))}
    </div>
  );
}
