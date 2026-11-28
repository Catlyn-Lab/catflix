import { createMemo, createResource, For, Show } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { clean, rating, year } from "../lib/format";
import { home as fetchHome, type Item } from "../lib/api";
import { animeList, dramaList } from "../lib/sources";
import { watchRevision } from "../lib/store";
import { continueWatching } from "../lib/continue";
import { laterItems } from "../lib/later";
import Hero from "../components/Hero";
import { trendingFor, type TrendRow } from "../lib/trending";
import { recommendations, type RecRow } from "../lib/recommend";
import { account, canSignIn, signIn } from "../lib/account";
import { language, phraseOr, t } from "../lib/i18n";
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
  /** Up to five featured titles: the catalogue's own pick, then the first rows' titles with art. */
  const featured = createMemo((): Item[] => {
    const out: Item[] = [];
    const seen = new Set<string>();
    for (const item of [hero(), ...rails().flatMap((rail) => rail.items.slice(0, 6))]) {
      if (!item || !(item.backdrop ?? item.image) || (item.type !== "movie" && item.type !== "tv")) continue;
      const key = `${item.type}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length === 5) break;
    }
    return out;
  });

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

  // What is popular on the streaming platforms right now (films and series first).
  const [trends] = createResource(async () => {
    const [films, series, anime, drama] = await Promise.all([
      trendingFor("movie"),
      trendingFor("tv"),
      trendingFor("anime"),
      trendingFor("drama").catch(() => [] as TrendRow[]),
    ]);
    return [...films, ...series, ...anime, ...drama];
  });
  const trendHeading = (row: TrendRow) =>
    row.scope === "movie"
      ? t("trend.films", { platform: row.platform })
      : row.scope === "tv"
        ? t("trend.series", { platform: row.platform })
        : row.scope === "anime"
          ? t("trend.anime", { platform: row.platform })
          : t("trend.drama");

  // Rows picked from the viewer's own history; signed-in viewers only (see recommend.ts).
  const [picks] = createResource(
    // Again when the language changes, so the reasons follow it.
    () => (account() ? `${account()!.id}:${language()}` : undefined),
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
        <Show when={featured().length}>
          <Hero items={featured()} />
        </Show>

        <div class="wrap wrap-rails" data-flush={featured().length ? undefined : true}>
          <Show when={resume().length}>
            <Rail heading={t("home.continue")} items={resume()} />
          </Show>
          <For each={picks.latest ?? []}>{(row) => <Rail heading={row.heading} items={row.items} />}</For>
          <Show when={!account() && canSignIn() && resume().length}>
            <div class="picks-invite">
              <p>{t("rec.signIn")}</p>
              <button class="btn btn-ghost" onClick={() => void signIn()}>
                {t("account.signIn")}
              </button>
            </div>
          </Show>
          <Show when={laterItems().length}>
            <Rail heading={t("later.title")} items={laterItems()} />
          </Show>
          <For each={trends.latest ?? []}>
            {(row) => <Rail heading={trendHeading(row)} items={row.items} />}
          </For>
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
