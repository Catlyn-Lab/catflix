/**
 * What each watched title is (genres, description, year, rating, cast…), kept with the history so
 * recommendations can use it. Saved when a title is opened in the player, filled in later for
 * older history, kept on this device and synced when signed in (the "titles" list).
 */

import type { Details } from "./api";
import { account, call } from "./account";
import { lookup } from "./continue";
import { flushSync } from "./sync";
import {
  clearProgress,
  listEntries,
  listItem,
  putItem,
  records,
  titleOf,
  watchedTitles,
  type TitleKind,
} from "./store";

export type TitleInfo = {
  kind: TitleKind;
  id: string;
  title: string;
  poster?: string | null;
  genres: string[];
  overview?: string;
  year?: string;
  rating?: string;
  runtime?: number;
  cast?: string[];
  firstWatchedAt: number;
  lastWatchedAt: number;
  plays: number;
};

const keyOf = (kind: string, id: string) => `${kind}:${id}`;

export const titleInfo = (kind: string, id: string) => listItem<TitleInfo>("titles", keyOf(kind, id));

const snapshot = (kind: TitleKind, id: string, item: Details, earlier: TitleInfo | null): TitleInfo => ({
  kind,
  id,
  title: item.title,
  poster: item.poster ?? item.backdrop ?? null,
  genres: (item.genres ?? []).slice(0, 6),
  overview: item.overview?.slice(0, 400) ?? undefined,
  year: String(item.year ?? item.release_date ?? "").slice(0, 4) || undefined,
  rating: item.rating ?? undefined,
  runtime: item.runtime ?? undefined,
  cast: (item.cast ?? []).slice(0, 5).map((member) => member.name),
  firstWatchedAt: earlier?.firstWatchedAt ?? Date.now(),
  lastWatchedAt: Date.now(),
  plays: (earlier?.plays ?? 0) + 1,
});

/** A title was opened in the player. */
export function recordTitle(kind: TitleKind, id: string, item: Details) {
  putItem("titles", keyOf(kind, id), snapshot(kind, id, item, titleInfo(kind, id)));
}

let filling = false;
/** History saved before details were kept: look those titles up once, a few at a time. */
export async function fillMissingTitles(limit = 8) {
  if (filling) return;
  filling = true;
  try {
    const missing = watchedTitles()
      .filter((entry) => !titleInfo(entry.kind, entry.id))
      .slice(0, limit);
    for (const entry of missing) {
      const item = await lookup(entry.kind, entry.id).catch(() => null);
      if (!item) continue;
      const info = snapshot(entry.kind, entry.id, item, null);
      putItem("titles", keyOf(entry.kind, entry.id), {
        ...info,
        firstWatchedAt: entry.updatedAt,
        lastWatchedAt: entry.updatedAt,
      });
    }
  } finally {
    filling = false;
  }
}

/** Remove one title from the history: its watch records, its details and the account's row. */
export async function forgetTitle(kind: TitleKind, id: string) {
  for (const record of records()) {
    const title = titleOf(record.type, record.id);
    if (title && title.kind === kind && title.id === id) clearProgress(record.type, record.id);
  }
  putItem("titles", keyOf(kind, id), null);
  if (account()) {
    const response = await call(`/sync/history?key=${encodeURIComponent(keyOf(kind, id))}`, {
      method: "DELETE",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await flushSync();
  }
}

/** Clear the whole history, here and on the account. */
export async function forgetAll() {
  for (const record of records()) clearProgress(record.type, record.id);
  for (const { key } of listEntries<TitleInfo>("titles")) putItem("titles", key, null);
  try {
    localStorage.removeItem("catflix:verified");
    localStorage.removeItem("catflix:episodes");
  } catch {
    /* ignore */
  }
  if (account()) {
    const response = await call("/sync/history", { method: "DELETE" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await flushSync();
  }
}
