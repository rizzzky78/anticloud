"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type FileViewMode = "list" | "grid";

interface ViewPreferences {
  /** File listings as a table or as cards. */
  viewMode: FileViewMode;
  /** Split file listings into date sections (true) or one merged section. */
  groupByDate: boolean;
  setViewMode: (mode: FileViewMode) => void;
  setGroupByDate: (grouped: boolean) => void;
}

/**
 * File-listing display preferences, kept in localStorage so every page,
 * navigation and refresh shows the same layout.
 *
 * `skipHydration`: the server always renders the defaults, so the saved
 * values are applied after hydration (`useViewPreferences.persist.rehydrate()`
 * in an effect) instead of causing a hydration mismatch.
 */
export const useViewPreferences = create<ViewPreferences>()(
  persist(
    (set) => ({
      viewMode: "list",
      groupByDate: true,
      setViewMode: (viewMode) => set({ viewMode }),
      setGroupByDate: (groupByDate) => set({ groupByDate }),
    }),
    {
      name: "anticloud-view-preferences",
      version: 1,
      storage: createJSONStorage(() => localStorage),
      partialize: ({ viewMode, groupByDate }) => ({ viewMode, groupByDate }),
      skipHydration: true,
    },
  ),
);
