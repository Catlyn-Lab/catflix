import { useNavigate } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import {
  defaultQuality,
  deleteAll,
  deleteDownload,
  downloads,
  pauseDownload,
  resumeDownload,
  setDefaultQuality,
  startDownload,
  storageEstimate,
  supportsDownloads,
  type DownloadRecord,
} from "../lib/downloads";
import { resolutionLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { bytesLabel, DownloadIcon, QualityDialog } from "../components/Download";
import { Close, Empty, notify, Pause, Play } from "../components/ui";

const QUALITIES = ["ask", "best", "1080", "720", "480"];

/** `#/downloads`: what is kept on this device to watch offline. */
export default function Downloads() {
  const navigate = useNavigate();
  const [space, spaceCtl] = createResource(storageEstimate);
  const [quality, setQuality] = createSignal(defaultQuality());
  const [again, setAgain] = createSignal<DownloadRecord | null>(null);

  const watch = (record: DownloadRecord) =>
    navigate(
      record.kind === "movie"
        ? `/watch/movie/${record.titleId}`
        : `/watch/episode/${record.kind}/${record.titleId}/${record.season ?? 1}/${record.episode ?? 1}`,
    );

  const percent = (record: DownloadRecord) =>
    record.state === "done" ? 100 : record.total ? Math.floor((record.done / record.total) * 100) : 0;

  const status = (record: DownloadRecord) => {
    switch (record.state) {
      case "done":
        return [record.height ? resolutionLabel(record.height) : "", bytesLabel(record.bytes)]
          .filter(Boolean)
          .join(" · ");
      case "downloading":
        return t("downloads.progressOf", {
          percent: percent(record),
          size: bytesLabel(record.estimate) || "…",
        });
      case "queued":
        return t("downloads.queued");
      case "paused":
        return t("downloads.paused", { percent: percent(record) });
      default:
        return record.error ?? t("downloads.failedShort");
    }
  };

  const remove = async (record: DownloadRecord) => {
    await deleteDownload(record.id);
    notify(t("downloads.deleted"));
    void spaceCtl.refetch();
  };

  return (
    <div class="wrap">
      <header class="page-head">
        <h1>{t("downloads.title")}</h1>
        <label class="downloads-pref">
          <span>{t("downloads.defaultQuality")}</span>
          <select
            value={quality()}
            onChange={(event) => {
              setQuality(event.currentTarget.value);
              setDefaultQuality(event.currentTarget.value);
            }}
          >
            <For each={QUALITIES}>
              {(value) => (
                <option value={value}>
                  {value === "ask"
                    ? t("downloads.askEachTime")
                    : value === "best"
                      ? t("downloads.best")
                      : `${value}p`}
                </option>
              )}
            </For>
          </select>
        </label>
      </header>

      <Show when={supportsDownloads()} fallback={<Empty title={t("downloads.unsupported")} />}>
        <p class="result-count">
          {t("downloads.storage", {
            used: bytesLabel(space()?.used ?? 0) || "0 MB",
            free: bytesLabel(space()?.free ?? 0) || "—",
          })}
        </p>
        <Show
          when={downloads().length}
          fallback={<Empty title={t("downloads.emptyTitle")} hint={t("downloads.emptyHint")} />}
        >
          <ul class="download-list">
            <For each={downloads()}>
              {(record) => (
                <li class="download-row" data-state={record.state}>
                  <button
                    class="download-art"
                    disabled={record.state !== "done"}
                    aria-label={t("downloads.play", { title: record.title })}
                    onClick={() => watch(record)}
                  >
                    <Show when={record.poster}>
                      <img src={record.poster!} alt="" loading="lazy" />
                    </Show>
                    <Show when={record.state === "done"}>
                      <span class="still-play">
                        <Play />
                      </span>
                    </Show>
                  </button>
                  <div class="download-text">
                    <strong>{record.title}</strong>
                    <Show when={record.label}>
                      <span>{record.label}</span>
                    </Show>
                    <small>{status(record)}</small>
                    <Show when={record.state !== "done"}>
                      <div class="progress download-bar">
                        <i style={{ width: `${percent(record)}%` }} />
                      </div>
                    </Show>
                  </div>
                  <div class="download-actions">
                    <Show when={record.state === "done"}>
                      <button
                        class="icon-btn"
                        aria-label={t("downloads.play", { title: record.title })}
                        onClick={() => watch(record)}
                      >
                        <Play />
                      </button>
                      <button
                        class="icon-btn"
                        aria-label={t("downloads.again")}
                        title={t("downloads.again")}
                        onClick={() => setAgain(record)}
                      >
                        <DownloadIcon />
                      </button>
                    </Show>
                    <Show when={record.state === "downloading" || record.state === "queued"}>
                      <button
                        class="icon-btn"
                        aria-label={t("downloads.pause")}
                        onClick={() => pauseDownload(record.id)}
                      >
                        <Pause />
                      </button>
                    </Show>
                    <Show when={record.state === "paused" || record.state === "failed"}>
                      <button
                        class="icon-btn"
                        aria-label={t("downloads.resume")}
                        onClick={() => resumeDownload(record.id)}
                      >
                        <Play />
                      </button>
                    </Show>
                    <button
                      class="icon-btn"
                      aria-label={record.state === "done" ? t("downloads.delete") : t("downloads.cancel")}
                      onClick={() => void remove(record)}
                    >
                      <Close />
                    </button>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <div class="row-actions history-actions">
            <button
              class="btn btn-ghost"
              onClick={async () => {
                if (!confirm(t("downloads.deleteAllConfirm"))) return;
                await deleteAll();
                notify(t("downloads.deletedAll"));
                void spaceCtl.refetch();
              }}
            >
              {t("downloads.deleteAll")}
            </button>
          </div>
        </Show>
      </Show>

      <Show when={again()}>
        {(record) => (
          <QualityDialog
            target={record()}
            onClose={() => setAgain(null)}
            onPick={(option) => {
              setAgain(null);
              // The new copy replaces the old one (startDownload removes a copy at another height).
              void startDownload(record(), option.height).then(() => notify(t("downloads.started")));
            }}
          />
        )}
      </Show>
    </div>
  );
}
