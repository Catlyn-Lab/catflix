/**
 * "Continue watching": one card per title, for what the viewer would watch next.
 *
 * - A film shows until it is finished (within its end credits, see `isFinished`).
 * - A series shows the episode watched last while it is unfinished. Once finished, the card moves
 *   on to the next episode (or the first of the next season) if it is out; otherwise the series
 *   is left out until a new episode is listed. Episode lists are cached for a few hours.
 * - The same show from two catalogues (named the same) counts once: the one watched last.
 */

import { type Details, type Episode, type Item } from "./api";
import { details, season } from "./movies";
import { animeDetails, animeEpisodes, dramaDetails, dramaEpisodes } from "./sources";
import { episodeLabel } from "./format";
import { t } from "./i18n";
import { sameTitle, watchedTitles, type TitleKind, type Watched } from "./store";

const LIST_KEY = "catflix:episodes";
const LIST_TTL = 6 * 60 * 60_000;
const LIMIT = 12;

type Listing = { at: number; seasons: number[]; episodes: Record<number, number[]> };

function cached(): Record<string, Listing> {
  try {
    return JSON.parse(localStorage.getItem(LIST_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function remember(key: string, listing: Listing) {
  const all = cached();
  all[key] = listing;
  // Keep the cache small: the 60 most recent lookups.
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 60);
  try {
    localStorage.setItem(LIST_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* storage full: looked up again next time */
  }
}

const numbers = (episodes: Episode[]) => episodes.map((entry) => entry.episode_number).sort((a, b) => a - b);

/** Season and episode numbers of a series, with the season asked for filled in. */
async function listing(kind: TitleKind, id: string, wanted: number[]): Promise<Listing> {
  const key = `${kind}:${id}`;
  const known = cached()[key];
  if (known && Date.now() - known.at < LIST_TTL && wanted.every((number) => known.episodes[number])) {
    return known;
  }
  if (kind === "anime" || kind === "drama") {
    const list = kind === "anime" ? await animeEpisodes(id) : await dramaEpisodes(id);
    const fresh = { at: Date.now(), seasons: [1], episodes: { 1: numbers(list.episodes ?? []) } };
    remember(key, fresh);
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
  remember(key, fresh);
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

/** The cards, with the next episode worked out for finished series. */
export async function continueWatching(): Promise<ContinueItem[]> {
  const out: ContinueItem[] = [];
  for (const entry of candidates()) {
    if (out.length >= LIMIT) break;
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
