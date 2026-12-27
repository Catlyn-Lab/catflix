// Catflix's server: the built web app, plus a small backend for accounts, sync and subtitles.
//   npm ci && npm run build && node server/index.mjs      (settings in `.env`)
//
//   /api/*         catalogue calls, forwarded to the catalogue hosts (they only allow the app's
//                  own origins, so a browser on this site would be refused)
//   /stream        relays video from hosts that only answer their own site's referer
//   /translate     description translation
//   /auth/*        Google sign-in and sessions
//   /sync/*        watch progress, history, Watch later, title details and preferences
//   /recommend     "Top picks for you" (AI ordering of the app's own candidates)
//   /guest/start   may this guest start this title? (three titles, then the sign-up wall)
//   /events        first-party analytics events
//   /drama/genres  genres worked out for the Asian drama catalogue (from TMDB)
//   /anime/*       the anime catalogue's filtered lists, details and streams for web and TV
//   /trending      "Trending on…" rows (platform rankings matched to the catalogue)
//   /t/<kind>/<id> a shared title: its link preview, then the title in the app
//   /subtitles/*   generated subtitles, and alternative drama subtitles (/subtitles/external)
//   anything else  the web app (dist/)
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { config, root } from "./config.mjs";
import "./db.mjs";
import { currentUser, handleAuth } from "./auth.mjs";
import { cors, fail, pipeBody, send, subresourceHeaders } from "./http.mjs";
import { handleSubtitles } from "./subtitles.mjs";
import { handleExternal } from "./external.mjs";
import { handleSync } from "./sync.mjs";
import { handleRecommend } from "./recommend.mjs";
import { handleTrending, startTrending } from "./trending.mjs";
import { handleGuest } from "./guests.mjs";
import { handleEvents } from "./analytics.mjs";
import {
  handleAnimeDetail,
  handleAnimeList,
  handleAnimeMeta,
  handleAnimeResolve,
  handleAnimeSearch,
  handleAnimeStream,
} from "./anime.mjs";
import { handleDramaGenres, startDramaGenres } from "./dramaGenres.mjs";
import { translateText } from "./translate.mjs";

const dist = path.join(root, "dist");
const TIMEOUT = 25_000;
/** Safari's own user agent: the locked video hosts refuse imitations of Chrome and plain clients. */
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

let preferred = 0;

/** Forward one catalogue request, trying each host in turn as the app does. */
async function forward(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "read only");
  const hosts = config.catalogueHosts;
  let last = { status: 502, text: "the catalogue could not be reached" };
  for (let step = 0; step < hosts.length; step++) {
    const index = (preferred + step) % hosts.length;
    try {
      const response = await fetch(hosts[index] + req.url, {
        method: req.method,
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (response.status >= 500 || response.status === 429) {
        last = { status: response.status, text: `the API answered ${response.status}` };
        continue;
      }
      preferred = index;
      res.writeHead(response.status, {
        "Content-Type": response.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store",
      });
      if (response.body && req.method === "GET") pipeBody(response.body, res);
      else res.end();
      return;
    } catch (error) {
      last = { status: 502, text: `network: ${error.message}` };
    }
  }
  send(res, last.status, last.text);
}

const locked = (hostname) =>
  config.lockedHosts.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));

const dramaHost = (() => {
  try {
    return config.dramaSite ? new URL(config.dramaSite).hostname.toLowerCase() : "";
  } catch {
    return "";
  }
})();

/** Relay a poster image from the drama catalogue site (it refuses hot-linking). */
async function dramaPoster(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "read only");
  if (!dramaHost) return fail(res, 503, "the drama catalogue is not set up");
  let target;
  try {
    target = new URL(url.searchParams.get("url") ?? "");
  } catch {
    return fail(res, 400, "missing url");
  }
  const host = target.hostname.toLowerCase();
  if (target.protocol !== "https:" || (host !== dramaHost && !host.endsWith(`.${dramaHost}`))) {
    return fail(res, 403, "not a drama poster host");
  }
  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: { "user-agent": USER_AGENT, accept: "image/*,*/*;q=0.8", referer: `${config.dramaSite}/` },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!upstream.ok) return fail(res, 502, `the image host answered ${upstream.status}`);
    const contentType = upstream.headers.get("content-type") ?? "image/jpeg";
    if (!/^image\//i.test(contentType)) return fail(res, 415, "not an image");
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
      "Access-Control-Allow-Origin": "*",
    });
    if (upstream.body && req.method === "GET") pipeBody(upstream.body, res);
    else res.end();
  } catch {
    if (!res.headersSent) fail(res, 502, "the image host did not answer");
    else res.destroy();
  }
}

/** Headers a browser sends for a media element but not for a page; the hosts tell bots by them. */
const MEDIA_HEADERS = subresourceHeaders("video");

/**
 * Relay one range of a locked video or its subtitle. Plain `https`: fetch adds headers these
 * hosts flag as a bot. Without the media headers they answer a notice file instead of subtitles.
 */
function relay(req, res, url) {
  let target;
  try {
    target = new URL(url.searchParams.get("url") ?? "");
  } catch {
    return fail(res, 400, "missing url");
  }
  if (target.protocol !== "https:" || !locked(target.hostname)) return fail(res, 403, "not a relayed host");
  const headers = { "user-agent": USER_AGENT, accept: "*/*", ...MEDIA_HEADERS };
  if (req.headers.range) headers.range = req.headers.range;

  const upstream = https.get(target, { headers, timeout: TIMEOUT }, (answer) => {
    const out = { "Cache-Control": "no-store", "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*" };
    for (const name of ["content-type", "content-length", "content-range"]) {
      if (answer.headers[name]) out[name] = answer.headers[name];
    }
    res.writeHead(answer.statusCode ?? 502, out);
    answer.pipe(res);
  });
  upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
  upstream.on("error", () =>
    res.headersSent ? res.destroy() : fail(res, 502, "the video host did not answer"),
  );
  // The viewer seeked or left: stop downloading the rest of this range.
  res.on("close", () => upstream.destroy());
}

function serveFile(req, res, url) {
  const pathname = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = path.join(dist, pathname);
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(dist, "index.html");
  }
  res.writeHead(200, {
    "Content-Type": types[path.extname(file)] || "application/octet-stream",
    "Cache-Control": file.includes(`${path.sep}assets${path.sep}`)
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  // The page's link-preview tags need the site's own address, which stays out of the repository.
  if (path.basename(file) === "index.html") {
    return res.end(fs.readFileSync(file, "utf8").replaceAll("__SITE__", config.publicUrl));
  }
  fs.createReadStream(file).pipe(res);
}

/* ------------------------------------------------------------ share links */

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Title details for link previews, kept for a day. */
const previews = new Map();
async function previewOf(kind, id) {
  if (kind !== "movie" && kind !== "tv") return null;
  const key = `${kind}:${id}`;
  const known = previews.get(key);
  if (known && Date.now() - known.at < 86_400_000) return known.value;
  for (const host of config.catalogueHosts) {
    try {
      const response = await fetch(`${host}/api/details?type=${kind}&id=${encodeURIComponent(id)}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) continue;
      const item = await response.json();
      const value = { title: item.title, overview: item.overview, image: item.backdrop ?? item.poster };
      previews.set(key, { at: Date.now(), value });
      if (previews.size > 2000) previews.delete(previews.keys().next().value);
      return value;
    } catch {
      /* the next host */
    }
  }
  return null;
}

/**
 * `/t/<kind>/<id>`: a shared title. Link-preview readers get the title's own name, description
 * and picture; a person is sent on to the title in the app (the app's pages live after `#`, which
 * a server never sees, hence this small page in front of them).
 */
async function sharePage(res, url) {
  const [, , kind, rawId] = url.pathname.split("/");
  const id = decodeURIComponent(rawId ?? "");
  const kinds = { movie: "movie", tv: "series", anime: "anime", drama: "drama" };
  if (!kinds[kind] || !id || id.length > 200) return fail(res, 404, "not found");
  const info = (await previewOf(kind, id)) ?? {};
  const title = info.title ? `${info.title} — Catflix` : "Catflix";
  const description =
    (info.overview ?? "").slice(0, 280) ||
    "Films, series, anime and Asian drama in one ad-free app, with subtitles in your language.";
  const image = info.image || `${config.publicUrl}/og-image.png`;
  const target = `/#/${kinds[kind]}/${encodeURIComponent(id)}`;
  const own = `${config.publicUrl}${url.pathname}`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600" });
  res.end(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta property="og:type" content="${kind === "movie" ? "video.movie" : "video.tv_show"}" />
<meta property="og:site_name" content="Catflix" />
<meta property="og:title" content="${escapeHtml(title)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:url" content="${escapeHtml(own)}" />
<meta property="og:image" content="${escapeHtml(image)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtml(title)}" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<meta name="twitter:image" content="${escapeHtml(image)}" />
<meta http-equiv="refresh" content="0; url=${escapeHtml(target)}" />
<link rel="canonical" href="${escapeHtml(own)}" />
</head><body><p><a href="${escapeHtml(target)}">${escapeHtml(info.title ?? "Open in Catflix")}</a></p></body></html>`);
}

async function route(req, res) {
  const url = new URL(req.url, "http://catflix");
  const at = url.pathname;

  if (at.startsWith("/api/")) return forward(req, res);
  if (at.startsWith("/t/")) return sharePage(res, url);
  if (at === "/drama/genres") {
    cors(req, res);
    return handleDramaGenres(req, res, url);
  }
  if (at === "/drama/poster") {
    cors(req, res);
    return dramaPoster(req, res, url);
  }
  if (at === "/anime/list") {
    cors(req, res);
    return handleAnimeList(req, res, url);
  }
  if (at === "/anime/search") {
    cors(req, res);
    return handleAnimeSearch(req, res, url);
  }
  if (at === "/anime/detail") {
    cors(req, res);
    return handleAnimeDetail(req, res, url);
  }
  if (at === "/anime/resolve") {
    cors(req, res);
    return handleAnimeResolve(req, res, url);
  }
  if (at === "/anime/meta") {
    if (!cors(req, res)) return;
    return handleAnimeMeta(req, res);
  }
  if (at === "/anime/stream") {
    cors(req, res);
    return handleAnimeStream(req, res, url);
  }
  if (at === "/trending") {
    cors(req, res);
    return handleTrending(req, res);
  }
  if (at === "/stream") return relay(req, res, url);

  const backend = ["/auth/", "/sync", "/subtitles", "/translate", "/recommend", "/guest/", "/events"].some(
    (prefix) => at.startsWith(prefix),
  );
  if (!backend) return serveFile(req, res, url);
  if (!cors(req, res)) return;

  if (at.startsWith("/auth/")) return handleAuth(req, res, url);
  const user = currentUser(req);
  if (at.startsWith("/sync")) return handleSync(req, res, url, user);
  if (at === "/recommend") return handleRecommend(req, res, user);
  if (at === "/guest/start") return handleGuest(req, res, user);
  if (at === "/events") return handleEvents(req, res, user);
  if (
    at === "/subtitles/media" ||
    at === "/subtitles/external" ||
    at.startsWith("/subtitles/external/")
  ) {
    return handleExternal(req, res, url);
  }
  if (at.startsWith("/subtitles")) return handleSubtitles(req, res, url, user);

  if (at === "/translate") {
    const text = (url.searchParams.get("q") ?? "").slice(0, 5000);
    const to = url.searchParams.get("to") ?? "";
    if (!text || !/^[a-z]{2,3}(-[A-Za-z]{2})?$/.test(to)) return fail(res, 400, "nothing to translate");
    return send(res, 200, { text: await translateText(text, to) });
  }
  return fail(res, 404, "not found");
}

const embedOrigin = (() => {
  try {
    return config.embedBase ? new URL(config.embedBase).origin : "";
  } catch {
    return "";
  }
})();

/**
 * Sent with every answer. The policy lets the page run only its own scripts (and Cloudflare's
 * analytics beacon), talk to HTTPS hosts, and never be framed by another site.
 */
const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https:",
    "worker-src 'self' blob:",
    `frame-src ${embedOrigin || "'none'"}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // Only where the site itself is served over HTTPS (not a local run over plain HTTP).
    ...(config.secureCookies ? ["upgrade-insecure-requests"] : []),
  ].join("; "),
};

http
  .createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    // Cloudflare says how the visitor came in: never serve anything over plain HTTP.
    if (req.headers["x-forwarded-proto"] === "http" && config.secureCookies) {
      res.writeHead(301, { Location: `${config.publicUrl}${req.url}` });
      return void res.end();
    }
    route(req, res).catch((error) => {
      if (error.status) return void (!res.headersSent && fail(res, error.status, error.message));
      console.error(req.method, req.url, error);
      if (!res.headersSent) fail(res, 500, "something went wrong");
      else res.destroy();
    });
  })
  .listen(config.port, "127.0.0.1", () => {
    console.log("catflix on", config.port);
    startTrending();
    startDramaGenres();
  });
