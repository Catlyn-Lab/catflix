import { createResource, createSignal, For, Show } from "solid-js";
import { clean } from "../lib/format";
import { discover, genres as fetchGenres, type Item, type MediaType } from "../lib/api";
import { genreName, t, type Phrase } from "../lib/i18n";
import { Card, Empty, InfiniteSentinel, SkeletonGrid, State } from "../components/ui";
import { createInfiniteList } from "../lib/infinite";
import { trendingFor } from "../lib/trending";
import { track } from "../lib/analytics";

const ORDERS: { id: string; label: Phrase }[] = [
  { id: "popular", label: "browse.popular" },
  { id: "rating", label: "browse.topRated" },
  { id: "new", label: "browse.newest" },
];

export default function Browse(props: { type: MediaType }) {
  const [genre, setGenre] = createSignal<number | null>(null);
  const [order, setOrder] = createSignal("popular");

  const [genreList] = createResource(fetchGenres);
  // "Trending on <platform>": that platform's list instead of the catalogue's pages.
  const [trend, setTrend] = createSignal<string | null>(null);
  const [trendRows] = createResource(
    () => props.type,
    (type) => trendingFor(type),
  );

  const list = createInfiniteList(
    () => ({ genre: genre(), order: order(), type: props.type, trend: trend() }),
    async (query, page) => {
      if (query.trend) {
        const row = (await trendingFor(query.type)).find((entry) => entry.id === query.trend);
        return { items: row?.items ?? [], pages: 1 };
      }
      const payload = await discover(query.type, page, query.genre ?? undefined);
      let items = clean(payload.results);
      if (query.order === "rating") {
        items = items.sort((a, b) => Number(b.rating ?? 0) - Number(a.rating ?? 0));
      } else if (query.order === "new") {
        items = items.sort((a, b) => String(b.year ?? "").localeCompare(String(a.year ?? "")));
      }
      return { items, pages: payload.totalPages ?? 1 };
    },
  );

  const pick = (patch: { genre?: number | null; order?: string; trend?: string | null }) => {
    track("filter_used", { page: props.type, ...patch });
    if (patch.trend !== undefined) setTrend(patch.trend);
    else if (patch.genre !== undefined) setTrend(null);
    if (patch.genre !== undefined) setGenre(patch.genre);
    if (patch.order !== undefined) setOrder(patch.order);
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
        <For each={genreList()?.genres ?? []}>
          {(entry) => (
            <button
              data-active={(genre() === entry.id && !trend()) || undefined}
              onClick={() => pick({ genre: entry.id })}
            >
              {genreName(entry.name)}
            </button>
          )}
        </For>
      </div>

      <Show
        when={!list.error()}
        fallback={
          <State error>
            <strong>{t("browse.error")}</strong>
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
            fallback={<Empty title={t("browse.emptyTitle")} hint={t("browse.emptyHint")} />}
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
