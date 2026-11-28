import Hls from "hls.js";
import { useNavigate } from "@solidjs/router";
import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { details, streams, type Item } from "../lib/api";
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
const PREVIEW_DELAY = 2500;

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
  let slideTimer = 0;
  let previewTimer = 0;
  let stopTimer = 0;

  const [active, setActive] = createSignal(0);
  const [held, setHeld] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [sound, setSound] = createSignal(Boolean(loadPrefs().previewSound));
  const [sharing, setSharing] = createSignal(false);
  const item = () => props.items[active()] ?? props.items[0];

  // Logo and rating come from the title's details, fetched for the slide on show.
  const [info] = createResource(
    () => item() && { type: item().type, id: item().id },
    (query) =>
      query.type === "movie" || query.type === "tv" ? details(query.type, query.id).catch(() => null) : null,
  );

  const stopPreview = () => {
    clearTimeout(previewTimer);
    clearTimeout(stopTimer);
    hls?.destroy();
    hls = null;
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    setPlaying(false);
  };

  const next = () => setActive((index) => (index + 1) % Math.max(1, props.items.length));

  const schedule = (ms = SLIDE_MS) => {
    clearTimeout(slideTimer);
    if (props.items.length > 1) slideTimer = window.setTimeout(() => !held() && next(), ms);
  };

  /** Find the slide's stream and play part of it, muted, at the lowest quality. */
  const startPreview = async (slide: Item) => {
    if (!video || !previewsAllowed()) return;
    const found =
      slide.type === "movie"
        ? await streams("movie", slide.id).catch(() => null)
        : slide.type === "tv"
          ? await streams("tv", slide.id, 1, 1).catch(() => null)
          : null;
    const source = found?.sources?.find((entry) => entry.url);
    if (!source || item() !== slide || !video) return;
    const url = streamUrl(source);
    const player = video;
    player.muted = !sound();
    const begin = () => {
      const total = player.duration;
      if (Number.isFinite(total) && total > 600) player.currentTime = total * 0.15;
      void player
        .play()
        .then(() => {
          if (item() !== slide) return stopPreview();
          setPlaying(true);
          // The preview replaces the slide timer: move on when it ends.
          clearTimeout(slideTimer);
          stopTimer = window.setTimeout(() => {
            stopPreview();
            if (!held()) next();
          }, PREVIEW_MS);
        })
        .catch(() => stopPreview());
    };
    if ((source.type === "hls" || /\.m3u8(\?|$)/i.test(source.url)) && Hls.isSupported()) {
      const stream = new Hls({
        startLevel: 0,
        capLevelToPlayerSize: true,
        maxBufferLength: 20,
        renderTextTracksNatively: false,
      });
      hls = stream;
      stream.on(Hls.Events.MANIFEST_PARSED, () => {
        stream.autoLevelCapping = 0;
        player.addEventListener("loadedmetadata", begin, { once: true });
      });
      stream.on(Hls.Events.ERROR, (_event, data) => data.fatal && stopPreview());
      stream.loadSource(url);
      stream.attachMedia(player);
    } else {
      player.src = url;
      player.addEventListener("loadedmetadata", begin, { once: true });
      player.onerror = () => stopPreview();
    }
  };

  createEffect(
    on(active, () => {
      stopPreview();
      schedule();
      const slide = item();
      if (slide) previewTimer = window.setTimeout(() => void startPreview(slide), PREVIEW_DELAY);
    }),
  );

  // Paused while the viewer is on the hero (pointer or focus) or the page is hidden.
  createEffect(
    on(held, (now) => {
      if (now) clearTimeout(slideTimer);
      else if (!playing()) schedule();
    }),
  );
  const onVisibility = () => {
    if (document.hidden) {
      stopPreview();
      clearTimeout(slideTimer);
    } else schedule();
  };
  document.addEventListener("visibilitychange", onVisibility);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", onVisibility);
    clearTimeout(slideTimer);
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
