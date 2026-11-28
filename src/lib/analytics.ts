/**
 * First-party usage analytics: events go to Catflix's own server (`POST /events`), never to a
 * third party. Events are queued and sent in batches every 30 seconds and when the page is hidden;
 * offline they wait in local storage and go later.
 */

import { backendUrl } from "./api";
import { call } from "./account";
import { isTouch, isTv } from "./device";
import { isNative } from "./native";

const QUEUE_KEY = "catflix:events";
const FLUSH_MS = 30_000;
const MAX_QUEUE = 500;

type Event = { name: string; at: number; props?: Record<string, unknown> };

const session = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
let queue: Event[] = load();
let timer = 0;
let started = false;

function load(): Event[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]");
  } catch {
    return [];
  }
}

function persist() {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUE)));
  } catch {
    /* kept in memory only */
  }
}

/** Where Catflix is running. */
function platform() {
  const agent = navigator.userAgent;
  if (/Web0S|webOS/i.test(agent)) return "lg-webos";
  if (isNative()) {
    if (/Android/i.test(agent)) return isTv ? "android-tv" : "android";
    return "macos-app";
  }
  return "web";
}

const bucket = (value: number) => Math.round(value / 10) * 10;

/** What is the same for the whole visit, sent once with each batch. */
function context() {
  const url = new URL(location.href);
  const utm = Object.fromEntries(
    [...url.searchParams.entries()].filter(([key]) => key.startsWith("utm_")).slice(0, 5),
  );
  const connection = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
  return {
    session,
    platform: platform(),
    device: isTv
      ? "tv"
      : isTouch
        ? Math.min(screen.width, screen.height) >= 600
          ? "tablet"
          : "phone"
        : "desktop",
    screen: `${bucket(screen.width)}x${bucket(screen.height)}`,
    pixelRatio: window.devicePixelRatio,
    language: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    appVersion: __APP_VERSION__,
    network: connection?.effectiveType ?? null,
    referrer: document.referrer ? new URL(document.referrer).host : null,
    utm,
  };
}

async function flush(closing = false) {
  clearTimeout(timer);
  if (!queue.length) return;
  const batch = queue.slice(0, 200);
  const body = JSON.stringify({ context: context(), events: batch });
  const url = backendUrl("/events");
  let sent = false;
  try {
    // A beacon survives the page closing but carries only cookies (the website); the apps sign
    // requests with a token, which `call` adds.
    if (closing && !isNative() && navigator.sendBeacon) {
      sent = navigator.sendBeacon(url, new Blob([body], { type: "application/json" }));
    } else {
      const response = await call("/events", { method: "POST", body, keepalive: true });
      sent = response.ok || response.status === 400;
    }
  } catch {
    sent = false;
  }
  if (sent) {
    queue = queue.slice(batch.length);
    persist();
  }
  if (queue.length && !closing) timer = window.setTimeout(() => void flush(), FLUSH_MS);
}

/** Record one event: a short snake_case name and a few plain values. */
export function track(name: string, props?: Record<string, unknown>) {
  queue.push({ name, at: Date.now(), props });
  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
  persist();
  if (!started) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => void flush(), queue.length >= 50 ? 1000 : FLUSH_MS);
}

/** Once, at start-up. */
export function startAnalytics() {
  if (started) return;
  started = true;
  track("app_open", { path: location.hash.slice(1) || "/" });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      track("app_hidden");
      void flush(true);
    }
  });
  window.addEventListener("online", () => void flush());
  timer = window.setTimeout(() => void flush(), 3000);
}
