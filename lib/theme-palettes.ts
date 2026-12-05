// Color palettes, chosen separately for light and dark mode.
// Ids must match the `data-palette-*` / `data-preview` blocks in app/globals.css.

export type ThemeMode = "light" | "dark";

export interface ThemePalette {
  id: string;
  label: string;
  description: string;
}

export const DEFAULT_PALETTE = "default";

export const THEME_PALETTES: Record<ThemeMode, readonly ThemePalette[]> = {
  light: [
    { id: "default", label: "Classic", description: "Google Blue on cool gray" },
    { id: "daylight", label: "Daylight", description: "High contrast, cobalt accents" },
    { id: "graphite", label: "Graphite", description: "Monochrome, distraction-free" },
    { id: "evergreen", label: "Evergreen", description: "Emerald on mint gray" },
    { id: "iris", label: "Iris", description: "Violet on lavender tint" },
    { id: "rosewood", label: "Rosewood", description: "Rose on warm white" },
    { id: "sandstone", label: "Sandstone", description: "Amber on warm paper" },
  ],
  dark: [
    { id: "default", label: "Classic", description: "Soft blue on charcoal" },
    { id: "midnight", label: "Midnight", description: "Sky blue on deep navy" },
    { id: "graphite", label: "Graphite", description: "Monochrome, distraction-free" },
    { id: "evergreen", label: "Evergreen", description: "Mint on forest" },
    { id: "iris", label: "Iris", description: "Lavender on deep violet" },
    { id: "rosewood", label: "Rosewood", description: "Blush on dark wine" },
    { id: "sandstone", label: "Sandstone", description: "Gold on warm umber" },
  ],
};

export const paletteStorageKey = (mode: ThemeMode) => `anticloud-palette-${mode}`;
export const paletteAttribute = (mode: ThemeMode) => `data-palette-${mode}`;

export function isPaletteId(mode: ThemeMode, id: unknown): id is string {
  return typeof id === "string" && THEME_PALETTES[mode].some((p) => p.id === id);
}

/** Apply a palette to <html> and persist it. */
export function applyPalette(mode: ThemeMode, id: string) {
  if (!isPaletteId(mode, id)) return;
  const root = document.documentElement;
  if (id === DEFAULT_PALETTE) root.removeAttribute(paletteAttribute(mode));
  else root.setAttribute(paletteAttribute(mode), id);
  try {
    localStorage.setItem(paletteStorageKey(mode), id);
  } catch {
    // Storage blocked (private mode): palette still applies for this page.
  }
}

/** Read the active palette from <html>. */
export function readPalette(mode: ThemeMode): string {
  const id = document.documentElement.getAttribute(paletteAttribute(mode));
  return isPaletteId(mode, id) ? id : DEFAULT_PALETTE;
}

/**
 * Inline pre-hydration script: restores saved palettes before first paint so
 * there is no flash of the default palette. Only known ids are applied.
 */
export const paletteInitScript = `(function(){try{var d=document.documentElement,v=${JSON.stringify(
  Object.fromEntries(
    (Object.keys(THEME_PALETTES) as ThemeMode[]).map((m) => [
      m,
      THEME_PALETTES[m].map((p) => p.id).filter((id) => id !== DEFAULT_PALETTE),
    ]),
  ),
)};for(var m in v){var id=localStorage.getItem("anticloud-palette-"+m);if(id&&v[m].indexOf(id)>-1)d.setAttribute("data-palette-"+m,id)}}catch(e){}})()`;
