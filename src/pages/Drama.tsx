import { createResource, createSignal, For, Show } from "solid-js";
import type { Item } from "../lib/api";
import {
  DRAMA_KINDS,
  DRAMA_REGIONS,
  DRAMA_STATES,
  dramaGenres,
  dramaList,
  dramaListByGenre,
} from "../lib/sources";
import { phraseOr, t } from "../lib/i18n";
import { Card, Empty, InfiniteSentinel, SkeletonGrid, State } from "../components/ui";
import { createInfiniteList } from "../lib/infinite";
import { trendingFor } from "../lib/trending";

export default function Drama() {
  const [region, setRegion] = createSignal<number | null>(null);
  const [kind, setKind] = createSignal<number | null>(null);
  const [state, setState] = createSignal<number | null>(null);

  // "Trending now": the dramas popular on the platforms this week (see trending.ts).
  const [trending, setTrending] = createSignal(false);
  // Genres worked out by Catflix's server (the drama catalogue has none of its own).
  const [genre, setGenre] = createSignal<string | null>(null);
  const [genres] = createResource(() => dramaGenres().catch(() => []));
  const list = createInfiniteList(
    () => ({
      region: region(),
      kind: kind(),
      state: state(),
      trending: trending(),
      genre: genre(),
    }),
    async (query, page) =>
      query.trending
        ? { items: (await trendingFor("drama"))[0]?.items ?? [], pages: 1 }
        : query.genre
          ? dramaListByGenre(
              query.genre,
              page,
              query.region ?? undefined,
              query.kind ?? undefined,
              query.state ?? undefined,
            )
          : dramaList(
              page,
              query.region ?? undefined,
              query.kind ?? undefined,
              query.state ?? undefined,
            ),
  );

  const pick = (patch: {
    region?: number | null;
    kind?: number | null;
    state?: number | null;
    genre?: string | null;
  }) => {
    setTrending(false);
    if (patch.genre !== undefined) setGenre(patch.genre);
    if (patch.region !== undefined) setRegion(patch.region);
    if (patch.kind !== undefined) setKind(patch.kind);
    if (patch.state !== undefined) setState(patch.state);
  };

  return (
    <div class="wrap">
      <header class="page-head">
        <h1>{t("nav.drama")}</h1>
        <div class="segmented" role="group" aria-label={t("drama.kind")}>
          <button data-active={trending() || undefined} onClick={() => setTrending(true)}>
            {t("trend.now")}
          </button>
          <button
            data-active={(!trending() && kind() === null) || undefined}
            onClick={() => pick({ kind: null })}
          >
            {t("drama.allKinds")}
          </button>
          <For each={DRAMA_KINDS}>
            {(entry) => (
              <button
                data-active={(!trending() && kind() === entry.id) || undefined}
                onClick={() => pick({ kind: entry.id })}
              >
                {t(entry.id === 9 ? "drama.films" : "drama.series")}
              </button>
            )}
          </For>
        </div>
      </header>

      <Show when={genres()?.length}>
        <div class="filters" role="group" aria-label={t("browse.genre")}>
          <button data-active={genre() === null || undefined} onClick={() => pick({ genre: null })}>
            {t("browse.allGenres")}
          </button>
          <For each={genres()}>
            {(entry) => (
              <button
                data-active={genre() === entry.id || undefined}
                onClick={() => pick({ genre: entry.id })}
              >
                {phraseOr(`dramaGenre.${entry.id}`, entry.id)}
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="filters" role="group" aria-label={t("drama.region")}>
        <button data-active={region() === null || undefined} onClick={() => pick({ region: null })}>
          {t("drama.allRegions")}
        </button>
        <For each={DRAMA_REGIONS}>
          {(entry) => (
            <button
              data-active={region() === entry.id || undefined}
              onClick={() => pick({ region: entry.id })}
            >
              {entry.name}
            </button>
          )}
        </For>
      </div>

      <div class="filters" role="group" aria-label={t("drama.state")}>
        <button data-active={state() === null || undefined} onClick={() => pick({ state: null })}>
          {t("drama.anyState")}
        </button>
        <For each={DRAMA_STATES}>
          {(entry) => (
            <button data-active={state() === entry.id || undefined} onClick={() => pick({ state: entry.id })}>
              {t(entry.id === 12 ? "browse.ongoing" : "browse.completed")}
            </button>
          )}
        </For>
      </div>

      <Show
        when={!list.error()}
        fallback={
          <State error>
            <strong>{t("drama.error")}</strong>
            <span>{String((list.error() as Error)?.message ?? list.error())}</span>
            <button class="btn btn-ghost" onClick={() => list.retry()}>
              {t("common.retry")}
            </button>
          </State>
        }
      >
        <Show when={!list.loading()} fallback={<SkeletonGrid />}>
          <Show
            when={list.items().length}
            fallback={<Empty title={t("drama.emptyTitle")} hint={t("drama.emptyHint")} />}
          >
            <div class="grid">
              <For each={list.items()}>{(item: Item) => <Card item={item} />}</For>
            </div>
            <InfiniteSentinel
              hasMore={list.hasMore()}
              loading={list.loadingMore()}
              error={list.moreError()}
              onLoad={() => list.loadMore()}
              onRetry={() => list.retry()}
            />
          </Show>
        </Show>
      </Show>
    </div>
  );
}
