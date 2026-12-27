/** Generated subtitles, made by Catflix's server from a title's existing ones (see server/subtitles.mjs). */

import { call } from "./account";
import type { Subtitle } from "./api";

export type Tone = "formal" | "neutral" | "casual" | "kids" | "custom";
export type Options = {
  languages: { code: string; name: string }[];
  tones: Tone[];
  ai: boolean;
  signedIn: boolean;
};
export type Generated = {
  id: number;
  /** Made by this viewer (for a guest: by any guest). */
  mine?: boolean;
  sourceUrl: string;
  targetLang: string;
  method: "translate" | "ai";
  tone: string;
  label: string;
  status: "working" | "ready" | "failed";
  cuesDone: number;
  cuesTotal: number;
  error?: string | null;
  url: string;
};

async function json<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `the server answered ${response.status}`);
  return payload;
}

export const subtitleOptions = async () => json<Options>(await call("/subtitles/options"));

export const generatedStatus = async (id: number) => json<Generated>(await call(`/subtitles/${id}`));

export async function createSubtitle(request: {
  sourceUrl: string;
  sourceLabel?: string;
  targetLang: string;
  /** All of the title's subtitle files: a language already made from any of them is refused. */
  titleSources?: string[];
  method: "translate" | "ai";
  tone?: Tone;
  customTone?: string;
  /** Which title the subtitle belongs to: the server checks the file is one of its own. */
  title?: { kind: string; id: string; season?: number; episode?: number };
}) {
  const response = await call("/subtitles", { method: "POST", body: JSON.stringify(request) });
  // This viewer already made this one (perhaps in another tab): use it.
  if (response.status === 409) {
    const payload = (await response.json().catch(() => ({}))) as { existing?: Generated; error?: string };
    if (payload.existing) return payload.existing;
    throw new Error(payload.error ?? "this language already exists");
  }
  return json<Generated>(response);
}

/** As a player subtitle entry. */
export const asSubtitle = (entry: Generated): Subtitle => ({
  url: entry.url,
  label: entry.label,
  lang: entry.targetLang,
  generated: {
    id: entry.id,
    mine: Boolean(entry.mine),
    status: entry.status,
    done: entry.cuesDone,
    total: entry.cuesTotal,
    method: entry.method,
    tone: entry.tone,
  },
});

/** Subtitles already made from any of these source files, by anyone. */
export async function generatedFor(sources: string[]): Promise<Subtitle[]> {
  if (!sources.length) return [];
  try {
    const { items } = await json<{ items: Generated[] }>(
      await call("/subtitles/lookup", { method: "POST", body: JSON.stringify({ sources }) }),
    );
    return items.map(asSubtitle);
  } catch {
    return [];
  }
}

/**
 * Public subtitles for films and TV series, looked up on Catflix's server by TMDB/IMDb id and
 * served cached from Catflix itself (so Catflix draws and can translate them directly).
 */
export async function mediaSubtitles(
  type: "movie" | "tv",
  id: string,
  season?: number,
  episode?: number,
): Promise<Subtitle[]> {
  const query = new URLSearchParams({ type, id });
  if (type === "tv") {
    query.set("season", String(season ?? 1));
    query.set("episode", String(episode ?? 1));
  }
  try {
    const { items } = await json<{ items: Subtitle[] }>(await call(`/subtitles/media?${query}`));
    return items ?? [];
  } catch {
    return [];
  }
}

/**
 * Alternative subtitles for an Asian drama episode from subtitle services, when the server is set
 * to use them (DRAMA_SUBTITLES=alternative); an empty list means "use the drama's own".
 */
export async function alternativeSubtitles(
  title: string,
  season: number,
  episode: number,
): Promise<Subtitle[]> {
  const named = /^(.*?)\s*\((\d{4})\)\s*$/.exec(title.trim());
  const query = new URLSearchParams({
    title: named ? named[1] : title,
    season: String(season),
    episode: String(episode),
    ...(named ? { year: named[2] } : {}),
  });
  try {
    const { mode, items } = await json<{ mode: string; items: Subtitle[] }>(
      await call(`/subtitles/external?${query}`),
    );
    return mode === "alternative" ? items : [];
  } catch {
    return [];
  }
}
