// "Trending on…": what is popular on the big streaming platforms right now, shown as rows of
// Catflix's own titles. Only ranking data is read, from published data files and JSON APIs (no
// pages are scraped), and each ranked title is matched to Catflix's catalogue by its name;
// titles Catflix does not have are left out.
//
//   Netflix          the weekly Top 10 data files (global, or one country's)
//   Disney+, Max…    TMDB's "popular on this provider" lists, when TMDB_API_KEY is set
//   Anime            MyAnimeList's top airing (Jikan API), AniList's trending as a fallback
//   Asian drama      the Netflix TV Top 10 of Korea, Taiwan and Thailand (DRAMA_TRENDING_COUNTRIES);
//                    matched to the drama catalogue by the app, which can read that catalogue
//
// Lists are refreshed every TRENDING_REFRESH_HOURS and kept in the database, so a source that is
// down only means the last list stays a little longer.
import { parseFilterPage } from "./anime.mjs";
import { config } from "./config.mjs";
import { db } from "./db.mjs";
import { fail, send } from "./http.mjs";

const TIMEOUT = 30_000;
const DAY = 86_400_000;

const readCache = db.prepare("SELECT json, fetched_at AS fetchedAt FROM trending_cache WHERE key = ?");
const writeCache = db.prepare(`
  INSERT INTO trending_cache (key, json, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`);

/** A list, refreshed when older than the refresh time; the last good one when a source fails. */
async function cached(key, load, ttl = config.trending.refreshHours * 3_600_000) {
  const row = readCache.get(key);
  const fresh = row && Date.now() - row.fetchedAt < ttl;
  if (fresh) return JSON.parse(row.json);
  try {
    const value = await load();
    if (value && (!Array.isArray(value) || value.length)) {
      writeCache.run(key, JSON.stringify(value), Date.now());
      return value;
    }
  } catch (error) {
    console.warn(`[trending] ${key}: ${error.message}`);
  }
  return row ? JSON.parse(row.json) : null;
}

const normal = (title) =>
  String(title ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/* ------------------------------------------------------------- matching */

async function catalogue(path) {
  for (const host of config.catalogueHosts) {
    try {
      const response = await fetch(host + path, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (response.ok) return await response.json();
    } catch {
      /* the next host */
    }
  }
  return null;
}

/** The Catflix film or series named so (same name, or the same name with a subtitle). */
async function matchTitle(title, type) {
  return cached(
    `match:${type}:${normal(title)}`,
    async () => {
      const found = await catalogue(`/api/search?q=${encodeURIComponent(title)}&page=1`);
      const wanted = normal(title);
      const results = (found?.results ?? []).filter((item) => item.type === type);
      const item =
        results.find((entry) => normal(entry.title) === wanted) ??
        results.find((entry) => normal(entry.title).startsWith(`${wanted} `));
      return item ? [item] : [{ none: true }];
    },
    30 * DAY,
  ).then((value) => (value?.[0] && !value[0].none ? value[0] : null));
}

/** The anime in Catflix's anime catalogue named so (English or Japanese title). */
async function matchAnime(entry) {
  const names = entry.names ?? entry;
  if (!config.animeSite) return null;
  const key = `match:anime:${normal(names[0])}`;
  const found = await cached(
    key,
    async () => {
      for (const name of names.filter(Boolean)) {
        const target = `${config.animeSite}/search?${new URLSearchParams({ keyword: name })}`;
        const html = await fetch(target, {
          headers: {
            "user-agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
            accept: "text/html",
          },
          signal: AbortSignal.timeout(TIMEOUT),
        })
          .then((response) => (response.ok ? response.text() : ""))
          .catch(() => "");
        if (!html) continue;
        const wanted = new Set(names.filter(Boolean).map(normal));
        const hit = parseFilterPage(html, 1).items.find(
          (item) => wanted.has(normal(item.title)) || (item.originalTitle && wanted.has(normal(item.originalTitle))),
        );
        if (hit) {
          return [
            {
              id: hit.id,
              title: hit.title,
              type: "anime",
              image: hit.image ?? null,
              poster: hit.image ?? null,
              rating: hit.rating ?? null,
              year: hit.year ?? null,
            },
          ];
        }
      }
      return [{ none: true }];
    },
    30 * DAY,
  ).then((value) => (value?.[0] && !value[0].none ? value[0] : null));
  if (!found) return null;
  return {
    ...found,
    rating: found.rating ?? entry.rating ?? null,
    year: found.year ?? entry.year ?? null,
  };
}

/** Match a ranked list, keeping its order, without asking the catalogue too much at once. */
async function matchAll(entries, match, limit = 10) {
  const out = [];
  for (const entry of entries) {
    if (out.length >= limit) break;
    const item = await match(entry).catch(() => null);
    if (item && !out.some((known) => known.id === item.id)) out.push(item);
  }
  return out;
}

/* -------------------------------------------------------------- sources */

function parseTsv(text) {
  const [head, ...lines] = text.trim().split("\n");
  const names = head.split("\t");
  return lines.map((line) =>
    Object.fromEntries(line.split("\t").map((value, index) => [names[index], value])),
  );
}

/** The latest Netflix Top 10: global, or one country's. */
async function netflixTop10(country) {
  const file = country ? "all-weeks-countries.tsv" : "all-weeks-global.tsv";
  return cached(`netflix:${country || "global"}`, async () => {
    const response = await fetch(`${config.trending.netflixUrl}/${file}`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Top 10 answered ${response.status}`);
    let rows = parseTsv(await response.text());
    if (country) rows = rows.filter((row) => row.country_iso2 === country);
    const latest = rows.reduce((max, row) => (row.week > max ? row.week : max), "");
    return rows
      .filter((row) => row.week === latest)
      .map((row) => ({
        title: row.show_title,
        type: /^films/i.test(row.category) ? "movie" : "tv",
        rank: Number(row.weekly_rank),
        week: row.week,
      }));
  });
}

/** Several countries' lists from the one countries file (read once). */
async function netflixCountries(countries) {
  return cached(`netflix:countries:${countries.join(",")}`, async () => {
    const response = await fetch(`${config.trending.netflixUrl}/all-weeks-countries.tsv`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Top 10 answered ${response.status}`);
    const rows = parseTsv(await response.text()).filter((row) => countries.includes(row.country_iso2));
    const latest = rows.reduce((max, row) => (row.week > max ? row.week : max), "");
    return rows
      .filter((row) => row.week === latest && /^tv/i.test(row.category))
      .sort((a, b) => Number(a.weekly_rank) - Number(b.weekly_rank))
      .map((row) => ({ title: row.show_title, country: row.country_iso2, rank: Number(row.weekly_rank) }));
  });
}

async function netflixRows() {
  const region = config.trending.region;
  let list = await netflixTop10(region);
  if (!list?.length && region) list = await netflixTop10("");
  if (!list?.length) return [];
  const byType = (type) => list.filter((entry) => entry.type === type).sort((a, b) => a.rank - b.rank);
  const [films, series] = await Promise.all([
    matchAll(byType("movie"), (entry) => matchTitle(entry.title, "movie")),
    matchAll(byType("tv"), (entry) => matchTitle(entry.title, "tv")),
  ]);
  const week = list[0]?.week;
  return [
    { id: "netflix", platform: "Netflix", scope: "movie", week, items: films },
    { id: "netflix", platform: "Netflix", scope: "tv", week, items: series },
  ];
}

/** Popular titles on another platform, from TMDB's provider data (ids are Catflix's own). */
async function providerRows() {
  const { tmdbKey, tmdbToken, tmdbUrl, providers, providerRegion } = config.trending;
  if (!tmdbKey && !tmdbToken) return [];
  const rows = [];
  for (const provider of providers) {
    for (const scope of ["movie", "tv"]) {
      const items = await cached(`provider:${provider.id}:${scope}:${providerRegion}`, async () => {
        const query = new URLSearchParams({
          ...(tmdbToken ? {} : { api_key: tmdbKey }),
          watch_region: providerRegion,
          with_watch_providers: String(provider.id),
          sort_by: "popularity.desc",
          page: "1",
        });
        const response = await fetch(`${tmdbUrl}/discover/${scope}?${query}`, {
          headers: tmdbToken ? { Authorization: `Bearer ${tmdbToken}`, accept: "application/json" } : {},
          signal: AbortSignal.timeout(TIMEOUT),
        });
        if (!response.ok) throw new Error(`TMDB answered ${response.status}`);
        const payload = await response.json();
        return (payload.results ?? []).slice(0, 20).map((entry) => ({
          id: String(entry.id),
          title: entry.title ?? entry.name,
          type: scope,
          overview: entry.overview,
          image: entry.poster_path ? `https://image.tmdb.org/t/p/w500${entry.poster_path}` : null,
          backdrop: entry.backdrop_path ? `https://image.tmdb.org/t/p/w780${entry.backdrop_path}` : null,
          year: String(entry.release_date ?? entry.first_air_date ?? "").slice(0, 4) || null,
          rating: entry.vote_average ? entry.vote_average.toFixed(1) : null,
        }));
      });
      if (items?.length)
        rows.push({ id: provider.name, platform: providerName(provider.name), scope, items });
    }
  }
  return rows;
}

const PROVIDER_NAMES = {
  disney: "Disney+",
  max: "HBO Max",
  hbo: "HBO Max",
  prime: "Prime Video",
  apple: "Apple TV+",
  hulu: "Hulu",
  paramount: "Paramount+",
  viu: "Viu",
  vidio: "Vidio",
};
const providerName = (name) => PROVIDER_NAMES[name] ?? name.replace(/^\w/, (letter) => letter.toUpperCase());

/** Anime ranked now: MyAnimeList's top airing, or AniList's trending when that does not answer. */
async function animeRanking() {
  const fromMal = await cached("anime:mal", async () => {
    const response = await fetch(`${config.trending.jikanUrl}/top/anime?filter=airing&limit=25`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Jikan answered ${response.status}`);
    const payload = await response.json();
    return (payload.data ?? []).map((entry) => ({
      names: [entry.title_english, entry.title, entry.title_japanese].filter(Boolean),
      rating: Number(entry.score) > 0 ? Number(entry.score).toFixed(2).replace(/0$/, "") : null,
      year: entry.year ? String(entry.year) : (entry.aired?.prop?.from?.year ? String(entry.aired.prop.from.year) : null),
    }));
  });
  if (fromMal?.length) return { source: "MyAnimeList", list: fromMal };
  const fromAnilist = await cached("anime:anilist", async () => {
    const response = await fetch(config.trending.anilistUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        query:
          "{ Page(perPage: 25) { media(type: ANIME, sort: TRENDING_DESC, isAdult: false) { title { english romaji } averageScore seasonYear } } }",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`AniList answered ${response.status}`);
    const payload = await response.json();
    return (payload.data?.Page?.media ?? []).map((entry) => ({
      names: [entry.title?.english, entry.title?.romaji].filter(Boolean),
      rating: entry.averageScore ? (entry.averageScore / 10).toFixed(1) : null,
      year: entry.seasonYear ? String(entry.seasonYear) : null,
    }));
  });
  return { source: "AniList", list: fromAnilist ?? [] };
}

async function animeRow() {
  const ranking = await animeRanking();
  const items = await matchAll(ranking.list, (entry) => matchAnime(entry), 15);
  return items.length ? [{ id: "anime", platform: ranking.source, scope: "anime", items }] : [];
}

/** Drama: the ranked names only; the app matches them to its drama catalogue. */
async function dramaRow() {
  const countries = config.trending.dramaCountries;
  if (!countries.length) return [];
  const list = await netflixCountries(countries);
  const seen = new Set();
  const titles = (list ?? [])
    .filter((entry) => {
      const key = normal(entry.title);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20)
    .map((entry) => entry.title);
  return titles.length ? [{ id: "drama", platform: "Netflix", scope: "drama", titles, items: [] }] : [];
}

/** Rows are worked out once at a time; requests meanwhile share the same answer. */
let building = null;
async function allRows() {
  const cachedRows = readCache.get("rows");
  if (cachedRows && Date.now() - cachedRows.fetchedAt < config.trending.refreshHours * 3_600_000) {
    return { rows: JSON.parse(cachedRows.json), updatedAt: cachedRows.fetchedAt };
  }
  building ??= (async () => {
    try {
      const parts = await Promise.allSettled([netflixRows(), providerRows(), animeRow(), dramaRow()]);
      const rows = parts.flatMap((part) => (part.status === "fulfilled" ? part.value : []));
      const usable = rows.filter((row) => row.items.length >= 3 || row.titles?.length);
      if (usable.length) writeCache.run("rows", JSON.stringify(usable), Date.now());
      return usable.length ? { rows: usable, updatedAt: Date.now() } : null;
    } finally {
      building = null;
    }
  })();
  const built = await building;
  if (built) return built;
  return cachedRows ? { rows: JSON.parse(cachedRows.json), updatedAt: cachedRows.fetchedAt } : { rows: [] };
}

/** Warm the lists at start-up and keep them fresh, so no viewer waits for them. */
export function startTrending() {
  const refresh = () => allRows().catch((error) => console.warn(`[trending] ${error.message}`));
  setTimeout(refresh, 5_000);
  setInterval(refresh, Math.max(1, config.trending.refreshHours) * 3_600_000 + 60_000).unref();
}

export async function handleTrending(req, res) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  const result = await allRows();
  // Old matches are dropped now and then so renamed or newly added titles are found again.
  db.prepare("DELETE FROM trending_cache WHERE key LIKE 'match:%' AND fetched_at < ?").run(
    Date.now() - 30 * DAY,
  );
  send(res, 200, result, { "Cache-Control": "public, max-age=600" });
}
