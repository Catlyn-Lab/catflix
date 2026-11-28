/**
 * "Trending on…": rows of Catflix titles that are popular on the big streaming platforms right
 * now, worked out by Catflix's server (see `server/trending.mjs`). Asian dramas come as ranked
 * names, matched here to the drama catalogue (which the app reads itself), and remembered.
 */

import { backendUrl, type Item } from "./api";
import { dramaSearch } from "./sources";
import { sameTitle } from "./store";

export type TrendScope = "movie" | "tv" | "anime" | "drama";
export type TrendRow = {
  id: string;
  platform: string;
  scope: TrendScope;
  week?: string;
  items: Item[];
  titles?: string[];
};

let pending: Promise<TrendRow[]> | null = null;
let fetchedAt = 0;

/** Every row, fetched once every 30 minutes at most. */
export function trendingRows(): Promise<TrendRow[]> {
  if (!pending || Date.now() - fetchedAt > 30 * 60_000) {
    fetchedAt = Date.now();
    pending = fetch(backendUrl("/trending"), { headers: { accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : { rows: [] }))
      .then((payload: { rows?: TrendRow[] }) => payload.rows ?? [])
      .catch(() => {
        pending = null;
        return [];
      });
  }
  return pending;
}

const DRAMA_KEY = "catflix:trend-drama";
const WEEK = 7 * 86_400_000;

type DramaMatches = Record<string, { at: number; item: Item | null }>;

function remembered(): DramaMatches {
  try {
    return JSON.parse(localStorage.getItem(DRAMA_KEY) ?? "{}");
  } catch {
    return {};
  }
}

/** The ranked drama names, as drama catalogue titles (names it does not have are left out). */
async function matchDramas(titles: string[]): Promise<Item[]> {
  const known = remembered();
  const out: Item[] = [];
  for (const title of titles) {
    const key = sameTitle(title);
    let entry = known[key];
    if (!entry || Date.now() - entry.at > WEEK) {
      const found = await dramaSearch(title).catch(() => null);
      if (found === null) continue;
      const item = found.find((candidate) => sameTitle(candidate.title).startsWith(key)) ?? null;
      entry = { at: Date.now(), item };
      known[key] = entry;
    }
    if (entry.item && !out.some((item) => item.id === entry.item!.id)) out.push(entry.item);
  }
  try {
    localStorage.setItem(DRAMA_KEY, JSON.stringify(known));
  } catch {
    /* matched again next time */
  }
  return out;
}

/** The rows of one kind, dramas matched. */
export async function trendingFor(scope: TrendScope): Promise<TrendRow[]> {
  const rows = (await trendingRows()).filter((row) => row.scope === scope);
  if (scope !== "drama") return rows.filter((row) => row.items.length);
  const out: TrendRow[] = [];
  for (const row of rows) {
    const items = await matchDramas(row.titles ?? []);
    if (items.length >= 3) out.push({ ...row, items });
  }
  return out;
}
