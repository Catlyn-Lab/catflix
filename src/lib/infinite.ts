/** Shared infinite-scroll state for browse pages (films, series, anime and dramas). */

import { createEffect, createSignal, untrack } from "solid-js";
import type { Item } from "./api";

export type PageResult = { items: Item[]; pages: number };

export function createInfiniteList<Q>(
  source: () => Q,
  load: (query: Q, page: number) => Promise<PageResult>,
) {
  const [items, setItems] = createSignal<Item[]>([]);
  const [page, setPage] = createSignal(0);
  const [pages, setPages] = createSignal(1);
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [moreError, setMoreError] = createSignal<unknown>(null);

  let generation = 0;
  let activeQuery: Q;
  const seen = new Set<string>();

  const run = async (query: Q, nextPage: number, token: number) => {
    const initial = nextPage === 1;
    if (initial) {
      setLoading(true);
      setError(null);
      setMoreError(null);
    } else {
      setLoadingMore(true);
      setMoreError(null);
    }
    try {
      const result = await load(query, nextPage);
      if (token !== generation) return;
      const fresh: Item[] = [];
      for (const item of result.items ?? []) {
        const key = `${item.type}:${item.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push(item);
      }
      if (initial) setItems(fresh);
      else if (fresh.length) setItems((prev) => [...prev, ...fresh]);
      setPage(nextPage);
      // Stop paginating if a later page returned no new items.
      const total = Math.max(nextPage, result.pages ?? nextPage);
      setPages(!initial && !fresh.length ? nextPage : total);
    } catch (reason) {
      if (token !== generation) return;
      if (initial) setError(reason);
      else setMoreError(reason);
    } finally {
      if (token === generation) {
        if (initial) setLoading(false);
        else setLoadingMore(false);
      }
    }
  };

  createEffect(() => {
    const query = source();
    activeQuery = query;
    const token = ++generation;
    seen.clear();
    untrack(() => {
      setItems([]);
      setPage(0);
      setPages(1);
      document.querySelector(".main")?.scrollTo({ top: 0 });
    });
    void run(query, 1, token);
  });

  const hasMore = () => page() > 0 && page() < pages();

  const loadMore = () => {
    if (loading() || loadingMore() || !hasMore() || moreError()) return;
    void run(activeQuery, page() + 1, generation);
  };

  const retry = () => {
    if (error()) {
      const token = ++generation;
      seen.clear();
      setItems([]);
      setPage(0);
      setPages(1);
      void run(activeQuery, 1, token);
    } else if (moreError()) {
      void run(activeQuery, page() + 1, generation);
    }
  };

  return { items, loading, loadingMore, error, moreError, hasMore, loadMore, retry };
}
