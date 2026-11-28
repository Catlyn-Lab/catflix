// First-party analytics: the app's events, stored in Catflix's own database with the visit's
// context (where from, on what device and app). Nothing is sent to anyone else.
//
// Location: the CDN's visitor headers when Catflix runs behind one (country, and region and city
// when its location headers are switched on), otherwise an optional lookup service
// (GEOIP_URL, `{ip}` in it), cached per address. Internal testing: the raw IP is stored too;
// privacy handling (consent, opt-out, retention, deletion) comes before a public launch (#38).
import { config } from "./config.mjs";
import { db } from "./db.mjs";
import { allow, clientIp, cookies, fail, readJson, send } from "./http.mjs";

const NAMES = new Set([
  "app_open",
  "app_hidden",
  "page_view",
  "search",
  "card_open",
  "filter_used",
  "share",
  "watch_later_add",
  "watch_later_remove",
  "play_start",
  "play_progress",
  "play_end",
  "first_frame",
  "rebuffer",
  "quality_change",
  "subtitle_on",
  "subtitle_create",
  "pip_enter",
  "fullscreen_enter",
  "playback_error",
  "source_failover",
  "sign_in",
  "sign_out",
  "guest_wall",
  "download_start",
  "download_done",
  "download_failed",
  "download_play",
  "recommend_click",
]);

const upsertSession = db.prepare(`
  INSERT INTO analytics_sessions (id, user_id, guest_id, started_at, last_seen, platform, device, os, browser,
    app_version, country, region, city, ip, language, timezone, screen, network, referrer, utm)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen,
    user_id = COALESCE(excluded.user_id, analytics_sessions.user_id)`);
const insertEvent = db.prepare(
  "INSERT INTO analytics_events (session_id, at, name, title_key, props) VALUES (?, ?, ?, ?, ?)",
);

const text = (value, max = 120) => (typeof value === "string" && value ? value.slice(0, max) : null);

/** Operating system and browser from the user agent (no library: the common cases are enough). */
function parseAgent(agent = "") {
  const os = /Windows NT 10/.test(agent)
    ? "Windows 10/11"
    : /Windows/.test(agent)
      ? "Windows"
      : /Android (\d+)/.test(agent)
        ? `Android ${RegExp.$1}`
        : /(iPhone|iPad).*OS (\d+)/.test(agent)
          ? `iOS ${RegExp.$2}`
          : /Mac OS X (\d+)[._](\d+)/.test(agent)
            ? `macOS ${RegExp.$1}.${RegExp.$2}`
            : /Web0S|webOS/.test(agent)
              ? "webOS"
              : /CrOS/.test(agent)
                ? "ChromeOS"
                : /Linux/.test(agent)
                  ? "Linux"
                  : "other";
  const browser = /Edg\/(\d+)/.test(agent)
    ? `Edge ${RegExp.$1}`
    : /OPR\/(\d+)/.test(agent)
      ? `Opera ${RegExp.$1}`
      : /Firefox\/(\d+)/.test(agent)
        ? `Firefox ${RegExp.$1}`
        : /SamsungBrowser\/(\d+)/.test(agent)
          ? `Samsung Internet ${RegExp.$1}`
          : /Chrome\/(\d+)/.test(agent)
            ? `Chrome ${RegExp.$1}`
            : /Version\/(\d+).*Safari/.test(agent)
              ? `Safari ${RegExp.$1}`
              : /AppleWebKit/.test(agent)
                ? "WebKit"
                : "other";
  return { os, browser };
}

const places = new Map();
/** Country, region and city for an address. */
async function locate(req, ip) {
  const header = (name) => text(String(req.headers[name] ?? ""), 80);
  const fromCdn = {
    country: header("cf-ipcountry"),
    region: header("cf-region"),
    city: header("cf-ipcity"),
  };
  if (fromCdn.city || !config.geoipUrl || !ip) return fromCdn;
  const known = places.get(ip);
  if (known && Date.now() - known.at < 86_400_000)
    return { ...known.place, country: fromCdn.country ?? known.place.country };
  try {
    const response = await fetch(config.geoipUrl.replace("{ip}", encodeURIComponent(ip)), {
      signal: AbortSignal.timeout(3000),
    });
    const payload = response.ok ? await response.json() : {};
    const place = {
      country: text(payload.country_code ?? payload.countryCode ?? payload.country, 80),
      region: text(payload.region ?? payload.regionName, 80),
      city: text(payload.city, 80),
    };
    places.set(ip, { at: Date.now(), place });
    if (places.size > 5000) places.delete(places.keys().next().value);
    return { ...place, country: fromCdn.country ?? place.country };
  } catch {
    return fromCdn;
  }
}

/** POST /events { context, events: [{ name, at, props }] } */
export async function handleEvents(req, res, user) {
  if (req.method !== "POST") return fail(res, 405, "post only");
  const ip = clientIp(req);
  if (!allow(`events:${ip}`, 240, 60 * 60_000)) return fail(res, 429, "too many events");
  const body = await readJson(req);
  const context = body.context ?? {};
  const session = text(context.session, 64);
  const events = Array.isArray(body.events) ? body.events.slice(0, 200) : [];
  if (!session || !/^[\w-]+$/.test(session)) return fail(res, 400, "no session");

  const agent = String(req.headers["user-agent"] ?? "");
  const { os, browser } = parseAgent(agent);
  const place = await locate(req, ip);
  const guestId = user ? null : text(cookies(req).catflix_guest, 64);
  const now = Date.now();
  const firstAt = Math.min(now, ...events.map((event) => Number(event.at) || now));

  db.exec("BEGIN");
  try {
    upsertSession.run(
      session,
      user?.id ?? null,
      guestId,
      firstAt,
      now,
      text(context.platform, 20),
      text(context.device, 20),
      os,
      browser,
      text(context.appVersion, 20),
      place.country,
      place.region,
      place.city,
      ip,
      text(context.language, 20),
      text(context.timezone, 60),
      text(context.screen, 20),
      text(context.network, 10),
      text(context.referrer, 200),
      context.utm && typeof context.utm === "object" ? JSON.stringify(context.utm).slice(0, 500) : null,
    );
    for (const event of events) {
      const name = text(event.name, 40);
      if (!name || !NAMES.has(name)) continue;
      const at = Math.min(Number(event.at) || now, now + 60_000);
      const props = event.props && typeof event.props === "object" ? event.props : {};
      const json = JSON.stringify(props);
      insertEvent.run(session, at, name, text(props.title, 160), json.length <= 2000 ? json : "{}");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return send(res, 200, { ok: true });
}
