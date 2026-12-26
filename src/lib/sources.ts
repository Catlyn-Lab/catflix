/**
 * Anime and Asian-drama catalogue clients.
 *
 * Neither source belongs to Catflix's own API: anime come from a catalogue site through its public
 * JSON bridge, Asian dramas from a WordPress site (its REST API plus the playlist feeds its player
 * feed). Both are proxied through Catflix's own hosts where the source has no CORS, and both
 * answer in their own shape, so they are normalised to `Item`, `Details`, `Season` and `Episode`
 * here and nowhere else.
 */

import {
  backendUrl,
  params,
  SAME_ORIGIN,
  type Details,
  type Episode,
  type Item,
  type Season,
  type Streams,
} from "./api";
import { config } from "./config";
import { isNative, nativeGet, relayedUrl, type NativeKind } from "./native";

const HOSTS = config.catalogueHosts;

/** Anime: the catalogue's JSON bridge (list, search, detail), the site (filter, episodes) and resolver. */
const ANIME = config.animeBridge;
const ANIME_SITE = config.animeSite;
const ANIME_RESOLVE = config.animeResolve;
/** Asian drama: the catalogue site and the referer its video hosts expect. */
const DRAMA = config.dramaSite;
const DRAMA_REFERER = config.lockedReferer || `${config.dramaSite}/`;

const TIMEOUT = 25_000;

async function attempt(url: string, accept = "application/json"): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { accept },
      cache: "no-store",
    });
  } finally {
    clearTimeout(timer);
  }
}

async function json<T>(url: string): Promise<T> {
  const response = await attempt(url);
  if (!response.ok) throw new Error(`the source answered ${response.status}`);
  return (await response.json()) as T;
}

/**
 * The drama site answers Cloudflare challenges to some egress addresses. The public Reader service
 * has its own egress and hands the body back as `data.content`, so it is the second reader.
 */
const READER = config.reader;

/**
 * Read a URL as JSON: the app's own request first, then the Reader, then Catflix's proxy (which
 * the drama site usually challenges, so it comes last).
 */
async function readJson<T>(target: string): Promise<T> {
  return JSON.parse(await readText(target)) as T;
}

/** Read a URL as text: the app's own request first, then the Reader (never the film proxy). */
export async function readText(target: string, kind: NativeKind = "page"): Promise<string> {
  const attempts: (() => Promise<string>)[] = [
    ...(isNative() ? [async () => (await nativeGet(target, DRAMA_REFERER, kind)).body] : []),
    async () => {
      const response = await attempt(`${READER}${target}`, "application/json");
      if (!response.ok) throw new Error(`the reader answered ${response.status}`);
      const payload = (await response.json()) as { data?: { content?: string } };
      if (!payload.data?.content) throw new Error("the reader returned nothing");
      return payload.data.content;
    },
  ];
  let lastError: Error = new Error("the source could not be read");
  for (const read of attempts) {
    try {
      const text = await read();
      if (text.trim()) return text;
    } catch (error) {
      lastError = error as Error;
    }
  }
  throw lastError;
}

/** The drama site's uploads refuse hot-linking, so posters load through Catflix's own server. */
const poster = (url?: string | null) => (url ? backendUrl(`/drama/poster?${params({ url })}`) : null);

/** The anime bridge only allows `http://localhost:1420`, so it is read through our proxy. */
async function bridged<T>(path: string): Promise<T> {
  const response = await proxied(`${ANIME}${path}`);
  return (await response.json()) as T;
}

function hostOrder() {
  const start = Math.floor(Math.random() * HOSTS.length);
  return [...HOSTS.slice(start), ...HOSTS.slice(0, start)];
}

/** Fetch through Catflix's own `/api/proxy`, failing over between hosts. */
async function proxied(target: string, accept = "application/json"): Promise<Response> {
  const path = `/api/proxy?${params({ url: target })}`;
  let lastError: Error = new Error("the proxy could not be reached");
  for (const host of hostOrder()) {
    try {
      const response = await attempt(`${host}${path}`, accept);
      if (response.ok) return response;
      lastError = new Error(`the proxy answered ${response.status}`);
    } catch (error) {
      lastError = error as Error;
    }
  }
  throw lastError;
}

/* ------------------------------------------------------------------- anime */

export type AnimeMode = "trending" | "updated" | "newest" | "az";

type BridgeItem = {
  id: number | string;
  slug?: string;
  title: string;
  originalTitle?: string | null;
  image?: string | null;
  type?: string;
  rating?: string | number | null;
  year?: string | number | null;
};

type BridgePage = { ok: boolean; totalPages?: number; results?: BridgeItem[] };

/** The anime site's own genre slugs (its filter form), the common ones first. */
export const ANIME_GENRES: { id: string; name: string }[] = [
  { id: "action", name: "Action" },
  { id: "adventure", name: "Adventure" },
  { id: "comedy", name: "Comedy" },
  { id: "drama", name: "Drama" },
  { id: "fantasy", name: "Fantasy" },
  { id: "romance", name: "Romance" },
  { id: "slice-of-life", name: "Slice of Life" },
  { id: "sci-fi", name: "Sci-Fi" },
  { id: "isekai", name: "Isekai" },
  { id: "supernatural", name: "Supernatural" },
  { id: "mystery", name: "Mystery" },
  { id: "suspense", name: "Suspense" },
  { id: "thriller", name: "Thriller" },
  { id: "psychological", name: "Psychological" },
  { id: "horror", name: "Horror" },
  { id: "school", name: "School" },
  { id: "sports", name: "Sports" },
  { id: "mecha", name: "Mecha" },
  { id: "military", name: "Military" },
  { id: "historical", name: "Historical" },
  { id: "martial-arts", name: "Martial Arts" },
  { id: "super-power", name: "Super Power" },
  { id: "magic", name: "Magic" },
  { id: "demons", name: "Demons" },
  { id: "music", name: "Music" },
  { id: "mahou-shoujo", name: "Mahou Shoujo" },
  { id: "shounen", name: "Shounen" },
  { id: "shoujo", name: "Shoujo" },
  { id: "seinen", name: "Seinen" },
  { id: "josei", name: "Josei" },
  { id: "kids", name: "Kids" },
  { id: "18+", name: "18+" },
];

const ADULT_ANIME_GENRES = ["ecchi", "erotica", "hentai"];

/** Split `<slug>-<id>` or a legacy numeric `<id>` into its parts. */
function splitAnimeId(raw: string) {
  const value = raw.trim();
  if (/^\d+$/.test(value)) return { numId: value, slug: "" };
  const match = /^([a-z0-9][a-z0-9._-]*)-(\d+)$/i.exec(value);
  return match ? { numId: match[2], slug: match[1] } : { numId: "", slug: "" };
}

const animeItem = (entry: BridgeItem): Item => ({
  id: entry.slug ? `${entry.slug}-${entry.id}` : String(entry.id),
  title: decode(entry.title),
  type: "anime",
  image: entry.image ?? null,
  poster: entry.image ?? null,
  rating: entry.rating != null ? String(entry.rating) : null,
  year: entry.year != null ? String(entry.year) : null,
});

/** How each Catflix ordering maps onto the site's filter form. */
const FILTERS: Record<AnimeMode, { sort: string; status?: string }> = {
  trending: { sort: "most_viewed" },
  updated: { sort: "most_viewed", status: "releasing" },
  newest: { sort: "added_date" },
  az: { sort: "title_az" },
};

/** Fill MAL rating and release year from Catflix's server when cards lack them. */
async function enrichAnimeMeta<T extends Item>(items: T[]): Promise<T[]> {
  const need = items.filter((item) => !item.rating || !item.year).map((item) => item.id);
  if (!need.length) return items;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const response = await fetch(backendUrl("/anime/meta"), {
        method: "POST",
        headers: { "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ids: need.slice(0, 60) }),
        signal: controller.signal,
      });
      if (!response.ok) return items;
      const { meta } = (await response.json()) as {
        meta?: Record<string, { rating?: string | null; year?: string | null }>;
      };
      if (!meta) return items;
      return items.map((item) => ({
        ...item,
        rating: item.rating ?? meta[item.id]?.rating ?? null,
        year: item.year ?? meta[item.id]?.year ?? null,
      }));
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return items;
  }
}

/** One page of the site's filter form for a single genre slug (or all genres). */
async function animeFilterSingle(mode: AnimeMode, page: number, genre?: string) {
  const filter = FILTERS[mode];
  const query = new URLSearchParams({ sort: filter.sort, page: String(page) });
  if (genre) query.set("genre", genre);
  if (filter.status) query.set("status", filter.status);
  const html = (await nativeGet(`${ANIME_SITE}/filter?${query}`)).body;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const items: Item[] = [];
  for (const card of doc.querySelectorAll(".flw-item")) {
    const link = card.querySelector<HTMLAnchorElement>("a.dynamic-name");
    const href = link?.getAttribute("href") ?? "";
    const slugMatch = /\/([^/?#]+)-(\d+)(?:[?#]|$)/.exec(href);
    const id = slugMatch ? `${slugMatch[1]}-${slugMatch[2]}` : "";
    const title = link?.textContent?.trim();
    if (!id || !title) continue;
    const image = card.querySelector("img.film-poster-img, img")?.getAttribute("src") ?? null;
    items.push({
      id,
      title: decode(title),
      type: "anime",
      image,
      poster: image,
      rating: null,
      year: null,
    });
  }
  const last = Math.max(
    page,
    ...[...doc.querySelectorAll<HTMLAnchorElement>(".pagination a")].map((link) =>
      Number(/[?&]page=(\d+)/.exec(link.getAttribute("href") ?? "")?.[1] ?? 0),
    ),
  );
  return { items, pages: Math.min(last, 200) };
}

/** The site's filter page, read by the app itself and taken apart into items. */
async function animeFilter(mode: AnimeMode, page: number, genre?: string) {
  if (genre !== "18+") return animeFilterSingle(mode, page, genre);
  const parts = await Promise.allSettled(
    ADULT_ANIME_GENRES.map((slug) => animeFilterSingle(mode, page, slug)),
  );
  const ok = parts
    .filter((part): part is PromiseFulfilledResult<{ items: Item[]; pages: number }> => part.status === "fulfilled")
    .map((part) => part.value);
  const seen = new Set<string>();
  const items: Item[] = [];
  const ordered = page === 1 ? [...ok.slice(1), ok[0]].filter(Boolean) : ok;
  for (const part of ordered) {
    for (const item of part.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return { items, pages: Math.min(Math.max(page, ...ok.map((part) => part.pages)), 200) };
}

export async function animeList(mode: AnimeMode, page = 1, genre?: string) {
  // In the app the site's own filter is read, so genre and "ongoing" really filter. Elsewhere,
  // Catflix's server reads that page; only if both fail do the bridge's lists stand in (they
  // ignore the genre).
  if (isNative() && ANIME_SITE) {
    try {
      const result = await animeFilter(mode, page, genre);
      if (result.items.length) return { ...result, items: await enrichAnimeMeta(result.items) };
    } catch {
      /* fall through to Catflix's server */
    }
  }
  // The website and televisions: Catflix's server reads the same filtered list for them.
  try {
    const response = await fetch(backendUrl(`/anime/list?${params({ mode, page, genre })}`), {
      headers: { accept: "application/json" },
    });
    if (response.ok) {
      const result = (await response.json()) as { items: Item[]; pages: number };
      if (result.items?.length) return result;
    }
  } catch {
    /* fall through to the bridge */
  }
  const payload = await bridged<BridgePage>(`/list?${params({ mode, page, genre })}`);
  const items = await enrichAnimeMeta((payload.results ?? []).map(animeItem));
  return { items, pages: Math.min(payload.totalPages ?? 1, 200) };
}

export async function animeSearchEntries(term: string) {
  try {
    const response = await fetch(backendUrl(`/anime/search?${params({ q: term })}`), {
      headers: { accept: "application/json" },
    });
    if (response.ok) {
      const payload = (await response.json()) as {
        items?: (Item & { originalTitle?: string | null })[];
      };
      if (Array.isArray(payload.items)) return payload.items;
    }
  } catch {
    /* fall through to native site search */
  }
  if (isNative() && ANIME_SITE) {
    try {
      const html = (await nativeGet(`${ANIME_SITE}/search?${params({ keyword: term })}`)).body;
      const doc = new DOMParser().parseFromString(html, "text/html");
      const items: (Item & { originalTitle?: string | null })[] = [];
      for (const card of doc.querySelectorAll(".flw-item")) {
        const link = card.querySelector<HTMLAnchorElement>("a.dynamic-name");
        const href = link?.getAttribute("href") ?? "";
        const slugMatch = /\/([^/?#]+)-(\d+)(?:[?#]|$)/.exec(href);
        const id = slugMatch ? `${slugMatch[1]}-${slugMatch[2]}` : "";
        const title = link?.textContent?.trim();
        if (!id || !title) continue;
        const image = card.querySelector("img.film-poster-img, img")?.getAttribute("src") ?? null;
        const jname = link?.getAttribute("data-jname")?.trim() ?? null;
        items.push({
          id,
          title: decode(title),
          originalTitle: jname ? decode(jname) : null,
          type: "anime",
          image,
          poster: image,
          rating: null,
          year: null,
        });
      }
      return enrichAnimeMeta(items);
    } catch {
      /* nothing found */
    }
  }
  return [];
}

export async function animeSearch(term: string): Promise<Item[]> {
  return animeSearchEntries(term);
}

type BridgeDetail = BridgeItem & {
  coverUrl?: string | null;
  status?: string;
  quality?: string;
  synopsis?: string;
  genres?: string[];
  aired?: string;
  duration?: string;
  country?: string;
  studios?: string;
  totalEps?: number;
  episodes?: { ep: number; sub?: boolean; dub?: boolean }[];
};

type AnimeRecord = {
  id: string;
  numId: string;
  slug: string;
  title: string;
  overview?: string | null;
  poster?: string | null;
  backdrop?: string | null;
  genres?: string[];
  rating?: string | null;
  year?: string | null;
  runtime?: number | null;
  quality?: string | null;
  episodes?: { ep: number; id?: string; title?: string }[];
};

/** Parse the site's episode-list HTML fragment into episodes and the title's own slug. */
function parseEpisodeList(html: string) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  let slug = "";
  const episodes: { ep: number; id: string; title: string }[] = [];
  for (const link of doc.querySelectorAll<HTMLAnchorElement>("a.ep-item")) {
    const ep = Number(link.getAttribute("data-number") ?? 0);
    const id = link.getAttribute("data-id") ?? "";
    const title = link.getAttribute("title")?.trim() || `Episode ${ep}`;
    if (!slug) {
      slug = /\/watch\/([^/?#]+)-\d+(?:[?#]|$)/.exec(link.getAttribute("href") ?? "")?.[1] ?? "";
    }
    if (ep > 0 && id) episodes.push({ ep, id, title: decode(title) });
  }
  episodes.sort((a, b) => a.ep - b.ep);
  return { slug, episodes };
}

/** Parse extra metadata (genres, score, year, overview) from the title's own page. */
function parseDetailPage(html: string) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const info = doc.querySelector(".anisc-info");
  const field = (label: string) => {
    for (const item of info?.querySelectorAll(".item") ?? []) {
      const head = item.querySelector(".item-head")?.textContent?.trim().toLowerCase() ?? "";
      if (head.startsWith(label)) return item;
    }
    return null;
  };
  const genres = [...(field("genres")?.querySelectorAll("a") ?? [])]
    .map((entry) => entry.textContent?.trim() ?? "")
    .filter(Boolean);
  const score = field("mal score")?.querySelector(".name")?.textContent?.trim() ?? "";
  const aired = field("aired")?.querySelector(".name")?.textContent?.trim() ?? "";
  const duration = field("duration")?.querySelector(".name")?.textContent?.trim() ?? "";
  const overview = field("overview")?.querySelector(".text")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  const title = doc.querySelector("h2.film-name")?.textContent?.trim() ?? "";
  const image = doc.querySelector(".anisc-poster img")?.getAttribute("src") ?? null;
  const coverStyle = doc.querySelector(".anis-cover")?.getAttribute("style") ?? "";
  const cover =
    /url\((['"]?)([^'")]+)\1\)/i.exec(coverStyle)?.[2] ??
    doc.querySelector('meta[property="og:image"]')?.getAttribute("content") ??
    null;
  const quality = doc.querySelector(".tick-quality")?.textContent?.trim() ?? null;
  return {
    title: title ? decode(title) : "",
    overview: overview ? decode(overview) : null,
    image,
    backdrop: cover || image,
    genres,
    rating: /^\d+(\.\d+)?$/.test(score) ? score : null,
    year: /\b((?:19|20)\d{2})\b/.exec(aired)?.[1] ?? null,
    duration,
    quality,
  };
}

/** Detail and episodes read directly by the app from the anime site. */
async function animeNativeRecord(id: string): Promise<AnimeRecord> {
  const parsed = splitAnimeId(id);
  if (!parsed.numId) throw new Error("that anime is not listed");
  const epRes = await nativeGet(
    `${ANIME_SITE}/api/theme/episode/list/${encodeURIComponent(parsed.numId)}`,
    `${ANIME_SITE}/`,
  ).catch(() => null);
  const epPayload = epRes ? (JSON.parse(epRes.body) as { status?: boolean; html?: string }) : null;
  const epData =
    epPayload?.status && epPayload.html
      ? parseEpisodeList(epPayload.html)
      : { slug: "", episodes: [] };
  const slug = parsed.slug || epData.slug;
  if (!slug) throw new Error("that anime is not listed");
  const pageMeta = await nativeGet(`${ANIME_SITE}/${encodeURIComponent(`${slug}-${parsed.numId}`)}`)
    .then((res) => parseDetailPage(res.body))
    .catch(() => null);
  const title = decode(pageMeta?.title ?? "").trim();
  if (!title) throw new Error("that anime is not listed");
  const poster = pageMeta?.image ?? null;
  const duration = pageMeta?.duration ?? "";
  return {
    id: `${slug}-${parsed.numId}`,
    numId: parsed.numId,
    slug,
    title,
    overview: pageMeta?.overview ?? null,
    poster,
    backdrop: pageMeta?.backdrop ?? poster,
    genres: pageMeta?.genres ?? [],
    rating: pageMeta?.rating ?? null,
    year: pageMeta?.year ?? null,
    runtime: duration ? Number(duration.replace(/[^\d]/g, "")) || null : null,
    quality: pageMeta?.quality ?? null,
    episodes: epData.episodes,
  };
}

/** Detail and episodes come from the same answer: ask once per title. */
const animeRecords = new Map<string, Promise<AnimeRecord>>();

function animeRecord(id: string) {
  let pending = animeRecords.get(id);
  if (!pending) {
    pending = (async () => {
      if (isNative() && ANIME_SITE) {
        try {
          return await animeNativeRecord(id);
        } catch {
          /* fall through to Catflix's server */
        }
      }
      let missing = false;
      try {
        const response = await fetch(backendUrl(`/anime/detail?${params({ id })}`), {
          headers: { accept: "application/json" },
        });
        if (response.ok) return (await response.json()) as AnimeRecord;
        if (response.status === 404) missing = true;
      } catch {
        /* fall through to the bridge */
      }
      if (missing) throw new Error("that anime is not listed");
      const { numId, slug } = splitAnimeId(id);
      const payload = await bridged<BridgeDetail>(
        `/detail?${params({ id: numId || id, slug: slug || "-" })}`,
      );
      if (!payload?.id) throw new Error("that anime is not listed");
      const year =
        /\b(19|20)\d{2}\b/.exec(payload.aired ?? "")?.[0] ??
        (payload.year != null ? String(payload.year) : null);
      return {
        id: payload.slug ? `${payload.slug}-${payload.id}` : String(payload.id),
        numId: String(payload.id),
        slug: payload.slug ?? slug,
        title: decode(payload.title),
        overview: payload.synopsis ? decode(payload.synopsis) : null,
        poster: payload.image ?? null,
        backdrop: payload.coverUrl ?? payload.image ?? null,
        genres: payload.genres ?? [],
        rating: payload.rating != null ? String(payload.rating) : null,
        year,
        runtime: payload.duration ? Number(payload.duration.replace(/[^\d]/g, "")) || null : null,
        quality: payload.quality ?? null,
        episodes: (payload.episodes ?? []).map((entry) => ({ ep: entry.ep, title: `Episode ${entry.ep}` })),
      };
    })();
    animeRecords.set(id, pending);
    pending.catch(() => animeRecords.delete(id));
  }
  return pending;
}

/** New titles come without artwork in their detail; the search listing has their poster. */
async function animePoster(id: string, title: string) {
  const numId = splitAnimeId(id).numId;
  const found = await animeSearch(title).catch(() => []);
  return (
    found.find((entry) => entry.id === id || (numId && splitAnimeId(entry.id).numId === numId))?.image ??
    found[0]?.image ??
    null
  );
}

export async function animeDetails(id: string): Promise<Details> {
  const payload = await animeRecord(id);
  if (!payload?.title) throw new Error("that anime is not listed");
  const title = decode(payload.title);
  const image = payload.poster ?? (await animePoster(id, title));
  return {
    success: true,
    id: payload.id || id,
    title,
    type: "anime",
    overview: payload.overview ? decode(payload.overview) : null,
    poster: image,
    backdrop: payload.backdrop ?? image,
    genres: payload.genres ?? [],
    rating: payload.rating ?? null,
    year: payload.year ?? null,
    release_date: payload.year ?? null,
    runtime: payload.runtime ?? null,
    quality: payload.quality ?? null,
  };
}

/**
 * The episode list, in the shape the detail page already draws. The source has no per-episode
 * pictures, so each episode shows the series' own art.
 */
export async function animeEpisodes(id: string): Promise<Season & { episodes: Episode[] }> {
  const [payload, details] = await Promise.all([animeRecord(id), animeDetails(id).catch(() => null)]);
  const still = details?.backdrop ?? details?.poster ?? null;
  const episodes = payload.episodes ?? [];
  return {
    id: 1,
    season_number: 1,
    name: "Episodes",
    episode_count: episodes.length,
    episodes: episodes.map((entry) => ({
      id: entry.ep,
      episode_number: entry.ep,
      season_number: 1,
      name: entry.title || `Episode ${entry.ep}`,
      still,
    })),
  };
}

type BridgeSource = {
  ok: boolean;
  playUrl?: string;
  streamUrl?: string;
  quality?: string;
  serverName?: string;
  provider?: string;
  subtitles?: {
    url: string;
    streamUrl?: string;
    label?: string;
    type?: string;
    format?: string;
    lang?: string;
  }[];
};

const animeStreamResult = (payload: BridgeSource, serverName?: string): Streams => {
  const relayed = Boolean(payload.streamUrl);
  return {
    success: true,
    provider: "anime",
    sources: [
      {
        url: payload.streamUrl ? backendUrl(payload.streamUrl) : payload.playUrl!,
        quality: payload.quality && payload.quality !== "auto" ? payload.quality : "auto",
        type: "hls",
        server: serverName || payload.serverName || payload.provider || "anime",
        // Catflix's own `/anime/stream` relay already rewrites the playlist and adds CORS headers.
        skipProxy: relayed,
      },
    ],
    subtitles: (payload.subtitles ?? []).map((entry) => ({
      url: entry.streamUrl ? backendUrl(entry.streamUrl) : entry.url,
      source: entry.url,
      label: entry.label ?? "Subtitles",
      format: entry.format ?? entry.type,
      lang: entry.lang,
    })),
  };
};

/** Resolve one episode directly in the app from the anime site's servers and the stream resolver. */
async function animeNativeStreams(id: string, episode: number): Promise<Streams | null> {
  if (!ANIME_SITE || !ANIME_RESOLVE) return null;
  const record = await animeRecord(id);
  const entry = record.episodes?.find((item) => item.ep === episode);
  if (!entry?.id) return null;
  const srvRes = await nativeGet(
    `${ANIME_SITE}/api/theme/episode/servers?episodeId=${encodeURIComponent(entry.id)}`,
    `${ANIME_SITE}/`,
  );
  const srvPayload = JSON.parse(srvRes.body) as { status?: boolean; html?: string };
  if (!srvPayload?.status || !srvPayload.html) return null;
  const doc = new DOMParser().parseFromString(srvPayload.html, "text/html");
  const servers: { type: string; name: string; url: string }[] = [];
  for (const item of doc.querySelectorAll<HTMLElement>(".server-item")) {
    const hash = item.getAttribute("data-hash") ?? "";
    if (!hash) continue;
    try {
      const url = atob(hash).trim();
      if (/^https?:\/\//.test(url)) {
        servers.push({
          type: (item.getAttribute("data-type") ?? "sub").toLowerCase(),
          name: item.getAttribute("data-server-name") ?? "anime",
          url,
        });
      }
    } catch {
      /* skip invalid base64 */
    }
  }
  const ordered = [
    ...servers.filter((server) => server.type === "sub"),
    ...servers.filter((server) => server.type !== "sub"),
  ];
  for (const server of ordered) {
    try {
      const response = await proxied(`${ANIME_RESOLVE}?${params({ url: server.url })}`);
      const payload = (await response.json()) as BridgeSource;
      if (payload.ok && payload.playUrl) return animeStreamResult(payload, server.name);
    } catch {
      /* try the next server */
    }
  }
  return null;
}

/** Short-lived in-flight cache so Watch can prefetch while metadata loads. */
const animeStreamCache = new Map<string, { at: number; pending: Promise<Streams> }>();
const STREAM_CACHE_TTL = 60_000;

async function fetchAnimeStreams(id: string, episode: number): Promise<Streams> {
  try {
    const response = await fetch(backendUrl(`/anime/resolve?${params({ id, ep: episode })}`), {
      headers: { accept: "application/json" },
    });
    if (response.ok) {
      const payload = (await response.json()) as BridgeSource;
      if (payload.ok && (payload.streamUrl || payload.playUrl)) return animeStreamResult(payload);
    }
  } catch {
    /* fall through to native resolution */
  }
  if (isNative() && ANIME_SITE && ANIME_RESOLVE) {
    try {
      const result = await animeNativeStreams(id, episode);
      if (result) return result;
    } catch {
      /* fall through to the legacy bridge */
    }
  }
  const { numId } = splitAnimeId(id);
  const payload = await bridged<BridgeSource>(`/resolve?${params({ id: numId || id, ep: episode, sv: 12 })}`);
  if (!payload.ok || !payload.playUrl) return { success: true, sources: [], subtitles: [] };
  return animeStreamResult(payload);
}

/**
 * Resolve one episode to a playable source. Catflix's server resolves and relays the HLS stream
 * directly (`/anime/stream`) so playback never depends on an external media proxy.
 */
export function animeStreams(id: string, episode: number): Promise<Streams> {
  const key = `${id}:${episode}`;
  const known = animeStreamCache.get(key);
  if (known && Date.now() - known.at < STREAM_CACHE_TTL) return known.pending;
  const pending = fetchAnimeStreams(id, episode).then((result) => {
    if (!result.sources?.length) animeStreamCache.delete(key);
    return result;
  });
  pending.catch(() => animeStreamCache.delete(key));
  animeStreamCache.set(key, { at: Date.now(), pending });
  if (animeStreamCache.size > 16) animeStreamCache.delete(animeStreamCache.keys().next().value!);
  return pending;
}

/** Start resolving an anime episode early (e.g. while details/episodes load). */
export function prefetchAnimeStreams(id: string, episode: number) {
  void animeStreams(id, episode).catch(() => undefined);
}

/* ------------------------------------------------------------------- drama */

/** The drama site's WordPress category ids, the regions and two states of the site. */
export const DRAMA_REGIONS: { id: number; name: string }[] = [
  { id: 5, name: "China" },
  { id: 6, name: "South Korea" },
  { id: 7, name: "Philippines" },
  { id: 37, name: "Thailand" },
  { id: 16, name: "Japan" },
  { id: 14, name: "Hong Kong" },
  { id: 40, name: "Taiwan" },
  { id: 13, name: "United States" },
  { id: 15, name: "Hollywood" },
];

export const DRAMA_KINDS: { id: number; name: string }[] = [
  { id: 4, name: "Series" },
  { id: 9, name: "Film" },
];

export const DRAMA_STATES: { id: number; name: string }[] = [
  { id: 12, name: "Ongoing" },
  { id: 8, name: "Completed" },
];

type WpPost = {
  id: number;
  slug: string;
  title: { rendered: string };
  date: string;
  featured_media?: number;
  categories?: number[];
  meta?: { episode_or_runtime?: string; release_year?: string; release_status?: string };
};

/** Every HTML entity, named or numeric, decoded by the browser's own parser. */
const decode = (text: string) =>
  text.includes("&") ? (new DOMParser().parseFromString(text, "text/html").body.textContent ?? text) : text;

const strip = (html: string) =>
  decode(html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

/** One post as an `Item`; the region shown is the first regional category. */
const dramaItem = (post: WpPost, posters: Map<number, string>): Item => {
  const region = DRAMA_REGIONS.find((entry) => post.categories?.includes(entry.id))?.name;
  const image = post.featured_media ? poster(posters.get(post.featured_media)) : null;
  return {
    id: post.slug,
    title: decode(strip(post.title.rendered)),
    type: "drama",
    image,
    poster: image,
    year: post.meta?.release_year ?? post.date.slice(0, 4),
    rating: null,
    overview: region ?? null,
  };
};

/** Media ids → image URLs, in one request (the WP list only carries the id). */
async function postersFor(ids: number[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<number, string>();
  const records = await readJson<{ id: number; source_url: string }[]>(
    `${DRAMA}/wp-json/wp/v2/media?${params({
      per_page: unique.length,
      include: unique.join(","),
      _fields: "id,source_url",
    })}`,
  ).catch(() => []);
  return new Map(records.map((record) => [record.id, record.source_url]));
}

export async function dramaList(page = 1, region?: number, kind?: number, state?: number) {
  const categories = [region, kind, state].filter(Boolean).join(",");
  // 40 a page: the Reader folds the whole answer into one JSON string, so smaller pages travel better.
  const posts = await readJson<WpPost[]>(
    `${DRAMA}/wp-json/wp/v2/posts?${params({
      per_page: 40,
      page,
      categories,
      _fields: "id,slug,title,date,featured_media,categories,meta",
    })}`,
  );
  const posters = await postersFor(posts.map((post) => post.featured_media ?? 0));
  // The relayed answer carries no total count, so a full page means "there may be one more".
  const pages = posts.length < 40 ? page : page + 1;
  return { items: posts.map((post) => dramaItem(post, posters)), pages };
}

/** The genres Catflix's server worked out for the dramas (see `server/dramaGenres.mjs`). */
export async function dramaGenres(): Promise<{ id: string; count: number }[]> {
  const response = await fetch(backendUrl("/drama/genres"), { headers: { accept: "application/json" } });
  if (!response.ok) return [];
  return ((await response.json()) as { genres?: { id: string; count: number }[] }).genres ?? [];
}

/** One page (40) of the dramas of a genre, with the region, kind and state filters too. */
export async function dramaListByGenre(
  genre: string,
  page = 1,
  region?: number,
  kind?: number,
  state?: number,
) {
  const response = await fetch(backendUrl(`/drama/genres?${params({ genre, region, kind, state })}`), {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Catflix could not read this genre (${response.status})`);
  const { ids } = (await response.json()) as { ids: number[] };
  const slice = ids.slice((page - 1) * 40, page * 40);
  if (!slice.length) return { items: [] as Item[], pages: 1 };
  const posts = await readJson<WpPost[]>(
    `${DRAMA}/wp-json/wp/v2/posts?${params({
      per_page: slice.length,
      include: slice.join(","),
      orderby: "include",
      _fields: "id,slug,title,date,featured_media,categories,meta",
    })}`,
  );
  const posters = await postersFor(posts.map((post) => post.featured_media ?? 0));
  return {
    items: posts.map((post) => dramaItem(post, posters)),
    pages: Math.max(1, Math.ceil(ids.length / 40)),
  };
}

export async function dramaSearch(term: string) {
  const posts = await readJson<WpPost[]>(
    `${DRAMA}/wp-json/wp/v2/posts?${params({
      per_page: 30,
      search: term,
      _fields: "id,slug,title,date,featured_media,categories,meta",
    })}`,
  );
  const posters = await postersFor(posts.map((post) => post.featured_media ?? 0));
  return posts.map((post) => dramaItem(post, posters));
}

/**
 * The playlist feed a drama post points at: one `url|languages|subtitle files` entry per
 * episode, separated by `;`.
 */
async function playlists(postId: string) {
  let content = "";
  for (const feed of config.dramaPlaylists) {
    // The feed sends no CORS headers, so it is read through the same chain as the drama site.
    const entry = await readJson<{ entry?: { content?: { $t?: string } } }>(
      feed.replace("{id}", postId),
    ).catch(() => null);
    content = entry?.entry?.content?.$t ?? "";
    if (content) break;
  }
  return content
    .split(";")
    .map((chunk) => chunk.trim())
    .filter((chunk) => /^https?:\/\//.test(chunk))
    .map((chunk) => {
      const [url, labels, files] = chunk.split("|");
      const names = (labels ?? "").split(",");
      return {
        url: url.trim(),
        subtitles: (files ?? "")
          .split(",")
          .map((file, index) => {
            // Labels come as typed on the site ("indonesian"): capitalise them for the menu.
            const name = names[index]?.trim() || "Subtitles";
            return { url: file.trim(), label: name[0].toUpperCase() + name.slice(1) };
          })
          .filter((entry) => /^https?:\/\//.test(entry.url)),
      };
    });
}

type WpDetail = WpPost & {
  content: { rendered: string };
};

/** Detail, episodes and playback all need the same post: read it once per title. */
const posts = new Map<string, Promise<WpDetail>>();

function dramaPost(slug: string) {
  let pending = posts.get(slug);
  if (!pending) {
    pending = readPost(slug);
    posts.set(slug, pending);
    pending.catch(() => posts.delete(slug));
  }
  return pending;
}

async function readPost(slug: string) {
  const posts = await readJson<WpDetail[]>(
    `${DRAMA}/wp-json/wp/v2/posts?${params({
      slug,
      _fields: "id,slug,title,date,featured_media,categories,meta,content",
    })}`,
  );
  if (!posts[0]) throw new Error("that drama is not listed");
  return posts[0];
}

export async function dramaDetails(slug: string): Promise<Details> {
  const post = await dramaPost(slug);
  const posters = await postersFor([post.featured_media ?? 0]);
  // The body is an accordion; the description is its first real paragraph.
  const paragraph = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(post.content.rendered)?.[1] ?? "";
  const synopsis = strip(paragraph);
  const region = DRAMA_REGIONS.filter((entry) => post.categories?.includes(entry.id)).map(
    (entry) => entry.name,
  );
  return {
    success: true,
    id: post.slug,
    title: decode(strip(post.title.rendered)),
    type: "drama",
    overview: synopsis || null,
    poster: post.featured_media ? poster(posters.get(post.featured_media)) : null,
    backdrop: post.featured_media ? poster(posters.get(post.featured_media)) : null,
    genres: region,
    year: post.meta?.release_year ?? post.date.slice(0, 4),
    release_date: post.date,
  };
}

/** Episode count from the post body (`Total 10`) or its meta, as a one-season list. */
export async function dramaEpisodes(slug: string): Promise<Season & { episodes: Episode[] }> {
  const post = await dramaPost(slug);
  // No per-episode pictures here either: each episode shows the title's poster.
  const posters = await postersFor([post.featured_media ?? 0]);
  const still = post.featured_media ? poster(posters.get(post.featured_media)) : null;
  const total =
    Number(post.meta?.episode_or_runtime ?? 0) ||
    Number(/Total\s+(\d+)/i.exec(post.content.rendered)?.[1] ?? 0) ||
    1;
  return {
    id: 1,
    season_number: 1,
    name: "Episodes",
    episode_count: total,
    episodes: Array.from({ length: Math.min(total, 200) }, (_, index) => ({
      id: index + 1,
      episode_number: index + 1,
      season_number: 1,
      name: `Episode ${index + 1}`,
      still,
    })),
  };
}

export async function dramaStreams(slug: string, episode: number): Promise<Streams> {
  const post = await dramaPost(slug);
  const postId = /data-post-id="(\d+)"/.exec(post.content.rendered)?.[1];
  if (!postId) return { success: true, sources: [], subtitles: [] };
  const sources = await playlists(postId);
  const chosen = sources[episode - 1];
  if (!chosen) return { success: true, sources: [], subtitles: [] };
  // Referer-locked hosts play through a relay: the app's own, or the website's server
  // (`server.mjs`). In local development in a plain browser there is none, and they can't play.
  /** The address to play from, through the relay when the host insists on its own site. */
  const via = (url: string) =>
    !config.lockedHosts.test(new URL(url).hostname)
      ? url
      : isNative()
        ? relayedUrl(url, DRAMA_REFERER)
        : SAME_ORIGIN
          ? backendUrl(`/stream?${params({ url })}`)
          : url;
  /**
   * A locked host hands out a notice file instead of the subtitles unless the request looks like
   * a player's, so a browser reads those files through the server's relay; in the app they stay
   * as they are, and are read with a player's headers (`captions.ts`). The original address is
   * kept either way, to make new subtitles from.
   */
  const subtitle = (url: string) =>
    SAME_ORIGIN && config.lockedHosts.test(new URL(url).hostname)
      ? backendUrl(`/stream?${params({ url })}`)
      : url;
  return {
    success: true,
    provider: "drama",
    sources: [
      {
        url: via(chosen.url),
        type: chosen.url.includes(".m3u8") ? "hls" : "mp4",
        server: "drama",
        // Drama streams play directly or via Catflix's own relay — never the film catalogue proxy.
        skipProxy: true,
      },
    ],
    subtitles: chosen.subtitles.map((entry) => ({ ...entry, url: subtitle(entry.url), source: entry.url })),
  };
}
