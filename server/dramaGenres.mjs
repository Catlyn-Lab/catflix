// Genres for the Asian drama catalogue, which has none of its own (only region, film or series,
// and state). The catalogue is small, so this server matches each drama once to TMDB by its
// title, year and country, takes TMDB's genres and keywords, and turns them into a short list
// that suits Asian drama. Matches are kept in the database; new titles are matched within a day
// and old ones again each month. Titles without a match simply have no genre.
import { config } from "./config.mjs";
import { db } from "./db.mjs";
import { fail, send } from "./http.mjs";

const DAY = 86_400_000;
const TIMEOUT = 30_000;

/** Catflix's drama genres, in the order the chips are shown. */
export const DRAMA_GENRES = [
  "romance",
  "romcom",
  "comedy",
  "drama",
  "thriller",
  "mystery",
  "action",
  "fantasy",
  "historical",
  "medical",
  "family",
  "youth",
];

/** The drama site's region categories → TMDB origin countries. */
const COUNTRIES = { 5: "CN", 6: "KR", 7: "PH", 37: "TH", 16: "JP", 14: "HK", 40: "TW", 13: "US", 15: "US" };
const FILM = 9;

const has = (words, ...wanted) => wanted.some((word) => words.some((entry) => entry.includes(word)));

/** TMDB genre ids and keyword names → Catflix genres. */
function classify(genreIds, keywords) {
  const ids = new Set(genreIds);
  const words = keywords.map((word) => word.toLowerCase());
  const out = new Set();
  const romance = ids.has(10749) || has(words, "romance", "romantic", "love", "first love", "dating");
  const comedy = ids.has(35) || has(words, "comedy", "sitcom");
  if (romance) out.add("romance");
  if (romance && (comedy || has(words, "romantic comedy"))) out.add("romcom");
  if (comedy) out.add("comedy");
  if (ids.has(18)) out.add("drama");
  if (
    ids.has(80) ||
    ids.has(53) ||
    has(words, "thriller", "revenge", "murder", "crime", "serial killer", "detective")
  )
    out.add("thriller");
  if (ids.has(9648) || has(words, "mystery")) out.add("mystery");
  if (ids.has(28) || ids.has(10759) || has(words, "martial arts", "action", "fight")) out.add("action");
  if (
    ids.has(14) ||
    ids.has(10765) ||
    has(words, "fantasy", "supernatural", "time travel", "ghost", "magic", "xianxia")
  )
    out.add("fantasy");
  if (
    ids.has(36) ||
    ids.has(10768) ||
    has(words, "historical", "joseon", "period", "ancient", "wuxia", "costume", "dynasty")
  )
    out.add("historical");
  if (has(words, "hospital", "doctor", "medical", "surgeon", "nurse")) out.add("medical");
  if (ids.has(10751) || has(words, "family")) out.add("family");
  if (has(words, "high school", "school", "youth", "teenager", "university", "college", "coming of age"))
    out.add("youth");
  return DRAMA_GENRES.filter((genre) => out.has(genre));
}

const upsert = db.prepare(`
  INSERT INTO drama_genres (post_id, slug, categories, genres, tmdb_id, matched_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(post_id) DO UPDATE SET slug = excluded.slug, categories = excluded.categories,
    genres = excluded.genres, tmdb_id = excluded.tmdb_id, matched_at = excluded.matched_at`);
const known = db.prepare("SELECT post_id AS id, matched_at AS matchedAt FROM drama_genres");

/** A drama site address, directly or through the public reader (the site challenges some servers). */
async function readSite(url) {
  for (const target of [url, config.reader ? `${config.reader}${url}` : null].filter(Boolean)) {
    try {
      const response = await fetch(target, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (!response.ok) continue;
      let payload = await response.json();
      if (typeof payload?.data?.content === "string") payload = JSON.parse(payload.data.content);
      if (Array.isArray(payload)) return payload;
    } catch {
      /* the next way */
    }
  }
  return null;
}

/** Every drama post: id, slug, title, year and categories. */
async function allPosts() {
  const posts = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await readSite(
      `${config.dramaSite}/wp-json/wp/v2/posts?per_page=40&page=${page}&_fields=id,slug,title,date,categories,meta`,
    );
    if (!batch?.length) break;
    posts.push(...batch);
    if (batch.length < 40) break;
  }
  return posts;
}

const strip = (html) =>
  String(html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&")
    .trim();

/** "Love Next Door (2024) Episode 1-16 END" → "Love Next Door". */
const cleanTitle = (title) =>
  title
    .replace(/\(\s*\d{4}\s*\)/g, " ")
    .replace(/\b(season|part|volume)\s*\d+\b.*$/i, " ")
    .replace(/\b(episode|ep|eps)\b.*$/i, " ")
    .replace(/\b(sub(title)?s?|indo(nesia)?|english|end|complete|full)\b/gi, " ")
    .replace(/[|[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

async function tmdb(path) {
  const { tmdbKey, tmdbToken, tmdbUrl } = config.trending;
  const joiner = path.includes("?") ? "&" : "?";
  const response = await fetch(`${tmdbUrl}${path}${tmdbToken ? "" : `${joiner}api_key=${tmdbKey}`}`, {
    headers: tmdbToken ? { Authorization: `Bearer ${tmdbToken}`, accept: "application/json" } : {},
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`TMDB answered ${response.status}`);
  return response.json();
}

/** The TMDB title for a drama post: its genres and keywords, or null. */
async function match(post) {
  const film = (post.categories ?? []).includes(FILM);
  const kind = film ? "movie" : "tv";
  const country = (post.categories ?? []).map((id) => COUNTRIES[id]).find(Boolean);
  const year = post.meta?.release_year || String(post.date ?? "").slice(0, 4);
  const query = cleanTitle(strip(post.title?.rendered));
  if (!query) return null;
  const search = async (withYear) => {
    const params = new URLSearchParams({ query, include_adult: "false" });
    if (withYear && year) params.set(film ? "year" : "first_air_date_year", year);
    return (await tmdb(`/search/${kind}?${params}`)).results ?? [];
  };
  let results = await search(true);
  if (!results.length) results = await search(false);
  const best =
    results.find((entry) => country && (entry.origin_country ?? []).includes(country)) ??
    results.find(
      (entry) => country && entry.original_language && countryLanguage(country) === entry.original_language,
    ) ??
    results[0];
  if (!best) return null;
  const words = await tmdb(`/${kind}/${best.id}/keywords`).catch(() => ({}));
  const keywords = (words.keywords ?? words.results ?? []).map((entry) => entry.name);
  return { id: best.id, genres: classify(best.genre_ids ?? [], keywords) };
}

const countryLanguage = (country) =>
  ({ KR: "ko", CN: "zh", TW: "zh", HK: "cn", JP: "ja", TH: "th", PH: "tl", US: "en" })[country];

let running = false;
/** Match new dramas, and old matches again after a month. */
export async function refreshDramaGenres() {
  const { tmdbKey, tmdbToken } = config.trending;
  if (running || !config.dramaSite || (!tmdbKey && !tmdbToken)) return;
  running = true;
  try {
    const posts = await allPosts();
    const seen = new Map(known.all().map((row) => [row.id, row.matchedAt]));
    let matched = 0;
    for (const post of posts) {
      const at = seen.get(post.id);
      if (at && Date.now() - at < 30 * DAY) continue;
      const found = await match(post).catch(() => null);
      upsert.run(
        post.id,
        post.slug,
        JSON.stringify(post.categories ?? []),
        JSON.stringify(found?.genres ?? []),
        found?.id ?? null,
        Date.now(),
      );
      matched++;
    }
    if (matched) console.log(`[drama genres] matched ${matched} of ${posts.length} dramas`);
  } catch (error) {
    console.warn(`[drama genres] ${error.message}`);
  } finally {
    running = false;
  }
}

export function startDramaGenres() {
  setTimeout(() => void refreshDramaGenres(), 20_000);
  setInterval(() => void refreshDramaGenres(), DAY).unref();
}

const rows = db.prepare("SELECT post_id AS id, categories, genres FROM drama_genres");

/**
 * GET /drama/genres → { genres: [{ id, count }] } (genres with at least one title)
 * GET /drama/genres?genre=romance&region=6&kind=4 → { ids: [post ids, newest first] }
 */
export function handleDramaGenres(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  const all = rows.all().map((row) => ({
    id: row.id,
    categories: JSON.parse(row.categories || "[]"),
    genres: JSON.parse(row.genres || "[]"),
  }));
  const genre = url.searchParams.get("genre");
  if (!genre) {
    const counts = new Map();
    for (const row of all) for (const name of row.genres) counts.set(name, (counts.get(name) ?? 0) + 1);
    return send(
      res,
      200,
      {
        genres: DRAMA_GENRES.filter((name) => counts.get(name)).map((id) => ({ id, count: counts.get(id) })),
      },
      { "Cache-Control": "public, max-age=1800" },
    );
  }
  const wanted = ["region", "kind", "state"]
    .map((name) => Number(url.searchParams.get(name)))
    .filter(Boolean);
  const ids = all
    .filter((row) => row.genres.includes(genre) && wanted.every((id) => row.categories.includes(id)))
    .map((row) => row.id)
    .sort((a, b) => b - a);
  return send(res, 200, { ids }, { "Cache-Control": "public, max-age=1800" });
}
