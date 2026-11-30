import { createResource, createSignal, For, Show } from "solid-js";
import { clean } from "../lib/format";
import type { Item, MediaType } from "../lib/api";
import {
  genres as fetchGenres,
  list as listMovies,
  QUALITIES,
  type Copy,
  type MovieOrder,
} from "../lib/movies";
import { genreName, t, type Phrase } from "../lib/i18n";
import { Card, Empty, SkeletonGrid, State } from "../components/ui";
import { trendingFor } from "../lib/trending";
import { track } from "../lib/analytics";

const ORDERS: { id: MovieOrder; label: Phrase }[] = [
  { id: "popular", label: "browse.popular" },
  { id: "rating", label: "browse.topRated" },
  { id: "new", label: "browse.newest" },
];

export default function Browse(props: { type: MediaType }) {
  const [genre, setGenre] = createSignal<string | null>(null);
  const [copy, setCopy] = createSignal<Copy | null>(null);
  const [order, setOrder] = createSignal<MovieOrder>("popular");
  const [page, setPage] = createSignal(1);

  const [genreList] = createResource(fetchGenres);
  // "Trending on <platform>": that platform's list instead of the catalogue's pages.
  const [trend, setTrend] = createSignal<string | null>(null);
  const [trendRows] = createResource(
    () => props.type,
    (type) => trendingFor(type),
  );

  const [result, resultCtl] = createResource(
    () => ({ genre: genre(), copy: copy(), order: order(), page: page(), type: props.type, trend: trend() }),
    async (query) => {
      if (query.trend) {
        const row = (await trendingFor(query.type)).find((entry) => entry.id === query.trend);
        return { items: row?.items ?? [], pages: 1 };
      }
      const payload = await listMovies(
        query.type,
        query.page,
        query.order,
        query.genre ?? undefined,
        query.copy ?? undefined,
      );
      return { items: clean(payload.items), pages: payload.pages };
    },
  );

  const pick = (patch: {
    genre?: string | null;
    copy?: Copy | null;
    order?: MovieOrder;
    trend?: string | null;
  }) => {
    track("filter_used", { page: props.type, ...patch });
    if (patch.trend !== undefined) setTrend(patch.trend);
    else if (patch.genre !== undefined || patch.copy !== undefined) setTrend(null);
    if (patch.genre !== undefined) setGenre(patch.genre);
    if (patch.copy !== undefined) setCopy(patch.copy);
    if (patch.order !== undefined) setOrder(patch.order);
    setPage(1);
  };

  const turn = (step: number) => {
    setPage((number) => number + step);
    document.querySelector(".main")?.scrollTo({ top: 0 });
  };

  return (
    <div class="wrap">
      <header class="page-head">
        <h1>{t(props.type === "movie" ? "nav.films" : "nav.series")}</h1>
        <div class="segmented" role="group" aria-label={t("browse.sortBy")}>
          <For each={ORDERS}>
            {(option) => (
              <button
                data-active={order() === option.id || undefined}
                onClick={() => pick({ order: option.id })}
              >
                {t(option.label)}
              </button>
            )}
          </For>
        </div>
      </header>

      <Show when={trendRows()?.length}>
        <div class="filters filters-trend" role="group" aria-label={t("trend.filter")}>
          <span class="filters-label">{t("trend.filter")}</span>
          <For each={trendRows()}>
            {(row) => (
              <button
                data-active={trend() === row.id || undefined}
                aria-pressed={trend() === row.id}
                onClick={() => pick({ trend: trend() === row.id ? null : row.id })}
              >
                {row.platform}
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="filters" role="group" aria-label={t("browse.genre")}>
        <button
          data-active={(genre() === null && !trend()) || undefined}
          onClick={() => pick({ genre: null })}
        >
          {t("browse.allGenres")}
        </button>
        <For each={genreList() ?? []}>
          {(entry) => (
            <button
              data-active={(genre() === entry.slug && !trend()) || undefined}
              onClick={() => pick({ genre: entry.slug })}
            >
              {genreName(entry.name)}
            </button>
          )}
        </For>
      </div>

      <div class="filters" role="group" aria-label={t("browse.copy")}>
        <button data-active={copy() === null || undefined} onClick={() => pick({ copy: null })}>
          {t("browse.anyCopy")}
        </button>
        <For each={QUALITIES}>
          {(quality) => (
            <button data-active={copy() === quality || undefined} onClick={() => pick({ copy: quality })}>
              {quality}
            </button>
          )}
        </For>
      </div>

      <Show
        when={!result.error}
        fallback={
          <State error>
            <strong>{t("browse.error")}</strong>
            <span>{String(result.error?.message ?? result.error)}</span>
            <button class="btn btn-ghost" onClick={() => void resultCtl.refetch()}>
              {t("common.retry")}
            </button>
          </State>
        }
      >
        <Show when={!result.loading} fallback={<SkeletonGrid />}>
          <Show
            when={result()?.items.length}
            fallback={<Empty title={t("browse.emptyTitle")} hint={t("browse.emptyHint")} />}
          >
            <div class="grid">
              <For each={result()!.items}>{(item: Item) => <Card item={item} />}</For>
            </div>

            <Show when={(result()?.pages ?? 1) > 1}>
              <div class="pager">
                <button class="btn btn-ghost" disabled={page() <= 1} onClick={() => turn(-1)}>
                  {t("browse.previous")}
                </button>
                <span>{t("browse.page", { page: page(), pages: result()!.pages })}</span>
                <button
                  class="btn btn-ghost"
                  disabled={page() >= (result()?.pages ?? 1)}
                  onClick={() => turn(1)}
                >
                  {t("browse.next")}
                </button>
              </div>
            </Show>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
