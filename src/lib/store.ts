/** Local storage: preferences and per-title watch state. Signed-in viewers also sync them. */

import { createSignal } from "solid-js";

const WATCH_KEY = "catflix:watch";
const PREFS_KEY = "catflix:prefs";

export type Prefs = {
  preferredHeight?: number;
  volume?: number;
  muted?: boolean;
  /** Interface, description and subtitle language. Unset until the first-run question is answered. */
  language?: "en" | "id";
  /** True once the viewer has switched subtitles off; they stay off until picked again. */
  subtitlesOff?: boolean;
  /** Home's featured previews: off when false. Their sound, on when true. */
  previews?: boolean;
  previewSound?: boolean;
  /** When these were last changed, so the newest copy wins between devices. */
  updatedAt?: number;
};

export type WatchRecord = {
  positionSeconds: number;
  durationSeconds: number;
  updatedAt: number;
  /** Title and poster of the film or series, for the "Continue watching" rail. */
  title?: string;
  poster?: string | null;
};

export type WatchMeta = { title?: string; poster?: string | null };

/** A change for the sync layer (see `sync.ts`). */
export type Change =
  | { kind: "progress"; key: string; record: WatchRecord | null; updatedAt: number }
  | { kind: "item"; list: ListName; key: string; value: unknown; updatedAt: number }
  | { kind: "prefs" };

/**
 * Small keyed lists kept on this device and synced when signed in: "later" (Watch later) and
 * "titles" (what each watched title is, for history and recommendations).
 */
export type ListName = "later" | "titles";
type Entry<T> = { value: T; updatedAt: number };
/** Removed entries stay as tombstones (value null) so the removal syncs too. */
type ListMap<T> = Record<string, { value: T | null; updatedAt: number }>;
const listKey = (list: ListName) => `catflix:list:${list}`;

let notify: (change: Change) => void = () => {};
/** Called by the sync layer; local changes are reported to it. */
export function onChange(listener: (change: Change) => void) {
  notify = listener;
}

/** Bumped when synced data arrives, so lists that read watch state refresh. */
const [revision, setRevision] = createSignal(0);
export const watchRevision = revision;

type WatchMap = Record<string, WatchRecord>;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full: playback still works */
  }
}

export const loadPrefs = () => read<Prefs>(PREFS_KEY, {});

export function savePrefs(patch: Prefs, fromSync = false) {
  write(PREFS_KEY, { ...loadPrefs(), ...patch, updatedAt: patch.updatedAt ?? Date.now() });
  if (!fromSync) notify({ kind: "prefs" });
}

const key = (type: string, id: string) => `${type}:${id}`;

/**
 * Watched to the end: within the end credits. Films have long credits (up to 12 minutes), episodes
 * short ones (up to 3); a short video gets a share of its length instead, so it is not counted as
 * finished half-way through.
 */
export function isFinished(type: string, record: Pick<WatchRecord, "positionSeconds" | "durationSeconds">) {
  const total = record.durationSeconds;
  if (!(total > 0)) return false;
  const margin = type === "movie" ? Math.min(12 * 60, total * 0.15) : Math.min(3 * 60, total * 0.1);
  return record.positionSeconds >= total - Math.max(margin, 20);
}

export function getProgress(type: string, id: string): WatchRecord | null {
  revision();
  const record = read<WatchMap>(WATCH_KEY, {})[key(type, id)];
  if (!record) return null;
  if (isFinished(type, record)) return null;
  return record.positionSeconds > 20 ? record : null;
}

export function saveProgress(
  type: string,
  id: string,
  position: number,
  duration: number,
  meta: WatchMeta = {},
) {
  const map = read<WatchMap>(WATCH_KEY, {});
  const previous = map[key(type, id)];
  const record = {
    positionSeconds: position,
    durationSeconds: duration,
    updatedAt: Date.now(),
    title: meta.title ?? previous?.title,
    poster: meta.poster ?? previous?.poster,
  };
  map[key(type, id)] = record;
  write(WATCH_KEY, map);
  notify({ kind: "progress", key: key(type, id), record, updatedAt: record.updatedAt });
}

export function clearProgress(type: string, id: string) {
  const map = read<WatchMap>(WATCH_KEY, {});
  delete map[key(type, id)];
  write(WATCH_KEY, map);
  setRevision((value) => value + 1);
  notify({ kind: "progress", key: key(type, id), record: null, updatedAt: Date.now() });
}

/**
 * The episode of a series that was watched last, on any season. `series` is the series id, with
 * `anime:` or `drama:` in front for those catalogues (as in the record keys).
 */
export function lastEpisode(series: string) {
  revision();
  const prefix = `episode:${series}:`;
  let latest: { season: number; episode: number; finished: boolean; updatedAt: number } | null = null;
  for (const [compound, record] of Object.entries(read<WatchMap>(WATCH_KEY, {}))) {
    if (!compound.startsWith(prefix) || record.updatedAt <= (latest?.updatedAt ?? 0)) continue;
    const numbers = compound.slice(prefix.length).split(":").map(Number);
    if (numbers.length !== 2 || !numbers.every(Number.isFinite)) continue;
    latest = {
      season: numbers[0],
      episode: numbers[1],
      finished: isFinished("episode", record),
      updatedAt: record.updatedAt,
    };
  }
  return latest;
}

/** Every local record, for the first upload after signing in. */
export const allProgress = () => read<WatchMap>(WATCH_KEY, {});

/** Records from another device: each replaces the local one only if it is newer. */
export function mergeProgress(items: { key: string; record: WatchRecord | null; updatedAt: number }[]) {
  if (!items.length) return;
  const map = read<WatchMap>(WATCH_KEY, {});
  for (const item of items) {
    if ((map[item.key]?.updatedAt ?? 0) >= item.updatedAt) continue;
    if (item.record) map[item.key] = item.record;
    else delete map[item.key];
  }
  write(WATCH_KEY, map);
  setRevision((value) => value + 1);
}

/** Every watch record, newest first, finished ones included. */
export function records() {
  revision();
  return Object.entries(read<WatchMap>(WATCH_KEY, {}))
    .map(([compound, record]) => {
      const [type, ...rest] = compound.split(":");
      return { type, id: rest.join(":"), record };
    })
    .sort((a, b) => b.record.updatedAt - a.record.updatedAt);
}

/** Recently watched keys that are not finished, newest first. */
export const recent = () => records().filter(({ type, record }) => !isFinished(type, record));

export type TitleKind = "movie" | "tv" | "anime" | "drama";

/** One title (a film, or a whole series) and the record watched last for it. */
export type Watched = {
  kind: TitleKind;
  id: string;
  title?: string;
  poster?: string | null;
  updatedAt: number;
  /** For a series: the episode watched last. */
  season?: number;
  episode?: number;
  positionSeconds: number;
  durationSeconds: number;
  finished: boolean;
};

/**
 * Turn a record key into its title: `movie:<id>`, `episode:<id>:<s>:<e>`, or
 * `episode:anime:<id>:<s>:<e>` / `episode:drama:<id>:<s>:<e>` for those catalogues.
 */
const validId = (value: string) => Boolean(value && value !== "undefined" && value !== "null");

export function titleOf(type: string, id: string) {
  if (type === "movie") return validId(id) ? { kind: "movie" as TitleKind, id } : null;
  const parts = id.split(":");
  const extra = parts[0] === "anime" || parts[0] === "drama";
  const rest = extra ? parts.slice(1) : parts;
  if (rest.length < 3) return null;
  const [season, episode] = rest.slice(-2).map(Number);
  const seriesId = rest.slice(0, -2).join(":");
  if (!validId(seriesId) || !Number.isFinite(season) || !Number.isFinite(episode)) return null;
  return { kind: (extra ? parts[0] : "tv") as TitleKind, id: seriesId, season, episode };
}

/** Update stored title/poster for an existing title without changing its id, and sync. */
export function refreshTitleMeta(kind: TitleKind, id: string, meta: WatchMeta) {
  if (!meta.title && !meta.poster) return;
  const map = read<WatchMap>(WATCH_KEY, {});
  const now = Date.now();
  let changed = false;
  for (const [compound, record] of Object.entries(map)) {
    const [type, ...rest] = compound.split(":");
    const parsed = titleOf(type, rest.join(":"));
    if (!parsed || parsed.kind !== kind || parsed.id !== id) continue;
    const nextTitle = meta.title ?? record.title;
    const nextPoster = meta.poster ?? record.poster;
    if (nextTitle === record.title && nextPoster === record.poster) continue;
    const updated: WatchRecord = {
      ...record,
      title: nextTitle,
      poster: nextPoster,
      updatedAt: Math.max(now, record.updatedAt + 1),
    };
    map[compound] = updated;
    notify({ kind: "progress", key: compound, record: updated, updatedAt: updated.updatedAt });
    changed = true;
  }
  if (changed) write(WATCH_KEY, map);
  const listKeyName = `${kind}:${id}`;
  for (const list of ["later", "titles"] as ListName[]) {
    const existing = listItem<Record<string, unknown>>(list, listKeyName);
    if (!existing) continue;
    const nextTitle = meta.title ?? (existing.title as string | undefined);
    const nextPoster = meta.poster ?? (existing.poster as string | null | undefined);
    if (nextTitle === existing.title && nextPoster === existing.poster) continue;
    putItem(list, listKeyName, { ...existing, title: nextTitle, poster: nextPoster });
  }
}

/**
 * Move every watch progress, Watch later and History entry for `(kind, oldId)` to `(kind, newId)`
 * when a catalogue changes ids, refreshing title/poster and tombstoning the old keys so other
 * signed-in devices pick up the migration automatically.
 */
export function migrateTitle(kind: TitleKind, oldId: string, newId: string, meta: WatchMeta = {}) {
  if (!oldId || !newId || oldId === newId) {
    refreshTitleMeta(kind, newId || oldId, meta);
    return;
  }
  const map = read<WatchMap>(WATCH_KEY, {});
  const now = Date.now();
  let changed = false;
  for (const [compound, record] of Object.entries({ ...map })) {
    const [type, ...rest] = compound.split(":");
    const parsed = titleOf(type, rest.join(":"));
    if (!parsed || parsed.kind !== kind || parsed.id !== oldId) continue;
    const targetKey =
      kind === "movie"
        ? `movie:${newId}`
        : kind === "tv"
          ? `episode:${newId}:${parsed.season}:${parsed.episode}`
          : `episode:${kind}:${newId}:${parsed.season}:${parsed.episode}`;
    const existing = map[targetKey];
    const updatedAt = Math.max(now, record.updatedAt + 1, (existing?.updatedAt ?? 0) + 1);
    const moved: WatchRecord =
      existing && existing.updatedAt > record.updatedAt
        ? { ...existing, title: meta.title ?? existing.title, poster: meta.poster ?? existing.poster, updatedAt }
        : {
            ...record,
            title: meta.title ?? record.title,
            poster: meta.poster ?? record.poster,
            updatedAt,
          };
    map[targetKey] = moved;
    delete map[compound];
    notify({ kind: "progress", key: targetKey, record: moved, updatedAt });
    notify({ kind: "progress", key: compound, record: null, updatedAt });
    changed = true;
  }
  if (changed) write(WATCH_KEY, map);

  const oldKey = `${kind}:${oldId}`;
  const newKey = `${kind}:${newId}`;
  for (const list of ["later", "titles"] as ListName[]) {
    const existing = listItem<Record<string, unknown>>(list, oldKey);
    if (!existing) continue;
    if (!listItem(list, newKey)) {
      putItem(list, newKey, {
        ...existing,
        id: newId,
        title: meta.title ?? existing.title,
        poster: meta.poster ?? existing.poster,
      });
    }
    putItem(list, oldKey, null);
  }
}

/** Each title watched, newest first, with the record watched last for it. */
export function watchedTitles(): Watched[] {
  const seen = new Map<string, Watched>();
  for (const { type, id, record } of records()) {
    const title = titleOf(type, id);
    if (!title) continue;
    const compound = `${title.kind}:${title.id}`;
    const known = seen.get(compound);
    if (known) {
      known.title ??= record.title;
      known.poster ??= record.poster;
      continue;
    }
    seen.set(compound, {
      ...title,
      title: record.title,
      poster: record.poster,
      updatedAt: record.updatedAt,
      positionSeconds: record.positionSeconds,
      durationSeconds: record.durationSeconds,
      finished: isFinished(type, record),
    });
  }
  return [...seen.values()];
}

/** Titles named the same are the same show from two catalogues: only the one watched last counts. */
export const sameTitle = (title?: string) =>
  (title ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/* ------------------------------------------------------------------ lists */

const [listRevision, setListRevision] = createSignal(0);

function readList<T>(list: ListName): ListMap<T> {
  return read<ListMap<T>>(listKey(list), {});
}

/** The live entries of a list, newest first. Reactive. */
export function listEntries<T>(list: ListName): (Entry<T> & { key: string })[] {
  listRevision();
  return Object.entries(readList<T>(list))
    .filter(([, entry]) => entry.value !== null)
    .map(([key, entry]) => ({ key, value: entry.value as T, updatedAt: entry.updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function listItem<T>(list: ListName, key: string): T | null {
  listRevision();
  return (readList<T>(list)[key]?.value as T | undefined) ?? null;
}

/** Add or replace an entry; `null` removes it. */
export function putItem<T>(list: ListName, key: string, value: T | null) {
  const map = readList<T>(list);
  if (value === null && !map[key]?.value) return;
  const updatedAt = Date.now();
  map[key] = { value, updatedAt };
  // Tombstones older than 60 days have synced long ago.
  for (const [name, entry] of Object.entries(map)) {
    if (entry.value === null && updatedAt - entry.updatedAt > 60 * 86_400_000) delete map[name];
  }
  write(listKey(list), map);
  setListRevision((value) => value + 1);
  notify({ kind: "item", list, key, value, updatedAt });
}

/** Every entry with its tombstones, for the first upload after signing in. */
export const allItems = (list: ListName) => readList<unknown>(list);

/** Entries from another device: each replaces the local one only if it is newer. */
export function mergeItems(items: { list: ListName; key: string; value: unknown; updatedAt: number }[]) {
  if (!items.length) return;
  const byList = new Map<ListName, ListMap<unknown>>();
  for (const item of items) {
    const map = byList.get(item.list) ?? readList<unknown>(item.list);
    byList.set(item.list, map);
    if ((map[item.key]?.updatedAt ?? 0) >= item.updatedAt) continue;
    map[item.key] = { value: item.value, updatedAt: item.updatedAt };
  }
  for (const [list, map] of byList) write(listKey(list), map);
  setListRevision((value) => value + 1);
}
