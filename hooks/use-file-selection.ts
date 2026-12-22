"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Keys typed here belong to the element (text entry, menus, open dialogs). */
const OWNS_KEYS =
  "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='menu'], [role='listbox'], [role='dialog'], [role='alertdialog']";
/** While one of these is open, list shortcuts stay quiet. */
const OVERLAY = "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']";

type NavKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End";
const NAV_KEYS = new Set<string>(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

interface FileSelectionOptions {
  /** Loaded items in display order. */
  ids: string[];
  /** Element holding the items (`data-file-id` on each). */
  containerRef: RefObject<HTMLElement | null>;
  viewMode: "list" | "grid";
  onOpen: (id: string) => void;
  /** Delete key with a selection. */
  onDelete: () => void;
  /** F2 on the focused (or only selected) item. */
  onRename: (id: string) => void;
  onUpload: () => void;
  onHelp: () => void;
}

const isCoarsePointer = () =>
  typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

/**
 * Explorer-style selection for the file list: click selects, Ctrl/Cmd+click
 * toggles, Shift+click selects a range, double-click opens. Arrow keys move a
 * roving focus (Shift extends, Ctrl moves without selecting), Space toggles,
 * Enter opens, Ctrl+A / Esc / Delete / F2 / U / ? act on the list. On touch
 * screens a tap opens, or toggles once something is selected.
 */
export function useFileSelection(options: FileSelectionOptions) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const anchorRef = useRef<string | null>(null);
  // The document listener is registered once and reads the latest values here.
  const latest = useRef({ options, selectedIds, focusedId });
  useLayoutEffect(() => {
    latest.current = { options, selectedIds, focusedId };
  });

  const itemEl = (id: string) =>
    latest.current.options.containerRef.current?.querySelector<HTMLElement>(
      `[data-file-id="${CSS.escape(id)}"]`,
    ) ?? null;

  const focusItem = (id: string) => {
    setFocusedId(id);
    itemEl(id)?.focus();
  };

  /** Ids from the anchor to `id`, inclusive, in display order. */
  const rangeTo = (id: string): string[] => {
    const { ids } = latest.current.options;
    const from = ids.indexOf(anchorRef.current ?? id);
    const to = ids.indexOf(id);
    if (from < 0 || to < 0) return [id];
    return ids.slice(Math.min(from, to), Math.max(from, to) + 1);
  };

  const toggle = (id: string, checked: boolean) => {
    anchorRef.current = id;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const selectOnly = (id: string) => {
    anchorRef.current = id;
    setSelectedIds(new Set([id]));
  };

  /**
   * The item a navigation key lands on. Grid Up/Down picks the nearest card in
   * the next visual row, so it also crosses date sections of other widths.
   */
  const neighbor = (fromId: string | null, key: NavKey): string | null => {
    const { ids, viewMode } = latest.current.options;
    if (ids.length === 0) return null;
    const index = fromId ? ids.indexOf(fromId) : -1;
    if (index < 0 || key === "Home") return ids[0];
    if (key === "End") return ids[ids.length - 1];
    const step =
      viewMode === "list"
        ? key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0
        : key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
    if (step !== 0) return ids[Math.min(ids.length - 1, Math.max(0, index + step))];
    if (viewMode === "list") return ids[index];

    const from = itemEl(ids[index])?.getBoundingClientRect();
    if (!from) return ids[index];
    const down = key === "ArrowDown";
    const centerX = from.left + from.width / 2;
    let best = ids[index];
    let bestScore = Infinity;
    // ponytail: O(n) layout reads per key press; fine for the few thousand
    // rows a list loads, revisit with a column count if lists grow past that.
    for (const id of ids) {
      const rect = itemEl(id)?.getBoundingClientRect();
      if (!rect) continue;
      const gap = down ? rect.top - from.bottom : from.top - rect.bottom;
      if (gap < -1) continue;
      const score = gap * 1000 + Math.abs(rect.left + rect.width / 2 - centerX);
      if (score < bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  };

  const onItemClick = (id: string, e: React.MouseEvent) => {
    // The second click of a double-click opens (see onItemDoubleClick).
    if (e.detail > 1) return;
    focusItem(id);
    if (e.shiftKey) {
      const range = rangeTo(id);
      setSelectedIds((prev) =>
        e.ctrlKey || e.metaKey ? new Set([...prev, ...range]) : new Set(range),
      );
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      toggle(id, !latest.current.selectedIds.has(id));
      return;
    }
    if (isCoarsePointer()) {
      if (latest.current.selectedIds.size > 0) toggle(id, !latest.current.selectedIds.has(id));
      else latest.current.options.onOpen(id);
      return;
    }
    selectOnly(id);
  };

  const onItemDoubleClick = (id: string) => {
    selectOnly(id);
    latest.current.options.onOpen(id);
  };

  const clearSelection = () => setSelectedIds(new Set());

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(OWNS_KEYS) || document.querySelector(OVERLAY)) return;
      const { options: opts, selectedIds: selected, focusedId: focused } = latest.current;
      const ctrl = e.ctrlKey || e.metaKey;
      const inList = !!target && !!opts.containerRef.current?.contains(target);
      // Elsewhere (checkboxes, menu buttons, links) Space/Enter keep their own meaning.
      const onItem = inList && !!target?.matches("[data-file-id]");
      const current = focused && opts.ids.includes(focused) ? focused : null;

      if (NAV_KEYS.has(e.key)) {
        if (!inList && target && target !== document.body) return;
        const next = neighbor(current, e.key as NavKey);
        if (!next) return;
        e.preventDefault();
        if (!current) anchorRef.current = next;
        focusItem(next);
        if (e.shiftKey) setSelectedIds(new Set(rangeTo(next)));
        else if (!ctrl) selectOnly(next);
        return;
      }

      if (ctrl && e.key.toLowerCase() === "a") {
        if (opts.ids.length === 0) return;
        e.preventDefault();
        setSelectedIds(new Set(opts.ids));
        return;
      }
      if (ctrl) return;

      switch (e.key) {
        case " ":
          if (!onItem || !current) return;
          e.preventDefault();
          toggle(current, !selected.has(current));
          return;
        case "Enter":
          if (!onItem || !current) return;
          e.preventDefault();
          opts.onOpen(current);
          return;
        case "Escape":
          if (selected.size === 0) return;
          e.preventDefault();
          clearSelection();
          return;
        case "Delete":
          if (selected.size === 0) return;
          e.preventDefault();
          opts.onDelete();
          return;
        case "F2": {
          const only = selected.size === 1 ? [...selected][0] : null;
          const id = only ?? current;
          if (!id) return;
          e.preventDefault();
          opts.onRename(id);
          return;
        }
        case "u":
        case "U":
          if (e.shiftKey) return;
          e.preventDefault();
          opts.onUpload();
          return;
        case "?":
          e.preventDefault();
          opts.onHelp();
          return;
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // Reads everything through `latest`, so it never needs re-binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    selectedIds,
    setSelectedIds,
    clearSelection,
    toggle,
    focusedId,
    setFocusedId,
    onItemClick,
    onItemDoubleClick,
  };
}
