/**
 * Films and series catalogue.
 *
 * A JSON catalogue with its own site: `/api/movies`, `/api/series` and their details answer in a
 * TMDB-shaped form that carries the copy's quality ("WEB-DL", "BLU-RAY", …). Playback is unlocked
 * on the site's origin only (a Cloudflare check tied to that host), so it runs in the shell's
 * hidden window — see `unlock()` — and this file only ever sees the resulting stream.
 */

import {
  ApiError,
  backendUrl,
  params,
  type Details,
  type Episode,
  type Item,
  type MediaType,
  type Season,
  type Streams,
} from "./api";
import { config } from "./config";
import { isNative, nativeGet } from "./native";

const API = config.movieApi;
const SITE = config.movieSite;
const TIMEOUT = 25_000;

/** The Badge on a card and the details page: the copy's own label. */
export type Copy = "WEB-DL" | "BLU-RAY" | "4K" | string;

type Record_ = {
  id: string;
  slug: string;
  title: string;
  originalTitle?: string | null;
  overview?: string | null;
  posterPath?: string | null;
  backdropPath?: string | null;
  releaseDate?: string | null;
  firstAirDate?: string | null;
  runtime?: number | null;
  voteAverage?: string | number | null;
  quality?: string | null;
  country?: string | null;
  originalLanguage?: string | null;
  contentType?: string;
  hasVideo?: boolean;
  genres?: { name: string }[];
};

type Page_ = { data: Record_[]; pagination: { page: number; totalPages: number; total: number } };

const image = (path: string | null | undefined, size: string) =>
  path ? `https://image.tmdb.org/t/p/${size}${path}` : null;

/**
 * Read the catalogue. It gives no CORS to Catflix, so the app reads it natively and the website
 * through Catflix's server (`/library`).
 */
async function read<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T> {
  if (!API) throw new ApiError("no film catalogue is set", 0);
  const search = query ? `?${params(query)}` : "";
  // Paths here are the catalogue's own (`/api/movies`); the API setting already ends in `/api`.
  const rest = path.replace(/^\/api/, "");
  try {
    if (isNative()) {
      const page = await nativeGet(`${API}${rest}${search}`);
      return JSON.parse(page.body) as T;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    try {
      const response = await fetch(backendUrl(`/library${rest}${search}`), {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new ApiError(`the catalogue answered ${response.status}`, response.status);
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(`Catflix could not reach its catalogue: ${(error as Error).message}`, 0);
  }
}

const item = (entry: Record_): Item => {
  const poster = image(entry.posterPath, "w342");
  return {
    id: entry.slug,
    title: entry.title,
    type: (/series|tv/.test(entry.contentType ?? "") ? "tv" : "movie") as MediaType,
    image: poster,
    poster,
    backdrop: image(entry.backdropPath, "w780"),
    year: (entry.releaseDate ?? entry.firstAirDate ?? "").slice(0, 4) || null,
    rating: entry.voteAverage != null ? String(entry.voteAverage) : null,
    // The copy, so cards and the details page can say what it is.
    note: entry.quality ?? undefined,
  };
};

/**
 * Titles saved before this catalogue (history, watch later) and those the home page and trending
 * rows still list carry the old catalogue's number. Each is matched here once, by title and year,
 * to this catalogue's slug, and the match is kept.
 */
const SLUGS_KEY = "catflix:slugs";
const slugs: Record<string, string | null> = (() => {
  try {
    return JSON.parse(localStorage.getItem(SLUGS_KEY) ?? "{}");
  } catch {
    return {};
  }
})();
const resolving = new Map<string, Promise<string>>();

const simple = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export async function resolve(type: MediaType, id: string): Promise<string> {
  if (!/^\d+$/.test(id)) return id;
  const key = `${type}:${id}`;
  if (key in slugs) {
    const known = slugs[key];
    if (!known) throw new ApiError("this title is not in Catflix's catalogue", 404);
    return known;
  }
  let pending = resolving.get(key);
  if (!pending) {
    pending = (async () => {
      const { details: oldDetails } = await import("./api");
      const old = await oldDetails(type, id);
      const year = (old.release_date ?? old.year ?? "").slice(0, 4);
      const found = await search(old.title);
      const wanted = simple(old.title);
      const candidates = found.filter((entry) => entry.type === type && simple(entry.title) === wanted);
      const match =
        candidates.find((entry) => entry.year === year) ??
        (candidates.length === 1 ? candidates[0] : undefined);
      slugs[key] = match?.id ?? null;
      try {
        localStorage.setItem(SLUGS_KEY, JSON.stringify(slugs));
      } catch {
        /* storage full: match again next time */
      }
      if (!match) throw new ApiError("this title is not in Catflix's catalogue", 404);
      return match.id;
    })();
    resolving.set(key, pending);
    pending.catch(() => resolving.delete(key));
  }
  return pending;
}

/** How the browse page's order maps onto the catalogue's own. */
const ORDERS: Record<string, string> = { popular: "views", rating: "rating", new: "latest" };

export type MovieOrder = keyof typeof ORDERS;

export async function list(type: MediaType, page: number, order: MovieOrder, genre?: string, quality?: Copy) {
  const payload = await read<Page_>(type === "movie" ? "/api/movies" : "/api/series", {
    page,
    sort: ORDERS[order] ?? ORDERS.popular,
    genre,
    quality,
  });
  return { items: payload.data.map(item), pages: Math.min(payload.pagination?.totalPages ?? 1, 500) };
}

export async function search(term: string, page = 1) {
  const payload = await read<{ results: Record_[] }>("/api/search", { q: term, page });
  return (payload.results ?? []).filter((entry) => entry.hasVideo !== false).map(item);
}

export async function genres() {
  const payload = await read<{ data: { id: string; name: string; slug: string }[] }>("/api/genres");
  return payload.data ?? [];
}

/** The copy labels the catalogue knows, in the order the filter shows them. */
export const QUALITIES: Copy[] = ["4K", "BLU-RAY", "WEB-DL"];

export const RELATIVE: Record<string, string> = { "4K": "4K", "BLU-RAY": "BLU-RAY", "WEB-DL": "WEB-DL" };

export async function details(type: MediaType, given: string): Promise<Details> {
  const id = await resolve(type, given);
  const record = await read<
    Record_ & {
      seasons?: { seasonNumber: number; name?: string; episodeCount?: number; episodes?: Record_[] }[];
      tagline?: string;
      logoPath?: string;
      cast?: { name: string; character?: string; profilePath?: string }[];
      trailerUrl?: string;
    }
  >(`/api/${type === "movie" ? "movies" : "series"}/${encodeURIComponent(id)}`);
  const seasons: Season[] = (record.seasons ?? []).map((season) => ({
    id: season.seasonNumber,
    season_number: season.seasonNumber,
    name: season.name,
    episode_count: season.episodeCount,
  }));
  return {
    success: true,
    id: record.slug ?? id,
    title: record.title,
    type,
    tagline: record.tagline ?? null,
    overview: record.overview ?? null,
    poster: image(record.posterPath, "w500"),
    backdrop: image(record.backdropPath, "w1280"),
    logo: image(record.logoPath, "w500"),
    genres: (record.genres ?? []).map((genre) => genre.name),
    rating: record.voteAverage != null ? String(record.voteAverage) : null,
    release_date: record.releaseDate ?? record.firstAirDate ?? null,
    year: (record.releaseDate ?? record.firstAirDate ?? "").slice(0, 4) || null,
    runtime: record.runtime ?? null,
    number_of_seasons: seasons.length || null,
    cast: (record.cast ?? []).map((member) => ({
      name: member.name,
      character: member.character ?? null,
      profile: image(member.profilePath, "w185"),
    })),
    seasons,
    trailer: record.trailerUrl ?? null,
    recommendations: await related(type, id).catch(() => []),
    // The copy's own quality label: what this source can say and others cannot.
    quality: record.quality ?? null,
  };
}

type SeasonRecord = {
  season?: {
    seasonNumber: number;
    name?: string;
    episodeCount?: number;
    episodes?: {
      episodeNumber: number;
      name?: string;
      overview?: string | null;
      stillPath?: string | null;
      airDate?: string | null;
      voteAverage?: string | number | null;
      hasVideo?: boolean;
    }[];
  };
};

export async function season(given: string, number: number): Promise<Season & { episodes: Episode[] }> {
  const id = await resolve("tv", given);
  const record = await read<SeasonRecord>(`/api/series/${encodeURIComponent(id)}/season/${number}`);
  const found = record.season;
  return {
    id: number,
    season_number: found?.seasonNumber ?? number,
    name: found?.name,
    episode_count: found?.episodeCount,
    episodes: (found?.episodes ?? [])
      .filter((episode) => episode.hasVideo !== false)
      .map((episode) => ({
        id: episode.episodeNumber,
        episode_number: episode.episodeNumber,
        season_number: found?.seasonNumber ?? number,
        name: episode.name,
        overview: episode.overview ?? undefined,
        still: image(episode.stillPath, "w300"),
        air_date: episode.airDate ?? null,
        vote_average: episode.voteAverage != null ? Number(episode.voteAverage) || null : null,
      })),
  };
}

export async function related(type: MediaType, given: string) {
  const id = await resolve(type, given);
  const payload = await read<{ data: Record_[] } | Record_[]>(
    `/api/${type === "movie" ? "movies" : "series"}/${encodeURIComponent(id)}/related`,
  );
  const entries = Array.isArray(payload) ? payload : (payload.data ?? []);
  return entries.map(item);
}

/* --------------------------------------------------------------- playback */

type Unlocked = {
  url: string;
  subtitles?: { url: string; lang?: string; label?: string }[];
  title?: string | null;
  durationSec?: number | null;
};

type Internals = { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };

/** Ask the shell's hidden window to unlock one copy; it answers with the signed playlist. */
function unlock(
  contentType: "movie" | "episode",
  contentId: string,
  season?: number,
  episode?: number,
  media: string[] = [],
): Promise<Unlocked> {
  const shell = (window as unknown as { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__;
  if (!shell) throw new Error("playback needs the app");
  return shell.invoke("unlock_playback", {
    site: SITE,
    api: API,
    contentType,
    contentId,
    season,
    episode,
    media,
  }) as Promise<Unlocked>;
}

/**
 * Resolve a film or episode. The copy is unlocked fresh for every play, so nothing is cached
 * longer than one session.
 */
export async function streams(
  type: MediaType,
  id: string,
  seasonNumber?: number,
  episodeNumber?: number,
  /** Where its signed playlists come from (see `config.movieMedia`). */
  media: string[] = [],
): Promise<Streams> {
  if (!isNative() || !SITE) {
    return { success: true, provider: "catalogue", sources: [], subtitles: [] };
  }
  const contentType = type === "tv" ? "episode" : "movie";
  const slug = await resolve(type, id);
  if (type === "tv") {
    // The page numbers episodes itself, so there is nothing to look up: send the index along.
    const record = await details("tv", id).catch(() => null);
    const season = record?.seasons?.find((entry) => entry.season_number === (seasonNumber ?? 1));
    if (!season) return { success: true, provider: "catalogue", sources: [], subtitles: [] };
  }

  const unlocked = await unlock(
    contentType,
    slug,
    type === "tv" ? (seasonNumber ?? 1) : undefined,
    type === "tv" ? (episodeNumber ?? 1) : undefined,
    media,
  );
  if (!unlocked?.url) return { success: true, provider: "catalogue", sources: [], subtitles: [] };
  remember(unlocked.url);

  return {
    success: true,
    provider: "catalogue",
    sources: [{ url: unlocked.url, quality: "auto", type: "hls", server: "Catflix", skipProxy: true }],
    subtitles: (unlocked.subtitles ?? []).map((entry) => ({
      url: entry.url,
      label: entry.label ?? entry.lang ?? "Subtitles",
      lang: entry.lang,
      format: "vtt",
    })),
  };
}

/* ---------------------------------------------------------- signed parts */

/**
 * A copy's playlist is signed (`?t=…`), but the playlists and segments it lists are not: the
 * source's player adds the same token to each of them. Catflix's does too, for exactly the paths
 * the token was signed for (`/v/<zone>/<copy>/`), and nothing else.
 */
const signatures = new Map<string, string>();

function remember(url: string) {
  try {
    const parsed = new URL(url);
    const scope = /^\/v\/[^/]+\/[^/]+\//.exec(parsed.pathname)?.[0];
    if (scope && parsed.searchParams.get("t")) signatures.set(scope, parsed.search);
  } catch {
    /* not a signed address */
  }
}

/** The address with its copy's token added, when it belongs to a signed copy and lacks one. */
export function signed(url: string) {
  if (!signatures.size || url.includes("t=")) return url;
  try {
    const parsed = new URL(url);
    const scope = /^\/v\/[^/]+\/[^/]+\//.exec(parsed.pathname)?.[0];
    const search = scope && signatures.get(scope);
    if (!search) return url;
    const extra = new URLSearchParams(search);
    extra.forEach((value, key) => {
      if (!parsed.searchParams.has(key)) parsed.searchParams.set(key, value);
    });
    return parsed.toString();
  } catch {
    return url;
  }
}
