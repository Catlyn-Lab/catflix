/** Shared helpers: proxying, labels, small formatting. */

import { url as apiUrl, type Paged } from "./api";

/** Some stream hosts block hot-linking, so the API proxies them. */
export function proxied(url: string) {
  return apiUrl(`/api/proxy?url=${encodeURIComponent(url)}`);
}

export function needsProxy(source: { skipProxy?: boolean; url: string }) {
  return !source.skipProxy && /^https?:\/\//.test(source.url);
}

export function streamUrl(source: { skipProxy?: boolean; url: string }) {
  return needsProxy(source) ? proxied(source.url) : source.url;
}

export function year(date?: string | null) {
  return date ? date.slice(0, 4) : "";
}

export function runtime(minutes?: number | null) {
  if (!minutes || minutes <= 0) return "";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? `${hours}h ${rest}m` : `${rest}m`;
}

export function rating(value?: string | null) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number.toFixed(1) : "";
}

export function episodeLabel(seasonNumber: number, episodeNumber: number) {
  return `S${seasonNumber}E${episodeNumber}`;
}

/** Keep only well-formed, de-duplicated items. */
export function clean(items?: unknown): Paged<any>["results"] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: any[] = [];
  for (const item of items) {
    if (!item?.id || !item?.title) continue;
    const id = String(item.id);
    // A film and a series can share a number, so the type is part of what makes a title unique.
    const key = `${item.type ?? ""}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, id });
  }
  return out;
}

/** Client-side genre filter, for the browse page. */
export function sortByRating<T extends { rating?: string | null }>(items: T[]) {
  return [...items].sort((a, b) => Number(b.rating ?? 0) - Number(a.rating ?? 0));
}

/** Release formats, worst first. Read from whatever a source says about a copy. */
const FORMATS: { label: string; test: RegExp; rank: number }[] = [
  { label: "CAM", test: /\b(hd-?)?cam(rip)?\b/i, rank: 0 },
  { label: "TS", test: /\b(hd-?)?(ts|telesync|tc|telecine)\b/i, rank: 1 },
  { label: "SCR", test: /\b(dvd)?scr(eener)?\b/i, rank: 2 },
  { label: "HDTV", test: /\bhdtv\b/i, rank: 3 },
  { label: "WEBRip", test: /\bweb-?rip\b/i, rank: 4 },
  { label: "HDRip", test: /\b(hd|dvd)-?rip\b/i, rank: 4 },
  { label: "WEB-DL", test: /\bweb-?(dl)?\b/i, rank: 5 },
  { label: "BluRay", test: /\b(blu-?ray|bd-?rip|brrip|bd)\b/i, rank: 6 },
  { label: "HD", test: /^\s*hd\s*$/i, rank: 5 },
  { label: "4K", test: /^\s*4k\s*$/i, rank: 7 },
];

/** "WEB-DL", "CAM"…, or null when the text names no format. Never guessed. */
export function releaseFormat(...texts: (string | null | undefined)[]) {
  for (const text of texts) {
    if (!text || /^auto$/i.test(text)) continue;
    const found = FORMATS.find((entry) => entry.test.test(text));
    if (found) return found;
  }
  return null;
}

/** A copy recorded in a cinema: shown with a warning colour. */
export const isCinemaCopy = (label?: string | null) => label === "CAM" || label === "TS" || label === "SCR";

/** "4K", "1080p" and so on, from the picture's height. */
export function resolutionLabel(height?: number | null) {
  if (!height) return "";
  if (height >= 2000) return "4K";
  if (height >= 1400) return "1440p";
  if (height >= 1000) return "1080p";
  if (height >= 700) return "720p";
  if (height >= 470) return "480p";
  return `${height}p`;
}

/** "Full HD", "HD"… for the same height. */
export function resolutionName(height?: number | null) {
  if (!height) return "";
  if (height >= 2000) return "4K Ultra HD";
  if (height >= 1000) return "Full HD";
  if (height >= 700) return "HD";
  return "SD";
}

const BEST_KEY = "catflix:best";

/** The best picture a title has played in, remembered for its details page. */
export function rememberBest(titleKey: string, height: number) {
  try {
    const all = JSON.parse(localStorage.getItem(BEST_KEY) ?? "{}") as Record<string, number>;
    if ((all[titleKey] ?? 0) >= height) return;
    all[titleKey] = height;
    const keys = Object.keys(all);
    if (keys.length > 400) delete all[keys[0]];
    localStorage.setItem(BEST_KEY, JSON.stringify(all));
  } catch {
    /* not remembered */
  }
}

export function bestHeight(titleKey: string) {
  try {
    return (JSON.parse(localStorage.getItem(BEST_KEY) ?? "{}") as Record<string, number>)[titleKey] ?? 0;
  } catch {
    return 0;
  }
}
