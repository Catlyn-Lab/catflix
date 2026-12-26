import { useNavigate, useParams } from "@solidjs/router";
import { createResource, Show } from "solid-js";
import { details, season, type Details, type Episode } from "../lib/api";
import { config } from "../lib/config";
import { repairTitle, savedTitleFor } from "../lib/continue";
import { downloadId, offlineCopy } from "../lib/downloads";
import {
  animeDetails,
  animeEpisodes,
  dramaDetails,
  dramaEpisodes,
  prefetchAnimeStreams,
} from "../lib/sources";
import { episodeLabel } from "../lib/format";
import EmbedPlayer from "../components/EmbedPlayer";
import Player from "../components/Player";
import { recordTitle } from "../lib/titles";
import { t } from "../lib/i18n";
import { Back, State } from "../components/ui";

function Unavailable(props: { title: string; reason: unknown }) {
  const navigate = useNavigate();
  return (
    <div class="wrap">
      <State error>
        <strong>{props.title}</strong>
        <span>{String((props.reason as Error)?.message ?? props.reason)}</span>
        <button class="btn btn-ghost" onClick={() => navigate("/", { replace: true })}>
          {t("common.back")}
        </button>
      </State>
    </div>
  );
}

/** The wait before the player appears. There is no top bar here, so it carries its own way out. */
function Opening(props: { children: string }) {
  const navigate = useNavigate();
  return (
    <div class="opening">
      <button
        class="icon-btn"
        aria-label={t("common.back")}
        onClick={() => navigate("/", { replace: true })}
      >
        <Back />
      </button>
      <State spinner>{props.children}</State>
    </div>
  );
}

/** `#/watch/movie/:id` */
export function WatchMovie() {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [found] = createResource(
    () => params.id,
    async (id) => {
      try {
        const item = await details("movie", id);
        recordTitle("movie", id, item);
        return item;
      } catch (error) {
        // No connection: a downloaded copy still plays, with what was saved about it.
        const copy = offlineCopy(downloadId({ kind: "movie", titleId: id }));
        if (copy) {
          return {
            success: true,
            id,
            title: copy.title,
            type: "movie",
            poster: copy.poster,
            backdrop: copy.backdrop,
          } as Details;
        }
        const saved = savedTitleFor("movie", id);
        const repaired = saved ? await repairTitle("movie", id, saved).catch(() => null) : null;
        if (repaired && repaired.id !== id) {
          navigate(`/watch/movie/${encodeURIComponent(repaired.id)}`, { replace: true });
          const item = await details("movie", repaired.id);
          recordTitle("movie", repaired.id, item);
          return item;
        }
        throw error;
      }
    },
  );

  return (
    <Show
      when={found()}
      fallback={
        <Show when={found.error} fallback={<Opening>{t("watch.openingFilm")}</Opening>}>
          <Unavailable title={t("watch.filmError")} reason={found.error} />
        </Show>
      }
    >
      {(item) => {
        const useEmbed = () =>
          Boolean(config.embedBase && !offlineCopy(downloadId({ kind: "movie", titleId: params.id })));
        return (
          <Show
            when={useEmbed()}
            fallback={
              <Player
                type="movie"
                id={params.id}
                title={item().title}
                poster={item().poster ?? item().backdrop}
                backdrop={item().backdrop}
                subtitle={item().year ?? undefined}
              />
            }
          >
            <EmbedPlayer
              type="movie"
              id={params.id}
              title={item().title}
              poster={item().poster ?? item().backdrop}
              backdrop={item().backdrop}
              subtitle={item().year ?? undefined}
            />
          </Show>
        );
      }}
    </Show>
  );
}

type Kind = "tv" | "anime" | "drama";

const loadShow = async (kind: Kind, id: string) => {
  if (kind === "anime") return animeDetails(id);
  if (kind === "drama") return dramaDetails(id);
  return details("tv", id);
};

const loadEpisodes = async (kind: Kind, id: string, seasonNumber: number) => {
  if (kind === "anime") return animeEpisodes(id);
  if (kind === "drama") return dramaEpisodes(id);
  return season(id, seasonNumber);
};

/** `#/watch/episode/:kind/:seriesId/:season/:episode` */
export function WatchEpisode() {
  const params = useParams<{ kind: string; seriesId: string; season: string; episode: string }>();
  const navigate = useNavigate();
  const kind = (): Kind => (params.kind === "anime" || params.kind === "drama" ? params.kind : "tv");
  const seasonNumber = () => Number(params.season);
  const episodeNumber = () => Number(params.episode);
  /** A single-season source (anime, dramas) reads better as "Episode 5" than "S1E5". */
  const code = (number: number) =>
    kind() === "tv" ? episodeLabel(seasonNumber(), number) : t("detail.episode", { number });

  const [found] = createResource(
    // The episode is part of the key: moving to the next one must refresh its name and what follows.
    () => ({ id: params.seriesId, season: seasonNumber(), episode: episodeNumber() }),
    async (query) => {
      const target = { kind: kind(), titleId: query.id, season: query.season };
      const copy = offlineCopy(downloadId({ ...target, episode: query.episode }));
      // Resolve the anime stream in parallel with metadata so playback starts faster.
      if (kind() === "anime" && !copy) prefetchAnimeStreams(query.id, query.episode);
      let activeId = query.id;
      const loaded = await Promise.all([
        loadShow(kind(), query.id),
        loadEpisodes(kind(), query.id, query.season),
      ]).catch(async (error) => {
        if (copy) return null;
        const saved = savedTitleFor(kind(), query.id);
        const repaired = saved ? await repairTitle(kind(), query.id, saved).catch(() => null) : null;
        if (repaired && repaired.id !== query.id) {
          activeId = repaired.id;
          navigate(
            `/watch/episode/${kind()}/${encodeURIComponent(repaired.id)}/${query.season}/${query.episode}`,
            { replace: true },
          );
          return Promise.all([
            loadShow(kind(), repaired.id),
            loadEpisodes(kind(), repaired.id, query.season),
          ]);
        }
        throw error;
      });
      if (!loaded) {
        // No connection: the downloaded episode plays; "next" is the next downloaded one.
        const nextCopy = offlineCopy(downloadId({ ...target, episode: query.episode + 1 }));
        return {
          show: {
            success: true,
            id: query.id,
            title: copy!.title,
            type: kind(),
            poster: copy!.poster,
            backdrop: copy!.backdrop,
          } as Details,
          episode: {
            id: query.episode,
            episode_number: query.episode,
            season_number: query.season,
            name: copy!.label,
          } as Episode,
          next: nextCopy
            ? ({
                id: query.episode + 1,
                episode_number: query.episode + 1,
                season_number: query.season,
              } as Episode)
            : undefined,
        };
      }
      const [show, current] = loaded;
      const episodes = current.episodes ?? [];
      const episode = episodes.find((entry) => entry.episode_number === query.episode);
      if (!episode) throw new Error(`episode ${query.episode} is not listed`);
      const following = episodes.find((entry) => entry.episode_number === query.episode + 1);
      recordTitle(kind(), activeId, show);
      return { show, episode, next: following };
    },
  );

  return (
    <Show
      when={found()}
      fallback={
        <Show when={found.error} fallback={<Opening>{t("watch.openingEpisode")}</Opening>}>
          <Unavailable title={t("watch.episodeError")} reason={found.error} />
        </Show>
      }
    >
      {(data) => {
        const useEmbed = () =>
          Boolean(
            kind() === "tv" &&
              config.embedBase &&
              !offlineCopy(
                downloadId({
                  kind: "tv",
                  titleId: params.seriesId,
                  season: seasonNumber(),
                  episode: episodeNumber(),
                }),
              ),
          );
        const episodeSubtitle = () =>
          kind() === "tv"
            ? `${code(episodeNumber())} · ${(data().episode as Episode).name ?? code(episodeNumber())}`
            : code(episodeNumber());
        const nextInfo = () =>
          data().next
            ? {
                season: seasonNumber(),
                episode: episodeNumber() + 1,
                label: code(episodeNumber() + 1),
              }
            : null;
        const nextUrl = () =>
          data().next
            ? `/watch/episode/${kind()}/${params.seriesId}/${seasonNumber()}/${episodeNumber() + 1}`
            : undefined;
        return (
          <Show
            when={useEmbed()}
            fallback={
              <Player
                type="tv"
                kind={kind()}
                id={params.seriesId}
                title={data().show.title}
                poster={data().show.poster ?? data().show.backdrop}
                backdrop={data().show.backdrop}
                quality={data().show.quality}
                subtitle={episodeSubtitle()}
                seasonNumber={seasonNumber()}
                episodeNumber={episodeNumber()}
                next={nextInfo()}
                nextHref={nextUrl()}
              />
            }
          >
            <EmbedPlayer
              type="tv"
              id={params.seriesId}
              title={data().show.title}
              poster={data().show.poster ?? data().show.backdrop}
              backdrop={data().show.backdrop}
              subtitle={episodeSubtitle()}
              seasonNumber={seasonNumber()}
              episodeNumber={episodeNumber()}
              next={nextInfo()}
              nextHref={nextUrl()}
            />
          </Show>
        );
      }}
    </Show>
  );
}
