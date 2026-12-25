import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Check, ChevronDown, ChevronUp, RotateCw, TriangleAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
import { t, tn } from "../i18n";
import { isUnfinished, uploadQueue, useLeaveRequest, useUploadTasks, type UploadTask } from "../lib/uploadQueue";
import { overallFraction, uploadFraction, uploadPercent, uploadStatusText } from "../lib/uploadView";
import { useKeyboardInset } from "../lib/useKeyboardInset";
import UploadProgressBar from "./UploadProgressBar";

// Панель загрузок: видна из любого места приложения, пока хоть один файл
// не дошёл до своей заметки. Жалоба владельца 24.12: положил файл, ушёл к
// другой заметке — и загрузку стало не видно вовсе; «пускай идёт, но чтобы
// я видел, что ничего не пропало».
//
// На телефоне — плашка над нижней панелью разделов, обычным футером
// колонки (как BottomNav: ничей список не прячется под ней). На десктопе —
// плавает в правом нижнем углу. Тёмная, как панель разделов: один «этаж»
// интерфейса, не спутать с содержимым заметки.
//
// Здесь же окно «Файлы ещё загружаются» — для действий внутри приложения,
// которые оборвут загрузку (обновить страницу, выйти). Закрытие самой
// вкладки приложение перехватить своим окном не может — там браузер
// показывает собственное предупреждение (lib/uploadQueue.ts, beforeunload).
export default function UploadsDock({ onOpenNote }: { onOpenNote: (spaceId: string, itemId: string) => void }) {
  const tasks = useUploadTasks();
  const leave = useLeaveRequest();
  const qc = useQueryClient();
  const keyboardInset = useKeyboardInset();
  const [expanded, setExpanded] = useState(false);

  // Файл в закрытую заметку дописал сервер — список и кэш заметки должны
  // об этом узнать, иначе при открытии мелькнёт старое содержимое.
  useEffect(() => {
    uploadQueue.setOnAttached((item) => {
      qc.setQueryData(["item", item.id], item);
      void qc.invalidateQueries({ queryKey: ["items", item.space_id] });
    });
    return () => uploadQueue.setOnAttached(null);
  }, [qc]);

  useEffect(() => {
    if (!tasks.length) setExpanded(false);
  }, [tasks.length]);

  const active = tasks.filter(isUnfinished);
  const failed = tasks.filter((task) => task.status === "error");

  let title: string;
  if (active.length) title = tn("uploads.count", active.length);
  else if (failed.length) title = tn("uploads.failedCount", failed.length);
  else title = t("uploads.allDone");
  const fraction = active.length ? overallFraction(tasks) : 1;

  const iconBtn =
    "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-nav-muted transition-colors hover:bg-white/10 hover:text-nav-text";

  return (
    <>
      {tasks.length > 0 && (
        // iOS не сжимает раскладку под клавиатуру: плашка осталась бы под
        // ней, а панель форматирования повисла бы на её высоту выше.
        <div
          className={`shrink-0 px-4 pb-2 lg:fixed lg:bottom-5 lg:right-5 lg:z-40 lg:block lg:w-[360px] lg:p-0 ${
            keyboardInset > 0 ? "hidden" : ""
          }`}
        >
          <section
            aria-label={t("uploads.dockLabel")}
            data-testid="uploads-dock"
            className="row-fade-in mx-auto max-w-md overflow-hidden rounded-3xl bg-nav text-nav-text shadow-nav lg:max-w-none"
          >
            {expanded && (
              <ul className="max-h-[40dvh] space-y-3 overflow-y-auto px-4 pb-1 pt-4">
                {tasks.map((task) => (
                  <DockRow key={task.id} task={task} iconBtn={iconBtn} onOpenNote={onOpenNote} />
                ))}
              </ul>
            )}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              title={expanded ? t("uploads.collapse") : t("uploads.expand")}
              className="flex w-full items-center gap-3 px-4 py-3 text-left"
            >
              <span
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  active.length ? "bg-lime text-on-lime" : failed.length ? "bg-danger text-white" : "bg-lime text-on-lime"
                }`}
              >
                {active.length ? (
                  <ArrowUp size={18} strokeWidth={2.6} aria-hidden />
                ) : failed.length ? (
                  <TriangleAlert size={17} aria-hidden />
                ) : (
                  <Check size={18} strokeWidth={2.6} aria-hidden />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-extrabold">{title}</span>
                  {active.length > 0 && (
                    <span className="shrink-0 text-sm font-extrabold tabular-nums">{Math.round(fraction * 100)}%</span>
                  )}
                </span>
                {active.length > 0 && failed.length > 0 && (
                  <span className="block truncate text-xs font-semibold text-nav-muted">
                    {tn("uploads.failedCount", failed.length)}
                  </span>
                )}
                <span className="mt-1.5 block">
                  <UploadProgressBar fraction={fraction} tone="lime" paused={!active.length} />
                </span>
              </span>
              {expanded ? (
                <ChevronDown size={18} className="shrink-0 text-nav-muted" aria-hidden />
              ) : (
                <ChevronUp size={18} className="shrink-0 text-nav-muted" aria-hidden />
              )}
            </button>
          </section>
        </div>
      )}

      {leave && (
        <div
          className="modal-in fixed inset-0 z-[120] flex items-center justify-center bg-black/45 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-label={t("uploads.leaveTitle")}
          data-testid="uploads-leave-guard"
        >
          <div className="w-full max-w-sm rounded-3xl bg-surface p-5 shadow-xl">
            <div className="mb-2 text-[15px] font-bold leading-snug text-primary">{t("uploads.leaveTitle")}</div>
            <div className="mb-4 text-sm leading-snug text-secondary">
              {leave.kind === "logout" ? t("uploads.leaveLogout") : t("uploads.leaveReload")}
            </div>
            <div className="mb-5 rounded-2xl bg-muted px-3.5 py-3">
              <div className="mb-2 flex items-baseline gap-2 text-sm font-bold text-primary">
                <span className="min-w-0 flex-1 truncate">{tn("uploads.count", active.length)}</span>
                <span className="shrink-0 tabular-nums">{Math.round(fraction * 100)}%</span>
              </div>
              <UploadProgressBar fraction={fraction} />
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                onClick={() => uploadQueue.confirmLeave()}
                className="h-11 rounded-2xl px-4 text-sm font-bold text-danger hover:bg-danger-soft"
              >
                {leave.kind === "logout" ? t("uploads.leaveConfirmLogout") : t("uploads.leaveConfirmReload")}
              </button>
              <button
                autoFocus
                onClick={() => uploadQueue.dismissLeave()}
                className="h-11 rounded-2xl bg-accent px-5 text-sm font-extrabold text-on-accent"
              >
                {t("uploads.leaveStay")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function DockRow({
  task,
  iconBtn,
  onOpenNote,
}: {
  task: UploadTask;
  iconBtn: string;
  onOpenNote: (spaceId: string, itemId: string) => void;
}) {
  const failed = task.status === "error";
  const finished = task.status === "done";
  const percent = uploadPercent(task);
  return (
    <li data-upload-status={task.status}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-bold">{task.file.name}</div>
          <button
            type="button"
            onClick={() => onOpenNote(task.spaceId, task.itemId)}
            title={t("uploads.openNote")}
            className="block max-w-full truncate text-left text-xs font-semibold text-nav-muted underline decoration-white/25 underline-offset-2 hover:text-nav-text"
          >
            {task.itemTitle || t("uploads.untitledNote")}
          </button>
        </div>
        {failed && task.canRetry && (
          <button
            type="button"
            title={t("uploads.retry")}
            aria-label={t("uploads.retry")}
            onClick={() => uploadQueue.retry(task.id)}
            className={iconBtn}
          >
            <RotateCw size={15} />
          </button>
        )}
        {!finished && (
          <button
            type="button"
            title={failed ? t("uploads.remove") : t("uploads.cancel")}
            aria-label={failed ? t("uploads.remove") : t("uploads.cancel")}
            onClick={() => uploadQueue.cancel(task.id)}
            className={iconBtn}
          >
            <X size={15} />
          </button>
        )}
      </div>
      <div className={`mt-1 flex items-baseline gap-2 text-xs font-semibold tabular-nums ${failed ? "text-[#ff8f8f]" : "text-nav-muted"}`}>
        <span className="min-w-0 flex-1">{uploadStatusText(task)}</span>
        {percent && <span className="shrink-0 text-nav-text">{percent}</span>}
      </div>
      <div className="mt-1.5">
        <UploadProgressBar fraction={uploadFraction(task)} tone="lime" paused={failed} />
      </div>
    </li>
  );
}
