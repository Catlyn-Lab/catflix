import Hls from "hls.js";
import { useNavigate } from "@solidjs/router";
import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { details, streams, type Item, type Source } from "../lib/api";
import { config } from "../lib/config";
import { isTouch } from "../lib/device";
import { rating, streamUrl, year } from "../lib/format";
import { t } from "../lib/i18n";
import { loadPrefs, savePrefs } from "../lib/store";
import { href, Muted, Play, Star, Translated, Volume } from "./ui";
import { ShareDialog, ShareIcon } from "./Share";

/** How long a slide stays without a preview, and how long a preview plays. */
const SLIDE_MS = 9000;
const PREVIEW_MS = 45_000;
/** The preview starts once the slide has been looked at for a moment. */
const PREVIEW_DELAY = 1500;
/** How long a slide waits for its preview to load before it counts down on its image. */
const LOAD_MAX = 20_000;

const wide = (url: string) => url.replace("/w500/", "/w1280/").replace("/w780/", "/w1280/");

/**
 * Previews play on desktops and televisions, not phones (data), not for viewers who asked for
 * less motion or to save data, and not when switched off in the Account menu.
 */
export function previewsAllowed() {
  if (loadPrefs().previews === false) return false;
  if (isTouch) return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return !connection?.saveData;
}

/**
 * The featured titles at the top of Home: up to five, each with its logo, rating, year, overview
 * and actions, a row of thumbnails to switch between them, and a short muted preview of the
 * title itself playing behind (no embeds: the preview is the title's own stream, from part-way
 * in, at the lowest quality).
 */
export default function Hero(props: { items: Item[] }) {
  const navigate = useNavigate();
  let root!: HTMLElement;
  let video: HTMLVideoElement | undefined;
  let hls: Hls | null = null;
  let previewTimer = 0;
  let ticker = 0;
  /** Where the preview started in the title, so its progress is measured from there. */
  let previewFrom = 0;
  let lastTick = 0;

  const [active, setActive] = createSignal(0);
  const [held, setHeld] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [sound, setSound] = createSignal(Boolean(loadPrefs().previewSound));
  const [sharing, setSharing] = createSignal(false);
  /**
   * The slide's clock: "waiting" while its preview loads (no countdown yet), "image" counting
   * down the slide time, "preview" following the preview's own playback. `progress` (0–1) drives
   * the bar in the active thumbnail; at 1 the carousel moves on.
   */
  const [phase, setPhase] = createSignal<"waiting" | "image" | "preview">("image");
  const [progress, setProgress] = createSignal(0);
  let elapsed = 0;
  let waited = 0;
  const item = () => props.items[active()] ?? props.items[0];
  /** The same title (the list may be rebuilt with new objects for the same titles). */
  const same = (a: Item | undefined, b: Item | undefined) =>
    Boolean(a && b && a.type === b.type && a.id === b.id);

  // Logo and rating come from the title's details, fetched for the slide on show.
  const [info] = createResource(
    () => item() && { type: item().type, id: item().id },
    (query) =>
      query.type === "movie" || query.type === "tv" ? details(query.type, query.id).catch(() => null) : null,
  );

  const stopPreview = () => {
    clearTimeout(previewTimer);
    hls?.destroy();
    hls = null;
    if (video) {
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    setPlaying(false);
  };

  /** No preview for this slide after all: count down on its image instead. */
  const showImage = () => {
    stopPreview();
    if (phase() !== "image") {
      elapsed = 0;
      setPhase("image");
    }
  };

  const next = () => setActive((index) => (index + 1) % Math.max(1, props.items.length));

  /* Streams found for the slides, kept for the visit; the next slide's is looked up ahead. */
  const found = new Map<string, Promise<Source | null>>();
  const sourceOf = (slide: Item) => {
    const key = `${slide.type}:${slide.id}`;
    if (!found.has(key)) {
      // Opening a film or series copy is a full playback session (a pre-roll and a check), far
      // too heavy for a preview: those slides keep their picture.
      const lookup =
        config.movieSite && (slide.type === "movie" || slide.type === "tv")
          ? Promise.resolve(null)
          : slide.type === "movie"
            ? streams("movie", slide.id)
            : slide.type === "tv"
              ? streams("tv", slide.id, 1, 1)
              : Promise.resolve(null);
      found.set(
        key,
        lookup.then((payload) => payload?.sources?.find((entry) => entry.url) ?? null).catch(() => null),
      );
    }
    return found.get(key)!;
  };

  /**
   * Play part of the slide's stream at the lowest quality. It always starts muted (browsers only
   * let a video start by itself without sound); the viewer's sound choice is applied once it plays.
   */
  const startPreview = async (slide: Item) => {
    if (!video) return;
    const source = await sourceOf(slide);
    if (!same(item(), slide) || !video) return;
    if (!source) return showImage();
    const player = video;
    player.muted = true;
    const begin = () => {
      const total = player.duration;
      if (Number.isFinite(total) && total > 600) player.currentTime = total * 0.15;
      previewFrom = player.currentTime;
      void player
        .play()
        .then(() => {
          if (!same(item(), slide)) return stopPreview();
          previewFrom = player.currentTime;
          setPlaying(true);
          setPhase("preview");
          setProgress(0);
          if (sound()) {
            player.muted = false;
            // Not allowed to play with sound before the viewer has clicked: stay muted.
            if (player.paused) {
              player.muted = true;
              void player.play().catch(() => undefined);
            }
          }
        })
        .catch(() => showImage());
    };
    const url = streamUrl(source);
    if ((source.type === "hls" || /\.m3u8(\?|$)/i.test(source.url)) && Hls.isSupported()) {
      const stream = new Hls({
        startLevel: 0,
        capLevelToPlayerSize: true,
        maxBufferLength: 20,
        renderTextTracksNatively: false,
      });
      hls = stream;
      // Listen before loading: the metadata can arrive soon after the playlist.
      player.addEventListener("loadedmetadata", begin, { once: true });
      stream.on(Hls.Events.MANIFEST_PARSED, () => (stream.autoLevelCapping = 0));
      stream.on(Hls.Events.ERROR, (_event, data) => data.fatal && hls === stream && showImage());
      stream.loadSource(url);
      stream.attachMedia(player);
    } else {
      player.addEventListener("loadedmetadata", begin, { once: true });
      player.onerror = () => showImage();
      player.src = url;
    }
  };

  createEffect(
    on(active, () => {
      stopPreview();
      elapsed = 0;
      waited = 0;
      setProgress(0);
      const slide = item();
      if (slide && previewsAllowed() && props.items.length) {
        setPhase("waiting");
        previewTimer = window.setTimeout(() => void startPreview(slide), PREVIEW_DELAY);
        // The next slide's stream is looked up meanwhile, so its preview starts quickly.
        const following = props.items[(active() + 1) % props.items.length];
        if (following && !same(following, slide)) void sourceOf(following);
      } else {
        setPhase("image");
      }
    }),
  );

  /** One clock for the slides: paused while held or hidden, so it resumes where it was. */
  const tick = () => {
    const now = performance.now();
    const step = lastTick ? now - lastTick : 0;
    lastTick = now;
    if (props.items.length < 2 && phase() !== "preview") return;
    if (held() || document.hidden) return;
    if (phase() === "waiting") {
      waited += step;
      if (waited > PREVIEW_DELAY + LOAD_MAX) showImage();
      return;
    }
    if (phase() === "image") {
      elapsed += step;
      setProgress(Math.min(1, elapsed / SLIDE_MS));
      if (elapsed >= SLIDE_MS) next();
      return;
    }
    if (video) {
      const share = (video.currentTime - previewFrom) / (PREVIEW_MS / 1000);
      setProgress(Math.max(0, Math.min(1, share)));
      if (share >= 1 || video.ended) {
        stopPreview();
        if (props.items.length > 1) next();
        else showImage();
      }
    }
  };
  ticker = window.setInterval(tick, 100);

  const onVisibility = () => {
    if (document.hidden && phase() !== "image") showImage();
  };
  document.addEventListener("visibilitychange", onVisibility);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", onVisibility);
    clearInterval(ticker);
    stopPreview();
  });

  const toggleSound = () => {
    const on = !sound();
    setSound(on);
    savePrefs({ previewSound: on });
    if (video) video.muted = !on;
  };

  const watch = () => {
    const slide = item();
    navigate(slide.type === "movie" ? `/watch/movie/${slide.id}` : href(slide));
  };

  const score = () => rating(info()?.rating ?? item()?.rating);
  const kindLabel = () => t(item()?.type === "movie" ? "common.film" : "common.series");

  return (
    <section
      class="hero hero-carousel"
      ref={root}
      aria-roledescription="carousel"
      aria-label={t("home.featured")}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocusIn={() => setHeld(true)}
      onFocusOut={(event) => !root.contains(event.relatedTarget as Node) && setHeld(false)}
    >
      <For each={props.items}>
        {(slide, index) => (
          <div
            class="hero-art"
            data-active={index() === active() || undefined}
            style={{ "background-image": `url("${wide(slide.backdrop ?? slide.image ?? "")}")` }}
          />
        )}
      </For>
      <video
        class="hero-video"
        ref={video}
        muted
        playsinline
        data-playing={playing() || undefined}
        aria-hidden="true"
        tabindex="-1"
        onContextMenu={(event) => event.preventDefault()}
      />

      <Show when={item()}>
        {(slide) => (
          <div class="hero-body" aria-live="polite">
            <div class="hero-eyebrow">
              <span class="hero-chip">
                {t(slide().type === "movie" ? "home.featuredFilm" : "home.featuredSeries")}
              </span>
              <Show when={score()}>
                <span class="score">
                  <Star /> {score()}
                </span>
              </Show>
            </div>
            <Show when={info()?.logo} fallback={<h1>{slide().title}</h1>}>
              <h1 class="hero-logo">
                <img src={info()!.logo!} alt={slide().title} />
              </h1>
            </Show>
            <div class="facts">
              <Show when={year(info()?.year ?? info()?.release_date ?? slide().year)}>
                <span>{year(info()?.year ?? info()?.release_date ?? slide().year)}</span>
                <span class="dot" aria-hidden="true">
                  •
                </span>
              </Show>
              <span>{kindLabel()}</span>
            </div>
            <Show when={info()?.overview ?? slide().overview}>
              <p class="hero-overview">
                <Translated text={info()?.overview ?? slide().overview} />
              </p>
            </Show>
            <div class="row-actions hero-actions">
              <button class="btn btn-primary btn-light" onClick={watch}>
                <Play /> {t(slide().type === "movie" ? "home.watchNow" : "home.episodes")}
              </button>
              <button class="btn btn-ghost" onClick={() => navigate(href(slide()))}>
                <InfoIcon /> {t("home.details")}
              </button>
              <button
                class="icon-btn hero-round"
                aria-label={t("share.open")}
                onClick={() => setSharing(true)}
              >
                <ShareIcon />
              </button>
              <Show when={playing()}>
                <button
                  class="icon-btn hero-round"
                  aria-label={sound() ? t("home.mutePreview") : t("home.unmutePreview")}
                  aria-pressed={sound()}
                  onClick={toggleSound}
                >
                  <Show when={sound()} fallback={<Muted />}>
                    <Volume />
                  </Show>
                </button>
              </Show>
            </div>
          </div>
        )}
      </Show>

      <Show when={props.items.length > 1}>
        <div class="hero-thumbs" role="tablist" aria-label={t("home.featured")}>
          <For each={props.items}>
            {(slide, index) => (
              <button
                class="hero-thumb"
                role="tab"
                aria-selected={index() === active()}
                data-active={index() === active() || undefined}
                onClick={() => setActive(index())}
                onFocus={() => setActive(index())}
              >
                <img src={slide.backdrop ?? slide.image ?? ""} alt="" loading="lazy" />
                <span>{slide.title}</span>
                <Show when={index() === active()}>
                  <b
                    class="hero-thumb-bar"
                    data-waiting={phase() === "waiting" || undefined}
                    aria-hidden="true"
                  >
                    <i style={{ transform: `scaleX(${progress()})` }} />
                  </b>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>

      <Show when={sharing() && item()}>
        <ShareDialog
          item={{
            kind: item().type,
            id: item().id,
            title: item().title,
            overview: info()?.overview ?? item().overview,
            poster: info()?.poster ?? item().poster ?? item().image,
          }}
          onClose={() => setSharing(false)}
        />
      </Show>
    </section>
  );
}

const InfoIcon = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 7.5v.5" />
  </svg>
);
