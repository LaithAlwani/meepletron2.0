"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SORT, isGameSort, type GameSortKey } from "@/convex/lib/gameSort";

export type TimeFilter = "quick" | "standard" | "epic";

export type LibraryFilterState = {
  players: number | null;
  time: TimeFilter | null;
  hasExpansions: boolean;
  chatOnly: boolean;
  categories: string[];
  mechanics: string[];
};

export const EMPTY_FILTERS: LibraryFilterState = {
  players: null,
  time: null,
  hasExpansions: false,
  chatOnly: false,
  categories: [],
  mechanics: [],
};

// Persisted per tab so the /boardgames rows and the /boardgames/all grid share
// the same search + filters — "View all" carries your context across. Callers
// with an independent list (e.g. a collection status page) pass their own key.
const DEFAULT_KEY = "library-filters-v1";

/** Convex args for games.libraryGames / games.libraryCount (empties omitted). */
export function toLibraryArgs(term: string, f: LibraryFilterState) {
  return {
    term: term.trim() || undefined,
    players: f.players ?? undefined,
    time: f.time ?? undefined,
    hasExpansions: f.hasExpansions || undefined,
    chatOnly: f.chatOnly || undefined,
    categories: f.categories.length ? f.categories : undefined,
    mechanics: f.mechanics.length ? f.mechanics : undefined,
  };
}

export function countActiveFilters(f: LibraryFilterState): number {
  // chatOnly is deliberately excluded: it has its own always-visible toggle
  // (ChatReadyToggle + the drawer chip) and is on by default when browsing, so
  // counting it would wrongly flip the page into "Results"/active-filters mode.
  return (
    (f.players ? 1 : 0) +
    (f.time ? 1 : 0) +
    (f.hasExpansions ? 1 : 0) +
    f.categories.length +
    f.mechanics.length
  );
}

/**
 * Shared search-term + filter state for a game list. The term comes from the
 * URL (?q=…); the filters are persisted to sessionStorage, so navigating away
 * and back (or "View all") keeps your context — which also lets scroll
 * restoration reconstruct the exact same list. Pass a `storageKey` for an
 * independent list (e.g. one collection status) and a `defaultSort` to override
 * the library default. Exposes a ready-made Convex-args object.
 */
export function useLibraryFilters(
  storageKey: string = DEFAULT_KEY,
  defaultSort: GameSortKey = DEFAULT_SORT,
  // The search term, from the URL (?q=…) — the nav search deep-links straight
  // to results. Read through on every render rather than copied into state:
  // these pages have no search box of their own, and a term held in state
  // outlives the navigation that changed it, so the previous search's results
  // stay on screen.
  urlTerm?: string,
  // Whether chat-ready starts on. The public browse (/boardgames, /all) passes
  // true so it surfaces only games Meepletron can chat about; the personal
  // collection lists leave it false so they show everything you own.
  defaultChatOnly: boolean = false,
) {
  const KEY = storageKey;
  const term = urlTerm?.trim() ?? "";
  const [filters, setFilters] = useState<LibraryFilterState>(() => ({
    ...EMPTY_FILTERS,
    chatOnly: defaultChatOnly,
  }));
  const [sort, setSort] = useState<GameSortKey>(defaultSort);
  const [hydrated, setHydrated] = useState(false);
  // The last search term these filters were applied to (persisted with them).
  // A *new* term turns chat-ready off: someone searching by name wants the game
  // whether or not it has a rulebook yet, and BGG hits only show with it off.
  // Toggling it back on sticks for that term, Back navigation included.
  const termRef = useRef(term);
  const [seenTerm, setSeenTerm] = useState("");
  useEffect(() => {
    termRef.current = term;
  });

  // Hydrate once from the persisted snapshot. Deferred a frame so we don't call
  // setState synchronously in the effect body (avoids cascading renders and a
  // hydration mismatch — server + first client render both start empty).
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      let lastTerm = "";
      try {
        const raw = sessionStorage.getItem(KEY);
        if (raw) {
          const s = JSON.parse(raw) as {
            filters?: Partial<LibraryFilterState>;
            sort?: string;
            term?: string;
          };
          lastTerm = s.term ?? "";
          if (s.filters)
            setFilters({ ...EMPTY_FILTERS, chatOnly: defaultChatOnly, ...s.filters });
          if (s.sort && isGameSort(s.sort)) setSort(s.sort);
        }
      } catch {
        /* ignore malformed state */
      }
      // Applied here rather than in the effect below so the first query after
      // hydration already has it — no chat-only round trip in between.
      const t = termRef.current;
      if (t && t !== lastTerm)
        setFilters((f) => (f.chatOnly ? { ...f, chatOnly: false } : f));
      setSeenTerm(t);
      setHydrated(true);
    });
    return () => cancelAnimationFrame(id);
  }, [KEY, defaultChatOnly]);

  // A new term arriving while mounted (searching again from the nav) —
  // adjusted during render, React's pattern for state derived from a prop.
  if (hydrated && term !== seenTerm) {
    setSeenTerm(term);
    if (term && filters.chatOnly) setFilters({ ...filters, chatOnly: false });
  }

  // Persist filters + sort after hydration. The term itself lives in the URL;
  // it's stored only as "already handled" for the rule above.
  useEffect(() => {
    if (!hydrated) return;
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ filters, sort, term }));
    } catch {
      /* storage unavailable */
    }
  }, [KEY, filters, sort, term, hydrated]);

  const args = useMemo(() => toLibraryArgs(term, filters), [term, filters]);
  const activeCount = countActiveFilters(filters);
  const searching = term.length >= 2;

  return {
    term,
    searching,
    filters,
    setFilters,
    sort,
    setSort,
    // "Clear all" returns to the baseline — which keeps chat-ready on when
    // browsing (its own toggle flips it off), not reveal non-chat-ready games.
    clear: () => setFilters({ ...EMPTY_FILTERS, chatOnly: defaultChatOnly }),
    args,
    activeCount,
    hydrated,
  };
}
