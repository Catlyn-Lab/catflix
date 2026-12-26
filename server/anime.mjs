// The anime catalogue's filtered lists, title details and episode stream resolution.
// The apps read the catalogue site themselves when they can; browsers and televisions cannot
// (no CORS headers), so this server reads the same pages and endpoints for them. Answers are
// kept briefly in memory.
import { config } from "./config.mjs";
import { db } from "./db.mjs";
import { fail, pipeBody, readJson, send } from "./http.mjs";

const KEEP = 30 * 60_000;
const KEEP_STREAM = 10 * 60_000;
const KEEP_MEDIA_URL = 6 * 60 * 60_000;
const META_TTL = 30 * 86_400_000;
const META_MISSING_TTL = 3 * 86_400_000;
const TIMEOUT = 25_000;
const ADULT_GENRES = ["ecchi", "erotica", "hentai"];
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/** How each Catflix ordering maps onto the site's filter form (as in src/lib/sources.ts). */
const FILTERS = {
  trending: { sort: "most_viewed" },
  updated: { sort: "most_viewed", status: "releasing" },
  newest: { sort: "added_date" },
  az: { sort: "title_az" },
};

const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", radic: "√", nbsp: " " };
const decode = (text) =>
  String(text ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&([a-z0-9#]+);/gi, (match, name) => entities[name] ?? match);

/** Split `<slug>-<id>` or a legacy numeric `<id>` into its parts. */
export function splitAnimeId(raw) {
  const value = String(raw ?? "").trim();
  if (/^\d+$/.test(value)) return { numId: value, slug: "" };
  const match = /^([a-z0-9][a-z0-9._-]*)-(\d+)$/i.exec(value);
  if (match) return { numId: match[2], slug: match[1] };
  return { numId: "", slug: "" };
}

/** The filter list's cards: id (with slug), title and poster, and how many pages there are. */
export function parseFilterPage(html, page) {
  const items = [];
  for (const chunk of html.split('<div class="flw-item').slice(1)) {
    const anchor = /<a\b([^>]*\bclass="[^"]*\bdynamic-name\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/i.exec(chunk);
    const href = anchor ? (/\bhref="([^"]+)"/i.exec(anchor[1])?.[1] ?? "") : "";
    const jname = anchor ? (/\bdata-jname="([^"]*)"/i.exec(anchor[1])?.[1] ?? "") : "";
    const title = anchor ? anchor[2].replace(/<[^>]+>/g, "").trim() : "";
    const slugMatch = /\/([^/?#]+)-(\d+)(?:[?#]|$)/.exec(href);
    const id = slugMatch ? `${slugMatch[1]}-${slugMatch[2]}` : "";
    if (!id || !title) continue;
    const image =
      /<img\b[^>]*\bclass="[^"]*film-poster-img[^"]*"[^>]*\bsrc="([^"]+)"/i.exec(chunk)?.[1] ??
      /<img\b[^>]*\bsrc="([^"]+)"[^>]*\bclass="[^"]*film-poster-img[^"]*"/i.exec(chunk)?.[1] ??
      /<img\b[^>]*\bsrc="([^"]+)"/i.exec(chunk)?.[1] ??
      null;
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
  const pages = Math.max(
    page,
    ...[...html.matchAll(/(?:[?&]|&amp;)page=(\d+)/g)].map((match) => Number(match[1])),
  );
  return { items, pages: Math.min(pages, 200) };
}

/** Episodes from the site's episode-list HTML fragment, plus the title's own slug. */
export function parseEpisodeList(html) {
  let slug = "";
  const episodes = [];
  for (const match of html.matchAll(/<a\b([^>]*\bclass="[^"]*\bep-item\b[^"]*"[^>]*)>/gi)) {
    const attrs = match[1];
    const ep = Number(/\bdata-number="(\d+)"/i.exec(attrs)?.[1] ?? 0);
    const id = /\bdata-id="(\d+)"/i.exec(attrs)?.[1] ?? "";
    const title = decode(/\btitle="([^"]*)"/i.exec(attrs)?.[1] ?? "").trim();
    if (!slug) {
      const href = /\bhref="([^"]+)"/i.exec(attrs)?.[1] ?? "";
      slug = /\/watch\/([^/?#]+)-\d+(?:[?#]|$)/.exec(href)?.[1] ?? "";
    }
    if (ep > 0 && id) episodes.push({ ep, id, title: title || `Episode ${ep}` });
  }
  episodes.sort((a, b) => a.ep - b.ep);
  return { slug, episodes };
}

/** Metadata from the title's own page (genres, score, year, synopsis and fallback fields). */
export function parseDetailPage(html) {
  const infoStart = html.indexOf("anisc-info");
  const info = infoStart >= 0 ? html.slice(infoStart, infoStart + 8000) : "";
  const genreBlock = /Genres:<\/span>([\s\S]*?)<\/div>/i.exec(info)?.[1] ?? "";
  const genres = [...genreBlock.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((match) => decode(match[1].replace(/<[^>]+>/g, "")).trim())
    .filter(Boolean);
  const score = /MAL Score:<\/span>\s*<span[^>]*>\s*([\d.]+)\s*</i.exec(info)?.[1] ?? null;
  const aired = /Aired:<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(info)?.[1] ?? "";
  const year = /\b((?:19|20)\d{2})\b/.exec(aired)?.[1] ?? null;
  const duration = /Duration:<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(info)?.[1]?.trim() ?? "";
  const overview = decode(
    (/Overview:<\/span>\s*<div[^>]*>([\s\S]*?)<\/div>/i.exec(info)?.[1] ?? "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  const title = decode(
    (/<h2\b[^>]*\bclass="[^"]*film-name[^"]*"[^>]*>([\s\S]*?)<\/h2>/i.exec(html)?.[1] ?? "")
      .replace(/<[^>]+>/g, "")
      .trim(),
  );
  const posterBlock = /anisc-poster[\s\S]{0,600}?<img\b[^>]*\bsrc="([^"]+)"/i.exec(html);
  const image = posterBlock?.[1] ?? null;
  const coverMatch =
    /<div\b[^>]*\bclass="[^"]*anis-cover[^"]*"[^>]*background-image:\s*url\((['"]?)([^'")]+)\1\)/i.exec(html) ??
    /<meta\b[^>]*property="og:image"[^>]*content="([^"]+)"/i.exec(html);
  const backdrop = coverMatch ? (coverMatch[2] ?? coverMatch[1] ?? null) : null;
  const quality = /tick-quality[^>]*>\s*([^<\s][^<]*?)\s*</i.exec(html)?.[1] ?? null;
  return {
    title,
    overview: overview || null,
    image,
    backdrop: backdrop || image,
    genres,
    rating: score,
    year,
    duration,
    quality,
  };
}

/** Extract MAL score and release year from the site's qtip HTML fragment. */
export function parseQtip(html) {
  const rawScore = /fa-star[^>]*><\/i>\s*([\d.]+)/i.exec(html)?.[1] ?? "";
  const num = Number(rawScore);
  const rating = Number.isFinite(num) && num > 0 ? num.toFixed(2).replace(/0$/, "") : null;
  const aired = /Aired:<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(html)?.[1] ?? "";
  const year = /\b((?:19|20)\d{2})\b/.exec(aired)?.[1] ?? null;
  return { rating, year };
}

const readMeta = db.prepare("SELECT rating, year, fetched_at AS fetchedAt FROM anime_meta WHERE num_id = ?");
const writeMeta = db.prepare(`
  INSERT INTO anime_meta (num_id, rating, year, fetched_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(num_id) DO UPDATE SET
    rating = COALESCE(excluded.rating, anime_meta.rating),
    year = COALESCE(excluded.year, anime_meta.year),
    fetched_at = excluded.fetched_at`);

const normalTitle = (value) =>
  String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Fallback MAL score and year from Jikan (MyAnimeList API) when the site has none. */
async function jikanMeta(title) {
  if (!title || !config.trending.jikanUrl) return null;
  try {
    const response = await fetch(
      `${config.trending.jikanUrl}/anime?q=${encodeURIComponent(title)}&limit=3`,
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) },
    );
    if (!response.ok) return null;
    const payload = await response.json();
    const wanted = normalTitle(title);
    const hit =
      (payload.data ?? []).find((entry) =>
        [entry.title, entry.title_english, entry.title_japanese].some((name) => normalTitle(name) === wanted),
      ) ?? payload.data?.[0];
    if (!hit) return null;
    const score = Number(hit.score);
    const rating = Number.isFinite(score) && score > 0 ? score.toFixed(2).replace(/0$/, "") : null;
    const rawYear = hit.year ?? hit.aired?.prop?.from?.year ?? /\b((?:19|20)\d{2})\b/.exec(hit.aired?.from ?? "")?.[1];
    const year = rawYear ? String(rawYear) : null;
    return { rating, year };
  } catch {
    return null;
  }
}

/** Fetch and cache MAL rating and release year for one numeric anime id. */
async function loadAnimeMeta(numId) {
  const row = readMeta.get(numId);
  const ttl = row?.rating && row?.year ? META_TTL : META_MISSING_TTL;
  if (row && Date.now() - row.fetchedAt < ttl) return { rating: row.rating ?? null, year: row.year ?? null };
  if (!config.animeSite) return { rating: row?.rating ?? null, year: row?.year ?? null };
  try {
    const payload = await siteJson(`/api/theme/anime/qtip?animeId=${encodeURIComponent(numId)}`);
    const parsed = payload?.html ? parseQtip(payload.html) : { rating: null, year: null };
    writeMeta.run(numId, parsed.rating, parsed.year, Date.now());
    return { rating: parsed.rating ?? row?.rating ?? null, year: parsed.year ?? row?.year ?? null };
  } catch {
    return { rating: row?.rating ?? null, year: row?.year ?? null };
  }
}

/** Fill MAL rating and release year on a list of anime items, fetching uncached ones in small batches. */
export async function enrichAnimeItems(items) {
  const missing = [];
  const resolved = new Map();
  for (const item of items) {
    const numId = splitAnimeId(item.id).numId;
    if (!numId || resolved.has(numId)) continue;
    const row = readMeta.get(numId);
    const ttl = row?.rating && row?.year ? META_TTL : META_MISSING_TTL;
    if (row && Date.now() - row.fetchedAt < ttl) {
      resolved.set(numId, { rating: row.rating ?? null, year: row.year ?? null });
    } else {
      resolved.set(numId, null);
      missing.push(numId);
    }
  }
  if (missing.length && config.animeSite) {
    const batch = missing.slice(0, 30);
    let cursor = 0;
    const worker = async () => {
      while (cursor < batch.length) {
        const numId = batch[cursor++];
        resolved.set(numId, await loadAnimeMeta(numId));
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, batch.length) }, worker));
  }
  return items.map((item) => {
    const numId = splitAnimeId(item.id).numId;
    const meta = numId ? resolved.get(numId) : null;
    return {
      ...item,
      rating: item.rating ?? meta?.rating ?? null,
      year: item.year ?? meta?.year ?? null,
    };
  });
}

/** Decode base64 server entries from the episode-servers HTML fragment, sub first. */
export function parseServers(html) {
  const servers = [];
  for (const match of html.matchAll(/<div\b([^>]*\bclass="[^"]*\bserver-item\b[^"]*"[^>]*)>/gi)) {
    const attrs = match[1];
    const type = /\bdata-type="([^"]+)"/i.exec(attrs)?.[1]?.toLowerCase() ?? "sub";
    const name = /\bdata-server-name="([^"]+)"/i.exec(attrs)?.[1] ?? "anime";
    const hash = /\bdata-hash="([^"]+)"/i.exec(attrs)?.[1] ?? "";
    if (!hash) continue;
    try {
      const url = Buffer.from(hash, "base64").toString("utf8").trim();
      if (/^https?:\/\//.test(url)) servers.push({ type, name, url });
    } catch {
      /* ignore malformed entry */
    }
  }
  return [
    ...servers.filter((entry) => entry.type === "sub"),
    ...servers.filter((entry) => entry.type !== "sub"),
  ];
}

const listCache = new Map();
const episodeCache = new Map();
const detailCache = new Map();
const streamCache = new Map();
const playlistCache = new Map();
const KEEP_PLAYLIST = 5 * 60_000;
/** Exact HTTPS media URLs discovered from resolved anime playlists (never an open proxy). */
const allowedMedia = new Map();

function allowMediaUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?|\[?f[cd]|\[?fe80)/i.test(host)
    ) {
      return null;
    }
    const normalized = parsed.toString();
    allowedMedia.set(normalized, Date.now() + KEEP_MEDIA_URL);
    if (allowedMedia.size > 20_000) {
      const now = Date.now();
      for (const [key, exp] of allowedMedia) {
        if (exp <= now || allowedMedia.size > 15_000) allowedMedia.delete(key);
        else break;
      }
    }
    return normalized;
  } catch {
    return null;
  }
}

function isAllowedMedia(raw) {
  const exp = allowedMedia.get(raw);
  if (!exp) return false;
  if (exp <= Date.now()) {
    allowedMedia.delete(raw);
    return false;
  }
  return true;
}

const relayPath = (raw) => `/anime/stream?url=${encodeURIComponent(raw)}`;

/** Rewrite an HLS playlist so every variant, segment, key and map goes through `/anime/stream`. */
function rewritePlaylist(text, baseUrl) {
  const wrap = (ref) => {
    try {
      const abs = new URL(ref, baseUrl).toString();
      const ok = allowMediaUrl(abs);
      return ok ? relayPath(ok) : ref;
    } catch {
      return ref;
    }
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${wrap(uri)}"`);
      }
      return wrap(trimmed);
    })
    .join("\n");
}

function remember(map, key, value, max = 500) {
  map.set(key, { at: Date.now(), value });
  if (map.size > max) map.delete(map.keys().next().value);
  return value;
}

function cached(map, key, ttl) {
  const entry = map.get(key);
  return entry && Date.now() - entry.at < ttl ? entry.value : null;
}

async function siteJson(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(`${config.animeSite}${path}`, {
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        "x-requested-with": "XMLHttpRequest",
        referer: `${config.animeSite}/`,
      },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (response.status === 429 && attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      continue;
    }
    if (!response.ok) throw new Error(`the anime site answered ${response.status}`);
    return response.json();
  }
}

async function fetchBridgeJson(target) {
  try {
    const response = await fetch(target, {
      headers: { accept: "application/json", origin: "http://localhost:1420" },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (response.ok) return await response.json();
  } catch {
    /* bridge unreachable */
  }
  return null;
}

/** Episode list (and canonical slug) for a numeric anime id. */
export async function fetchAnimeEpisodes(numId) {
  const hit = cached(episodeCache, numId, KEEP);
  if (hit) return hit;
  if (!config.animeSite) throw new Error("the anime catalogue is not set up");
  const payload = await siteJson(`/api/theme/episode/list/${encodeURIComponent(numId)}`);
  if (!payload?.status || !payload.html) throw new Error("no episodes listed");
  const parsed = parseEpisodeList(payload.html);
  if (!parsed.episodes.length) throw new Error("no episodes listed");
  return remember(episodeCache, numId, parsed);
}

/** Resolve one anime episode to a playable HLS stream and its subtitles. */
export async function resolveAnimeEpisode(rawId, episodeNumber) {
  const { numId } = splitAnimeId(rawId);
  const ep = Math.max(1, Number(episodeNumber) || 1);
  if (!numId) return null;
  const key = `${numId}:${ep}`;
  const hit = cached(streamCache, key, KEEP_STREAM);
  if (hit) return hit;

  if (config.animeSite && config.animeResolve) {
    try {
      const { episodes } = await fetchAnimeEpisodes(numId);
      const entry = episodes.find((item) => item.ep === ep);
      if (entry) {
        const srv = await siteJson(`/api/theme/episode/servers?episodeId=${encodeURIComponent(entry.id)}`);
        const servers = srv?.status && srv.html ? parseServers(srv.html) : [];
        for (const server of servers) {
          const target = `${config.animeResolve}?url=${encodeURIComponent(server.url)}`;
          const resolved = await fetchBridgeJson(target);
          if (resolved?.ok && resolved.playUrl) {
            const safePlay = allowMediaUrl(resolved.playUrl);
            const subtitles = (resolved.subtitles ?? []).map((sub) => {
              const safeSub = allowMediaUrl(sub.url);
              return {
                url: sub.url,
                streamUrl: safeSub ? relayPath(safeSub) : undefined,
                label: sub.label ?? "Subtitles",
                format: sub.type,
                lang: sub.lang,
              };
            });
            return remember(
              streamCache,
              key,
              {
                ok: true,
                playUrl: resolved.playUrl,
                streamUrl: safePlay ? relayPath(safePlay) : undefined,
                quality: resolved.quality && resolved.quality !== "auto" ? resolved.quality : "auto",
                serverName: server.name || resolved.provider || "anime",
                subtitles,
              },
              300,
            );
          }
        }
      }
    } catch {
      /* fall through to legacy bridge */
    }
  }

  if (config.animeBridge) {
    const legacy = await fetchBridgeJson(
      `${config.animeBridge}/resolve?${new URLSearchParams({ id: numId, ep: String(ep), sv: "12" })}`,
    );
    if (legacy?.ok && legacy.playUrl) {
      return remember(
        streamCache,
        key,
        {
          ok: true,
          playUrl: legacy.playUrl,
          quality: legacy.quality && legacy.quality !== "auto" ? legacy.quality : "auto",
          serverName: legacy.serverName ?? "anime",
          subtitles: (legacy.subtitles ?? []).map((sub) => ({
            url: sub.url,
            label: sub.label ?? "Subtitles",
            format: sub.type,
            lang: sub.lang,
          })),
        },
        300,
      );
    }
  }
  return null;
}

async function fetchFilterGenre(filter, page, genre) {
  const query = new URLSearchParams({ sort: filter.sort, page: String(page) });
  if (genre) query.set("genre", genre);
  if (filter.status) query.set("status", filter.status);
  const response = await fetch(`${config.animeSite}/filter?${query}`, {
    headers: { "user-agent": USER_AGENT, accept: "text/html" },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`the anime catalogue answered ${response.status}`);
  return parseFilterPage(await response.text(), page);
}

/** GET /anime/list?mode=&page=&genre= */
export async function handleAnimeList(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  if (!config.animeSite) return fail(res, 503, "the anime catalogue is not set up");
  const mode = Object.hasOwn(FILTERS, url.searchParams.get("mode"))
    ? url.searchParams.get("mode")
    : "trending";
  const page = Math.max(1, Math.min(200, Number(url.searchParams.get("page")) || 1));
  const rawGenre = (url.searchParams.get("genre") ?? "").trim().toLowerCase();
  const genre = rawGenre === "18+" ? "18+" : /^[a-z0-9-]{1,40}$/.test(rawGenre) ? rawGenre : "";
  const key = `${mode}:${page}:${genre}`;
  const known = cached(listCache, key, KEEP);
  if (known) return send(res, 200, known, { "Cache-Control": "public, max-age=600" });

  const filter = FILTERS[mode];
  try {
    let raw;
    if (genre === "18+") {
      // Combine ecchi, erotica and hentai into one 18+ listing, deduplicated by id.
      const parts = await Promise.allSettled(
        ADULT_GENRES.map((slug) => fetchFilterGenre(filter, page, slug)),
      );
      const ok = parts
        .filter((part) => part.status === "fulfilled")
        .map((part) => part.value);
      const seen = new Set();
      const merged = [];
      // Interleave ecchi, erotica and hentai cleanly (capped at 36 per page to keep loads fast).
      const maxLen = Math.max(0, ...ok.map((part) => part.items.length));
      for (let idx = 0; idx < maxLen && merged.length < 36; idx++) {
        for (const part of ok) {
          const item = part.items[idx];
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
          if (merged.length >= 36) break;
        }
      }
      const pages = Math.max(page, ...ok.map((part) => part.pages));
      raw = { items: merged, pages: Math.min(pages, 200) };
    } else {
      raw = await fetchFilterGenre(filter, page, genre);
    }
    if (!raw.items.length) return fail(res, 502, "the anime catalogue sent an empty list");
    const value = { items: await enrichAnimeItems(raw.items), pages: raw.pages };
    remember(listCache, key, value);
    return send(res, 200, value, { "Cache-Control": "public, max-age=600" });
  } catch (error) {
    return fail(res, 502, `the anime catalogue could not be reached: ${error.message}`);
  }
}

/** POST /anime/meta — MAL rating and release year for a batch of anime ids. */
export async function handleAnimeMeta(req, res) {
  if (req.method !== "POST") return fail(res, 405, "POST only");
  const body = await readJson(req);
  const ids = (Array.isArray(body.ids) ? body.ids : [])
    .slice(0, 60)
    .filter((entry) => typeof entry === "string");
  if (!ids.length) return send(res, 200, { meta: {} });
  const enriched = await enrichAnimeItems(ids.map((id) => ({ id })));
  const meta = Object.fromEntries(
    enriched.map((entry) => [entry.id, { rating: entry.rating ?? null, year: entry.year ?? null }]),
  );
  return send(res, 200, { meta }, { "Cache-Control": "public, max-age=600" });
}

/** GET /anime/search?q=<term> — search the anime site directly, enriched with MAL rating & year. */
export async function handleAnimeSearch(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  if (!config.animeSite) return fail(res, 503, "the anime catalogue is not set up");
  const term = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  if (!term) return send(res, 200, { items: [] });
  try {
    const response = await fetch(
      `${config.animeSite}/search?${new URLSearchParams({ keyword: term })}`,
      {
        headers: { "user-agent": USER_AGENT, accept: "text/html" },
        signal: AbortSignal.timeout(TIMEOUT),
      },
    );
    if (!response.ok) return fail(res, 502, `the anime catalogue answered ${response.status}`);
    const parsed = parseFilterPage(await response.text(), 1);
    const items = await enrichAnimeItems(parsed.items);
    return send(res, 200, { items }, { "Cache-Control": "public, max-age=300" });
  } catch (error) {
    return fail(res, 502, `the anime catalogue could not be reached: ${error.message}`);
  }
}

/** GET /anime/detail?id=<slug-id or id> */
export async function handleAnimeDetail(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  if (!config.animeSite) return fail(res, 503, "the anime catalogue is not set up");
  const parsed = splitAnimeId(url.searchParams.get("id"));
  if (!parsed.numId) return fail(res, 400, "missing anime id");
  const known = cached(detailCache, parsed.numId, KEEP);
  if (known) return send(res, 200, known, { "Cache-Control": "public, max-age=600" });

  try {
    const epData = await fetchAnimeEpisodes(parsed.numId).catch(() => ({ slug: "", episodes: [] }));
    const slug = parsed.slug || epData.slug;
    if (!slug) return fail(res, 404, "that anime is not listed");
    const pageMeta = await fetch(`${config.animeSite}/${encodeURIComponent(`${slug}-${parsed.numId}`)}`, {
      headers: { "user-agent": USER_AGENT, accept: "text/html" },
      signal: AbortSignal.timeout(TIMEOUT),
    })
      .then((response) => (response.ok ? response.text() : ""))
      .then((html) => (html ? parseDetailPage(html) : null))
      .catch(() => null);
    const title = decode(pageMeta?.title ?? "").trim();
    if (!title) return fail(res, 404, "that anime is not listed");
    const poster = pageMeta?.image ?? null;
    const duration = pageMeta?.duration ?? "";
    let year = pageMeta?.year ?? null;
    let rating = pageMeta?.rating ?? null;
    if (!rating || !year) {
      const fromMal = await jikanMeta(title);
      rating ||= fromMal?.rating ?? null;
      year ||= fromMal?.year ?? null;
    }
    if (rating || year) writeMeta.run(parsed.numId, rating, year, Date.now());
    const value = {
      id: `${slug}-${parsed.numId}`,
      numId: parsed.numId,
      slug,
      title,
      overview: pageMeta?.overview ?? null,
      poster,
      backdrop: pageMeta?.backdrop ?? poster,
      genres: pageMeta?.genres ?? [],
      rating,
      year,
      runtime: duration ? Number(duration.replace(/[^\d]/g, "")) || null : null,
      quality: pageMeta?.quality ?? null,
      episodes: epData.episodes,
    };
    if (epData.episodes.length) remember(detailCache, parsed.numId, value);
    return send(res, 200, value, { "Cache-Control": "public, max-age=600" });
  } catch (error) {
    return fail(res, 502, `the anime catalogue could not be reached: ${error.message}`);
  }
}

/** GET /anime/resolve?id=<slug-id or id>&ep=<number> */
export async function handleAnimeResolve(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  const id = url.searchParams.get("id") ?? "";
  const ep = Number(url.searchParams.get("ep")) || 1;
  if (!splitAnimeId(id).numId) return fail(res, 400, "missing anime id");
  const resolved = await resolveAnimeEpisode(id, ep);
  if (!resolved) return send(res, 200, { ok: false, sources: [], subtitles: [] });
  // Ensure cached stream URLs stay in the relay allow-list even after TTL refresh.
  if (resolved.playUrl) allowMediaUrl(resolved.playUrl);
  for (const sub of resolved.subtitles ?? []) if (sub.url) allowMediaUrl(sub.url);
  return send(res, 200, resolved, { "Cache-Control": "no-store" });
}

/**
 * GET /anime/stream?url=<allowlisted-url>
 * Relays anime HLS playlists (rewriting child URLs to this route), segments and subtitles
 * directly from the anime CDN without passing through a third-party proxy. Aborts the upstream
 * download immediately when the viewer seeks or closes the connection.
 */
export async function handleAnimeStream(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "read only");
  let target;
  try {
    target = new URL(url.searchParams.get("url") ?? "").toString();
  } catch {
    return fail(res, 400, "missing url");
  }
  if (!isAllowedMedia(target)) return fail(res, 403, "not an active anime stream");

  const isLikelyPlaylist = /\.m3u8(?:$|\?)/i.test(target);
  if (isLikelyPlaylist && req.method === "GET") {
    const hit = cached(playlistCache, target, KEEP_PLAYLIST);
    if (hit) {
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "public, max-age=120",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(hit);
      return;
    }
  }

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: { "user-agent": USER_AGENT, accept: "*/*" },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]),
    });
    if (!upstream.ok) return fail(res, 502, `the stream answered ${upstream.status}`);
    const rawType = upstream.headers.get("content-type") ?? "application/octet-stream";
    const isPlaylist = /mpegurl/i.test(rawType) || isLikelyPlaylist;
    if (isPlaylist && req.method === "GET") {
      const body = await upstream.text();
      const rewritten = body.trimStart().startsWith("#EXTM3U")
        ? rewritePlaylist(body, target)
        : body;
      remember(playlistCache, target, rewritten, 400);
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "public, max-age=120",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(rewritten);
      return;
    }
    const contentType = /\.ts(?:\.[a-z0-9]+)?(?:$|\?)/i.test(target) ? "video/mp2t" : rawType;
    const headers = {
      "Content-Type": contentType,
      "Cache-Control": /\.vtt(?:$|\?)/i.test(target) ? "public, max-age=3600" : "public, max-age=600",
      "Access-Control-Allow-Origin": "*",
    };
    const length = upstream.headers.get("content-length");
    if (length) headers["Content-Length"] = length;
    res.writeHead(upstream.status, headers);
    res.flushHeaders?.();
    if (upstream.body && req.method === "GET") pipeBody(upstream.body, res);
    else res.end();
  } catch (error) {
    if (abort.signal.aborted) return;
    if (!res.headersSent) fail(res, 502, `the stream could not be reached: ${error.message}`);
    else res.destroy();
  }
}
