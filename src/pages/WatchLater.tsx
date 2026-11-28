import { For, Show } from "solid-js";
import { t } from "../lib/i18n";
import { laterItems, removeLater } from "../lib/later";
import { Card, Close, Empty, notify } from "../components/ui";

/** `#/watch-later`: the titles saved to watch later, newest first. */
export default function WatchLater() {
  return (
    <div class="wrap">
      <header class="page-head">
        <h1>{t("later.title")}</h1>
      </header>
      <Show
        when={laterItems().length}
        fallback={<Empty title={t("later.emptyTitle")} hint={t("later.emptyHint")} />}
      >
        <div class="grid">
          <For each={laterItems()}>
            {(item) => (
              <div class="card-shell">
                <Card item={item} />
                <button
                  class="icon-btn card-remove"
                  aria-label={t("later.removeTitle", { title: item.title })}
                  onClick={() => {
                    removeLater(item.type, item.id);
                    notify(t("later.removed"));
                  }}
                >
                  <Close />
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
