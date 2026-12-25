// Как загрузка описывается словами — одинаково на карточке в заметке и на
// общей панели (иначе в двух местах про один файл написано по-разному).
import { t } from "../i18n";
import { formatBytes } from "./format";
import type { UploadTask } from "./uploadQueue";

export function uploadStatusText(task: UploadTask): string {
  if (task.status === "error") return task.error ?? t("uploads.errorUnknown");
  if (task.status === "done") return t("uploads.done");
  if (task.status === "attaching") return t("uploads.attaching");
  if (task.status === "waiting") return t("uploads.waiting");
  if (task.retrying) return t("uploads.retrying");
  if (task.status === "queued") return `${t("uploads.queued")} · ${formatBytes(task.file.size)}`;
  return t("uploads.progress", {
    done: formatBytes(task.file.size * task.progress),
    total: formatBytes(task.file.size),
  });
}

/** Доля для полосы; null — идёт, но доли нет. */
export function uploadFraction(task: UploadTask): number | null {
  if (task.status === "uploading") return task.progress;
  if (task.status === "done" || task.status === "waiting") return 1;
  if (task.status === "error") return task.uploaded ? 1 : task.progress;
  return null;
}

export function uploadPercent(task: UploadTask): string | null {
  return task.status === "uploading" ? `${Math.round(task.progress * 100)}%` : null;
}

/** Общая доля по весу файлов: один большой файл не «догоняется» десятью мелкими. */
export function overallFraction(tasks: UploadTask[]): number {
  const counted = tasks.filter((task) => task.status !== "error");
  const total = counted.reduce((sum, task) => sum + task.file.size, 0);
  if (!total) return 0;
  const done = counted.reduce(
    (sum, task) => sum + task.file.size * (task.status === "queued" ? 0 : task.status === "uploading" ? task.progress : 1),
    0,
  );
  return done / total;
}
