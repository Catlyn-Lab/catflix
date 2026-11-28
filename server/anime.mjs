// The anime catalogue's filtered lists for the website and televisions. The apps read the anime
// site's own filter page themselves (genre and "ongoing" really filter there); a browser cannot,
// and the catalogue's JSON list ignores the genre. So this server reads the same page, in the same
// way, and hands the website the same list. Answers are kept for half an hour.
import { config } from "./config.mjs";
import { fail, send } from "./http.mjs";

const KEEP = 30 * 60_000;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/** How each Catflix ordering maps onto the site's filter form (as in src/lib/sources.ts). */
const FILTERS = {
  trending: { sort: "members" },
  updated: { sort: "members", status: 0 },
  newest: { sort: "created_at" },
  az: { sort: "title" },
};

const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", radic: "√", nbsp: " " };
const decode = (text) =>
  text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&([a-z0-9#]+);/gi, (match, name) => entities[name] ?? match);

/** The list's cards: id, title, poster and score, and how many pages there are. */
export function parseFilterPage(html, page) {
  const items = [];
  const start = html.indexOf('id="list-items"');
  const body = start >= 0 ? html.slice(start) : html;
  for (const chunk of body.split('<div class="item').slice(1)) {
    const name = /<a[^>]*class="name[^"]*"[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/.exec(chunk);
    const id = /-(\d+)$/.exec(name?.[1] ?? "")?.[1];
    const title = name?.[2]?.trim();
    if (!id || !title) continue;
    const image = /<img[^>]*src="([^"]+)"/.exec(chunk)?.[1] ?? null;
    const score = /class="m-item rated"><span>\s*([\d.]+)\s*</.exec(chunk)?.[1] ?? null;
    items.push({ id, title: decode(title), type: "anime", image, poster: image, rating: score });
  }
  const pages = Math.max(page, ...[...html.matchAll(/[?&]page=(\d+)/g)].map((match) => Number(match[1])));
  return { items, pages: Math.min(pages, 200) };
}

const kept = new Map();

/** GET /anime/list?mode=&page=&genre= */
export async function handleAnimeList(req, res, url) {
  if (req.method !== "GET") return fail(res, 405, "read only");
  if (!config.animeSite) return fail(res, 503, "the anime catalogue is not set up");
  const mode = Object.hasOwn(FILTERS, url.searchParams.get("mode"))
    ? url.searchParams.get("mode")
    : "trending";
  const page = Math.max(1, Math.min(200, Number(url.searchParams.get("page")) || 1));
  const genre = Number(url.searchParams.get("genre")) || 0;
  const key = `${mode}:${page}:${genre}`;
  const known = kept.get(key);
  if (known && Date.now() - known.at < KEEP)
    return send(res, 200, known.value, { "Cache-Control": "public, max-age=600" });

  const filter = FILTERS[mode];
  const query = new URLSearchParams({ sort_by: filter.sort, page: String(page) });
  if (genre) query.append("genre[]", String(genre));
  if (filter.status !== undefined) query.append("status[]", String(filter.status));
  try {
    const response = await fetch(`${config.animeSite}/filter?${query}`, {
      headers: { "user-agent": USER_AGENT, accept: "text/html" },
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) return fail(res, 502, `the anime catalogue answered ${response.status}`);
    const value = parseFilterPage(await response.text(), page);
    if (!value.items.length) return fail(res, 502, "the anime catalogue sent an empty list");
    kept.set(key, { at: Date.now(), value });
    if (kept.size > 500) kept.delete(kept.keys().next().value);
    return send(res, 200, value, { "Cache-Control": "public, max-age=600" });
  } catch (error) {
    return fail(res, 502, `the anime catalogue could not be reached: ${error.message}`);
  }
}
