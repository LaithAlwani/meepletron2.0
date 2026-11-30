"use client";

import { useCallback, useEffect, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { formatPlayTime } from "@/lib/format";

export type BggHit = {
  bggId: string;
  name: string;
  year: string | null;
  thumbUrl: string | null;
  minPlayers: number | null;
  maxPlayers: number | null;
  minPlayTime: number | null;
  maxPlayTime: number | null;
  rating: number | null;
};

type BggBasic = Pick<BggHit, "bggId" | "name" | "year">;

/** "2–4 players · 60–90 min · 2016" from a BGG hit's details. */
export function bggDetail(h: BggHit): string {
  const players =
    h.minPlayers && h.maxPlayers
      ? h.minPlayers === h.maxPlayers
        ? `${h.minPlayers} players`
        : `${h.minPlayers}–${h.maxPlayers} players`
      : null;
  return [
    players,
    formatPlayTime(h.minPlayTime ?? undefined, h.maxPlayTime ?? undefined),
    h.year,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Where a BGG hit routes to: the "request this game" page, which previews the
 * game (info + rating) and lets the user ask us to add it. The title/cover ride
 * along so the page can show the game while the full details load.
 */
export function bggRequestHref(hit: BggHit): string {
  const params = new URLSearchParams({ title: hit.name });
  if (hit.thumbUrl) params.set("cover", hit.thumbUrl);
  return `/boardgames/request/${hit.bggId}?${params.toString()}`;
}

/** Hits enriched per page — one BGG /thing call (its max is 20 ids). */
const PAGE = 20;
/** Bare hits fetched per search (the server caps this too). */
const MAX_HITS = 300;

/**
 * One search per term per tab. Every caller asks for the same shape (all bare
 * hits + the first page enriched), so the nav dropdown's search is reused as-is
 * by "See all results", and pages already loaded survive a Back navigation —
 * each one an action call we don't pay for twice.
 */
type Entry = { hits: BggHit[]; more: BggBasic[] };
const cache = new Map<string, Entry>();
const CACHE_LIMIT = 30;

function remember(term: string, entry: Entry) {
  cache.delete(term);
  cache.set(term, entry);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

/**
 * Debounced "not in our library yet" search against BoardGameGeek. Returns hits
 * for the current term only (stale terms yield []), optionally excluding bgg ids
 * already shown from the local catalogue. `pending` is true while a search for
 * the current term is still in flight, so callers can hold off on an empty
 * state. Results come 20 at a time: `loadMore` enriches the next page of the
 * hits the search already found (no new search).
 */
export function useBggSearch(
  term: string,
  exclude?: Set<string>,
): {
  results: BggHit[];
  pending: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
} {
  const trimmed = term.trim();
  const searching = trimmed.length >= 2;
  const bggSearch = useAction(api.bgg.search);
  const bggDetails = useAction(api.bgg.details);
  const [state, setState] = useState<{ term: string; entry: Entry }>({
    term: "",
    entry: { hits: [], more: [] },
  });
  const [loadingFor, setLoadingFor] = useState<string | null>(null);

  useEffect(() => {
    if (!searching) return;
    let cancelled = false;
    const cached = cache.get(trimmed);
    // Cached: no debounce needed, but still set outside the effect body.
    const t = setTimeout(
      async () => {
        if (cached) {
          if (!cancelled) setState({ term: trimmed, entry: cached });
          return;
        }
        let entry: Entry = { hits: [], more: [] };
        try {
          entry = await bggSearch({ term: trimmed, max: MAX_HITS, enrich: PAGE });
          remember(trimmed, entry);
        } catch {
          /* degrade to no BGG results */
        }
        if (!cancelled) setState({ term: trimmed, entry });
      },
      cached ? 0 : 650,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [trimmed, searching, bggSearch]);

  const settled = state.term === trimmed;
  const entry = settled ? state.entry : null;
  const loadingMore = loadingFor === trimmed;

  const loadMore = useCallback(() => {
    if (!entry || entry.more.length === 0 || loadingMore) return;
    const forTerm = trimmed;
    const page = entry.more.slice(0, PAGE);
    setLoadingFor(forTerm);
    void (async () => {
      let hits: BggHit[];
      try {
        hits = await bggDetails({ hits: page });
      } catch {
        hits = [];
      }
      // On failure still show the bare names, so paging can't get stuck.
      if (hits.length === 0)
        hits = page.map((b) => ({
          ...b,
          thumbUrl: null,
          minPlayers: null,
          maxPlayers: null,
          minPlayTime: null,
          maxPlayTime: null,
          rating: null,
        }));
      const next: Entry = {
        hits: [...entry.hits, ...hits],
        more: entry.more.slice(page.length),
      };
      remember(forTerm, next);
      setState((s) => (s.term === forTerm ? { term: forTerm, entry: next } : s));
      setLoadingFor((f) => (f === forTerm ? null : f));
    })();
  }, [entry, loadingMore, trimmed, bggDetails]);

  const results = !entry
    ? []
    : exclude
      ? entry.hits.filter((h) => !exclude.has(h.bggId))
      : entry.hits;
  return {
    results,
    pending: searching && !settled,
    hasMore: !!entry && entry.more.length > 0,
    loadingMore,
    loadMore,
  };
}
