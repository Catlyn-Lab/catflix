/**
 * "Continue watching": one card per title, for what the viewer would watch next.
 *
 * - A film shows until it is finished (within its end credits, see `isFinished`).
 * - A series shows the episode watched last while it is unfinished. Once finished, the card moves
 *   on to the next episode (or the first of the next season) if it is out; otherwise the series
 *   is left out until a new episode is listed. Episode lists are cached for a few hours.
 * - The same show from two catalogues (named the same) counts once: the one watched last.
 * - If a saved title's id or artwork broke after a catalogue change, it is matched in the current
 *   catalogue by title, migrated locally, and synced to the viewer's other devices.
 */

import { account, call } from "./account";
import { details, search, season, type Details, type Episode, type Item } from "./api";
import {
  animeDetails,
  animeEpisodes,
  animeSearchEntries,
  dramaDetails,
  dramaEpisodes,
  dramaSearch,
} from "./sources";
import { episodeLabel } from "./format";
import { t } from "./i18n";
import {
  listItem,
  migrateTitle,
  refreshTitleMeta,
  sameTitle,
  watchedTitles,
  type TitleKind,
  type Watched,
} from "./store";

const LIST_KEY = "catflix:episodes";
const LIST_TTL = 6 * 60 * 60_000;
const VERIFY_KEY = "catflix:verified";
const VERIFY_TTL = 24 * 60 * 60_000;
const MISSING_TTL = 60 * 60_000;
const LIMIT = 12;

type Listing = { at: number; seasons: number[]; episodes: Record<number, number[]> };
type Verified = { at: number; ok: boolean; id: string; title?: string; poster?: string | null };

function readCache<T>(storageKey: string): Record<string, T> {
  try {
    return JSON.parse(localStorage.getItem(storageKey) ?? "{}");
  } catch {
    return {};
  }
}

function writeCache<T extends { at: number }>(storageKey: string, key: string, value: T, max = 60) {
  const all = readCache<T>(storageKey);
  all[key] = value;
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, max);
  try {
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* storage full: looked up again next time */
  }
}

const numbers = (episodes: Episode[]) => episodes.map((entry) => entry.episode_number).sort((a, b) => a - b);

/** Season and episode numbers of a series, with the season asked for filled in. */
async function listing(kind: TitleKind, id: string, wanted: number[]): Promise<Listing> {
  const key = `${kind}:${id}`;
  const known = readCache<Listing>(LIST_KEY)[key];
  if (known && Date.now() - known.at < LIST_TTL && wanted.every((number) => known.episodes[number])) {
    return known;
  }
  if (kind === "anime" || kind === "drama") {
    const list = kind === "anime" ? await animeEpisodes(id) : await dramaEpisodes(id);
    const fresh = { at: Date.now(), seasons: [1], episodes: { 1: numbers(list.episodes ?? []) } };
    writeCache(LIST_KEY, key, fresh);
    return fresh;
  }
  const show = await details("tv", id);
  const seasons = (show.seasons ?? [])
    .map((entry) => entry.season_number)
    .filter((number) => number > 0)
    .sort((a, b) => a - b);
  const episodes: Record<number, number[]> = {};
  for (const number of wanted.filter((entry) => seasons.includes(entry))) {
    const list = await season(id, number).catch(() => null);
    if (list) episodes[number] = numbers(list.episodes ?? []);
  }
  const fresh = { at: Date.now(), seasons, episodes };
  writeCache(LIST_KEY, key, fresh);
  return fresh;
}

/** The episode after the one finished, if it is out. */
async function following(entry: Watched): Promise<{ season: number; episode: number } | null> {
  const current = entry.season ?? 1;
  const episode = entry.episode ?? 1;
  const first = await listing(entry.kind, entry.id, [current]);
  const same = first.episodes[current] ?? [];
  const next = same.find((number) => number > episode);
  if (next !== undefined) return { season: current, episode: next };
  const nextSeason = first.seasons.find((number) => number > current);
  if (nextSeason === undefined) return null;
  const second = await listing(entry.kind, entry.id, [current, nextSeason]);
  const start = second.episodes[nextSeason]?.[0];
  return start === undefined ? null : { season: nextSeason, episode: start };
}

/* ----------------------------------------------------- self-healing links */

/** Explicit season number (>= 2) in a title, so Season 2 never matches Season 1. */
function seasonTag(title: string): number | null {
  const value = title.toLowerCase();
  const match =
    /\bseason\s*(\d+)\b/.exec(value) ??
    /\b(\d+)(?:st|nd|rd|th)\s+season\b/.exec(value) ??
    /\bpart\s*(\d+)\b/.exec(value) ??
    /\bs(\d+)\b/.exec(value) ??
    /\b(\d+)(?:st|nd|rd|th)\s*$/.exec(value);
  const number = match ? Number(match[1]) : 0;
  return number >= 2 ? number : null;
}

const ordinal = (n: number) => (n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`);

const stripSeason = (title: string) =>
  title
    .replace(/\(\s*\d{4}\s*\)/g, " ")
    .replace(/\bseason\s*\d+\b/gi, " ")
    .replace(/\b\d+(?:st|nd|rd|th)\s+season\b/gi, " ")
    .replace(/\bpart\s*\d+\b/gi, " ")
    .replace(/\bs\d+\b/gi, " ")
    .replace(/\b\d+(?:st|nd|rd|th)\s*$/i, " ")
    .trim();

const wordsOf = (title: string) => sameTitle(stripSeason(title)).split(" ").filter(Boolean);

/** True when two titles refer to the same work (and the same season, when one is named). */
function baseMatches(first: string, second: string) {
  const a = wordsOf(first);
  const b = wordsOf(second);
  if (!a.length || !b.length) return false;
  if (a.join(" ") === b.join(" ")) return true;
  const setA = new Set(a);
  const setB = new Set(b);
  const [shorter, longer] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let common = 0;
  for (const word of shorter) if (longer.has(word)) common++;
  if (shorter.size >= 2 && common === shorter.size && shorter.size / longer.size >= 0.65) return true;
  return common >= 2 && common / Math.max(setA.size, setB.size) >= 0.75;
}

function titlesMatch(saved: string, candidate: string) {
  if (seasonTag(saved) !== seasonTag(candidate)) return false;
  return baseMatches(saved, candidate);
}

/** Look up a saved title name for `(kind, id)` from local watch history or Watch later. */
export function savedTitleFor(kind: TitleKind, id: string): string | undefined {
  const key = `${kind}:${id}`;
  const fromTitles = listItem<{ title?: string }>("titles", key)?.title;
  if (fromTitles) return fromTitles;
  const fromLater = listItem<{ title?: string }>("later", key)?.title;
  if (fromLater) return fromLater;
  return watchedTitles().find((entry) => entry.kind === kind && entry.id === id)?.title;
}

/** Find the current catalogue entry for a broken title by searching its name. */
async function findReplacement(kind: TitleKind, title: string): Promise<Item | null> {
  if (!title.trim()) return null;
  if (kind === "anime") {
    const first = await animeSearchEntries(title).catch(() => []);
    const direct = first.find(
      (item) => titlesMatch(title, item.title) || (item.originalTitle && titlesMatch(title, item.originalTitle)),
    );
    if (direct) return direct;
    // Season 2+ listed under its Japanese title (e.g. "Reincarnated as a Sword Season 2" → "... 2nd Season").
    const num = seasonTag(title);
    if (num) {
      const baseHit = first.find((item) => item.originalTitle && baseMatches(title, item.title));
      if (baseHit?.originalTitle) {
        const expected = `${baseHit.originalTitle} Season ${num}`;
        const followUp = await animeSearchEntries(`${baseHit.originalTitle} ${ordinal(num)}`).catch(() => []);
        const matched = followUp.find(
          (item) =>
            titlesMatch(expected, item.title) ||
            (item.originalTitle && titlesMatch(expected, item.originalTitle)),
        );
        if (matched) return matched;
      }
    }
    const short = title.split(/[:\-–]/)[0]?.trim() ?? "";
    if (short && short !== title && wordsOf(short).length >= 3) {
      const second = await animeSearchEntries(short).catch(() => []);
      const hit = second.find(
        (item) =>
          titlesMatch(title, item.title) || (item.originalTitle && titlesMatch(title, item.originalTitle)),
      );
      if (hit) return hit;
    }
    return null;
  }
  if (kind === "drama") {
    const results = await dramaSearch(title).catch(() => []);
    return results.find((item) => titlesMatch(title, item.title)) ?? null;
  }
  const results = (await search(title).catch(() => ({ results: [] as Item[] }))).results.filter(
    (item) => item.type === kind,
  );
  return results.find((item) => titlesMatch(title, item.title)) ?? null;
}

function dropRemoteHistory(kind: TitleKind, oldId: string) {
  if (!account()) return;
  void call(`/sync/history?key=${encodeURIComponent(`${kind}:${oldId}`)}`, { method: "DELETE" }).catch(
    () => null,
  );
}

/**
 * Find the working entry for a broken `(kind, oldId)`, migrate local progress/Watch later/History
 * records to it, and let sync propagate the migration to other devices.
 */
export async function repairTitle(
  kind: TitleKind,
  oldId: string,
  savedTitle?: string,
): Promise<{ id: string; title: string; poster: string | null } | null> {
  const title = savedTitle || savedTitleFor(kind, oldId);
  if (!title || (typeof navigator !== "undefined" && navigator.onLine === false)) return null;
  const found = await findReplacement(kind, title);
  if (!found || !found.id) return null;
  const info = await lookup(kind, found.id).catch(() => null);
  const newId = info?.id || found.id;
  const nextTitle = info?.title || found.title || title;
  const nextPoster = info?.poster ?? info?.backdrop ?? found.image ?? found.poster ?? null;
  migrateTitle(kind, oldId, newId, { title: nextTitle, poster: nextPoster });
  if (newId !== oldId) dropRemoteHistory(kind, oldId);
  writeCache<Verified>(VERIFY_KEY, `${kind}:${newId}`, {
    at: Date.now(),
    ok: true,
    id: newId,
    title: nextTitle,
    poster: nextPoster,
  }, 80);
  return { id: newId, title: nextTitle, poster: nextPoster };
}

/** Verify one Continue Watching entry; migrate or refresh its metadata when broken or stale. */
async function verifyEntry(entry: Watched): Promise<Watched | null> {
  const key = `${entry.kind}:${entry.id}`;
  const cached = readCache<Verified>(VERIFY_KEY)[key];
  const ttl = cached?.ok ? VERIFY_TTL : MISSING_TTL;
  if (
    cached &&
    Date.now() - cached.at < ttl &&
    cached.id === entry.id &&
    (!cached.ok || !cached.poster || cached.poster === entry.poster)
  ) {
    return cached.ok
      ? { ...entry, title: entry.title || cached.title, poster: entry.poster ?? cached.poster }
      : null;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return entry;

  let info: Details | null = null;
  let lookupError: unknown = null;
  try {
    info = await lookup(entry.kind, entry.id);
  } catch (error) {
    lookupError = error;
  }
  const matches = Boolean(info && (!entry.title || titlesMatch(entry.title, info.title)));
  if (info && matches) {
    const canonicalId = info.id || entry.id;
    const poster = info.poster ?? info.backdrop ?? entry.poster ?? null;
    const title = info.title || entry.title;
    if (canonicalId !== entry.id) {
      migrateTitle(entry.kind, entry.id, canonicalId, { title, poster });
      dropRemoteHistory(entry.kind, entry.id);
    } else if ((poster && poster !== entry.poster) || (title && title !== entry.title)) {
      refreshTitleMeta(entry.kind, entry.id, { title, poster });
    }
    writeCache<Verified>(
      VERIFY_KEY,
      `${entry.kind}:${canonicalId}`,
      {
        at: Date.now(),
        ok: true,
        id: canonicalId,
        title,
        poster,
      },
      80,
    );
    return { ...entry, id: canonicalId, title, poster };
  }

  // Missing or pointing at a different show after a catalogue change: search and migrate.
  const repaired = await repairTitle(entry.kind, entry.id, entry.title);
  if (repaired) {
    return { ...entry, id: repaired.id, title: repaired.title, poster: repaired.poster };
  }
  const status = (lookupError as { status?: number } | null)?.status;
  const message = String((lookupError as Error | null)?.message ?? "");
  const definitelyBroken =
    Boolean(info && !matches) || status === 404 || /not listed|not found|404/i.test(message);
  if (definitelyBroken) {
    writeCache<Verified>(VERIFY_KEY, key, { at: Date.now(), ok: false, id: entry.id }, 80);
    return null;
  }
  return entry;
}

export type ContinueItem = Item & { link: string; note?: string; progress?: number };

const watchLink = (kind: TitleKind, id: string, seasonNumber: number, episode: number) =>
  `/watch/episode/${kind}/${id}/${seasonNumber}/${episode}`;

const label = (kind: TitleKind, seasonNumber: number, episode: number) =>
  kind === "tv" ? episodeLabel(seasonNumber, episode) : t("detail.episode", { number: episode });

/** Titles worth a card, newest first, the same show from two catalogues counted once. */
export function candidates(): Watched[] {
  const names = new Set<string>();
  const out: Watched[] = [];
  for (const entry of watchedTitles()) {
    const name = sameTitle(entry.title);
    if (name && names.has(name)) continue;
    if (name) names.add(name);
    // A finished film is done; a finished series may have a new episode (checked later).
    if (entry.kind === "movie" && entry.finished) continue;
    out.push(entry);
    if (out.length >= LIMIT * 2) break;
  }
  return out;
}

/** A title's details, from whichever catalogue it belongs to. */
export const lookup = (kind: TitleKind, id: string): Promise<Details> => {
  if (kind === "anime") return animeDetails(id);
  if (kind === "drama") return dramaDetails(id);
  return details(kind, id);
};

/** The cards, with broken entries repaired/synced and the next episode worked out. */
export async function continueWatching(): Promise<ContinueItem[]> {
  const out: ContinueItem[] = [];
  const seenIds = new Set<string>();
  for (const raw of candidates()) {
    if (out.length >= LIMIT) break;
    const entry = await verifyEntry(raw);
    if (!entry) continue;
    const unique = `${entry.kind}:${entry.id}`;
    if (seenIds.has(unique)) continue;
    seenIds.add(unique);
    let item: ContinueItem | null = null;
    const base = { id: entry.id, type: entry.kind, title: entry.title ?? "", image: entry.poster ?? null };
    if (entry.kind === "movie") {
      item = {
        ...base,
        link: `/watch/movie/${entry.id}`,
        progress: entry.durationSeconds ? (entry.positionSeconds / entry.durationSeconds) * 100 : undefined,
      };
    } else if (!entry.finished) {
      const at = { season: entry.season ?? 1, episode: entry.episode ?? 1 };
      item = {
        ...base,
        link: watchLink(entry.kind, entry.id, at.season, at.episode),
        note: label(entry.kind, at.season, at.episode),
        progress: entry.durationSeconds ? (entry.positionSeconds / entry.durationSeconds) * 100 : undefined,
      };
    } else {
      const next = await following(entry).catch(() => null);
      if (next) {
        item = {
          ...base,
          link: watchLink(entry.kind, entry.id, next.season, next.episode),
          note: t("home.nextEpisode", { episode: label(entry.kind, next.season, next.episode) }),
        };
      }
    }
    if (!item) continue;
    if (!item.title || !item.image) {
      const info = await lookup(entry.kind, entry.id).catch(() => null);
      if (info) {
        item.title ||= info.title;
        item.image ||= info.poster ?? info.backdrop ?? null;
      }
    }
    if (item.title) out.push(item);
  }
  return out;
}
