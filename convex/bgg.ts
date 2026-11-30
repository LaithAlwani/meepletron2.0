import { v, ConvexError } from "convex/values";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { bggStatsValidator } from "./lib/bggStats";
import { bggSortKeys } from "./lib/gameSort";
import type { Doc, Id } from "./_generated/dataModel";
import {
  parseItem,
  parseFullItem,
  parseItemType,
  parseExpansionParents,
  decodeEntities,
} from "./lib/bggThing";

const BGG_USER_AGENT = "Meepletron/1.0 (board game rules assistant)";

export type BggPreview = {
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

/** A bare BGG search hit — what the name search returns before enrichment. */
export type BggBasic = { bggId: string; name: string; year: string | null };

/** BGG's /thing endpoint takes at most 20 ids per call. */
export const BGG_PAGE_SIZE = 20;
/**
 * Most search hits we hand back. BGG returns every match in one response (no
 * paging), so a short term can match thousands; past a few hundred nobody is
 * scrolling, and this keeps the action's response small.
 */
const MAX_SEARCH_HITS = 300;
/** Longest search term we send to BGG — no game title needs more. */
const MAX_TERM_LENGTH = 100;
/** A BGG id as BGG issues them: digits only. */
const BGG_ID = /^\d{1,9}$/;

const bggBasicValidator = v.object({
  bggId: v.string(),
  name: v.string(),
  year: v.union(v.string(), v.null()),
});

function bggHeaders(): Record<string, string> | null {
  const token = process.env.BGG_API_TOKEN;
  if (!token) return null;
  return { "User-Agent": BGG_USER_AGENT, Authorization: `Bearer ${token}` };
}

/**
 * Exact title first, then titles starting with the term, then titles with it
 * as a whole word, then the rest — each band in BGG's own order. BGG's search
 * order is close to arbitrary, so without this the game you typed can sit
 * hundreds of rows down.
 */
function rankHits(hits: BggBasic[], term: string): BggBasic[] {
  const q = term.toLowerCase();
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`);
  const band = (name: string) => {
    const n = name.toLowerCase();
    if (n === q) return 0;
    if (n.startsWith(q)) return 1;
    if (word.test(n)) return 2;
    return 3;
  };
  return hits
    .map((h, i) => ({ h, i, b: band(h.name) }))
    .sort((a, b) => a.b - b.b || a.i - b.i)
    .map((x) => x.h);
}

/** One batched /thing call (≤ 20 ids) for covers + basic details. */
async function enrich(
  hits: BggBasic[],
  headers: Record<string, string>,
): Promise<BggPreview[]> {
  const details = new Map<string, Omit<BggPreview, "bggId" | "name" | "year">>();
  if (hits.length > 0) {
    try {
      const ids = hits.map((f) => f.bggId).join(",");
      const thing = await fetch(
        `https://boardgamegeek.com/xmlapi2/thing?id=${ids}&stats=1`,
        { headers },
      );
      if (thing.ok) {
        const thingXml = await thing.text();
        for (const m of thingXml.matchAll(/<item [\s\S]*?<\/item>/g)) {
          const block = m[0];
          const id = block.match(/<item[^>]*\bid="(\d+)"/)?.[1];
          if (!id) continue;
          const full = parseFullItem(block);
          const stats = parseItem(block);
          const thumb = block.match(/<thumbnail>([^<]+)<\/thumbnail>/)?.[1];
          details.set(id, {
            thumbUrl: thumb ? decodeEntities(thumb).trim() : (full.imageUrl ?? null),
            minPlayers: full.minPlayers ?? null,
            maxPlayers: full.maxPlayers ?? null,
            minPlayTime: full.minPlayTime ?? null,
            maxPlayTime: full.maxPlayTime ?? null,
            rating: stats.rating ?? null,
          });
        }
      }
    } catch {
      // details are best-effort — fall back to name/year only
    }
  }
  return hits.map((f) => {
    const d = details.get(f.bggId);
    return {
      ...f,
      thumbUrl: d?.thumbUrl ?? null,
      minPlayers: d?.minPlayers ?? null,
      maxPlayers: d?.maxPlayers ?? null,
      minPlayTime: d?.minPlayTime ?? null,
      maxPlayTime: d?.maxPlayTime ?? null,
      rating: d?.rating ?? null,
    };
  });
}

/**
 * Search BoardGameGeek by name for the "not in our library yet" results.
 * Returns the first `enrich` hits with covers + details (one batched /thing
 * call) plus the bare id/name/year of up to `max` hits in total, so the caller
 * can page through the rest with `details` without re-running the search.
 * Public; degrades to an empty result on any failure. The full metadata +
 * stored cover happen on import.
 */
export const search = action({
  args: {
    term: v.string(),
    /** Hits to return in total (bare). Default 12; capped at MAX_SEARCH_HITS. */
    max: v.optional(v.number()),
    /** How many of the first hits to enrich. Default 12; capped at 20. */
    enrich: v.optional(v.number()),
  },
  handler: async (
    _ctx,
    args,
  ): Promise<{ hits: BggPreview[]; more: BggBasic[] }> => {
    const empty = { hits: [], more: [] };
    const q = args.term.trim().slice(0, MAX_TERM_LENGTH);
    if (q.length < 2) return empty;
    const headers = bggHeaders();
    if (!headers) return empty;
    const max = Math.max(1, Math.min(args.max ?? 12, MAX_SEARCH_HITS));
    const enrichCount = Math.max(0, Math.min(args.enrich ?? 12, BGG_PAGE_SIZE, max));
    try {
      const res = await fetch(
        `https://boardgamegeek.com/xmlapi2/search?query=${encodeURIComponent(
          q,
        )}&type=boardgame,boardgameexpansion`,
        { headers },
      );
      if (!res.ok) return empty;
      const xml = await res.text();
      const seen = new Set<string>();
      const found: BggBasic[] = [];
      for (const m of xml.matchAll(/<item\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/item>/g)) {
        const bggId = m[1];
        if (seen.has(bggId)) continue;
        const inner = m[2];
        const name = inner.match(/<name\b[^>]*\bvalue="([^"]*)"/)?.[1];
        if (!name) continue;
        const yearRaw = inner.match(/<yearpublished\b[^>]*\bvalue="([^"]*)"/)?.[1];
        seen.add(bggId);
        found.push({
          bggId,
          name: decodeEntities(name),
          year: yearRaw && yearRaw !== "0" ? yearRaw : null,
        });
      }
      // Rank across *all* matches before capping, so a well-known title isn't
      // cut off just because BGG listed it late.
      const ranked = rankHits(found, q).slice(0, max);
      const hits = await enrich(ranked.slice(0, enrichCount), headers);
      return { hits, more: ranked.slice(enrichCount) };
    } catch {
      return empty;
    }
  },
});

/**
 * Covers + basic details for the next page of hits from `search` (≤ 20 per
 * call — one /thing request). The caller already has id/name/year.
 */
export const details = action({
  args: { hits: v.array(bggBasicValidator) },
  handler: async (_ctx, { hits }): Promise<BggPreview[]> => {
    // The ids go straight into the BGG URL with our token, so accept only what
    // a real page from `search` looks like: ≤ 20 hits, numeric ids. Anything
    // else (comma lists, extra query params) is refused, not trimmed.
    if (
      hits.length === 0 ||
      hits.length > BGG_PAGE_SIZE ||
      !hits.every((h) => BGG_ID.test(h.bggId))
    )
      return [];
    const headers = bggHeaders();
    if (!headers) return [];
    try {
      return await enrich(hits, headers);
    } catch {
      return [];
    }
  },
});

/**
 * games.bggCheckedAt for a curated game whose refresh stamp lives in
 * `gameRefresh`. Sorts after any cutoff, so the game drops out of the legacy
 * `by_isStub_and_bggCheckedAt` queue range for good.
 */
const IN_GAME_REFRESH = Number.MAX_SAFE_INTEGER;

/** Order-insensitive structural key for a stats object, ignoring fetchedAt. */
function statsKey(bgg: Doc<"games">["bgg"]): string {
  if (!bgg) return "";
  const { fetchedAt, ...rest } = bgg;
  void fetchedAt;
  return JSON.stringify(rest, (_k, val: unknown) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : val,
  );
}

/**
 * Stamp a refresh attempt in `gameRefresh`, and apply `patch` to the game in
 * the same (single) write — plus, once, the IN_GAME_REFRESH sentinel. With an
 * empty patch on an already-migrated game the games doc is not touched, so its
 * library/collection subscribers don't re-run. A deleted game drops its row.
 */
async function stampRefresh(
  ctx: MutationCtx,
  gameId: Id<"games">,
  patch: Partial<Doc<"games">> = {},
): Promise<void> {
  const row = await ctx.db
    .query("gameRefresh")
    .withIndex("by_game", (q) => q.eq("gameId", gameId))
    .first();
  const game = await ctx.db.get("games", gameId);
  if (!game) {
    if (row) await ctx.db.delete("gameRefresh", row._id);
    return;
  }
  const now = Date.now();
  if (row) await ctx.db.patch("gameRefresh", row._id, { bggCheckedAt: now });
  else await ctx.db.insert("gameRefresh", { gameId, bggCheckedAt: now });
  const full =
    game.isStub || game.bggCheckedAt === IN_GAME_REFRESH
      ? patch
      : { ...patch, bggCheckedAt: IN_GAME_REFRESH };
  if (Object.keys(full).length > 0) await ctx.db.patch("games", gameId, full);
}

export const setBggStats = internalMutation({
  args: { gameId: v.id("games"), bgg: bggStatsValidator },
  handler: async (ctx, { gameId, bgg }) => {
    const game = await ctx.db.get("games", gameId);
    if (!game) return await stampRefresh(ctx, gameId);
    // Keep the denormalized sort keys in step with the refreshed stats (title /
    // year are untouched by a stats refresh, so their keys stay valid). Only
    // write the game when something besides fetchedAt actually moved — a no-op
    // refresh would otherwise re-run every library/collection subscription.
    const keys = bggSortKeys(bgg);
    const changed =
      statsKey(game.bgg) !== statsKey(bgg) ||
      game.bggRating !== keys.bggRating ||
      game.bggRatingCount !== keys.bggRatingCount ||
      game.bggWeight !== keys.bggWeight;
    await stampRefresh(ctx, gameId, changed ? { bgg, ...keys } : {});
  },
});

/** The refresh queue's markChecked: stamp the attempt in `gameRefresh`. */
export const markRefreshChecked = internalMutation({
  args: { gameId: v.id("games") },
  handler: async (ctx, { gameId }) => await stampRefresh(ctx, gameId),
});

/**
 * Record that we tried and got nothing usable. Without this a game whose fetch
 * always fails would stay "never refreshed" forever and take a slot in every
 * single cron run.
 */
export const markChecked = internalMutation({
  args: { gameId: v.id("games") },
  handler: async (ctx, { gameId }) => {
    await ctx.db.patch("games", gameId, { bggCheckedAt: Date.now() });
  },
});

const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // ratings barely move — weekly is plenty

/**
 * How many games one cron run refreshes. BGG's /thing takes comma-separated
 * ids, so this is fetched as ceil(REFRESH_BATCH / THING_CHUNK) requests rather
 * than one per game — which is what lets the number be this size.
 *
 * Sized against the TTL: ~2,000 curated games refreshed weekly needs ~290 a
 * day, so 300 daily keeps every game inside its 7-day window. That's 15
 * requests per run, about 45 seconds of staggered traffic. The old 20-per-run
 * (every 72h) covered ~7 games a day and could never catch up.
 */
const REFRESH_BATCH = 300;
/** Ids per /thing call. BGG accepts a comma-separated list; keep it modest. */
const THING_CHUNK = 20;
/** Gap between requests within a run, so a batch isn't a burst. */
const REFRESH_STAGGER_MS = 3000;

/** Split a list into fixed-size chunks. */
function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** Every `<item>` block in a /thing response, keyed by BGG id. */
function itemsById(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of xml.matchAll(/<item\b[^>]*\bid="(\d+)"[\s\S]*?<\/item>/g)) {
    out.set(m[1], m[0]);
  }
  return out;
}

/** One authenticated /thing call for up to THING_CHUNK ids. */
async function fetchThing(ids: string[], stats: boolean): Promise<string> {
  const token = process.env.BGG_API_TOKEN;
  if (!token) return "";
  const res = await fetch(
    `https://boardgamegeek.com/xmlapi2/thing?id=${ids.join(",")}${
      stats ? "&stats=1" : ""
    }`,
    {
      headers: {
        "User-Agent": BGG_USER_AGENT,
        Authorization: `Bearer ${token}`,
      },
    },
  );
  return res.ok ? await res.text() : "";
}

/**
 * Games most overdue for a stats refresh, oldest-checked first.
 *
 * Two sources, neither reading the whole catalogue:
 *  1. Curated games not yet tracked in `gameRefresh` (never checked, or last
 *     checked before it existed), via the legacy `by_isStub_and_bggCheckedAt`
 *     range — undefined sorts first, so never-checked lead. Tracked games carry
 *     the IN_GAME_REFRESH sentinel and sit outside the range. Excluding stubs is
 *     load-bearing: collection sync auto-creates stubs *with a bggId*, which
 *     would otherwise flood the queue.
 *  2. Then the stalest `gameRefresh` rows past the TTL — small docs.
 * Games without a bggId are returned too: refreshChunk stamps them, which
 * moves them into (2) instead of re-reading them from (1) every run.
 */
export const dueForRefresh = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, { limit }) => {
    const cutoff = Date.now() - REFRESH_TTL_MS;
    const untracked = await ctx.db
      .query("games")
      .withIndex("by_isStub_and_bggCheckedAt", (q) =>
        q.eq("isStub", false).lt("bggCheckedAt", cutoff),
      )
      .take(limit);
    const ids = untracked.map((g) => g._id);
    if (ids.length < limit) {
      const rows = await ctx.db
        .query("gameRefresh")
        .withIndex("by_bggCheckedAt", (q) => q.lt("bggCheckedAt", cutoff))
        .take(limit - ids.length);
      ids.push(...rows.map((r) => r.gameId));
    }
    // A game can briefly be in both (e.g. images.ts markChecked re-stamped
    // games.bggCheckedAt over the sentinel) — refresh it once.
    return [...new Set(ids)];
  },
});

/**
 * Cron entry point: refresh the stalest games. Replaces the old
 * viewed-page-triggers-a-refresh path, so games nobody opens stay fresh too.
 */
export const refreshStale = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    if (!process.env.BGG_API_TOKEN) return;
    const gameIds = await ctx.runQuery(internal.bgg.dueForRefresh, {
      limit: REFRESH_BATCH,
    });
    // One request per chunk rather than per game: 100 games is 5 calls.
    for (const [i, group] of chunk(gameIds, THING_CHUNK).entries()) {
      await ctx.scheduler.runAfter(
        i * REFRESH_STAGGER_MS,
        internal.bgg.refreshChunk,
        { gameIds: group },
      );
    }
  },
});

/**
 * Refresh one chunk of games' BGG stats from a single batched /thing call.
 *
 * A game missing from the response still gets stamped via `markRefreshChecked`, so a
 * permanently unresolvable id can't occupy a slot in every run.
 *
 * This only refreshes stats — it never creates expansion games. Expansions are
 * added manually like any other game (mark "This is an expansion" and pick the
 * base game in the admin form).
 */
export const refreshChunk = internalAction({
  args: { gameIds: v.array(v.id("games")) },
  handler: async (ctx, { gameIds }): Promise<void> => {
    const targets = await ctx.runQuery(internal.games.bggIdsFor, { gameIds });
    // No bggId (or deleted): stamp anyway so it backs off like a failed fetch.
    const withBgg = new Set(targets.map((t) => t.gameId));
    for (const gameId of gameIds) {
      if (!withBgg.has(gameId)) {
        await ctx.runMutation(internal.bgg.markRefreshChecked, { gameId });
      }
    }
    if (targets.length === 0) return;

    let items: Map<string, string>;
    try {
      items = itemsById(await fetchThing(targets.map((t) => t.bggId), true));
    } catch {
      for (const t of targets) {
        await ctx.runMutation(internal.bgg.markRefreshChecked, {
          gameId: t.gameId,
        });
      }
      return;
    }

    for (const t of targets) {
      const block = items.get(t.bggId);
      if (!block) {
        await ctx.runMutation(internal.bgg.markRefreshChecked, {
          gameId: t.gameId,
        });
        continue;
      }
      await ctx.runMutation(internal.bgg.setBggStats, {
        gameId: t.gameId,
        bgg: { ...parseItem(block), fetchedAt: Date.now() },
      });
    }
  },
});

/* -------------------------------------------------------------------------- */
/* One-time backfill: populate bggImageUrl / bggThumbUrl on existing games so   */
/* covers serve from BGG's CDN instead of Convex storage. Run once with         */
/* `npx convex run bgg:backfillCovers` (add --prod for production).             */
/* -------------------------------------------------------------------------- */

const BACKFILL_BATCH = 30;
const BACKFILL_STAGGER_MS = 1200; // ~0.8 req/s to BGG — gentle, one-time.

/** Patch a game's BGG cover URLs (only the provided ones). */
export const setBggCovers = internalMutation({
  args: {
    gameId: v.id("games"),
    bggImageUrl: v.optional(v.string()),
    bggThumbUrl: v.optional(v.string()),
  },
  handler: async (ctx, { gameId, bggImageUrl, bggThumbUrl }) => {
    const patch: Record<string, string> = {};
    if (bggImageUrl) patch.bggImageUrl = bggImageUrl;
    if (bggThumbUrl) patch.bggThumbUrl = bggThumbUrl;
    if (Object.keys(patch).length > 0) await ctx.db.patch("games", gameId, patch);
  },
});

/** A synced collection row's BGG image URLs for a bggId (no HTTP needed). */
export const collectionCoverForBgg = internalQuery({
  args: { bggId: v.string() },
  handler: async (ctx, { bggId }) => {
    const row = await ctx.db
      .query("bggCollection")
      .withIndex("by_bgg_id", (q) => q.eq("bggId", bggId))
      .first();
    if (!row) return null;
    return {
      imageUrl: row.imageUrl ?? null,
      thumbnailUrl: row.thumbnailUrl ?? null,
    };
  },
});

/** One page of non-stub games (paginated) with a flag for missing BGG covers. */
export const gamesPageForCovers = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), limit: v.number() },
  handler: async (ctx, { cursor, limit }) => {
    const res = await ctx.db
      .query("games")
      .withIndex("by_isStub_and_isExpansion", (q) => q.eq("isStub", false))
      .paginate({ numItems: limit, cursor });
    return {
      page: res.page.map((g) => ({
        _id: g._id,
        bggId: g.bggId ?? null,
        missing: !g.bggThumbUrl,
      })),
      isDone: res.isDone,
      continueCursor: res.continueCursor,
    };
  },
});

/** Fill one game's cover URLs — from a collection row if possible, else BGG. */
export const fetchCoverOne = internalAction({
  args: { gameId: v.id("games"), bggId: v.string() },
  handler: async (ctx, { gameId, bggId }): Promise<void> => {
    // Cheap path: copy from a synced collection row (no HTTP).
    const fromCollection = await ctx.runQuery(internal.bgg.collectionCoverForBgg, {
      bggId,
    });
    if (fromCollection?.thumbnailUrl || fromCollection?.imageUrl) {
      await ctx.runMutation(internal.bgg.setBggCovers, {
        gameId,
        bggImageUrl:
          fromCollection.imageUrl ?? fromCollection.thumbnailUrl ?? undefined,
        bggThumbUrl:
          fromCollection.thumbnailUrl ?? fromCollection.imageUrl ?? undefined,
      });
      return;
    }
    // Otherwise fetch the /thing XML and parse the image + thumbnail URLs.
    const token = process.env.BGG_API_TOKEN;
    if (!token) return;
    try {
      const res = await fetch(
        `https://boardgamegeek.com/xmlapi2/thing?id=${bggId}`,
        {
          headers: {
            "User-Agent": BGG_USER_AGENT,
            Authorization: `Bearer ${token}`,
          },
        },
      );
      const xml = res.ok ? await res.text() : "";
      const block = xml.match(/<item [\s\S]*?<\/item>/)?.[0];
      if (!block) return;
      const { imageUrl, thumbnailUrl } = parseFullItem(block);
      if (imageUrl || thumbnailUrl) {
        await ctx.runMutation(internal.bgg.setBggCovers, {
          gameId,
          bggImageUrl: imageUrl,
          bggThumbUrl: thumbnailUrl,
        });
      }
    } catch {
      // Skip; a re-run can retry this game.
    }
  },
});

/**
 * Entry point for the one-time cover backfill. Paginates non-stub games,
 * schedules a staggered `fetchCoverOne` for each that's missing a BGG cover,
 * then reschedules itself for the next page until done.
 */
export const backfillCovers = internalAction({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { cursor }): Promise<void> => {
    const { page, isDone, continueCursor } = await ctx.runQuery(
      internal.bgg.gamesPageForCovers,
      { cursor: cursor ?? null, limit: BACKFILL_BATCH },
    );
    let scheduled = 0;
    for (const g of page) {
      if (g.bggId && g.missing) {
        await ctx.scheduler.runAfter(
          scheduled * BACKFILL_STAGGER_MS,
          internal.bgg.fetchCoverOne,
          { gameId: g._id, bggId: g.bggId },
        );
        scheduled++;
      }
    }
    if (!isDone) {
      await ctx.scheduler.runAfter(
        scheduled * BACKFILL_STAGGER_MS + 3000,
        internal.bgg.backfillCovers,
        { cursor: continueCursor },
      );
    }
  },
});

/**
 * Public: fetch a game's display info + stats from BGG by id, for the "request
 * this game" preview page (a game we don't have locally yet). Read-only — saves
 * nothing. Returns null on a bad id / BGG hiccup so the page can show a graceful
 * fallback instead of erroring. No admin gate (unlike `fetchGameInfo`); it only
 * reads public BGG data and never writes.
 */
export const preview = action({
  args: { bggId: v.string() },
  handler: async (
    ctx,
    { bggId },
  ): Promise<
    | (ReturnType<typeof parseFullItem> & {
        bggId: string;
        isExpansion: boolean;
        rating: number | null;
        ratingCount: number | null;
        weight: number | null;
      })
    | null
  > => {
    const id = bggId.trim();
    if (!/^\d+$/.test(id)) return null;
    const token = process.env.BGG_API_TOKEN;
    if (!token) return null;
    const res = await fetch(
      `https://boardgamegeek.com/xmlapi2/thing?id=${id}&stats=1`,
      {
        headers: {
          "User-Agent": BGG_USER_AGENT,
          Authorization: `Bearer ${token}`,
        },
      },
    );
    if (!res.ok) return null;
    const xml = await res.text();
    const itemMatch = xml.match(/<item [\s\S]*?<\/item>/);
    if (!itemMatch) return null;
    const block = itemMatch[0];
    const stats = parseItem(block);
    return {
      ...parseFullItem(block),
      bggId: id,
      isExpansion: parseItemType(block) === "boardgameexpansion",
      rating: stats.rating ?? null,
      ratingCount: stats.ratingCount ?? null,
      weight: stats.weight ?? null,
    };
  },
});

/**
 * Admin: fetch a game's metadata + stats from BGG by id, to prefill the game
 * form. Returns the parsed fields (does not save) plus the stats object.
 */
export const fetchGameInfo = action({
  args: { bggId: v.string() },
  // Explicit return type: the parent lookup runs a cross-file runQuery whose
  // result feeds the return, which otherwise makes the handler type circular.
  handler: async (
    ctx,
    { bggId },
  ): Promise<
    ReturnType<typeof parseFullItem> & {
      bggId: string;
      bgg: ReturnType<typeof parseItem> & { fetchedAt: number };
      isExpansion: boolean;
      parent: { id: Id<"games">; title: string } | null;
    }
  > => {
    await ctx.runQuery(internal.users.ensureAdmin, {});
    const id = bggId.trim();
    if (!/^\d+$/.test(id)) throw new ConvexError("Enter a numeric BGG id.");
    const token = process.env.BGG_API_TOKEN;
    if (!token) {
      throw new ConvexError(
        "BGG_API_TOKEN is not set. Set it with: npx convex env set BGG_API_TOKEN <token> --prod",
      );
    }
    const res = await fetch(
      `https://boardgamegeek.com/xmlapi2/thing?id=${id}&stats=1`,
      {
        headers: {
          "User-Agent": "Meepletron/1.0 (board game rules assistant)",
          Authorization: `Bearer ${token}`,
        },
      },
    );
    if (!res.ok) throw new ConvexError(`BGG request failed (${res.status}).`);
    const xml = await res.text();
    const itemMatch = xml.match(/<item [\s\S]*?<\/item>/);
    if (!itemMatch) throw new ConvexError("No game found for that BGG id.");
    const block = itemMatch[0];

    // If BGG lists this as an expansion, flag it and — if we already have the
    // base game it expands (matched by BGG id) — hand back our game's id so the
    // form can tick "expansion" and pre-select the base game. Only the first
    // base game we actually have is used; expansions rarely list more than one.
    const isExpansion = parseItemType(block) === "boardgameexpansion";
    let parent: { id: Id<"games">; title: string } | null = null;
    if (isExpansion) {
      for (const p of parseExpansionParents(block)) {
        // Annotated to break the cross-file runQuery type circularity.
        const found: {
          _id: Id<"games">;
          slug: string;
          title: string;
          isStub: boolean;
        } | null = await ctx.runQuery(internal.games.gameByBggId, {
          bggId: p.bggId,
        });
        if (found) {
          parent = { id: found._id, title: found.title };
          break;
        }
      }
    }

    return {
      ...parseFullItem(block),
      bggId: id,
      bgg: { ...parseItem(block), fetchedAt: Date.now() },
      isExpansion,
      parent,
    };
  },
});
