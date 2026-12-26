// The anime catalogue's filtered lists, title details and episode stream resolution.
// The apps read the catalogue site themselves when they can; browsers and televisions cannot
// (no CORS headers), so this server reads the same pages and endpoints for them. Answers are
// kept briefly in memory.
import { config } from "./config.mjs";
import { fail, send } from "./http.mjs";

const KEEP = 30 * 60_000;
const KEEP_STREAM = 10 * 60_000;
const TIMEOUT = 25_000;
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
    const title = anchor ? anchor[2].replace(/<[^>]+>/g, "").trim() : "";
    const slugMatch = /\/([^/?#]+)-(\d+)(?:[?#]|$)/.exec(href);
    const id = slugMatch ? `${slugMatch[1]}-${slugMatch[2]}` : "";
    if (!id || !title) continue;
    const image =
      /<img\b[^>]*\bclass="[^"]*film-poster-img[^"]*"[^>]*\bsrc="([^"]+)"/i.exec(chunk)?.[1] ??
      /<img\b[^>]*\bsrc="([^"]+)"[^>]*\bclass="[^"]*film-poster-img[^"]*"/i.exec(chunk)?.[1] ??
      /<img\b[^>]*\bsrc="([^"]+)"/i.exec(chunk)?.[1] ??
      null;
    items.push({ id, title: decode(title), type: "anime", image, poster: image, rating: null });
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
  return { title, overview: overview || null, image, genres, rating: score, year, duration };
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
  const response = await fetch(`${config.animeSite}${path}`, {
    headers: {
      "user-agent": USER_AGENT,
      accept: "application/json",
      "x-requested-with": "XMLHttpRequest",
      referer: `${config.animeSite}/`,
    },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`the anime site answered ${response.status}`);
  return response.json();
}

async function fetchBridgeJson(target) {
  const attempts = [
    () =>
      fetch(target, {
        headers: { accept: "application/json", origin: "http://localhost:1420" },
        signal: AbortSignal.timeout(TIMEOUT),
      }),
    ...config.catalogueHosts.map(
      (host) => () =>
        fetch(`${host}/api/proxy?url=${encodeURIComponent(target)}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(TIMEOUT),
        }),
    ),
  ];
  for (const run of attempts) {
    try {
      const response = await run();
      if (response.ok) return await response.json();
    } catch {
      /* try the next way */
    }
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
            return remember(
              streamCache,
              key,
              {
                ok: true,
                playUrl: resolved.playUrl,
                quality: resolved.quality && resolved.quality !== "auto" ? resolved.quality : "auto",
                serverName: server.name || resolved.provider || "anime",
                subtitles: (resolved.subtitles ?? []).map((sub) => ({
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

/** GET /anime/list?mode=&page=&genre= */
export async function handleAnimeList(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  if (!config.animeSite) return fail(res, 503, "the anime catalogue is not set up");
  const mode = Object.hasOwn(FILTERS, url.searchParams.get("mode"))
    ? url.searchParams.get("mode")
    : "trending";
  const page = Math.max(1, Math.min(200, Number(url.searchParams.get("page")) || 1));
  const rawGenre = (url.searchParams.get("genre") ?? "").trim().toLowerCase();
  const genre = /^[a-z0-9-]{1,40}$/.test(rawGenre) ? rawGenre : "";
  const key = `${mode}:${page}:${genre}`;
  const known = cached(listCache, key, KEEP);
  if (known) return send(res, 200, known, { "Cache-Control": "public, max-age=600" });

  const filter = FILTERS[mode];
  const query = new URLSearchParams({ sort: filter.sort, page: String(page) });
  if (genre) query.set("genre", genre);
  if (filter.status) query.set("status", filter.status);
  try {
    const response = await fetch(`${config.animeSite}/filter?${query}`, {
      headers: { "user-agent": USER_AGENT, accept: "text/html" },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!response.ok) return fail(res, 502, `the anime catalogue answered ${response.status}`);
    const value = parseFilterPage(await response.text(), page);
    if (!value.items.length) return fail(res, 502, "the anime catalogue sent an empty list");
    remember(listCache, key, value);
    return send(res, 200, value, { "Cache-Control": "public, max-age=600" });
  } catch (error) {
    return fail(res, 502, `the anime catalogue could not be reached: ${error.message}`);
  }
}

/** GET /anime/detail?id=<slug-id or id> */
export async function handleAnimeDetail(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  const parsed = splitAnimeId(url.searchParams.get("id"));
  if (!parsed.numId) return fail(res, 400, "missing anime id");
  const known = cached(detailCache, parsed.numId, KEEP);
  if (known) return send(res, 200, known, { "Cache-Control": "public, max-age=600" });

  try {
    const epData = await fetchAnimeEpisodes(parsed.numId).catch(() => ({ slug: "", episodes: [] }));
    const slug = parsed.slug || epData.slug;
    const [bridge, pageMeta] = await Promise.all([
      config.animeBridge && slug
        ? fetchBridgeJson(
            `${config.animeBridge}/detail?${new URLSearchParams({ id: parsed.numId, slug })}`,
          )
        : null,
      config.animeSite && slug
        ? fetch(`${config.animeSite}/${encodeURIComponent(`${slug}-${parsed.numId}`)}`, {
            headers: { "user-agent": USER_AGENT, accept: "text/html" },
            signal: AbortSignal.timeout(TIMEOUT),
          })
            .then((response) => (response.ok ? response.text() : ""))
            .then((html) => (html ? parseDetailPage(html) : null))
            .catch(() => null)
        : null,
    ]);
    const title = decode(bridge?.title ?? pageMeta?.title ?? "").trim();
    if (!title) return fail(res, 404, "that anime is not listed");
    const poster = bridge?.image ?? pageMeta?.image ?? null;
    const duration = bridge?.duration ?? pageMeta?.duration ?? "";
    const year =
      pageMeta?.year ??
      /\b(19|20)\d{2}\b/.exec(bridge?.aired ?? "")?.[0] ??
      (bridge?.year != null ? String(bridge.year) : null);
    const episodes = epData.episodes.length
      ? epData.episodes
      : (bridge?.episodes ?? []).map((entry) => ({
          ep: entry.ep,
          id: String(entry.ep),
          title: `Episode ${entry.ep}`,
        }));
    const value = {
      id: slug ? `${slug}-${parsed.numId}` : parsed.numId,
      numId: parsed.numId,
      slug,
      title,
      overview: bridge?.synopsis ? decode(bridge.synopsis) : (pageMeta?.overview ?? null),
      poster,
      backdrop: bridge?.coverUrl ?? poster,
      genres: pageMeta?.genres?.length ? pageMeta.genres : (bridge?.genres ?? []),
      rating: pageMeta?.rating ?? (bridge?.rating != null ? String(bridge.rating) : null),
      year,
      runtime: duration ? Number(duration.replace(/[^\d]/g, "")) || null : null,
      quality: bridge?.quality ?? null,
      episodes,
    };
    remember(detailCache, parsed.numId, value);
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
  return send(res, 200, resolved, { "Cache-Control": "no-store" });
}
