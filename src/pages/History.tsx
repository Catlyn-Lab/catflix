import { createResource, createSignal, For, Show } from "solid-js";
import type { Item } from "../lib/api";
import { account, call, canSignIn, signIn } from "../lib/account";
import { t } from "../lib/i18n";
import { watchedTitles } from "../lib/store";
import { Card, Close, Empty, notify, SkeletonGrid } from "../components/ui";
import { forgetAll, forgetTitle } from "../lib/titles";

type Row = { titleKey: string; title?: string | null; poster?: string | null; watchedAt: number };

/** "movie:42" / "tv:42" / "anime:42" / "drama:slug" → a card for the title. */
const toItem = (row: Row): Item | null => {
  const [kind, ...rest] = row.titleKey.split(":");
  const id = rest.join(":");
  if (!id || !row.title) return null;
  const type = kind === "movie" ? "movie" : kind === "anime" ? "anime" : kind === "drama" ? "drama" : "tv";
  return { id, type, title: row.title, image: row.poster ?? null };
};

/** A guest's history: the titles watched on this device, finished ones too, newest first. */
const localRows = (): Row[] =>
  watchedTitles().map((entry) => ({
    titleKey: `${entry.kind}:${entry.id}`,
    title: entry.title,
    poster: entry.poster,
    watchedAt: entry.updatedAt,
  }));

export default function History() {
  // Keyed by an object so guests (no id) still get their local history.
  const [rows] = createResource(
    () => ({ user: account()?.id }),
    async ({ user: signedIn }) => {
      if (!signedIn) return localRows();
      const response = await call("/sync/history");
      return response.ok ? ((await response.json()) as { items: Row[] }).items : localRows();
    },
  );
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set());
  const items = () =>
    (rows() ?? [])
      .map(toItem)
      .filter((item): item is Item => item !== null && !hidden().has(`${item.type}:${item.id}`));

  const remove = async (item: Item) => {
    setHidden((known) => new Set([...known, `${item.type}:${item.id}`]));
    await forgetTitle(item.type, item.id);
    notify(t("history.removed"));
  };
  const clearAll = async () => {
    if (!confirm(t("history.clearConfirm"))) return;
    setHidden(new Set(items().map((item) => `${item.type}:${item.id}`)));
    await forgetAll();
    notify(t("history.cleared"));
  };

  return (
    <div class="wrap">
      <header class="page-head">
        <h1>{t("history.title")}</h1>
      </header>
      <Show when={!account() && canSignIn()}>
        <p class="result-count">
          {t("history.guestHint")}{" "}
          <button class="link-btn" onClick={() => void signIn()}>
            {t("account.signIn")}
          </button>
        </p>
      </Show>
      <Show when={!rows.loading} fallback={<SkeletonGrid />}>
        <Show
          when={items().length}
          fallback={<Empty title={t("history.emptyTitle")} hint={t("history.emptyHint")} />}
        >
          <div class="grid">
            <For each={items()}>
              {(item) => (
                <div class="card-shell">
                  <Card item={item} />
                  <button
                    class="icon-btn card-remove"
                    aria-label={t("history.removeTitle", { title: item.title })}
                    onClick={() => void remove(item)}
                  >
                    <Close />
                  </button>
                </div>
              )}
            </For>
          </div>
          <div class="row-actions history-actions">
            <button class="btn btn-ghost" onClick={() => void clearAll()}>
              {t("history.clear")}
            </button>
          </div>
        </Show>
      </Show>
    </div>
  );
}
