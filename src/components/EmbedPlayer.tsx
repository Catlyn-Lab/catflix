import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js";
import { account } from "../lib/account";
import { track as trackEvent } from "../lib/analytics";
import { params, type MediaType, type Subtitle } from "../lib/api";
import { cueAt, loadCues, type Cue } from "../lib/captions";
import { config } from "../lib/config";
import { isBackKey, isTouch, usesDpad } from "../lib/device";
import { mayWatch } from "../lib/guest";
import { language, matchesLanguage, t } from "../lib/i18n";
import { watchedSome } from "../lib/later";
import { directionOf, moveFocus } from "../lib/spatial";
import {
  clearProgress,
  getProgress,
  isFinished,
  loadPrefs,
  savePrefs,
  saveProgress,
} from "../lib/store";
import {
  asSubtitle,
  generatedFor,
  generatedStatus,
  mediaSubtitles,
  type Generated,
} from "../lib/subtitles";
import { flushSync } from "../lib/sync";
import SubtitleMaker from "./SubtitleMaker";
import { SignUpWall } from "./account";
import {
  Back,
  Captions,
  Check,
  Close,
  Compress,
  Expand,
  Muted,
  Next,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sliders,
  SparkleIcon,
  Volume,
} from "./ui";

export type EmbedPlayerProps = {
  type: MediaType;
  id: string;
  title: string;
  poster?: string | null;
  backdrop?: string | null;
  subtitle?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  next?: { season: number; episode: number; label: string } | null;
  nextHref?: string;
};

type Panel = "subtitles" | "speed" | "source";
type Option = { label: string; hint?: string; active: boolean; action?: boolean; pick: () => void };

type BridgeEvent = {
  event?: string;
  currentTime?: number;
  duration?: number;
  buffered?: number;
  paused?: boolean;
  playing?: boolean;
  buffering?: boolean;
  waiting?: boolean;
  muted?: boolean;
  volume?: number;
  speed?: number;
  playbackRate?: number;
  provider?: string;
  providers?: (string | { id?: string; name?: string; label?: string })[];
  season?: number;
  episode?: number;
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const DEFAULT_PROVIDERS = [
  { id: "vega", label: "Vega" },
  { id: "nebula", label: "Nebula" },
  { id: "sirius", label: "Sirius" },
  { id: "solis", label: "Solis" },
];
const SKIP = 10;
const HIDE_AFTER = 3200;
const NEXT_AFTER = 8;

const clock = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const rest = Math.floor((total % 3600) / 60);
  const tail = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(rest).padStart(2, "0")}:${tail}` : `${rest}:${tail}`;
};

const clamp = (value: number, low = 0, high = 1) => Math.min(Math.max(value, low), high);

const captionName = (entry: Subtitle) =>
  (entry.label ?? entry.language ?? entry.lang ?? "Subtitles").replace(/^subtitles?\s*[•·:–-]\s*/i, "");

const progressKeyOf = (props: EmbedPlayerProps) =>
  props.type === "movie"
    ? { type: "movie", id: props.id }
    : { type: "episode", id: `${props.id}:${props.seasonNumber}:${props.episodeNumber}` };

const embedOrigin = (() => {
  try {
    return config.embedBase ? new URL(config.embedBase).origin : "";
  } catch {
    return "";
  }
})();

export default function EmbedPlayer(props: EmbedPlayerProps) {
  const navigate = useNavigate();
  let root!: HTMLDivElement;
  let frame: HTMLIFrameElement | undefined;
  let sheet: HTMLDivElement | undefined;
  let playButton: HTMLButtonElement | undefined;

  let idleTimer = 0;
  let toastTimer = 0;
  let rippleTimer = 0;
  let countdownTimer = 0;
  let readyFallbackTimer = 0;
  let tickTimer = 0;
  let stateTimer = 0;
  let captionTimer = 0;
  let subPollTimer = 0;
  let lastTap = 0;
  let pointerKind = "mouse";
  let lastSavedAt = 0;
  let startedAt = 0;
  let seekLockUntil = 0;
  let lastTickAt = 0;
  let fallbackNoticed = false;
  let subLoadSeq = 0;

  const initialPrefs = loadPrefs();
  const [frameSrc, setFrameSrc] = createSignal("");
  const [resumeStart, setResumeStart] = createSignal(0);
  const [walled, setWalled] = createSignal(false);
  const [stage, setStage] = createSignal<"loading" | "ready" | "ended">("loading");
  const [playing, setPlaying] = createSignal(false);
  const [waiting, setWaiting] = createSignal(false);
  const [muted, setMuted] = createSignal(Boolean(initialPrefs.muted));
  const [volume, setVolume] = createSignal(
    typeof initialPrefs.volume === "number" ? clamp(initialPrefs.volume) : 1,
  );
  const [speed, setSpeed] = createSignal(1);
  const [position, setPosition] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  const [buffered, setBuffered] = createSignal(0);
  const [active, setActive] = createSignal(true);
  const [scrub, setScrub] = createSignal<number | null>(null);
  const [hover, setHover] = createSignal<number | null>(null);
  const [panel, setPanel] = createSignal<Panel | null>(null);
  const [maker, setMaker] = createSignal(false);
  const [fullscreen, setFullscreen] = createSignal(false);
  const [toast, setToast] = createSignal("");
  const [ripple, setRipple] = createSignal<"back" | "forward" | null>(null);
  const [countdown, setCountdown] = createSignal<number | null>(null);
  const [provider, setProvider] = createSignal("auto");
  const [providers, setProviders] = createSignal(DEFAULT_PROVIDERS);

  /* ---- Catflix subtitles ---- */
  const [subtitles, setSubtitles] = createSignal<Subtitle[]>([]);
  const [track, setTrack] = createSignal(-1);
  const [cues, setCues] = createSignal<Cue[]>([]);
  const [caption, setCaption] = createSignal("");
  const [shift, setShift] = createSignal(0);

  const entryKey = () => {
    const key = progressKeyOf(props);
    return `${key.type}:${key.id}`;
  };
  const titleKey = () => `${props.type}:${props.id}`;

  const post = (command: Record<string, unknown>) => {
    if (!embedOrigin || !frame?.contentWindow) return;
    frame.contentWindow.postMessage(command, embedOrigin);
  };

  /** Always keep the iframe's own subtitles off so Catflix draws captions cleanly without doubles. */
  const silenceFrameSubtitles = () => post({ action: "setSubtitle", index: -1 });

  const remember = (at: number, total: number, force = false) => {
    if (!(total > 60) || !Number.isFinite(at) || at < 0) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 4000) return;
    lastSavedAt = now;
    const key = progressKeyOf(props);
    saveProgress(key.type, key.id, at, total, { title: props.title, poster: props.poster });
    watchedSome(
      props.type,
      props.id,
      at,
      isFinished(key.type, { positionSeconds: at, durationSeconds: total }),
    );
    if (force) void flushSync();
  };

  const forget = () => {
    const key = progressKeyOf(props);
    clearProgress(key.type, key.id);
  };

  /* ---- chrome visibility ---- */

  const mayHide = () => playing() && !panel() && scrub() === null && stage() === "ready";

  const hide = () => {
    if (!mayHide()) return;
    setActive(false);
    const focused = document.activeElement as HTMLElement | null;
    if (focused && focused !== document.body && root.contains(focused)) focused.blur();
  };

  const wake = () => {
    setActive(true);
    clearTimeout(idleTimer);
    idleTimer = window.setTimeout(hide, HIDE_AFTER);
  };

  const say = (text: string, forMs = 1100) => {
    setToast(text);
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => setToast(""), forMs);
  };

  const stopCountdown = () => {
    clearInterval(countdownTimer);
    setCountdown(null);
  };

  const startCountdown = () => {
    stopCountdown();
    if (!props.nextHref) return;
    setCountdown(NEXT_AFTER);
    countdownTimer = window.setInterval(() => {
      const left = (countdown() ?? 1) - 1;
      if (left <= 0) {
        stopCountdown();
        goNext();
      } else {
        setCountdown(left);
      }
    }, 1000);
  };

  /* ---- Catflix subtitle selection & rendering ---- */

  const sources = () => subtitles().filter((entry) => !entry.generated);

  const percentOf = (entry: Subtitle) => {
    const g = entry.generated;
    return g && g.total > 0 ? Math.min(99, Math.round((g.done / g.total) * 100)) : 0;
  };

  const bestCaption = (list: Subtitle[]) => {
    if (!list.length) return -1;
    const lang = language();
    const match = (code: "id" | "en") =>
      list.findIndex((entry) => matchesLanguage(entry, code) && entry.generated?.status !== "failed");
    const preferred = match(lang);
    if (preferred >= 0) return preferred;
    const english = match("en");
    if (english >= 0) {
      if (lang === "id" && !fallbackNoticed) {
        fallbackNoticed = true;
        say(t("player.noIndonesian"), 3400);
      }
      return english;
    }
    return 0;
  };

  const preferredCaption = (list: Subtitle[]) => (loadPrefs().subtitlesOff ? -1 : bestCaption(list));

  const watchGenerated = (id: number, url: string) => {
    clearTimeout(subPollTimer);
    const step = async () => {
      try {
        const status = await generatedStatus(id);
        setSubtitles((list) =>
          list.map((entry) => (entry.generated?.id === id ? asSubtitle(status) : entry)),
        );
        const activeTrack = subtitles()[track()];
        if (activeTrack?.url === url) {
          const parsed = await loadCues(url, true).catch(() => []);
          if (subtitles()[track()]?.url === url) setCues(parsed);
        }
        if (status.status === "working") {
          subPollTimer = window.setTimeout(() => void step(), 2200);
        }
      } catch {
        subPollTimer = window.setTimeout(() => void step(), 4000);
      }
    };
    subPollTimer = window.setTimeout(() => void step(), 1800);
  };

  const pickTrack = (index: number, manual = true) => {
    clearTimeout(subPollTimer);
    setTrack(index);
    setShift(0);
    setCues([]);
    setCaption("");
    if (manual) savePrefs({ subtitlesOff: index < 0 });
    silenceFrameSubtitles();
    if (index < 0) return;

    const chosen = subtitles()[index];
    if (!chosen) return;
    if (manual) {
      trackEvent("subtitle_on", {
        title: titleKey(),
        lang: chosen.lang ?? chosen.language ?? chosen.label,
        generated: Boolean(chosen.generated),
      });
    }
    const loadId = ++subLoadSeq;
    void loadCues(chosen.url, true)
      .then((parsed) => {
        if (loadId !== subLoadSeq || track() !== index) return;
        setCues(parsed);
        if (parsed.length) setCaption(cueAt(parsed, position() - shift()));
      })
      .catch(() => {
        if (loadId === subLoadSeq && manual) say(t("player.subtitlesFailed"), 2400);
      });
    if (chosen.generated?.status === "working") {
      watchGenerated(chosen.generated.id, chosen.url);
    }
  };

  const toggleCaptions = () => {
    if (!subtitles().length) return;
    if (track() >= 0) {
      pickTrack(-1);
      say(t("player.subtitlesOff"));
    } else {
      const index = Math.max(0, bestCaption(subtitles()));
      pickTrack(index);
      say(captionName(subtitles()[index]));
    }
  };

  const moveSubtitles = (by: number) => {
    const next = Math.round((shift() + by) * 10) / 10;
    setShift(next);
    say(
      next
        ? t("player.subtitleShift", { seconds: next > 0 ? `+${next}` : String(next) })
        : t("player.subtitleInSync"),
      1500,
    );
  };

  const addGenerated = (entry: Generated) => {
    const item = asSubtitle(entry);
    const list = subtitles();
    const existing = list.findIndex((row) => row.generated?.id === entry.id);
    const nextList =
      existing >= 0 ? list.map((row, idx) => (idx === existing ? item : row)) : [...list, item];
    setSubtitles(nextList);
    setMaker(false);
    const nextIndex = existing >= 0 ? existing : nextList.length - 1;
    pickTrack(nextIndex);
    say(captionName(item), 1600);
  };

  const loadSubtitles = async (wanted: string) => {
    const list = await mediaSubtitles(props.type, props.id, props.seasonNumber, props.episodeNumber);
    if (entryKey() !== wanted) return;
    setSubtitles(list);
    const auto = preferredCaption(list);
    if (auto >= 0) pickTrack(auto, false);

    if (!list.length) return;
    const made = await generatedFor(list.map((entry) => entry.source ?? entry.url));
    if (!made.length || entryKey() !== wanted) return;
    const combined = [...list, ...made];
    setSubtitles(combined);
    if (!loadPrefs().subtitlesOff) {
      const wantedIdx = preferredCaption(combined);
      // Upgrade to a previously translated subtitle in the viewer's language if the original lacked one.
      if (wantedIdx >= list.length && (auto < 0 || !matchesLanguage(list[auto], language()))) {
        pickTrack(wantedIdx, false);
      }
    }
  };

  /* ---- analytics ---- */

  const markStarted = () => {
    if (startedAt) return;
    startedAt = Date.now();
    trackEvent("play_start", {
      title: titleKey(),
      season: props.seasonNumber,
      episode: props.episodeNumber,
      provider: provider(),
    });
  };

  const endPlayback = (reason: string) => {
    if (!startedAt) return;
    const at = position();
    const total = duration();
    if (total > 60 && at > 0) remember(at, total, true);
    const key = progressKeyOf(props);
    trackEvent("play_end", {
      title: titleKey(),
      season: props.seasonNumber,
      episode: props.episodeNumber,
      provider: provider(),
      reason,
      position: Math.round(at),
      duration: Math.round(total),
      watchedPercent: total ? Math.round((at / total) * 100) : null,
      watchedSeconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      finished: total ? isFinished(key.type, { positionSeconds: at, durationSeconds: total }) : false,
    });
    startedAt = 0;
  };

  /* ---- playback commands ---- */

  const toggle = () => {
    if (stage() === "ended") {
      restart();
      return;
    }
    const nextPlaying = !playing();
    setPlaying(nextPlaying);
    lastTickAt = performance.now();
    post({ action: nextPlaying ? "play" : "pause" });
    wake();
  };

  const restart = () => {
    stopCountdown();
    forget();
    setStage("ready");
    setPosition(0);
    setPlaying(true);
    seekLockUntil = Date.now() + 1200;
    lastTickAt = performance.now();
    post({ action: "restart" });
    post({ action: "play" });
    wake();
  };

  const seek = (fraction: number) => {
    const total = duration();
    if (!(total > 0)) return;
    const target = clamp(fraction) * total;
    seekLockUntil = Date.now() + 1200;
    setPosition(target);
    lastTickAt = performance.now();
    post({ action: "seek", time: Math.round(target) });
    if (stage() === "ended") {
      stopCountdown();
      setStage("ready");
    }
  };

  const nudge = (delta: number) => {
    const total = duration();
    const next = total > 0 ? clamp(position() + delta, 0, total) : Math.max(0, position() + delta);
    seekLockUntil = Date.now() + 1200;
    setPosition(next);
    lastTickAt = performance.now();
    post({ action: "seekBy", seconds: delta });
    setRipple(delta < 0 ? "back" : "forward");
    clearTimeout(rippleTimer);
    rippleTimer = window.setTimeout(() => setRipple(null), 500);
  };

  const applyVolume = (next: number, silent = false) => {
    const clamped = clamp(next);
    const isMuted = clamped === 0;
    setVolume(clamped);
    setMuted(isMuted);
    post({ action: "setVolume", volume: clamped });
    savePrefs({ volume: clamped, muted: isMuted });
    if (!silent) {
      say(isMuted ? t("player.muted") : t("player.volume", { percent: Math.round(clamped * 100) }));
    }
  };

  const toggleMute = () => {
    if (muted() || volume() === 0) {
      const restored = volume() > 0 ? volume() : 0.8;
      applyVolume(restored);
    } else {
      setMuted(true);
      post({ action: "setVolume", volume: 0 });
      savePrefs({ muted: true });
      say(t("player.muted"));
    }
  };

  const applySpeed = (rate: number) => {
    setSpeed(rate);
    post({ action: "setSpeed", speed: rate });
    say(rate === 1 ? t("player.normal") : `${rate}×`);
  };

  const pickProvider = (id: string, label: string) => {
    setProvider(id);
    setWaiting(true);
    post({ action: "setProvider", provider: id });
    say(`${t("player.source")}: ${label}`, 1600);
    closePanel();
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void root.requestFullscreen?.().catch(() => {});
  };

  const leave = () => {
    stopCountdown();
    endPlayback("back");
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    navigate("/", { replace: true });
  };

  const goNext = () => {
    if (!props.nextHref) return;
    stopCountdown();
    endPlayback("next");
    navigate(props.nextHref, { replace: true });
  };

  /* ---- settings sheet ---- */

  const focusPanel = () => {
    if (!usesDpad) return;
    requestAnimationFrame(() => {
      const target =
        sheet?.querySelector<HTMLElement>(".option[data-active]") ??
        sheet?.querySelector<HTMLElement>(".option, button");
      target?.focus({ preventScroll: true });
    });
  };

  const openPanel = (which?: Panel) => {
    setMaker(false);
    setPanel(which ?? (subtitles().length ? "subtitles" : "source"));
    setActive(true);
    clearTimeout(idleTimer);
    focusPanel();
  };

  const closePanel = () => {
    setMaker(false);
    setPanel(null);
    wake();
    if (usesDpad) playButton?.focus({ preventScroll: true });
  };

  const panels = createMemo<{ id: Panel; label: string }[]>(() => [
    ...(subtitles().length ? [{ id: "subtitles" as const, label: t("player.subtitles") }] : []),
    { id: "speed", label: t("player.speed") },
    { id: "source", label: t("player.source") },
  ]);

  const options = createMemo<Option[]>(() => {
    const current = panel();
    if (current === "subtitles") {
      return [
        { label: t("player.off"), active: track() < 0, pick: () => pickTrack(-1) },
        ...subtitles().map((entry, index) => ({
          label: captionName(entry),
          hint:
            entry.generated?.status === "working"
              ? t("maker.inProgress", { percent: percentOf(entry) })
              : undefined,
          active: track() === index,
          pick: () => pickTrack(index),
        })),
        ...(track() >= 0
          ? [
              {
                label: t("player.subtitlesEarlier"),
                hint: shift()
                  ? t("player.subtitleShift", { seconds: shift() > 0 ? `+${shift()}` : String(shift()) })
                  : undefined,
                active: false,
                pick: () => moveSubtitles(-0.5),
              },
              { label: t("player.subtitlesLater"), active: false, pick: () => moveSubtitles(0.5) },
            ]
          : []),
        ...(sources().length
          ? [{ label: t("maker.create"), active: false, action: true, pick: () => setMaker(true) }]
          : []),
      ];
    }
    if (current === "speed") {
      return SPEEDS.map((rate) => ({
        label: rate === 1 ? t("player.normal") : `${rate}×`,
        active: speed() === rate,
        pick: () => applySpeed(rate),
      }));
    }
    if (current === "source") {
      return providers().map((entry) => ({
        label: entry.label,
        active: provider().toLowerCase() === entry.id.toLowerCase(),
        pick: () => pickProvider(entry.id, entry.label),
      }));
    }
    return [];
  });

  /* ---- timeline helpers ---- */

  const fractionAt = (event: PointerEvent, element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 ? clamp((event.clientX - rect.left) / rect.width) : 0;
  };

  const played = () => {
    if (scrub() !== null) return scrub()!;
    const total = duration();
    return total > 0 ? clamp(position() / total) : 0;
  };

  const pointed = () => (scrub() !== null ? scrub() : hover());

  const onStageClick = (event: MouseEvent) => {
    if (panel()) {
      closePanel();
      return;
    }
    if (pointerKind === "touch") {
      const now = Date.now();
      if (now - lastTap < 280) {
        lastTap = 0;
        const rect = root.getBoundingClientRect();
        const x = (event.clientX - rect.left) / Math.max(rect.width, 1);
        if (x < 0.35) {
          nudge(-SKIP);
          return;
        }
        if (x > 0.65) {
          nudge(SKIP);
          return;
        }
      }
      lastTap = now;
      if (active() && mayHide()) hide();
      else wake();
      return;
    }
    toggle();
  };

  /* ---- load & bridge ---- */

  const buildUrl = (start: number) => {
    if (!config.embedBase) return "";
    const path =
      props.type === "movie"
        ? `/embed/movie/${encodeURIComponent(props.id)}`
        : `/embed/tv/${encodeURIComponent(props.id)}/${props.seasonNumber}/${props.episodeNumber}`;
    const query = params({
      autoplay: 1,
      muted: muted() ? 1 : 0,
      t: start > 0 ? start : undefined,
      controls: 0,
      progress: 0,
      skipIntro: 0,
      defaultSub: "off",
      color: "ff2947",
    });
    return `${config.embedBase}${path}?${query}`;
  };

  const load = async () => {
    stopCountdown();
    endPlayback("next");
    clearTimeout(readyFallbackTimer);
    clearTimeout(subPollTimer);
    lastSavedAt = 0;
    seekLockUntil = 0;
    fallbackNoticed = false;
    setPosition(0);
    setDuration(0);
    setBuffered(0);
    setPlaying(false);
    setWaiting(false);
    setSubtitles([]);
    setTrack(-1);
    setCues([]);
    setCaption("");
    setShift(0);
    setMaker(false);
    setPanel(null);
    setStage("loading");
    setFrameSrc("");

    const key = progressKeyOf(props);
    const saved = untrack(() => getProgress(key.type, key.id));
    const start = saved && saved.positionSeconds > 20 ? Math.floor(saved.positionSeconds) : 0;
    setResumeStart(start);

    const wanted = entryKey();
    const ok = await mayWatch(titleKey());
    if (entryKey() !== wanted) return;
    if (!ok) {
      setWalled(true);
      trackEvent("guest_wall", { title: titleKey() });
      return;
    }
    setWalled(false);
    setFrameSrc(buildUrl(start));
    void loadSubtitles(wanted);
    wake();
  };

  createEffect(on(entryKey, () => void load()));
  createEffect(
    on(account, (user) => {
      if (user && walled()) void load();
    }),
  );

  const ingestPayload = (data: BridgeEvent) => {
    const now = Date.now();
    if (typeof data.duration === "number" && Number.isFinite(data.duration) && data.duration > 0) {
      setDuration(data.duration);
    }
    if (
      typeof data.currentTime === "number" &&
      Number.isFinite(data.currentTime) &&
      data.currentTime >= 0 &&
      now >= seekLockUntil
    ) {
      setPosition(data.currentTime);
      lastTickAt = performance.now();
    }
    if (typeof data.buffered === "number" && Number.isFinite(data.buffered) && data.buffered >= 0) {
      setBuffered(data.buffered);
    }
    if (typeof data.paused === "boolean") setPlaying(!data.paused);
    else if (typeof data.playing === "boolean") setPlaying(data.playing);
    if (typeof data.buffering === "boolean") setWaiting(data.buffering);
    else if (typeof data.waiting === "boolean") setWaiting(data.waiting);
    if (typeof data.provider === "string" && data.provider.trim()) setProvider(data.provider.trim());
    if (Array.isArray(data.providers) && data.providers.length) {
      const normalized = data.providers
        .map((entry) => {
          if (typeof entry === "string") {
            return { id: entry.toLowerCase(), label: entry.charAt(0).toUpperCase() + entry.slice(1) };
          }
          const id = (entry.id ?? entry.name ?? "").toLowerCase();
          const label = entry.label ?? entry.name ?? id;
          return id ? { id, label } : null;
        })
        .filter((entry): entry is { id: string; label: string } => Boolean(entry));
      if (normalized.length) setProviders(normalized);
    }
    if (typeof data.speed === "number" && data.speed > 0) setSpeed(data.speed);
    else if (typeof data.playbackRate === "number" && data.playbackRate > 0) setSpeed(data.playbackRate);
  };

  const focusedControl = () => {
    const activeEl = document.activeElement as HTMLElement | null;
    return activeEl && activeEl !== document.body && root.contains(activeEl) ? activeEl : null;
  };

  onMount(() => {
    const onMessage = (event: MessageEvent) => {
      if (!embedOrigin || event.origin !== embedOrigin) return;
      const data = event.data as BridgeEvent | null;
      if (!data || typeof data !== "object" || typeof data.event !== "string") return;

      const kind = data.event.split(":").pop();
      ingestPayload(data);

      if (kind === "ready" || kind === "serverchange") {
        clearTimeout(readyFallbackTimer);
        if (kind === "ready") setStage("ready");
        setWaiting(false);
        markStarted();
        post({ action: "setVolume", volume: muted() ? 0 : volume() });
        silenceFrameSubtitles();
        window.setTimeout(silenceFrameSubtitles, 1500);
        window.setTimeout(silenceFrameSubtitles, 3500);
        post({ action: "getState" });
        wake();
        return;
      }

      if (kind === "play") {
        clearTimeout(readyFallbackTimer);
        setStage("ready");
        setPlaying(true);
        setWaiting(false);
        lastTickAt = performance.now();
        silenceFrameSubtitles();
        markStarted();
        wake();
        return;
      }

      if (kind === "pause") {
        setPlaying(false);
        setWaiting(false);
        remember(position(), duration(), true);
        wake();
        return;
      }

      if (kind === "timeupdate" || kind === "progress" || kind === "seeked") {
        clearTimeout(readyFallbackTimer);
        if (stage() === "loading") setStage("ready");
        setWaiting(false);
        markStarted();
        if (kind === "timeupdate" && data.paused === undefined && data.playing === undefined) {
          setPlaying(true);
        }
        remember(position(), duration());
        return;
      }

      if (kind === "state") {
        if (stage() === "loading" && (duration() > 0 || playing())) setStage("ready");
        return;
      }

      if (kind === "ended") {
        setPlaying(false);
        setWaiting(false);
        if (duration() > 60) remember(duration(), duration(), true);
        endPlayback("ended");
        setStage("ended");
        setActive(true);
        clearTimeout(idleTimer);
        startCountdown();
        return;
      }

      if (
        kind === "episodechange" &&
        props.type === "tv" &&
        typeof data.season === "number" &&
        typeof data.episode === "number" &&
        (data.season !== props.seasonNumber || data.episode !== props.episodeNumber)
      ) {
        stopCountdown();
        endPlayback("next");
        navigate(
          `/watch/episode/tv/${encodeURIComponent(props.id)}/${data.season}/${data.episode}`,
          { replace: true },
        );
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (walled()) return;
      const target = event.target as HTMLElement | null;
      const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";

      if (isBackKey(event)) {
        event.preventDefault();
        if (maker()) setMaker(false);
        else if (panel()) closePanel();
        else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        else leave();
        return;
      }

      const direction = directionOf(event.key);

      if (panel()) {
        if (direction && sheet && !typing) {
          event.preventDefault();
          moveFocus(direction, sheet);
        }
        return;
      }

      if (typing) return;

      const control = focusedControl();
      const onTimeline = control?.classList.contains("timeline");

      if (usesDpad && stage() !== "ready") {
        if (direction) {
          event.preventDefault();
          moveFocus(direction, root);
        }
        return;
      }

      if (usesDpad) {
        if (!control) {
          if (direction === "up" || direction === "down") {
            event.preventDefault();
            wake();
            playButton?.focus({ preventScroll: true });
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            toggle();
            return;
          }
        } else if (direction && !(onTimeline && (direction === "left" || direction === "right"))) {
          event.preventDefault();
          wake();
          moveFocus(direction, root);
          return;
        } else if (event.key === "Enter" || event.key === " ") {
          wake();
          if (!onTimeline) return;
        }
      }

      const actions: Record<string, () => void> = {
        " ": toggle,
        k: toggle,
        MediaPlayPause: toggle,
        ArrowRight: () => nudge(SKIP),
        ArrowLeft: () => nudge(-SKIP),
        l: () => nudge(SKIP),
        j: () => nudge(-SKIP),
        MediaFastForward: () => nudge(SKIP * 3),
        MediaRewind: () => nudge(-SKIP * 3),
        ArrowUp: () => applyVolume(volume() + 0.05),
        ArrowDown: () => applyVolume(volume() - 0.05),
        f: toggleFullscreen,
        m: toggleMute,
        c: toggleCaptions,
        n: goNext,
        MediaTrackNext: goNext,
      };
      const action = actions[event.key];
      if (action) {
        event.preventDefault();
        action();
        wake();
      }
    };

    const onFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));

    tickTimer = window.setInterval(() => {
      if (!playing() || stage() !== "ready" || scrub() !== null || waiting()) return;
      const total = duration();
      if (!(total > 0)) return;
      const now = performance.now();
      const dt = lastTickAt ? ((now - lastTickAt) / 1000) * speed() : 0.2;
      lastTickAt = now;
      if (dt > 0 && dt < 2) setPosition((prev) => clamp(prev + dt, 0, total));
    }, 200);

    captionTimer = window.setInterval(() => {
      const list = cues();
      setCaption(list.length ? cueAt(list, position() - shift()) : "");
    }, 120);

    stateTimer = window.setInterval(() => {
      if (frameSrc() && !walled()) post({ action: "getState" });
    }, 1500);

    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("fullscreenchange", onFullscreen);

    onCleanup(() => {
      clearTimeout(idleTimer);
      clearTimeout(toastTimer);
      clearTimeout(rippleTimer);
      clearTimeout(readyFallbackTimer);
      clearTimeout(subPollTimer);
      clearInterval(countdownTimer);
      clearInterval(tickTimer);
      clearInterval(captionTimer);
      clearInterval(stateTimer);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("fullscreenchange", onFullscreen);
      endPlayback("leave");
    });
  });

  const art = () => props.backdrop ?? props.poster ?? undefined;

  return (
    <div
      class="player embed-player"
      ref={root}
      data-active={active()}
      data-stage={stage()}
      data-paused={!playing() || undefined}
      onPointerMove={(event) => {
        if (event.pointerType === "mouse") wake();
      }}
    >
      <Show when={walled()}>
        <SignUpWall onBack={leave} />
      </Show>

      <Show when={frameSrc()}>
        {(url) => (
          <iframe
            ref={frame}
            class="embed-frame"
            src={url()}
            title={props.title}
            allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
            allowfullscreen
            referrerpolicy="strict-origin-when-cross-origin"
            sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"
            onLoad={() => {
              silenceFrameSubtitles();
              post({ action: "getState" });
              clearTimeout(readyFallbackTimer);
              readyFallbackTimer = window.setTimeout(() => {
                if (stage() === "loading") {
                  setStage("ready");
                  silenceFrameSubtitles();
                  post({ action: "play" });
                  post({ action: "getState" });
                  wake();
                }
              }, 3500);
            }}
          />
        )}
      </Show>

      <Show when={art()}>
        <div class="player-art" style={{ "background-image": `url("${art()}")` }} />
      </Show>

      <div
        class="stage"
        onPointerDown={(event) => (pointerKind = event.pointerType)}
        onClick={onStageClick}
        onDblClick={() => {
          if (pointerKind === "mouse") toggleFullscreen();
        }}
      />

      <Show when={caption() && stage() === "ready"}>
        <div class="captions">
          <span>{caption()}</span>
        </div>
      </Show>

      <Show when={ripple()}>
        {(side) => (
          <div class="ripple" data-side={side()}>
            {side() === "back" ? "−" : "+"}
            {SKIP}s
          </div>
        )}
      </Show>

      <Show when={toast()}>
        <div class="hud" role="status">
          {toast()}
        </div>
      </Show>

      <Show when={stage() === "ready" && waiting()}>
        <div class="buffering">
          <div class="spinner" />
        </div>
      </Show>

      <div class="player-bar" onPointerDown={wake}>
        <button class="icon-btn" aria-label={t("player.back")} onClick={leave}>
          <Back />
        </button>
        <div class="player-title">
          <h2>{props.title}</h2>
          <Show when={props.subtitle}>
            <p>{props.subtitle}</p>
          </Show>
        </div>
      </div>

      <Show when={isTouch && stage() === "ready"}>
        <div class="transport">
          <button class="icon-btn" aria-label={t("player.back10")} onClick={() => nudge(-SKIP)}>
            <SkipBack />
          </button>
          <button
            class="icon-btn transport-main"
            aria-label={t(playing() ? "player.pause" : "player.play")}
            onClick={toggle}
          >
            <Show when={playing()} fallback={<Play />}>
              <Pause />
            </Show>
          </button>
          <button class="icon-btn" aria-label={t("player.forward10")} onClick={() => nudge(SKIP)}>
            <SkipForward />
          </button>
        </div>
      </Show>

      <Show when={stage() === "loading" && !walled()}>
        <div class="overlay overlay-loading">
          <p class="eyebrow">
            {resumeStart() > 0 ? t("player.resuming", { time: clock(resumeStart()) }) : t("player.starting")}
          </p>
          <h3 class="overlay-title">{props.title}</h3>
          <Show when={props.subtitle}>
            <p>{props.subtitle}</p>
          </Show>
          <div class="loadbar" />
          <p class="overlay-status">{t("player.finding")}</p>
        </div>
      </Show>

      <Show when={stage() === "ended"}>
        <div class="overlay">
          <Show
            when={props.next}
            fallback={
              <>
                <p class="eyebrow">{t("player.finished")}</p>
                <h3 class="overlay-title">{props.title}</h3>
              </>
            }
          >
            <p class="eyebrow">
              {countdown() !== null ? t("player.upNextIn", { seconds: countdown()! }) : t("player.upNext")}
            </p>
            <h3 class="overlay-title">{props.next!.label}</h3>
            <p>{props.title}</p>
          </Show>
          <div class="row-actions">
            <Show when={props.next && props.nextHref}>
              <button class="btn btn-primary" onClick={goNext}>
                <Next /> {t("player.playNext")}
              </button>
            </Show>
            <button class="btn btn-ghost" onClick={restart}>
              {t("player.again")}
            </button>
            <Show when={countdown() !== null}>
              <button class="btn btn-ghost" onClick={stopCountdown}>
                {t("player.cancel")}
              </button>
            </Show>
          </div>
        </div>
      </Show>

      <div class="player-foot" onPointerDown={wake}>
        <div
          class="timeline"
          role="slider"
          tabindex="0"
          aria-label={t("player.seek")}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration())}
          aria-valuenow={Math.round(position())}
          aria-valuetext={t("player.seekValue", { position: clock(position()), duration: clock(duration()) })}
          data-scrubbing={scrub() !== null || undefined}
          onPointerDown={(event) => {
            if (!duration()) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            setScrub(fractionAt(event, event.currentTarget));
          }}
          onPointerMove={(event) => {
            const at = fractionAt(event, event.currentTarget);
            if (scrub() !== null) setScrub(at);
            else if (event.pointerType === "mouse") setHover(at);
          }}
          onPointerUp={() => {
            const at = scrub();
            if (at === null) return;
            seek(at);
            setScrub(null);
            wake();
          }}
          onPointerCancel={() => setScrub(null)}
          onPointerLeave={() => setHover(null)}
        >
          <div class="track">
            <div
              class="buffered"
              style={{ width: `${duration() ? clamp(buffered() / duration()) * 100 : 0}%` }}
            />
            <div class="fill" style={{ width: `${played() * 100}%` }} />
          </div>
          <div class="thumb" style={{ left: `${played() * 100}%` }} />
          <Show when={pointed() !== null && duration()}>
            <div class="tip" style={{ left: `${pointed()! * 100}%` }}>
              {clock(pointed()! * duration())}
            </div>
          </Show>
        </div>

        <div class="controls">
          <button
            class="icon-btn desk"
            ref={playButton}
            aria-label={t(playing() ? "player.pause" : "player.play")}
            onClick={toggle}
          >
            <Show when={playing()} fallback={<Play />}>
              <Pause />
            </Show>
          </button>
          <button class="icon-btn desk" aria-label={t("player.back10")} onClick={() => nudge(-SKIP)}>
            <SkipBack />
          </button>
          <button class="icon-btn desk" aria-label={t("player.forward10")} onClick={() => nudge(SKIP)}>
            <SkipForward />
          </button>
          <div class="volume desk">
            <button
              class="icon-btn"
              aria-label={t(muted() ? "player.unmute" : "player.mute")}
              onClick={toggleMute}
            >
              <Show when={muted() || volume() === 0} fallback={<Volume />}>
                <Muted />
              </Show>
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              aria-label={t("player.volumeLabel")}
              value={muted() ? 0 : volume()}
              style={{ "--value": `${(muted() ? 0 : volume()) * 100}%` }}
              onInput={(event) => applyVolume(Number(event.currentTarget.value), true)}
            />
          </div>
          <span class="time">
            {clock(scrub() !== null ? scrub()! * duration() : position())}
            <i> / {clock(duration())}</i>
          </span>
          <span class="grow" />

          <Show when={props.next && props.nextHref}>
            <button class="pill-btn" onClick={goNext}>
              <Next /> <span>{t("player.nextEpisode")}</span>
            </button>
          </Show>
          <Show when={subtitles().length}>
            <button
              class="icon-btn"
              aria-label={t("player.subtitles")}
              data-on={track() >= 0 || undefined}
              onClick={() => (panel() === "subtitles" ? closePanel() : openPanel("subtitles"))}
            >
              <Captions />
            </button>
          </Show>
          <button
            class="icon-btn"
            aria-label={t("player.settings")}
            data-control="settings"
            aria-expanded={panel() !== null}
            onClick={() => (panel() ? closePanel() : openPanel())}
          >
            <Sliders />
          </button>
          <button
            class="icon-btn"
            aria-label={t(fullscreen() ? "player.leaveFullscreen" : "player.fullscreen")}
            onClick={toggleFullscreen}
          >
            <Show when={fullscreen()} fallback={<Expand />}>
              <Compress />
            </Show>
          </button>
        </div>
      </div>

      <Show when={panel()}>
        <div class="sheet" ref={sheet} role="dialog" aria-label={t("player.settings")}>
          <div class="sheet-head">
            <div class="sheet-tabs" role="tablist">
              <For each={panels()}>
                {(entry) => (
                  <button
                    role="tab"
                    aria-selected={panel() === entry.id}
                    data-active={panel() === entry.id || undefined}
                    onClick={() => {
                      setMaker(false);
                      setPanel(entry.id);
                    }}
                  >
                    {entry.label}
                  </button>
                )}
              </For>
            </div>
            <button class="icon-btn" aria-label={t("player.closeSettings")} onClick={closePanel}>
              <Close />
            </button>
          </div>
          <Show
            when={maker() && panel() === "subtitles"}
            fallback={
              <div class="sheet-list">
                <For each={options()}>
                  {(entry) => (
                    <button
                      class={entry.action ? "option option-action" : "option"}
                      data-active={entry.active || undefined}
                      onClick={() => {
                        entry.pick();
                        wake();
                      }}
                    >
                      <Show when={entry.action}>
                        <SparkleIcon />
                      </Show>
                      <span>
                        {entry.label}
                        <Show when={entry.hint}>
                          <small>{entry.hint}</small>
                        </Show>
                      </span>
                      <Show when={entry.active}>
                        <Check />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            }
          >
            <SubtitleMaker
              title={{
                kind: props.type,
                id: props.id,
                season: props.seasonNumber,
                episode: props.episodeNumber,
              }}
              sources={sources()}
              all={subtitles()}
              sourceName={captionName}
              onCreated={addGenerated}
              onBack={() => {
                setMaker(false);
                focusPanel();
              }}
            />
          </Show>
        </div>
      </Show>
    </div>
  );
}
