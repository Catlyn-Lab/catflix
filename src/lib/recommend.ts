/**
 * Recommendations from the viewer's own history, in two layers:
 *
 * 1. Rules (always, in the app): a taste profile (genres weighted by how recently and how fully
 *    each title was watched, and the mix of films, series, anime and dramas) picks rows from the
 *    catalogue: "Because you watched X" (the catalogue's own similar titles) and "More <genre>".
 * 2. AI (signed-in viewers, when the server has a model): the candidates from those rows are sent
 *    to Catflix's server, which has the model order the best of them as "Top picks for you", each
 *    with a one-line reason. The answer is cached on the server, so most visits cost nothing.
 *
 * Titles already watched, finished or in progress are never recommended.
 */

import { details, discover, genres as fetchGenres, type Genre, type Item } from "./api";
import { account, call } from "./account";
import { clean } from "./format";
import { genreName, language, t } from "./i18n";
import { ANIME_GENRES, animeList } from "./sources";
import { isFinished, listEntries, records, titleOf, type TitleKind } from "./store";
import { fillMissingTitles, type TitleInfo } from "./titles";

export type RecRow = { key: string; heading: string; items: Item[] };

const DAY = 86_400_000;

/** How much each watched title says about the viewer's taste. */
function weights() {
  const now = Date.now();
  const latest = new Map<string, { position: number; duration: number; type: string; at: number }>();
  for (const record of records()) {
    const title = titleOf(record.type, record.id);
    if (!title) continue;
    const key = `${title.kind}:${title.id}`;
    if (!latest.has(key))
      latest.set(key, {
        position: record.record.positionSeconds,
        duration: record.record.durationSeconds,
        type: record.type,
        at: record.record.updatedAt,
      });
  }
  return listEntries<TitleInfo>("titles").map(({ key, value }) => {
    const last = latest.get(key);
    const age = (now - (last?.at ?? value.lastWatchedAt)) / DAY;
    const recency = Math.pow(0.5, age / 30);
    const finished = last
      ? isFinished(last.type, { positionSeconds: last.position, durationSeconds: last.duration })
      : false;
    const share = last && last.duration ? last.position / last.duration : 0;
    // Stopped in the first fifth and not touched for 3 days: probably not liked.
    const abandoned = !finished && share < 0.2 && age > 3 && value.kind === "movie";
    const strength = finished ? 1.5 : abandoned ? 0.3 : 1 + Math.min(value.plays - 1, 4) * 0.1;
    return { info: value, weight: recency * strength, finished, abandoned };
  });
}

/** Genres and catalogue kinds, strongest first. */
export function profile() {
  const genreScore = new Map<string, number>();
  const kindScore = new Map<TitleKind, number>();
  const rows = weights();
  for (const { info, weight } of rows) {
    for (const genre of info.genres) genreScore.set(genre, (genreScore.get(genre) ?? 0) + weight);
    kindScore.set(info.kind, (kindScore.get(info.kind) ?? 0) + weight);
  }
  const sort = <T>(map: Map<T, number>) => [...map.entries()].sort((a, b) => b[1] - a[1]);
  return { rows, genres: sort(genreScore), kinds: sort(kindScore) };
}

/** Every title id the viewer has watched any of, so none is recommended. */
function watchedKeys() {
  const keys = new Set<string>();
  for (const record of records()) {
    const title = titleOf(record.type, record.id);
    if (title) keys.add(`${title.kind}:${title.id}`);
  }
  return keys;
}

const itemKey = (item: Item) => `${item.type}:${item.id}`;

/** The catalogue's genre id for a genre name, per films and series. */
let genreCache: Promise<Genre[]> | null = null;
const genreId = async (name: string) => {
  genreCache ??= fetchGenres()
    .then((payload) => payload.genres ?? [])
    .catch(() => []);
  return (await genreCache).find((entry) => entry.name.toLowerCase() === name.toLowerCase())?.id;
};

/** The rule-based rows. */
export async function ruleRows(): Promise<RecRow[]> {
  await fillMissingTitles().catch(() => undefined);
  const taste = profile();
  if (!taste.rows.length) return [];
  const seen = watchedKeys();
  const used = new Set<string>();
  const fresh = (items: Item[]) =>
    items.filter((item) => {
      const key = itemKey(item);
      if (seen.has(key) || used.has(key)) return false;
      used.add(key);
      return true;
    });
  const rows: RecRow[] = [];

  // "Because you watched X": the two strongest recent films or series the catalogue can match.
  const anchors = [...taste.rows]
    .filter((row) => (row.info.kind === "movie" || row.info.kind === "tv") && !row.abandoned)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 2);
  for (const anchor of anchors) {
    const item = await details(anchor.info.kind as "movie" | "tv", anchor.info.id).catch(() => null);
    const list = fresh(clean([...(item?.recommendations ?? []), ...(item?.similar ?? [])]));
    if (list.length >= 4) {
      rows.push({
        key: `because:${anchor.info.kind}:${anchor.info.id}`,
        heading: t("rec.because", { title: anchor.info.title }),
        items: list.slice(0, 20),
      });
    }
  }

  // "More <genre>": the two strongest genres, in the viewer's main catalogue.
  const mainKind = taste.kinds[0]?.[0] ?? "movie";
  for (const [genre] of taste.genres.slice(0, 2)) {
    let list: Item[] = [];
    if (mainKind === "anime") {
      const id = ANIME_GENRES.find((entry) => entry.name.toLowerCase() === genre.toLowerCase())?.id;
      if (id) list = (await animeList("trending", 1, id).catch(() => ({ items: [] as Item[] }))).items;
    } else {
      const type = mainKind === "tv" || mainKind === "drama" ? "tv" : "movie";
      const id = await genreId(genre);
      if (id) list = clean((await discover(type, 1, id).catch(() => ({ results: [] }))).results);
    }
    list = fresh(list);
    if (list.length >= 4) {
      rows.push({
        key: `genre:${genre}`,
        heading: t("rec.moreGenre", { genre: genreName(genre) }),
        items: list.slice(0, 20),
      });
    }
  }

  // Mostly anime or mostly dramas: a row from that catalogue too.
  const total = taste.kinds.reduce((sum, [, score]) => sum + score, 0);
  if ((mainKind === "anime" || mainKind === "drama") && (taste.kinds[0]?.[1] ?? 0) > total / 2) {
    const list =
      mainKind === "anime"
        ? (await animeList("trending", 1).catch(() => ({ items: [] as Item[] }))).items
        : [];
    const picked = fresh(list);
    if (picked.length >= 4)
      rows.push({ key: `more:${mainKind}`, heading: t("rec.moreAnime"), items: picked.slice(0, 20) });
  }
  return rows;
}

/** "Top picks for you": the AI's order of the rule-based candidates, with reasons. */
export async function topPicks(rows: RecRow[]): Promise<RecRow | null> {
  if (!account()) return null;
  const candidates = rows.flatMap((row) => row.items).slice(0, 60);
  if (candidates.length < 6) return null;
  const taste = profile();
  const history = [...taste.rows]
    .sort((a, b) => b.info.lastWatchedAt - a.info.lastWatchedAt)
    .slice(0, 30)
    .map((row) => ({
      title: row.info.title,
      kind: row.info.kind,
      genres: row.info.genres,
      year: row.info.year,
      finished: row.finished,
      abandoned: row.abandoned,
    }));
  const response = await call("/recommend", {
    method: "POST",
    body: JSON.stringify({
      language: language(),
      history,
      candidates: candidates.map((item) => ({
        key: itemKey(item),
        title: item.title,
        kind: item.type,
        year: item.year ?? "",
        genres: [],
        overview: item.overview ?? "",
      })),
    }),
  }).catch(() => null);
  if (!response?.ok) return null;
  const payload = (await response.json()) as { picks: { key: string; reason: string }[] };
  const byKey = new Map(candidates.map((item) => [itemKey(item), item]));
  const items = payload.picks
    .map((pick) => {
      const item = byKey.get(pick.key);
      return item ? { ...item, note: pick.reason } : null;
    })
    .filter((item): item is Item & { note: string } => item !== null);
  return items.length >= 4 ? { key: "top", heading: t("rec.top"), items } : null;
}

/** Everything for Home: Top picks first (when there are any), then the rule-based rows. */
export async function recommendations(): Promise<RecRow[]> {
  const rows = await ruleRows();
  const top = await topPicks(rows).catch(() => null);
  return top ? [top, ...rows] : rows;
}
