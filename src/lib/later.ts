/**
 * Watch later: titles saved from their details page, kept on this device and synced when signed
 * in. A title leaves the list by itself once watched: a film when it is finished, a series, anime
 * or drama as soon as it is started (it is in "Continue watching" from then on).
 */

import type { Item } from "./api";
import { track } from "./analytics";
import { listEntries, listItem, putItem, type TitleKind } from "./store";

export type LaterEntry = { kind: TitleKind; id: string; title: string; poster?: string | null };

const keyOf = (kind: string, id: string) => `${kind}:${id}`;

export const isLater = (kind: string, id: string) => Boolean(listItem<LaterEntry>("later", keyOf(kind, id)));

/** Saved titles, newest first, as cards. */
export const laterItems = (): Item[] =>
  listEntries<LaterEntry>("later").map(({ value }) => ({
    id: value.id,
    type: value.kind,
    title: value.title,
    image: value.poster ?? null,
  }));

export function addLater(entry: LaterEntry) {
  track("watch_later_add", { title: keyOf(entry.kind, entry.id) });
  putItem<LaterEntry>("later", keyOf(entry.kind, entry.id), entry);
}

export function removeLater(kind: string, id: string) {
  if (isLater(kind, id)) track("watch_later_remove", { title: keyOf(kind, id) });
  putItem<LaterEntry>("later", keyOf(kind, id), null);
}

/** Called as playback is saved: drops the title once it counts as watched. */
export function watchedSome(kind: TitleKind, id: string, position: number, finished: boolean) {
  if (!isLater(kind, id)) return;
  if (kind === "movie" ? finished : position > 60) removeLater(kind, id);
}
