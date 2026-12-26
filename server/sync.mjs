// Watch progress, history and preferences for signed-in users. Each item keeps its own time and
// the newer one wins, so devices can sync in any order.
import { db } from "./db.mjs";
import { fail, readJson, send } from "./http.mjs";

const MAX_ITEMS = 500;
const text = (value, max = 500) => (typeof value === "string" ? value.slice(0, max) : null);

/** "episode:drama:slug:1:2" → "drama:slug"; "movie:42" → "movie:42"; "episode:123:1:2" → "tv:123". */
function titleKey(key) {
  const parts = key.split(":");
  if (parts[0] === "movie") return key;
  if (parts[0] !== "episode") return key;
  return parts[1] === "anime" || parts[1] === "drama" ? `${parts[1]}:${parts[2]}` : `tv:${parts[1]}`;
}

const upsertProgress = db.prepare(`
  INSERT INTO progress (user_id, key, position_s, duration_s, title, poster, deleted, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, key) DO UPDATE SET
    position_s = excluded.position_s, duration_s = excluded.duration_s,
    title = COALESCE(excluded.title, progress.title), poster = COALESCE(excluded.poster, progress.poster),
    deleted = excluded.deleted, updated_at = excluded.updated_at
  WHERE excluded.updated_at > progress.updated_at`);

const upsertHistory = db.prepare(`
  INSERT INTO history (user_id, title_key, last_key, title, poster, watched_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, title_key) DO UPDATE SET
    last_key = excluded.last_key, title = COALESCE(excluded.title, history.title),
    poster = COALESCE(excluded.poster, history.poster), watched_at = excluded.watched_at
  WHERE excluded.watched_at > history.watched_at`);

/** Lists a client may keep here, and how large one entry may be. */
const LISTS = new Set(["later", "titles"]);
const MAX_ITEM_JSON = 8000;

const upsertItem = db.prepare(`
  INSERT INTO user_items (user_id, list, key, json, deleted, updated_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, list, key) DO UPDATE SET
    json = excluded.json, deleted = excluded.deleted, updated_at = excluded.updated_at
  WHERE excluded.updated_at > user_items.updated_at`);

/** Entries of one list, newest first (for the server's own use, e.g. recommendations). */
export const listItems = (userId, list, limit = 500) =>
  db
    .prepare(
      `SELECT key, json, updated_at AS updatedAt FROM user_items
       WHERE user_id = ? AND list = ? AND deleted = 0 ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(userId, list, limit)
    .map((row) => ({ key: row.key, value: JSON.parse(row.json ?? "null"), updatedAt: row.updatedAt }));

export async function handleSync(req, res, url, user) {
  if (!user) return fail(res, 401, "sign in to sync");
  const route = url.pathname;

  if (route === "/sync" && req.method === "GET") {
    const since = Number(url.searchParams.get("since")) || 0;
    const progress = db
      .prepare(
        `SELECT key, position_s AS position, duration_s AS duration, title, poster, deleted, updated_at AS updatedAt
         FROM progress WHERE user_id = ? AND updated_at > ? ORDER BY updated_at`,
      )
      .all(user.id, since)
      .map((row) => ({ ...row, deleted: Boolean(row.deleted) }));
    const prefs = db
      .prepare("SELECT json, updated_at AS updatedAt FROM prefs WHERE user_id = ?")
      .get(user.id);
    const items = db
      .prepare(
        `SELECT list, key, json, deleted, updated_at AS updatedAt
         FROM user_items WHERE user_id = ? AND updated_at > ? ORDER BY updated_at`,
      )
      .all(user.id, since)
      .map((row) => ({
        list: row.list,
        key: row.key,
        value: row.deleted ? null : JSON.parse(row.json ?? "null"),
        deleted: Boolean(row.deleted),
        updatedAt: row.updatedAt,
      }));
    return send(res, 200, {
      now: Date.now(),
      progress,
      items,
      prefs: prefs ? { value: JSON.parse(prefs.json), updatedAt: prefs.updatedAt } : null,
    });
  }

  if (route === "/sync/progress" && req.method === "PUT") {
    const body = await readJson(req);
    const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
    db.exec("BEGIN");
    try {
      for (const item of items) {
        const key = text(item.key, 200);
        const updatedAt = Math.min(Number(item.updatedAt) || 0, Date.now() + 60_000);
        if (!key || !updatedAt || /(?:^|:)(?:undefined|null|NaN)(?:$|:)/.test(key)) continue;
        const position = Math.max(0, Number(item.position) || 0);
        const duration = Math.max(0, Number(item.duration) || 0);
        upsertProgress.run(
          user.id,
          key,
          position,
          duration,
          text(item.title),
          text(item.poster, 1000),
          item.deleted ? 1 : 0,
          updatedAt,
        );
        // A removed record (watched again from the start, or removed from history) leaves the
        // history as it is; removing a title from history has its own route.
        if (position > 0 && !item.deleted) {
          upsertHistory.run(
            user.id,
            titleKey(key),
            key,
            text(item.title),
            text(item.poster, 1000),
            updatedAt,
          );
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return send(res, 200, { ok: true, count: items.length });
  }

  if (route === "/sync/items" && req.method === "PUT") {
    const body = await readJson(req);
    const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
    db.exec("BEGIN");
    try {
      for (const item of items) {
        const list = text(item.list, 20);
        const key = text(item.key, 200);
        const updatedAt = Math.min(Number(item.updatedAt) || 0, Date.now() + 60_000);
        if (!list || !LISTS.has(list) || !key || !updatedAt) continue;
        const json = item.deleted ? null : JSON.stringify(item.value ?? null);
        if (json && json.length > MAX_ITEM_JSON) continue;
        upsertItem.run(user.id, list, key, json, item.deleted ? 1 : 0, updatedAt);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return send(res, 200, { ok: true, count: items.length });
  }

  if (route === "/sync/prefs" && req.method === "PUT") {
    const body = await readJson(req);
    const updatedAt = Math.min(Number(body.updatedAt) || Date.now(), Date.now() + 60_000);
    const json = JSON.stringify(body.value ?? {});
    if (json.length > 10_000) return fail(res, 413, "preferences too large");
    db.prepare(
      `INSERT INTO prefs (user_id, json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
       WHERE excluded.updated_at > prefs.updated_at`,
    ).run(user.id, json, updatedAt);
    return send(res, 200, { ok: true });
  }

  if (route === "/sync/history" && req.method === "GET") {
    const rows = db
      .prepare(
        `SELECT title_key AS titleKey, last_key AS lastKey, title, poster, watched_at AS watchedAt
         FROM history WHERE user_id = ? ORDER BY watched_at DESC LIMIT 200`,
      )
      .all(user.id);
    return send(res, 200, { items: rows });
  }

  if (route === "/sync/history" && req.method === "DELETE" && url.searchParams.get("key")) {
    const key = text(url.searchParams.get("key"), 200);
    if (!key) return fail(res, 400, "missing key");
    const [kind, ...rest] = key.split(":");
    const id = rest.join(":");
    const now = Date.now();
    const exactProgress = kind === "movie" ? `movie:${id}` : "";
    const prefixProgress =
      kind === "anime" || kind === "drama"
        ? `episode:${kind}:${id}:%`
        : kind === "tv"
          ? `episode:${id}:%`
          : "";
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM history WHERE user_id = ? AND title_key = ?").run(user.id, key);
      db.prepare("DELETE FROM recommendations WHERE user_id = ?").run(user.id);
      db.prepare(
        "UPDATE user_items SET deleted = 1, json = NULL, updated_at = ? WHERE user_id = ? AND list = 'titles' AND key = ?",
      ).run(now, user.id, key);
      if (exactProgress) {
        db.prepare(
          "UPDATE progress SET deleted = 1, updated_at = ? WHERE user_id = ? AND key = ?",
        ).run(now, user.id, exactProgress);
      }
      if (prefixProgress) {
        db.prepare(
          "UPDATE progress SET deleted = 1, updated_at = ? WHERE user_id = ? AND key LIKE ?",
        ).run(now, user.id, prefixProgress);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return send(res, 200, { ok: true });
  }

  if (route === "/sync/history" && req.method === "DELETE") {
    const now = Date.now();
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM history WHERE user_id = ?").run(user.id);
      db.prepare("DELETE FROM recommendations WHERE user_id = ?").run(user.id);
      db.prepare("UPDATE progress SET deleted = 1, updated_at = ? WHERE user_id = ? AND deleted = 0").run(
        now,
        user.id,
      );
      db.prepare(
        "UPDATE user_items SET deleted = 1, json = NULL, updated_at = ? WHERE user_id = ? AND list = 'titles' AND deleted = 0",
      ).run(now, user.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return send(res, 200, { ok: true });
  }

  return fail(res, 404, "not found");
}
