import { useNavigate } from "@solidjs/router";
import { createEffect, createSignal, on, onCleanup, onMount, Show, untrack } from "solid-js";
import { account } from "../lib/account";
import { track as trackEvent } from "../lib/analytics";
import { params, type MediaType } from "../lib/api";
import { config } from "../lib/config";
import { isBackKey } from "../lib/device";
import { mayWatch } from "../lib/guest";
import { language, t } from "../lib/i18n";
import { watchedSome } from "../lib/later";
import { getProgress, isFinished, saveProgress } from "../lib/store";
import { flushSync } from "../lib/sync";
import { SignUpWall } from "./account";
import { Back, Next, State } from "./ui";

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

type EmbedMessage = {
  event?: string;
  currentTime?: number;
  duration?: number;
  season?: number;
  episode?: number;
};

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
  const [frameSrc, setFrameSrc] = createSignal("");
  const [walled, setWalled] = createSignal(false);
  const [loaded, setLoaded] = createSignal(false);
  let lastSavedAt = 0;
  let lastPosition = 0;
  let lastDuration = 0;
  let startedAt = 0;

  const entryKey = () => {
    const key = progressKeyOf(props);
    return `${key.type}:${key.id}`;
  };

  const titleKey = () => `${props.type}:${props.id}`;

  const buildUrl = () => {
    if (!config.embedBase) return "";
    const key = progressKeyOf(props);
    const saved = untrack(() => getProgress(key.type, key.id));
    const start = saved && saved.positionSeconds > 20 ? Math.floor(saved.positionSeconds) : 0;
    const path =
      props.type === "movie"
        ? `/embed/${encodeURIComponent(props.id)}`
        : `/embed/${encodeURIComponent(props.id)}/${props.seasonNumber}/${props.episodeNumber}`;
    const label = props.subtitle ? `${props.title} · ${props.subtitle}` : props.title;
    const query = params({
      autoplay: 1,
      muted: 0,
      t: start > 0 ? start : undefined,
      progress: 0,
      defaultSub: untrack(language),
      color: "ff2947",
      title: label,
      poster: props.backdrop ?? props.poster ?? undefined,
    });
    return `${config.embedBase}${path}?${query}`;
  };

  const persistProgress = (position: number, duration: number, force = false) => {
    if (!(duration > 60) || !Number.isFinite(position) || position < 0) return;
    lastPosition = position;
    lastDuration = duration;
    const now = Date.now();
    if (!force && now - lastSavedAt < 4000) return;
    lastSavedAt = now;
    const key = progressKeyOf(props);
    saveProgress(key.type, key.id, position, duration, {
      title: props.title,
      poster: props.poster,
    });
    watchedSome(
      props.type,
      props.id,
      position,
      isFinished(key.type, { positionSeconds: position, durationSeconds: duration }),
    );
    if (force) void flushSync();
  };

  const endPlayback = (reason: string) => {
    if (!startedAt) return;
    const watchedSeconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    const key = progressKeyOf(props);
    if (lastDuration > 60 && lastPosition > 0) {
      persistProgress(lastPosition, lastDuration, true);
    }
    trackEvent("play_end", {
      title: titleKey(),
      season: props.seasonNumber,
      episode: props.episodeNumber,
      provider: "embed",
      reason,
      position: Math.round(lastPosition),
      duration: Math.round(lastDuration),
      watchedPercent: lastDuration ? Math.round((lastPosition / lastDuration) * 100) : null,
      watchedSeconds,
      finished: lastDuration
        ? isFinished(key.type, { positionSeconds: lastPosition, durationSeconds: lastDuration })
        : false,
    });
    startedAt = 0;
  };

  const leave = () => {
    endPlayback("back");
    navigate("/", { replace: true });
  };

  const goNext = () => {
    if (!props.nextHref) return;
    endPlayback("next");
    navigate(props.nextHref, { replace: true });
  };

  const checkAccess = async () => {
    endPlayback("next");
    lastSavedAt = 0;
    lastPosition = 0;
    lastDuration = 0;
    setLoaded(false);
    setFrameSrc("");
    const wanted = entryKey();
    const ok = await mayWatch(titleKey());
    if (entryKey() !== wanted) return;
    if (!ok) {
      setWalled(true);
      trackEvent("guest_wall", { title: titleKey() });
      return;
    }
    setWalled(false);
    setFrameSrc(buildUrl());
  };

  createEffect(on(entryKey, () => void checkAccess()));
  createEffect(
    on(account, (user) => {
      if (user && walled()) void checkAccess();
    }),
  );

  onMount(() => {
    const onMessage = (event: MessageEvent) => {
      if (!embedOrigin || event.origin !== embedOrigin) return;
      const data = event.data as EmbedMessage | null;
      if (!data || typeof data !== "object" || typeof data.event !== "string") return;

      const kind = data.event.split(":").pop();
      const time = typeof data.currentTime === "number" ? data.currentTime : Number.NaN;
      const total = typeof data.duration === "number" ? data.duration : Number.NaN;

      if (kind === "ready") {
        setLoaded(true);
        if (!startedAt) {
          startedAt = Date.now();
          trackEvent("play_start", {
            title: titleKey(),
            season: props.seasonNumber,
            episode: props.episodeNumber,
            provider: "embed",
          });
        }
        return;
      }

      if (kind === "progress" || kind === "play") {
        if (!startedAt) {
          startedAt = Date.now();
          trackEvent("play_start", {
            title: titleKey(),
            season: props.seasonNumber,
            episode: props.episodeNumber,
            provider: "embed",
          });
        }
        setLoaded(true);
        persistProgress(time, total);
        return;
      }

      if (kind === "pause") {
        persistProgress(time, total, true);
        return;
      }

      if (kind === "ended") {
        if (total > 60) persistProgress(total, total, true);
        endPlayback("ended");
        if (props.nextHref) navigate(props.nextHref, { replace: true });
        return;
      }

      if (
        kind === "episodechange" &&
        props.type === "tv" &&
        typeof data.season === "number" &&
        typeof data.episode === "number" &&
        (data.season !== props.seasonNumber || data.episode !== props.episodeNumber)
      ) {
        endPlayback("next");
        navigate(
          `/watch/episode/tv/${encodeURIComponent(props.id)}/${data.season}/${data.episode}`,
          { replace: true },
        );
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isBackKey(event)) {
        event.preventDefault();
        leave();
      }
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKeyDown);
      endPlayback("leave");
    });
  });

  const art = () => props.backdrop ?? props.poster ?? undefined;

  return (
    <div class="player embed-player" data-stage={loaded() ? "ready" : "loading"}>
      <Show when={walled()}>
        <SignUpWall onBack={leave} />
      </Show>

      <Show when={art() && !loaded()}>
        <div class="player-art" style={{ "background-image": `url("${art()}")` }} />
      </Show>

      <Show when={frameSrc()}>
        {(url) => (
          <iframe
            class="embed-frame"
            src={url()}
            title={props.title}
            allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
            allowfullscreen
            referrerpolicy="strict-origin-when-cross-origin"
            sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"
            onLoad={() => setLoaded(true)}
          />
        )}
      </Show>

      <Show when={!walled() && !loaded()}>
        <div class="embed-loading">
          <State spinner>{t("player.finding")}</State>
        </div>
      </Show>

      <div class="embed-chrome">
        <button class="icon-btn embed-back" aria-label={t("player.back")} onClick={leave}>
          <Back />
        </button>

        <Show when={props.next && props.nextHref}>
          <button class="btn btn-ghost embed-next" onClick={goNext}>
            <span>{props.next!.label}</span>
            <Next />
          </button>
        </Show>
      </div>
    </div>
  );
}
