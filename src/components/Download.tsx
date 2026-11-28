import { A } from "@solidjs/router";
import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { account, canSignIn, signIn } from "../lib/account";
import {
  defaultQuality,
  downloadId,
  downloadOf,
  qualityOptions,
  startDownload,
  startMany,
  storageEstimate,
  supportsDownloads,
  type DownloadTarget,
  type QualityOption,
} from "../lib/downloads";
import { resolutionName } from "../lib/format";
import { t } from "../lib/i18n";
import { Check, Close, notify } from "./ui";

export const bytesLabel = (bytes: number) => {
  if (!bytes) return "";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
};

export const DownloadIcon = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" />
  </svg>
);

/** Guests are asked to sign in; downloads are for accounts. */
function needAccount() {
  if (account()) return false;
  notify(t("downloads.signIn"), 3200);
  if (canSignIn()) void signIn();
  return true;
}

/**
 * Pick a quality: the qualities the title really has (from its stream), each with its estimated
 * size, next to the space left on the device.
 */
export function QualityDialog(props: {
  target: DownloadTarget;
  runtime?: number | null;
  /** Several episodes: the same quality for each. */
  count?: number;
  onPick: (option: QualityOption) => void;
  onClose: () => void;
}) {
  let dialog!: HTMLDivElement;
  const opener = document.activeElement as HTMLElement | null;
  const [found] = createResource(() => qualityOptions(props.target, props.runtime));
  const [space] = createResource(storageEstimate);

  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey, true);
      opener?.focus?.();
    });
  });

  const tooBig = (option: QualityOption) =>
    Boolean(space()?.free && option.estimate * (props.count ?? 1) > space()!.free);

  return (
    <div class="modal-scrim" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <div
        class="share quality-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quality-title"
        ref={dialog}
      >
        <header class="share-head">
          <span class="share-mark">
            <DownloadIcon />
          </span>
          <div>
            <h2 id="quality-title">{t("downloads.pickQuality")}</h2>
            <p>
              {props.count && props.count > 1
                ? t("downloads.pickForMany", { count: props.count })
                : (props.target.label ?? props.target.title)}
            </p>
          </div>
          <button class="icon-btn" aria-label={t("share.close")} onClick={() => props.onClose()}>
            <Close />
          </button>
        </header>

        <Show when={!found.loading} fallback={<p class="quality-note">{t("downloads.readingQualities")}</p>}>
          <Show
            when={!found.error && found()?.options.length}
            fallback={
              <p class="quality-note">{String(found.error?.message ?? t("downloads.noQualities"))}</p>
            }
          >
            <div class="quality-list" role="listbox" aria-label={t("downloads.pickQuality")}>
              <For each={found()!.options}>
                {(option, at) => (
                  <button
                    class="quality-option"
                    role="option"
                    ref={(element) => at() === 0 && queueMicrotask(() => element.focus())}
                    disabled={tooBig(option)}
                    onClick={() => props.onPick(option)}
                  >
                    <strong>{option.label || t("downloads.original")}</strong>
                    <span>{resolutionName(option.height)}</span>
                    <span class="quality-size">
                      {option.estimate
                        ? props.count && props.count > 1
                          ? t("downloads.sizeEach", { size: bytesLabel(option.estimate) })
                          : t("downloads.size", { size: bytesLabel(option.estimate) })
                        : ""}
                      {tooBig(option) ? ` · ${t("downloads.noSpace")}` : ""}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </Show>
        <Show when={space()?.free}>
          <p class="quality-note">{t("downloads.free", { size: bytesLabel(space()!.free) })}</p>
        </Show>
      </div>
    </div>
  );
}

/** "Download" for one film or episode: picks a quality, shows progress, then "Downloaded". */
export function DownloadButton(props: {
  target: DownloadTarget;
  runtime?: number | null;
  compact?: boolean;
}) {
  const [picking, setPicking] = createSignal(false);
  const record = () => downloadOf(downloadId(props.target));
  const progress = () => {
    const entry = record();
    return entry && entry.total ? Math.floor((entry.done / entry.total) * 100) : 0;
  };

  const begin = async () => {
    if (needAccount()) return;
    const wanted = defaultQuality();
    if (wanted === "ask") return setPicking(true);
    try {
      const { options } = await qualityOptions(props.target, props.runtime);
      const height = wanted === "best" ? options[0].height : Number(wanted);
      const option = options.find((entry) => entry.height <= height) ?? options[options.length - 1];
      await startDownload(props.target, option.height);
      notify(t("downloads.started"));
    } catch (error) {
      notify((error as Error).message, 3500);
    }
  };

  const label = () => {
    const entry = record();
    if (!entry) return t("downloads.download");
    if (entry.state === "done") return t("downloads.downloaded");
    if (entry.state === "failed") return t("downloads.failedShort");
    if (entry.state === "paused") return t("downloads.pausedShort", { percent: progress() });
    return t("downloads.progress", { percent: progress() });
  };

  return (
    <Show when={supportsDownloads()}>
      <Show
        when={record()}
        fallback={
          <button
            class={props.compact ? "icon-btn download-mini" : "btn btn-ghost"}
            aria-label={
              props.compact
                ? t("downloads.downloadThis", { title: props.target.label ?? props.target.title })
                : undefined
            }
            onClick={(event) => {
              event.stopPropagation();
              void begin();
            }}
          >
            <DownloadIcon />
            <Show when={!props.compact}>{label()}</Show>
          </button>
        }
      >
        <A
          class={props.compact ? "icon-btn download-mini" : "btn btn-ghost"}
          href="/downloads"
          data-state={record()!.state}
          aria-label={props.compact ? label() : undefined}
          onClick={(event) => event.stopPropagation()}
        >
          <Show
            when={record()!.state === "done"}
            fallback={<span class="download-ring" style={{ "--p": `${progress()}%` }} />}
          >
            <Check />
          </Show>
          <Show when={!props.compact}>{label()}</Show>
        </A>
      </Show>
      <Show when={picking()}>
        <QualityDialog
          target={props.target}
          runtime={props.runtime}
          onClose={() => setPicking(false)}
          onPick={(option) => {
            setPicking(false);
            void startDownload(props.target, option.height)
              .then(() => notify(t("downloads.started")))
              .catch((error: Error) => notify(error.message, 3500));
          }}
        />
      </Show>
    </Show>
  );
}

/** "Download season": every listed episode, one quality, one after another. */
export function DownloadSeason(props: { targets: DownloadTarget[]; runtime?: number | null }) {
  const [picking, setPicking] = createSignal(false);
  const left = () => props.targets.filter((target) => downloadOf(downloadId(target))?.state !== "done");
  return (
    <Show when={supportsDownloads() && props.targets.length > 1}>
      <button
        class="btn btn-ghost season-download"
        disabled={!left().length}
        onClick={() => {
          if (!needAccount()) setPicking(true);
        }}
      >
        <DownloadIcon /> {left().length ? t("downloads.season") : t("downloads.seasonDone")}
      </button>
      <Show when={picking()}>
        <QualityDialog
          target={left()[0] ?? props.targets[0]}
          runtime={props.runtime}
          count={left().length}
          onClose={() => setPicking(false)}
          onPick={(option) => {
            setPicking(false);
            // An episode without that quality gets the nearest lower one (see chooseVariant).
            void startMany(left(), option.height).then(() =>
              notify(t("downloads.startedMany", { count: left().length })),
            );
          }}
        />
      </Show>
    </Show>
  );
}
