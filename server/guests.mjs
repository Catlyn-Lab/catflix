// Guests (not signed in) may watch three titles; the fourth asks them to create an account.
//
// The count lives here, not in the browser, so clearing the site's data, a private window or
// another browser on the same device does not reset it. A guest is recognised by several signals
// together: a long-lived HttpOnly cookie, a device fingerprint the page computes (screen, time
// zone, language, graphics and similar traits, sent as one hash), and the IP address (weighted
// low: many people share one). Any one of them leads back to the same guest record.
//
// What this cannot do: stop someone determined (another device, a VPN, a faked fingerprint), or
// guard the catalogue hosts, which the app reaches directly. It keeps the limit for normal use.
// Internal testing: signals are stored as they are; hashing and retention come before a public
// launch (#37, #38).
import crypto from "node:crypto";
import { config } from "./config.mjs";
import { db } from "./db.mjs";
import { allow, clientIp, cookies, fail, readJson, send } from "./http.mjs";

export const GUEST_TITLES = 3;
const COOKIE = "catflix_guest";
const YEAR = 365 * 86_400;
const IP_WINDOW = 30 * 86_400_000;

const byId = db.prepare("SELECT * FROM guests WHERE id = ?");
const byCookie = db.prepare("SELECT * FROM guests WHERE cookie = ?");
const byDevice = db.prepare("SELECT * FROM guests WHERE device = ? ORDER BY last_seen DESC LIMIT 1");
const byFingerprint = db.prepare(
  "SELECT * FROM guests WHERE fingerprint = ? ORDER BY last_seen DESC LIMIT 1",
);
const byFingerprintAndIp = db.prepare(
  "SELECT * FROM guests WHERE fingerprint = ? AND ip = ? ORDER BY last_seen DESC LIMIT 1",
);
const insert = db.prepare(`
  INSERT INTO guests (cookie, device, fingerprint, ip, user_agent, titles, first_seen, last_seen)
  VALUES (?, ?, ?, ?, ?, '[]', ?, ?)`);
const update = db.prepare(`
  UPDATE guests SET cookie = ?, device = COALESCE(?, device), fingerprint = COALESCE(?, fingerprint),
    ip = ?, user_agent = ?, titles = ?, last_seen = ? WHERE id = ?`);

const clean = (value, max = 128) =>
  typeof value === "string" && /^[\w:-]+$/.test(value) ? value.slice(0, max) : null;

/** The guest record behind this request, found by any of its signals, or a new one. */
function identify(req, signals) {
  const now = Date.now();
  const ip = clientIp(req);
  const cookie = clean(cookies(req)[COOKIE]);
  let found =
    (cookie && byCookie.get(cookie)) ||
    (signals.device && byDevice.get(signals.device)) ||
    (signals.fingerprint && byFingerprintAndIp.get(signals.fingerprint, ip)) ||
    null;
  // The same device fingerprint seen recently, even from another network.
  if (!found && signals.fingerprint) {
    const recent = byFingerprint.get(signals.fingerprint);
    if (recent && now - recent.last_seen < IP_WINDOW) found = recent;
  }
  if (found) return { row: found, cookie: found.cookie || cookie || crypto.randomUUID() };
  const fresh = cookie || crypto.randomUUID();
  const result = insert.run(
    fresh,
    signals.device,
    signals.fingerprint,
    ip,
    String(req.headers["user-agent"] ?? "").slice(0, 300),
    now,
    now,
  );
  return { row: byId.get(Number(result.lastInsertRowid)), cookie: fresh };
}

const guestCookie = (value) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${YEAR}${config.secureCookies ? "; Secure" : ""}`;

/** Requests from another site (a page wrapping Catflix) are refused. */
function fromCatflix(req) {
  const origin = req.headers.origin;
  if (origin) return config.allowedOrigins.has(origin);
  const referer = req.headers.referer;
  if (!referer) return true;
  try {
    return config.allowedOrigins.has(new URL(referer).origin);
  } catch {
    return false;
  }
}

/**
 * POST /guest/start { titleKey, device?, fingerprint? }: may this viewer start this title?
 * Signed-in viewers always may. A guest may start up to three different titles (all episodes of
 * a series count as one), and keep watching those.
 */
export async function handleGuest(req, res, user) {
  if (req.method !== "POST") return fail(res, 405, "post only");
  if (!fromCatflix(req)) return fail(res, 403, "not allowed from this site");
  const body = await readJson(req);
  const titleKey = typeof body.titleKey === "string" ? body.titleKey.slice(0, 160) : "";
  if (!/^(movie|tv|anime|drama):[^\s]+$/.test(titleKey)) return fail(res, 400, "which title?");
  if (user) return send(res, 200, { allowed: true, signedIn: true });
  if (!allow(`guest:${clientIp(req)}`, 120, 60 * 60_000)) return fail(res, 429, "too many requests");

  const signals = { device: clean(body.device), fingerprint: clean(body.fingerprint) };
  const { row, cookie } = identify(req, signals);
  const titles = new Set(JSON.parse(row.titles || "[]"));
  let allowed = titles.has(titleKey);
  if (!allowed && titles.size < GUEST_TITLES) {
    titles.add(titleKey);
    allowed = true;
  }
  update.run(
    cookie,
    signals.device,
    signals.fingerprint,
    clientIp(req),
    String(req.headers["user-agent"] ?? "").slice(0, 300),
    JSON.stringify([...titles]),
    Date.now(),
    row.id,
  );
  return send(
    res,
    200,
    { allowed, used: titles.size, limit: GUEST_TITLES },
    { "Set-Cookie": guestCookie(cookie) },
  );
}
