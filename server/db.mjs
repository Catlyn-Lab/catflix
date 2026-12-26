// SQLite (node:sqlite, built into Node 22+): users, sessions, sync and generated subtitles.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.mjs";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");

/** Each entry runs once, in order; `PRAGMA user_version` records how far the file has got. */
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id          INTEGER PRIMARY KEY,
    google_sub  TEXT NOT NULL UNIQUE,
    email       TEXT,
    name        TEXT,
    avatar_url  TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash    TEXT PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device        TEXT,
    created_at    INTEGER NOT NULL,
    last_seen_at  INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE progress (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    position_s  REAL NOT NULL,
    duration_s  REAL NOT NULL,
    title       TEXT,
    poster      TEXT,
    deleted     INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  CREATE INDEX progress_since ON progress(user_id, updated_at);

  -- One row per title (a film, or a whole series), newest first.
  CREATE TABLE history (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title_key   TEXT NOT NULL,
    last_key    TEXT NOT NULL,
    title       TEXT,
    poster      TEXT,
    watched_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, title_key)
  );
  CREATE INDEX history_recent ON history(user_id, watched_at DESC);

  CREATE TABLE prefs (
    user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    json        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  -- Generated subtitles are shared with everyone who watches the same file.
  CREATE TABLE subtitles (
    id           INTEGER PRIMARY KEY,
    source_hash  TEXT NOT NULL,
    source_url   TEXT NOT NULL,
    source_label TEXT,
    target_lang  TEXT NOT NULL,
    method       TEXT NOT NULL CHECK (method IN ('translate', 'ai')),
    tone         TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL CHECK (status IN ('working', 'ready', 'failed')),
    cues_done    INTEGER NOT NULL DEFAULT 0,
    cues_total   INTEGER NOT NULL DEFAULT 0,
    cues_json    TEXT,
    error        TEXT,
    model        TEXT,
    created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    UNIQUE (source_hash, target_lang, method, tone)
  );
  CREATE INDEX subtitles_source ON subtitles(source_hash);

  CREATE TABLE ai_usage (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day         TEXT NOT NULL,
    characters  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );
  `,
  // 2: each viewer may make their own subtitle in a language (all guests together count as one).
  `
  CREATE TABLE subtitles_new (
    id           INTEGER PRIMARY KEY,
    source_hash  TEXT NOT NULL,
    source_url   TEXT NOT NULL,
    source_label TEXT,
    target_lang  TEXT NOT NULL,
    method       TEXT NOT NULL CHECK (method IN ('translate', 'ai')),
    tone         TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL CHECK (status IN ('working', 'ready', 'failed')),
    cues_done    INTEGER NOT NULL DEFAULT 0,
    cues_total   INTEGER NOT NULL DEFAULT 0,
    cues_json    TEXT,
    error        TEXT,
    model        TEXT,
    created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  INSERT INTO subtitles_new SELECT * FROM subtitles;
  DROP TABLE subtitles;
  ALTER TABLE subtitles_new RENAME TO subtitles;
  CREATE INDEX subtitles_source ON subtitles(source_hash);
  CREATE UNIQUE INDEX subtitles_one_each
    ON subtitles(source_hash, target_lang, method, tone, IFNULL(created_by, 0));
  `,
  // 3: subtitle files fetched from the alternative subtitle services, kept so each is fetched once.
  `
  CREATE TABLE external_subtitles (
    key         TEXT PRIMARY KEY,
    body        TEXT NOT NULL,
    fetched_at  INTEGER NOT NULL
  );
  `,
  // 4: small per-user lists kept in sync: "later" (Watch later) and "titles" (what each watched
  // title is: genres, description and so on, for history and recommendations).
  `
  CREATE TABLE user_items (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    list        TEXT NOT NULL,
    key         TEXT NOT NULL,
    json        TEXT,
    deleted     INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, list, key)
  );
  CREATE INDEX user_items_since ON user_items(user_id, updated_at);
  `,
  // 5: the last "Top picks for you" answer per viewer (see recommend.mjs).
  `
  CREATE TABLE recommendations (
    user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    hash        TEXT NOT NULL,
    json        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  `,
  // 6: "Trending on…" lists and the catalogue matches of their titles (see trending.mjs).
  `
  CREATE TABLE trending_cache (
    key         TEXT PRIMARY KEY,
    json        TEXT NOT NULL,
    fetched_at  INTEGER NOT NULL
  );
  `,
  // 7: guests and the titles they started, for the sign-up wall (see guests.mjs).
  `
  CREATE TABLE guests (
    id          INTEGER PRIMARY KEY,
    cookie      TEXT,
    device      TEXT,
    fingerprint TEXT,
    ip          TEXT,
    user_agent  TEXT,
    titles      TEXT NOT NULL DEFAULT '[]',
    first_seen  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL
  );
  CREATE INDEX guests_cookie ON guests(cookie);
  CREATE INDEX guests_device ON guests(device);
  CREATE INDEX guests_fingerprint ON guests(fingerprint, ip);
  `,
  // 8: first-party analytics (see analytics.mjs).
  `
  CREATE TABLE analytics_sessions (
    id          TEXT PRIMARY KEY,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    guest_id    TEXT,
    started_at  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL,
    platform    TEXT,
    device      TEXT,
    os          TEXT,
    browser     TEXT,
    app_version TEXT,
    country     TEXT,
    region      TEXT,
    city        TEXT,
    ip          TEXT,
    language    TEXT,
    timezone    TEXT,
    screen      TEXT,
    network     TEXT,
    referrer    TEXT,
    utm         TEXT
  );
  CREATE INDEX analytics_sessions_started ON analytics_sessions(started_at);
  CREATE TABLE analytics_events (
    id          INTEGER PRIMARY KEY,
    session_id  TEXT NOT NULL,
    at          INTEGER NOT NULL,
    name        TEXT NOT NULL,
    title_key   TEXT,
    props       TEXT
  );
  CREATE INDEX analytics_events_name ON analytics_events(name, at);
  CREATE INDEX analytics_events_title ON analytics_events(title_key, at);
  CREATE INDEX analytics_events_session ON analytics_events(session_id);
  `,
  // 9: Top picks kept per viewer and language (earlier answers may be in the wrong language).
  `
  DROP TABLE recommendations;
  CREATE TABLE recommendations (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    language    TEXT NOT NULL,
    hash        TEXT NOT NULL,
    json        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, language)
  );
  `,
  // 10: genres worked out for the Asian drama catalogue (see dramaGenres.mjs).
  `
  CREATE TABLE drama_genres (
    post_id     INTEGER PRIMARY KEY,
    slug        TEXT NOT NULL,
    categories  TEXT NOT NULL DEFAULT '[]',
    genres      TEXT NOT NULL DEFAULT '[]',
    tmdb_id     INTEGER,
    matched_at  INTEGER NOT NULL
  );
  `,
  // 11: MyAnimeList rating and release year cached per anime id (see anime.mjs).
  `
  CREATE TABLE anime_meta (
    num_id      TEXT PRIMARY KEY,
    rating      TEXT,
    year        TEXT,
    fetched_at  INTEGER NOT NULL
  );
  `,
];

const current = db.prepare("PRAGMA user_version").get().user_version;
for (let version = current; version < MIGRATIONS.length; version++) {
  db.exec("BEGIN");
  try {
    db.exec(MIGRATIONS[version]);
    db.exec(`PRAGMA user_version = ${version + 1}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Jobs that were running when the server stopped will not finish: let them be asked for again.
db.prepare("UPDATE subtitles SET status = 'failed', error = 'interrupted' WHERE status = 'working'").run();
