/**
 * Keeps a signed-in viewer's watch progress and preferences the same on every device.
 *
 * Local changes are sent a few seconds after they happen (and when the page is hidden); changes
 * from other devices are fetched on sign-in, on start-up and when the app comes back into view.
 * Each record carries its own time and the newer copy wins.
 */

import { account, call, onAccount, type User } from "./account";
import { setLanguage, language } from "./i18n";
import {
  allItems,
  allProgress,
  loadPrefs,
  mergeItems,
  mergeProgress,
  onChange,
  savePrefs,
  type ListName,
  type Prefs,
  type WatchRecord,
} from "./store";

type RemoteItem = { list: ListName; key: string; value: unknown; deleted: boolean; updatedAt: number };
const LISTS: ListName[] = ["later", "titles"];

type Remote = {
  key: string;
  position: number;
  duration: number;
  title?: string | null;
  poster?: string | null;
  deleted: boolean;
  updatedAt: number;
};

const queue = new Map<string, Remote>();
const itemQueue = new Map<string, RemoteItem>();
let prefsDirty = false;
let timer = 0;

const cursorKey = (user: User) => `catflix:sync:${user.id}`;

const toRemote = (key: string, record: WatchRecord | null, updatedAt: number): Remote => ({
  key,
  position: record?.positionSeconds ?? 0,
  duration: record?.durationSeconds ?? 0,
  title: record?.title ?? null,
  poster: record?.poster ?? null,
  deleted: !record,
  updatedAt,
});

/** Send what changed. `keepalive` lets it finish while the page is closing. */
async function flush(keepalive = false) {
  clearTimeout(timer);
  if (!account()) return;
  const items = [...queue.values()];
  queue.clear();
  const listed = [...itemQueue.values()];
  itemQueue.clear();
  const sends: Promise<unknown>[] = [];
  if (items.length) {
    sends.push(call("/sync/progress", { method: "PUT", body: JSON.stringify({ items }), keepalive }));
  }
  if (listed.length) {
    sends.push(call("/sync/items", { method: "PUT", body: JSON.stringify({ items: listed }), keepalive }));
  }
  if (prefsDirty) {
    prefsDirty = false;
    const { updatedAt, ...value } = loadPrefs();
    sends.push(call("/sync/prefs", { method: "PUT", body: JSON.stringify({ value, updatedAt }), keepalive }));
  }
  const results = await Promise.allSettled(sends);
  // Nothing is lost on a failed send: requeue and try again later.
  if (results.some((result) => result.status === "rejected")) {
    for (const item of items) if (!queue.has(item.key)) queue.set(item.key, item);
    for (const item of listed) {
      const id = `${item.list}:${item.key}`;
      if (!itemQueue.has(id)) itemQueue.set(id, item);
    }
    schedule();
  }
}

const schedule = () => {
  clearTimeout(timer);
  timer = window.setTimeout(() => void flush(), 4000);
};

/** Send any pending local changes immediately (used after deleting history). */
export const flushSync = () => flush(false);

/** Fetch what other devices changed since the last time. */
async function pull() {
  const user = account();
  if (!user) return;
  const since = Number(localStorage.getItem(cursorKey(user)) ?? 0);
  const response = await call(`/sync?since=${since}`).catch(() => null);
  if (!response?.ok) return;
  const payload = (await response.json()) as {
    now: number;
    progress: Remote[];
    items?: RemoteItem[];
    prefs: { value: Prefs; updatedAt: number } | null;
  };
  mergeProgress(
    payload.progress.map((item) => ({
      key: item.key,
      updatedAt: item.updatedAt,
      record: item.deleted
        ? null
        : {
            positionSeconds: item.position,
            durationSeconds: item.duration,
            updatedAt: item.updatedAt,
            title: item.title ?? undefined,
            poster: item.poster,
          },
    })),
  );
  mergeItems(
    (payload.items ?? [])
      .filter((item) => LISTS.includes(item.list))
      .map((item) => ({ ...item, value: item.deleted ? null : item.value })),
  );
  const local = loadPrefs();
  if (payload.prefs && payload.prefs.updatedAt > (local.updatedAt ?? 0)) {
    savePrefs({ ...payload.prefs.value, updatedAt: payload.prefs.updatedAt }, true);
    const wanted = payload.prefs.value.language;
    if (wanted && wanted !== language()) setLanguage(wanted, true);
  } else if ((local.updatedAt ?? 0) > (payload.prefs?.updatedAt ?? 0)) {
    prefsDirty = true;
    schedule();
  }
  localStorage.setItem(cursorKey(user), String(payload.now));
}

/** After signing in on this device: send everything kept here (the server keeps the newer copies). */
async function uploadAll() {
  for (const [key, record] of Object.entries(allProgress())) {
    queue.set(key, toRemote(key, record, record.updatedAt));
  }
  for (const list of LISTS) {
    for (const [key, entry] of Object.entries(allItems(list))) {
      itemQueue.set(`${list}:${key}`, {
        list,
        key,
        value: entry.value,
        deleted: entry.value === null,
        updatedAt: entry.updatedAt,
      });
    }
  }
  prefsDirty = true;
  await flush();
}

export function startSync() {
  onChange((change) => {
    if (!account()) return;
    if (change.kind === "prefs") prefsDirty = true;
    else if (change.kind === "item")
      itemQueue.set(`${change.list}:${change.key}`, {
        list: change.list,
        key: change.key,
        value: change.value,
        deleted: change.value === null,
        updatedAt: change.updatedAt,
      });
    else queue.set(change.key, toRemote(change.key, change.record, change.updatedAt));
    schedule();
  });

  onAccount((user) => {
    if (user) void uploadAll().then(pull);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flush(true);
    else void pull();
  });
}
