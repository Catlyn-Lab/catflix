import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { config } from "../lib/config";
import { isNative, openExternal } from "../lib/native";
import { t } from "../lib/i18n";
import { track } from "../lib/analytics";
import { Check, Close, FilmIcon, notify } from "./ui";

export type Shareable = {
  kind: "movie" | "tv" | "anime" | "drama";
  id: string;
  title: string;
  overview?: string | null;
  poster?: string | null;
};

/**
 * The title's public address. It goes through `/t/…`, which the server answers with the title's
 * own link preview (poster, name, description) and then opens the title in the app.
 */
export const shareUrl = (item: Shareable) => {
  const site = config.backend || location.origin;
  return `${site}/t/${item.kind}/${encodeURIComponent(item.id)}`;
};

const Glyph = (props: { d: string; fill?: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={props.d} fill={props.fill ?? "currentColor"} />
  </svg>
);

/** Brand marks, drawn inline (nothing is loaded from elsewhere). */
const SOCIAL = [
  {
    id: "x",
    name: "X",
    href: (url: string, text: string) =>
      `https://twitter.com/intent/tweet?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`,
    icon: () => (
      <Glyph d="M17.8 3h3.1l-6.8 7.8L22 21h-6.3l-4.9-6.4L5.2 21H2.1l7.3-8.3L1.8 3h6.4l4.4 5.9Zm-1.1 16.2h1.7L7.4 4.7H5.6Z" />
    ),
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    href: (url: string, text: string) => `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`,
    icon: () => (
      <Glyph
        fill="#25d366"
        d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm5.8 14.1c-.2.7-1.4 1.3-2 1.4-.5.1-1.2.1-1.9-.1a17 17 0 0 1-1.8-.7 13.6 13.6 0 0 1-5.2-4.6 5.9 5.9 0 0 1-1.2-3.1 3.4 3.4 0 0 1 1-2.5 1.1 1.1 0 0 1 .8-.4h.6c.2 0 .4 0 .7.5l1 2.4c.1.2.1.4 0 .6l-.4.6-.5.5c-.2.2-.3.4-.1.7a10 10 0 0 0 1.8 2.3 9 9 0 0 0 2.6 1.6c.3.2.5.1.7-.1l1-1.2c.2-.3.4-.3.7-.2l2.3 1.1c.3.2.5.2.6.4 0 .1 0 .7-.2 1.3Z"
      />
    ),
  },
  {
    id: "telegram",
    name: "Telegram",
    href: (url: string, text: string) =>
      `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`,
    icon: () => (
      <Glyph
        fill="#2aabee"
        d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.6 6.8-1.6 7.6c-.1.5-.4.7-.9.4l-2.5-1.8-1.2 1.1c-.1.1-.3.3-.5.3l.2-2.6 4.7-4.2c.2-.2 0-.3-.3-.1l-5.8 3.6-2.5-.8c-.5-.2-.5-.5.1-.8l9.8-3.8c.4-.1.8.1.5 1.1Z"
      />
    ),
  },
  {
    id: "reddit",
    name: "Reddit",
    href: (url: string, text: string) =>
      `https://www.reddit.com/submit?url=${encodeURIComponent(url)}&title=${encodeURIComponent(text)}`,
    icon: () => (
      <Glyph
        fill="#ff4500"
        d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm5.9 11.3c0 3-2.6 4.6-5.9 4.6s-5.9-1.6-5.9-4.6a1.7 1.7 0 0 1 .7-1.4 1.5 1.5 0 1 1 1.6-2.4 7.6 7.6 0 0 1 3.2-.9l.7-3.1 2.2.5a1.1 1.1 0 1 1-.1.8l-1.7-.4-.5 2.2a7.6 7.6 0 0 1 3.1.9 1.5 1.5 0 1 1 1.6 2.4c.6.3 1 .8 1 1.4ZM9.6 12.6a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm4.8 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm-4.6 3.1c.6.5 1.4.7 2.2.7s1.6-.2 2.2-.7"
      />
    ),
  },
  {
    id: "facebook",
    name: "Facebook",
    href: (url: string) => `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`,
    icon: () => (
      <Glyph
        fill="#1877f2"
        d="M22 12a10 10 0 1 0-11.6 9.9v-7H7.9V12h2.5V9.8c0-2.5 1.5-3.9 3.8-3.9 1.1 0 2.2.2 2.2.2v2.5h-1.2c-1.3 0-1.7.8-1.7 1.6V12h2.8l-.4 2.9h-2.4v7A10 10 0 0 0 22 12Z"
      />
    ),
  },
];

/** Open an address outside Catflix: the system browser in the apps, a new tab on the web. */
async function openOutside(href: string) {
  if (isNative()) return void (await openExternal(href).catch(() => undefined));
  window.open(href, "_blank", "noopener,noreferrer");
}

/** "Share this title": copy the link, send it to a social app, or use the system share sheet. */
export function ShareDialog(props: { item: Shareable; onClose: () => void }) {
  let dialog!: HTMLDivElement;
  const opener = document.activeElement as HTMLElement | null;
  const url = () => shareUrl(props.item);
  const [copied, setCopied] = createSignal(false);
  const canShare = typeof navigator.share === "function";
  const kindLabel = () =>
    props.item.kind === "movie"
      ? t("common.film")
      : props.item.kind === "anime"
        ? t("detail.anime")
        : props.item.kind === "drama"
          ? t("detail.drama")
          : t("common.series");

  const key = () => `${props.item.kind}:${props.item.id}`;
  const copy = async () => {
    track("share", { title: key(), channel: "copy" });
    try {
      await navigator.clipboard.writeText(url());
    } catch {
      const field = dialog.querySelector<HTMLInputElement>("input");
      field?.select();
      document.execCommand?.("copy");
    }
    setCopied(true);
    notify(t("share.copied"));
    setTimeout(() => setCopied(false), 2000);
  };

  const system = async () => {
    track("share", { title: key(), channel: "system" });
    try {
      await navigator.share({ title: props.item.title, text: props.item.title, url: url() });
    } catch {
      /* closed without sharing */
    }
  };

  onMount(() => {
    dialog.querySelector<HTMLElement>("button")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      } else if (event.key === "Tab") {
        // Focus stays inside the dialog.
        const focusable = [...dialog.querySelectorAll<HTMLElement>("button, input, a[href]")];
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey, true);
      opener?.focus?.();
    });
  });

  return (
    <div class="modal-scrim" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <div class="share" role="dialog" aria-modal="true" aria-labelledby="share-title" ref={dialog}>
        <header class="share-head">
          <span class="share-mark">
            <ShareIcon />
          </span>
          <div>
            <h2 id="share-title">{t("share.title")}</h2>
            <p>{t("share.hint")}</p>
          </div>
          <button class="icon-btn" aria-label={t("share.close")} onClick={() => props.onClose()}>
            <Close />
          </button>
        </header>

        <div class="share-card">
          <Show when={props.item.poster}>
            <img src={props.item.poster!} alt="" />
          </Show>
          <div>
            <span class="share-kind">
              <FilmIcon /> {kindLabel()}
            </span>
            <strong>{props.item.title}</strong>
            <Show when={props.item.overview}>
              <p>{props.item.overview}</p>
            </Show>
          </div>
        </div>

        <label class="share-label" for="share-link">
          {t("share.copyLink")}
        </label>
        <div class="share-link">
          <input id="share-link" readonly value={url()} onFocus={(event) => event.currentTarget.select()} />
          <button class="btn btn-primary" onClick={() => void copy()}>
            <Show when={copied()} fallback={<CopyIcon />}>
              <Check />
            </Show>
            {copied() ? t("share.copiedShort") : t("share.copy")}
          </button>
        </div>

        <p class="share-label">{t("share.social")}</p>
        <div class="share-social">
          {SOCIAL.map((entry) => (
            <button
              class="share-app"
              onClick={() => {
                track("share", { title: key(), channel: entry.id });
                void openOutside(entry.href(url(), props.item.title));
              }}
              aria-label={t("share.to", { app: entry.name })}
            >
              {entry.icon()}
              <span>{entry.name}</span>
            </button>
          ))}
        </div>

        <Show when={canShare}>
          <button class="btn btn-ghost share-more" onClick={() => void system()}>
            {t("share.more")}
          </button>
        </Show>
      </div>
    </div>
  );
}

export const ShareIcon = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="18" cy="5" r="2.6" />
    <circle cx="6" cy="12" r="2.6" />
    <circle cx="18" cy="19" r="2.6" />
    <path d="M8.3 10.8l7.4-4.4M8.3 13.2l7.4 4.4" />
  </svg>
);

const CopyIcon = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="9" y="9" width="11" height="11" rx="2.2" />
    <path d="M5 15V6a2 2 0 0 1 2-2h9" />
  </svg>
);
