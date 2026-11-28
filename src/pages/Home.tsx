import { createResource, For, Show } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { clean, rating, year } from "../lib/format";
import { home as fetchHome, type Item } from "../lib/api";
import { animeList, dramaList } from "../lib/sources";
import { watchRevision } from "../lib/store";
import { continueWatching } from "../lib/continue";
import { laterItems } from "../lib/later";
import { recommendations, type RecRow } from "../lib/recommend";
import { account } from "../lib/account";
import { phraseOr, t } from "../lib/i18n";
import { Empty, href, Play, Rail, SkeletonRails, Star, State, Translated } from "../components/ui";

type Rail = { key: string; items: Item[] };

/** Row titles Catflix knows; anything new from the catalogue is shown as it arrives. */
const heading = (key: string) =>
  phraseOr(
    `rail.${key}`,
    key.replace(/_/g, " ").replace(/^\w/, (letter) => letter.toUpperCase()),
  );

export default function Home() {
  const navigate = useNavigate();
  const [feed, feedCtl] = createResource(fetchHome);

  const rails = (): Rail[] =>
    Object.entries(feed()?.rails ?? {})
      .filter(([key]) => key !== "success")
      .map(([key, page]) => ({
        key,
        items: clean((page as { results?: unknown }).results),
      }))
      .filter((rail) => rail.items.length > 1);

  const hero = () => feed()?.hero ?? null;

  // Anime and dramas come from their own catalogues and get their own rails, so Home shows the
  // whole of Catflix rather than only its films and series.
  const [extra] = createResource(async () => {
    const [anime, drama] = await Promise.all([
      animeList("trending", 1).catch(() => ({ items: [] as Item[] })),
      dramaList(1).catch(() => ({ items: [] as Item[] })),
    ]);
    return { anime: anime.items.slice(0, 20), drama: drama.items.slice(0, 20) };
  });

  // One card per title for what the viewer would watch next (see `continue.ts`). Worked out again
  // when watch state changes, here or on another device.
  const [resumeList] = createResource(
    () => watchRevision() + 1,
    () => continueWatching().catch(() => [] as Item[]),
  );
  const resume = (): Item[] => resumeList.latest ?? [];

  // Rows picked from the viewer's own history; signed-in viewers only (see recommend.ts).
  const [picks] = createResource(
    () => account()?.id,
    () => recommendations().catch(() => [] as RecRow[]),
  );

  const wide = (url: string) => url.replace("/w500/", "/w1280/").replace("/w780/", "/w1280/");

  return (
    <Show
      when={!feed.error}
      fallback={
        <div class="wrap">
          <State error>
            <strong>{t("home.error")}</strong>
            <span>{String(feed.error?.message ?? feed.error)}</span>
            <button class="btn btn-ghost" onClick={() => void feedCtl.refetch()}>
              {t("common.retry")}
            </button>
          </State>
        </div>
      }
    >
      <Show
        when={!feed.loading}
        fallback={
          <>
            <section class="hero hero-skeleton" aria-hidden="true" />
            <div class="wrap wrap-rails">
              <SkeletonRails />
            </div>
          </>
        }
      >
        <Show when={hero()}>
          {(featured) => (
            <section class="hero">
              <Show when={featured().backdrop ?? featured().image}>
                {(image) => (
                  <div class="hero-art" style={{ "background-image": `url("${wide(image())}")` }} />
                )}
              </Show>
              <div class="hero-body">
                <p class="eyebrow">
                  {t(featured().type === "movie" ? "home.featuredFilm" : "home.featuredSeries")}
                </p>
                <h1>{featured().title}</h1>
                <div class="facts">
                  <Show when={rating(featured().rating)}>
                    <span class="score">
                      <Star /> {rating(featured().rating)}
                    </span>
                  </Show>
                  <Show when={year(featured().year)}>
                    <span>{year(featured().year)}</span>
                  </Show>
                  <span class="chip">{t(featured().type === "movie" ? "common.film" : "common.series")}</span>
                </div>
                <Show when={featured().overview}>
                  <p class="hero-overview">
                    <Translated text={featured().overview} />
                  </p>
                </Show>
                <div class="row-actions">
                  <button
                    class="btn btn-primary"
                    onClick={() =>
                      navigate(
                        featured().type === "movie"
                          ? `/watch/movie/${featured().id}`
                          : `/series/${featured().id}`,
                      )
                    }
                  >
                    <Play /> {t(featured().type === "movie" ? "home.play" : "home.episodes")}
                  </button>
                  <A class="btn btn-ghost" href={href(featured())}>
                    {t("home.moreInfo")}
                  </A>
                </div>
              </div>
            </section>
          )}
        </Show>

        <div class="wrap wrap-rails" data-flush={hero() ? undefined : true}>
          <Show when={resume().length}>
            <Rail heading={t("home.continue")} items={resume()} />
          </Show>
          <For each={picks.latest ?? []}>{(row) => <Rail heading={row.heading} items={row.items} />}</For>
          <Show when={laterItems().length}>
            <Rail heading={t("later.title")} items={laterItems()} />
          </Show>
          <For each={rails()}>{(rail) => <Rail heading={heading(rail.key)} items={rail.items} />}</For>
          <Show when={extra()?.anime.length}>
            <Rail heading={t("home.animeRail")} items={extra()!.anime} />
          </Show>
          <Show when={extra()?.drama.length}>
            <Rail heading={t("home.dramaRail")} items={extra()!.drama} />
          </Show>

          <Show when={!rails().length}>
            <Empty title={t("home.emptyTitle")} hint={t("home.emptyHint")} />
          </Show>

          <footer class="foot">{t("home.footer")}</footer>
        </div>
      </Show>
    </Show>
  );
}
