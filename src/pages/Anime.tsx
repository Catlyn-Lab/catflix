import { createResource, createSignal, For, Show } from "solid-js";
import type { Item } from "../lib/api";
import { ANIME_GENRES, animeList, type AnimeMode } from "../lib/sources";
import { t } from "../lib/i18n";
import { Card, Empty, InfiniteSentinel, SkeletonGrid, State } from "../components/ui";
import { createInfiniteList } from "../lib/infinite";
import { trendingFor } from "../lib/trending";

const MODES: { id: AnimeMode; label: "anime.popular" | "anime.ongoing" | "anime.newest" | "anime.az" }[] = [
  { id: "trending", label: "anime.popular" },
  { id: "updated", label: "anime.ongoing" },
  { id: "newest", label: "anime.newest" },
  { id: "az", label: "anime.az" },
];

export default function Anime() {
  const [genre, setGenre] = createSignal<string | null>(null);
  const [mode, setMode] = createSignal<AnimeMode>("trending");

  const genres = () => ANIME_GENRES;

  // "Trending now": the ranking from the anime database (see trending.ts), not the site's order.
  const [trending, setTrending] = createSignal(false);
  const [trendRow] = createResource(async () => (await trendingFor("anime"))[0] ?? null);
  const list = createInfiniteList(
    () => ({ genre: genre(), mode: mode(), trending: trending() }),
    async (query, page) =>
      query.trending
        ? { items: trendRow()?.items ?? (await trendingFor("anime"))[0]?.items ?? [], pages: 1 }
        : animeList(query.mode, page, query.genre ?? undefined),
  );

  const pick = (patch: { genre?: string | null; mode?: AnimeMode }) => {
    setTrending(false);
    if (patch.genre !== undefined) setGenre(patch.genre);
    if (patch.mode !== undefined) setMode(patch.mode);
  };

  return (
    <div class="wrap">
      <header class="page-head">
        <h1>{t("nav.anime")}</h1>
        <div class="segmented" role="group" aria-label={t("browse.sortBy")}>
          <Show when={trendRow()}>
            <button
              data-active={trending() || undefined}
              title={t("trend.source", { platform: trendRow()!.platform })}
              onClick={() => setTrending(true)}
            >
              {t("trend.now")}
            </button>
          </Show>
          <For each={MODES}>
            {(option) => (
              <button
                data-active={(!trending() && mode() === option.id) || undefined}
                onClick={() => pick({ mode: option.id })}
              >
                {t(option.label)}
              </button>
            )}
          </For>
        </div>
      </header>

      <div class="filters" role="group" aria-label={t("browse.genre")}>
        <button data-active={genre() === null || undefined} onClick={() => pick({ genre: null })}>
          {t("browse.allGenres")}
        </button>
        <For each={genres()}>
          {(entry) => (
            <button data-active={genre() === entry.id || undefined} onClick={() => pick({ genre: entry.id })}>
              {entry.name}
            </button>
          )}
        </For>
      </div>

      <Show
        when={!list.error()}
        fallback={
          <State error>
            <strong>{t("anime.error")}</strong>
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
            fallback={<Empty title={t("anime.emptyTitle")} hint={t("anime.emptyHint")} />}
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
