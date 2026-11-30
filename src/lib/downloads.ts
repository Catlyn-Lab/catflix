/**
 * Offline downloads, kept inside Catflix only.
 *
 * A download is the stream of one film or episode at one quality: its playlist, every segment
 * (and the audio rendition, encryption keys and init segment when the stream has them) and the
 * chosen subtitles. Files go into the browser's origin-private file system (OPFS): private to
 * Catflix on the website, inside the app's own data on desktop and Android, never in the user's
 * Downloads folder, and playable only by Catflix's player, which reads them through its own
 * loader (`OfflineLoader`). Progress is kept, so a download can be paused, resumed after a restart,
 * and picked up with fresh links when the old ones expired.
 */

import Hls, { LoadStats } from "hls.js";
import { createSignal } from "solid-js";
import { streams, type Source, type Subtitle } from "./api";
import { animeStreams, dramaStreams } from "./sources";
import { signed } from "./movies";
import { streamUrl } from "./format";
import { loadCues } from "./captions";
import { track } from "./analytics";
import type { TitleKind } from "./store";

const INDEX_KEY = "catflix:downloads";
const PREF_KEY = "catflix:download-quality";
const PARALLEL = 4;
const OFFLINE = "offline://dl/";

export type DownloadTarget = {
  kind: TitleKind;
  titleId: string;
  season?: number;
  episode?: number;
  title: string;
  /** "S1E2" / "Episode 2" for an episode. */
  label?: string;
  poster?: string | null;
  backdrop?: string | null;
};

export type DownloadState = "queued" | "downloading" | "paused" | "done" | "failed";

export type DownloadRecord = DownloadTarget & {
  id: string;
  dir: string;
  height: number;
  bandwidth: number;
  state: DownloadState;
  error?: string;
  bytes: number;
  estimate: number;
  done: number;
  total: number;
  media: "hls" | "file";
  subtitles: { name: string; lang?: string; file: string }[];
  createdAt: number;
  updatedAt: number;
};

export type QualityOption = { height: number; bandwidth: number; estimate: number; label: string };

/* ----------------------------------------------------------------- index */

const [index, setIndex] = createSignal<Record<string, DownloadRecord>>(readIndex());

function readIndex(): Record<string, DownloadRecord> {
  try {
    return JSON.parse(localStorage.getItem(INDEX_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function save(record: DownloadRecord) {
  const next = { ...index(), [record.id]: { ...record, updatedAt: Date.now() } };
  setIndex(next);
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(next));
  } catch {
    /* index kept in memory */
  }
}

function drop(id: string) {
  const next = { ...index() };
  delete next[id];
  setIndex(next);
  localStorage.setItem(INDEX_KEY, JSON.stringify(next));
}

export const downloadId = (target: Pick<DownloadTarget, "kind" | "titleId" | "season" | "episode">) =>
  target.kind === "movie"
    ? `movie:${target.titleId}`
    : `${target.kind}:${target.titleId}:${target.season ?? 1}:${target.episode ?? 1}`;

/** Every download, newest first. Reactive. */
export const downloads = () => Object.values(index()).sort((a, b) => b.createdAt - a.createdAt);
export const downloadOf = (id: string) => index()[id] ?? null;
/** A finished download of this film or episode, if there is one. */
export const offlineCopy = (id: string) => (index()[id]?.state === "done" ? index()[id] : null);

export const supportsDownloads = () =>
  typeof navigator !== "undefined" && Boolean(navigator.storage?.getDirectory);

/** The quality to download without asking: "ask", or a height ("best" = the highest). */
export const defaultQuality = () => localStorage.getItem(PREF_KEY) ?? "ask";
export const setDefaultQuality = (value: string) => localStorage.setItem(PREF_KEY, value);

/* ------------------------------------------------------------------ files */

async function rootDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("downloads", { create: true });
}

async function folder(dir: string) {
  return (await rootDir()).getDirectoryHandle(dir, { create: true });
}

async function writeFile(dir: string, name: string, data: BlobPart) {
  const handle = await (await folder(dir)).getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(data);
  await writable.close();
}

async function readFile(dir: string, name: string): Promise<File> {
  const handle = await (await folder(dir)).getFileHandle(name);
  return handle.getFile();
}

async function exists(dir: string, name: string) {
  try {
    const file = await readFile(dir, name);
    return file.size > 0;
  } catch {
    return false;
  }
}

/** Space used by Catflix and still free on the device, in bytes. */
export async function storageEstimate() {
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  return { used: estimate?.usage ?? 0, free: Math.max(0, (estimate?.quota ?? 0) - (estimate?.usage ?? 0)) };
}

/* -------------------------------------------------------------- playlists */

const attributes = (line: string) => {
  const out: Record<string, string> = {};
  const list = line.slice(line.indexOf(":") + 1);
  for (const match of list.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    out[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return out;
};

type Variant = { uri: string; bandwidth: number; height: number; audio?: string };
type Master = { variants: Variant[]; audio: Record<string, { uri: string; isDefault: boolean }[]> };

function parseMaster(text: string, base: string): Master | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (!lines.some((line) => line.startsWith("#EXT-X-STREAM-INF"))) return null;
  const variants: Variant[] = [];
  const audio: Master["audio"] = {};
  lines.forEach((line, at) => {
    if (line.startsWith("#EXT-X-STREAM-INF")) {
      const attrs = attributes(line);
      const uri = lines.slice(at + 1).find((next) => next && !next.startsWith("#"));
      if (!uri) return;
      variants.push({
        uri: new URL(uri, base).href,
        bandwidth: Number(attrs.BANDWIDTH) || 0,
        height: Number((attrs.RESOLUTION ?? "").split("x")[1]) || 0,
        audio: attrs.AUDIO,
      });
    } else if (line.startsWith("#EXT-X-MEDIA") && /TYPE=AUDIO/.test(line)) {
      const attrs = attributes(line);
      if (!attrs.URI) return;
      (audio[attrs["GROUP-ID"]] ??= []).push({
        uri: new URL(attrs.URI, base).href,
        isDefault: attrs.DEFAULT === "YES",
      });
    }
  });
  return { variants, audio };
}

type Part = { uri: string; file: string; range?: string };
type MediaPlaylist = { text: string; parts: Part[]; duration: number };

/** A media playlist with every address replaced by a local file name; the parts to fetch. */
function parseMedia(text: string, base: string, prefix: string, dir: string): MediaPlaylist {
  const lines = text.split(/\r?\n/);
  const parts: Part[] = [];
  let duration = 0;
  let segment = 0;
  let keys = 0;
  let pendingRange: string | undefined;
  let nextOffset = 0;
  const local = (file: string) => `${OFFLINE}${dir}/${file}`;
  const out = lines.map((raw) => {
    const line = raw.trim();
    if (line.startsWith("#EXTINF")) {
      duration += parseFloat(line.slice(8)) || 0;
      return raw;
    }
    if (line.startsWith("#EXT-X-BYTERANGE")) {
      const [length, offset] = line.slice(17).split("@").map(Number);
      const start = Number.isFinite(offset) ? offset : nextOffset;
      pendingRange = `bytes=${start}-${start + length - 1}`;
      nextOffset = start + length;
      return null;
    }
    if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-MAP")) {
      const attrs = attributes(line);
      if (!attrs.URI || attrs.METHOD === "NONE") return raw;
      const isKey = line.startsWith("#EXT-X-KEY");
      const file = isKey ? `${prefix}key-${keys++}` : `${prefix}init-${keys++}`;
      parts.push({ uri: new URL(attrs.URI, base).href, file });
      // The init segment's own byte range is dropped: the stored file is exactly that range.
      return raw.replace(/URI="[^"]*"/, `URI="${local(file)}"`).replace(/,BYTERANGE="[^"]*"/, "");
    }
    if (line && !line.startsWith("#")) {
      const file = `${prefix}${segment++}`;
      parts.push({ uri: new URL(line, base).href, file, range: pendingRange });
      pendingRange = undefined;
      return local(file);
    }
    return raw;
  });
  return { text: out.filter((line) => line !== null).join("\n"), parts, duration };
}

async function fetchText(url: string, signal?: AbortSignal) {
  const response = await fetch(signed(url), { signal });
  if (!response.ok)
    throw Object.assign(new Error(`the stream answered ${response.status}`), { status: response.status });
  return response.text();
}

/* ---------------------------------------------------------------- sources */

async function resolve(target: DownloadTarget) {
  const found =
    target.kind === "anime"
      ? await animeStreams(target.titleId, target.episode ?? 1)
      : target.kind === "drama"
        ? await dramaStreams(target.titleId, target.episode ?? 1)
        : await streams(
            target.kind === "movie" ? "movie" : "tv",
            target.titleId,
            target.season,
            target.episode,
          );
  const sources = (found.sources ?? []).filter((entry) => entry.url);
  if (!sources.length) throw new Error("no source is available for this title right now");
  return { sources, subtitles: (found.subtitles ?? []).filter((entry) => entry.url) };
}

const isPlaylist = (source: Source) => source.type === "hls" || /\.m3u8(\?|$)/i.test(source.url);

/** The qualities a title can be downloaded in, each with an estimated size. */
export async function qualityOptions(target: DownloadTarget, runtimeMinutes?: number | null) {
  const { sources } = await resolve(target);
  for (const source of sources) {
    try {
      if (!isPlaylist(source)) {
        return { source, options: [{ height: 0, bandwidth: 0, estimate: 0, label: "" }] as QualityOption[] };
      }
      const url = streamUrl(source);
      const text = await fetchText(url);
      const master = parseMaster(text, url);
      const seconds =
        (runtimeMinutes ?? 0) * 60 ||
        (await durationOf(master ? master.variants[0].uri : url, text, !master));
      const audioBits = master && Object.keys(master.audio).length ? 128_000 : 0;
      const variants = master?.variants.length ? master.variants : [{ uri: url, bandwidth: 0, height: 0 }];
      const unique = new Map<number, Variant>();
      for (const variant of variants) {
        const known = unique.get(variant.height);
        if (!known || variant.bandwidth > known.bandwidth) unique.set(variant.height, variant);
      }
      const options = [...unique.values()]
        .sort((a, b) => b.height - a.height)
        .map((variant) => ({
          height: variant.height,
          bandwidth: variant.bandwidth,
          estimate:
            seconds && variant.bandwidth ? Math.round(((variant.bandwidth + audioBits) * seconds) / 8) : 0,
          label: variant.height ? `${variant.height}p` : "",
        }));
      return { source, options };
    } catch {
      /* the next source */
    }
  }
  throw new Error("Catflix could not read this title's stream");
}

async function durationOf(url: string, text: string, isMedia: boolean) {
  try {
    const media = isMedia ? text : await fetchText(url);
    return [...media.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  } catch {
    return 0;
  }
}

/* ---------------------------------------------------------------- engine */

const running = new Map<string, AbortController>();

/** Start (or restart) a download at a height (0 = the only one there is). */
export async function startDownload(target: DownloadTarget, height: number) {
  if (!supportsDownloads()) throw new Error("this device cannot keep downloads");
  await navigator.storage.persist?.().catch(() => false);
  const id = downloadId(target);
  const existing = index()[id];
  if (existing && existing.height !== height) await deleteDownload(id);
  const record: DownloadRecord = {
    ...(existing && existing.height === height ? existing : {}),
    ...target,
    id,
    dir: id.replace(/[^\w-]+/g, "_"),
    height,
    bandwidth: existing?.bandwidth ?? 0,
    state: "queued",
    error: undefined,
    bytes: existing?.height === height ? existing.bytes : 0,
    estimate: existing?.estimate ?? 0,
    done: existing?.height === height ? existing.done : 0,
    total: existing?.height === height ? existing.total : 0,
    media: existing?.media ?? "hls",
    subtitles: existing?.subtitles ?? [],
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  };
  save(record);
  track("download_start", {
    title: `${target.kind}:${target.titleId}`,
    season: target.season,
    episode: target.episode,
    height,
  });
  void run(id);
}

/** Download "Season 1" or a list of episodes, one after another, at one quality. */
export async function startMany(targets: DownloadTarget[], height: number) {
  for (const target of targets) {
    const id = downloadId(target);
    if (index()[id]?.state === "done") continue;
    save({
      ...target,
      id,
      dir: id.replace(/[^\w-]+/g, "_"),
      height,
      bandwidth: 0,
      state: "queued",
      bytes: 0,
      estimate: 0,
      done: 0,
      total: 0,
      media: "hls",
      subtitles: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }
  pump();
}

/** One download at a time runs; the others wait their turn. */
function pump() {
  if ([...running.keys()].length) return;
  const next = downloads()
    .filter((record) => record.state === "queued")
    .sort((a, b) => a.createdAt - b.createdAt)[0];
  if (next) void run(next.id);
}

export function pauseDownload(id: string) {
  running.get(id)?.abort();
  const record = index()[id];
  if (record && record.state !== "done") save({ ...record, state: "paused" });
}

export function resumeDownload(id: string) {
  const record = index()[id];
  if (!record || record.state === "done") return;
  save({ ...record, state: "queued", error: undefined });
  pump();
}

export async function deleteDownload(id: string) {
  running.get(id)?.abort();
  const record = index()[id];
  drop(id);
  if (record) await (await rootDir()).removeEntry(record.dir, { recursive: true }).catch(() => undefined);
}

export async function deleteAll() {
  for (const record of downloads()) await deleteDownload(record.id);
}

/** The level of a master playlist closest to (and not above, when possible) the height asked for. */
function chooseVariant(master: Master, height: number) {
  const sorted = [...master.variants].sort((a, b) => b.height - a.height);
  return sorted.find((variant) => variant.height <= height) ?? sorted[sorted.length - 1];
}

async function run(id: string) {
  if (running.has(id)) return;
  if (running.size) {
    // Another download is running: this one waits its turn.
    const record = index()[id];
    if (record && record.state !== "done") save({ ...record, state: "queued" });
    return;
  }
  const controller = new AbortController();
  running.set(id, controller);
  let record = index()[id];
  try {
    if (!record) return;
    record = { ...record, state: "downloading" };
    save(record);
    const { sources, subtitles } = await resolve(record);
    const source = sources[0];
    if (!isPlaylist(source)) {
      record = await downloadFile(record, streamUrl(source), controller.signal);
    } else {
      record = await downloadHls(record, streamUrl(source), controller.signal);
    }
    record = await downloadSubtitles(record, subtitles);
    record = { ...record, state: "done" };
    save(record);
    track("download_done", {
      title: `${record.kind}:${record.titleId}`,
      bytes: record.bytes,
      height: record.height,
    });
  } catch (error) {
    const current = index()[id];
    if (!current) return;
    if (controller.signal.aborted) {
      if (current.state !== "done") save({ ...current, state: "paused" });
    } else {
      const message = (error as Error).message || "the download stopped";
      save({ ...current, state: "failed", error: message });
      track("download_failed", {
        title: `${current.kind}:${current.titleId}`,
        message: message.slice(0, 200),
      });
    }
  } finally {
    running.delete(id);
    pump();
  }
}

async function downloadFile(record: DownloadRecord, url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`the stream answered ${response.status}`);
  const total = Number(response.headers.get("content-length")) || 0;
  const handle = await (await folder(record.dir)).getFileHandle("media", { create: true });
  const writable = await handle.createWritable();
  const reader = response.body.getReader();
  let bytes = 0;
  let lastSave = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      bytes += value.byteLength;
      if (Date.now() - lastSave > 1000) {
        lastSave = Date.now();
        save({ ...record, media: "file", bytes, estimate: total, done: bytes, total: total || bytes });
      }
    }
  } finally {
    await writable.close();
  }
  return { ...record, media: "file" as const, bytes, estimate: total || bytes, done: 1, total: 1 };
}

async function downloadHls(record: DownloadRecord, url: string, signal: AbortSignal) {
  const text = await fetchText(url, signal);
  const master = parseMaster(text, url);
  let videoUrl = url;
  let videoText = text;
  let audioUrl: string | null = null;
  let bandwidth = record.bandwidth;
  let height = record.height;
  if (master) {
    const variant = chooseVariant(master, record.height || 99_999);
    videoUrl = variant.uri;
    bandwidth = variant.bandwidth;
    height = variant.height;
    videoText = await fetchText(videoUrl, signal);
    const group = variant.audio ? master.audio[variant.audio] : undefined;
    audioUrl = group?.find((entry) => entry.isDefault)?.uri ?? group?.[0]?.uri ?? null;
  }
  const video = parseMedia(videoText, videoUrl, "v-", record.dir);
  const audio = audioUrl ? parseMedia(await fetchText(audioUrl, signal), audioUrl, "a-", record.dir) : null;

  // The local master playlist: one quality, with its audio rendition when separate.
  const localMaster = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    ...(audio
      ? [
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${OFFLINE}${record.dir}/audio.m3u8"`,
        ]
      : []),
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth || 1_000_000}${height ? `,RESOLUTION=${Math.round((height * 16) / 9)}x${height}` : ""}${audio ? ',AUDIO="aud"' : ""}`,
    `${OFFLINE}${record.dir}/video.m3u8`,
  ].join("\n");
  await writeFile(record.dir, "master.m3u8", localMaster);
  await writeFile(record.dir, "video.m3u8", video.text);
  if (audio) await writeFile(record.dir, "audio.m3u8", audio.text);

  // Video and audio in playback order (interleaved by position), so whatever is stored at any
  // moment is the start of the film, with its sound.
  const parts = interleave(video.parts, audio?.parts ?? []);
  const estimate = bandwidth ? Math.round(((bandwidth + (audio ? 128_000 : 0)) * video.duration) / 8) : 0;
  record = { ...record, media: "hls", height, bandwidth, estimate, total: parts.length };
  save(record);

  // Parts already stored (an earlier, interrupted run) are skipped.
  const missing: Part[] = [];
  let done = 0;
  for (const part of parts) {
    if (await exists(record.dir, part.file)) done++;
    else missing.push(part);
  }
  let bytes = record.bytes;
  let lastSave = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < missing.length) {
      if (signal.aborted) throw new DOMException("paused", "AbortError");
      const part = missing[cursor++];
      const data = await fetchPart(part, signal);
      await writeFile(record.dir, part.file, data);
      bytes += data.byteLength;
      done++;
      if (Date.now() - lastSave > 800) {
        lastSave = Date.now();
        save({ ...record, bytes, done });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return { ...record, bytes, done };
}

function interleave(first: Part[], second: Part[]) {
  if (!second.length) return first;
  const out: Part[] = [];
  let a = 0;
  let b = 0;
  while (a < first.length || b < second.length) {
    // Whichever list is further behind, in proportion to its length, goes next.
    if (b >= second.length || (a < first.length && a / first.length <= b / second.length))
      out.push(first[a++]);
    else out.push(second[b++]);
  }
  return out;
}

/** One segment, key or init segment, retried a few times. */
async function fetchPart(part: Part, signal: AbortSignal): Promise<ArrayBuffer> {
  let last: Error = new Error("a part of the stream did not arrive");
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(signed(part.uri), {
        signal,
        headers: part.range ? { Range: part.range } : undefined,
      });
      if (response.ok) return await response.arrayBuffer();
      last = new Error(`the stream answered ${response.status}`);
      // Expired links: the next run starts over with fresh ones and keeps what is stored.
      if (response.status === 403 || response.status === 404 || response.status === 410) throw last;
    } catch (error) {
      if (signal.aborted) throw error;
      last = error as Error;
      if (/answered 4(03|04|10)/.test(last.message))
        throw new Error("the stream's links expired; resume to continue");
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
  }
  throw last;
}

/** The subtitles in the viewer's language (and English), stored next to the video. */
async function downloadSubtitles(record: DownloadRecord, list: Subtitle[]) {
  const language = document.documentElement.lang || "en";
  const wanted = [language, "en"];
  const picked: Subtitle[] = [];
  for (const code of wanted) {
    const match = list.find(
      (entry) =>
        !picked.includes(entry) &&
        [entry.lang, entry.language, entry.label].some(
          (value) => value && value.toLowerCase().startsWith(code),
        ),
    );
    if (match) picked.push(match);
  }
  const stored: DownloadRecord["subtitles"] = [];
  for (const [at, entry] of picked.entries()) {
    try {
      const cues = await loadCues(entry.url);
      if (!cues.length) continue;
      const vtt =
        "WEBVTT\n\n" +
        cues.map((cue) => `${vttTime(cue.start)} --> ${vttTime(cue.end)}\n${cue.text}`).join("\n\n") +
        "\n";
      const file = `sub-${at}.vtt`;
      await writeFile(record.dir, file, vtt);
      stored.push({
        name: entry.label ?? entry.language ?? entry.lang ?? "Subtitles",
        lang: entry.lang,
        file,
      });
    } catch {
      /* this subtitle stays online only */
    }
  }
  return { ...record, subtitles: stored };
}

const vttTime = (seconds: number) => {
  const total = Math.max(0, seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = (total % 60).toFixed(3).padStart(6, "0");
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${rest}`;
};

/* --------------------------------------------------------------- playback */

/** What the player plays for a finished download. */
export async function offlineSource(
  record: DownloadRecord,
): Promise<{ source: Source; subtitles: Subtitle[] }> {
  const subtitles: Subtitle[] = [];
  for (const entry of record.subtitles) {
    const file = await readFile(record.dir, entry.file).catch(() => null);
    if (file) subtitles.push({ url: URL.createObjectURL(file), label: entry.name, lang: entry.lang });
  }
  track("download_play", { title: `${record.kind}:${record.titleId}` });
  if (record.media === "file") {
    const file = await readFile(record.dir, "media");
    return {
      source: { url: URL.createObjectURL(file), type: "mp4", server: "Offline", skipProxy: true },
      subtitles,
    };
  }
  return {
    source: { url: `${OFFLINE}${record.dir}/master.m3u8`, type: "hls", server: "Offline", skipProxy: true },
    subtitles,
  };
}

export const isOfflineUrl = (url: string) => url.startsWith(OFFLINE);

type Callbacks = {
  onSuccess: (
    response: { url: string; data: string | ArrayBuffer },
    stats: LoadStats,
    context: unknown,
    details: unknown,
  ) => void;
  onError: (
    error: { code: number; text: string },
    context: unknown,
    details: unknown,
    stats: LoadStats,
  ) => void;
};

declare class LoaderShape {
  constructor(config: unknown);
  load(context: { url: string; responseType: string }, config: unknown, callbacks: Callbacks): void;
  abort(): void;
  destroy(): void;
  stats: LoadStats;
}
const BaseLoader = Hls.DefaultConfig.loader as unknown as typeof LoaderShape;

/** hls.js loader that reads `offline://` addresses from the stored files, and the rest as usual. */
export class OfflineLoader extends BaseLoader {
  private aborted = false;
  constructor(config: unknown) {
    super(config);
  }
  load(context: { url: string; responseType: string }, config: unknown, callbacks: Callbacks) {
    if (!isOfflineUrl(context.url)) {
      // A signed copy's parts carry its token (see `movies.ts`).
      context.url = signed(context.url);
      return super.load(context, config, callbacks);
    }
    const stats = new LoadStats();
    stats.loading.start = performance.now();
    const [dir, ...rest] = context.url.slice(OFFLINE.length).split("/");
    void readFile(dir, rest.join("/"))
      .then(async (file) => {
        if (this.aborted) return;
        const data = context.responseType === "arraybuffer" ? await file.arrayBuffer() : await file.text();
        const size = typeof data === "string" ? data.length : data.byteLength;
        stats.loading.first = stats.loading.end = performance.now();
        stats.loaded = stats.total = size;
        callbacks.onSuccess({ url: context.url, data }, stats, context, null);
      })
      .catch(() => {
        if (!this.aborted)
          callbacks.onError(
            { code: 404, text: "this part of the download is missing" },
            context,
            null,
            stats,
          );
      });
  }
  abort() {
    this.aborted = true;
    super.abort();
  }
}

/** After a restart: downloads that were running pick up where they stopped. */
export function resumeInterrupted() {
  for (const record of downloads()) {
    if (record.state === "downloading") save({ ...record, state: "queued" });
  }
  if (navigator.onLine) pump();
  window.addEventListener("online", () => pump());
}
