import { NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";
import { Check, FileText, Film, Image as ImageIcon, Music, RotateCw, TriangleAlert, X } from "lucide-react";
import { useEffect } from "react";
import { t } from "../i18n";
import { uploadQueue, useUploadTask } from "../lib/uploadQueue";
import { uploadFraction, uploadPercent, uploadStatusText } from "../lib/uploadView";
import Spinner from "./Spinner";
import UploadProgressBar from "./UploadProgressBar";

function FileIcon({ type }: { type: string }) {
  if (type.startsWith("video/")) return <Film size={18} aria-hidden />;
  if (type.startsWith("audio/")) return <Music size={18} aria-hidden />;
  if (type.startsWith("image/")) return <ImageIcon size={18} aria-hidden />;
  return <FileText size={18} aria-hidden />;
}

// Карточка файла, пока он загружается: стоит в заметке на месте будущего
// вложения. Саму загрузку ведёт очередь (lib/uploadQueue.ts), карточка —
// только её вид в этой заметке; ушли из заметки и вернулись — карточка
// появляется снова, с тем же прогрессом.
export default function UploadPlaceholderCard({ node, editor }: NodeViewProps) {
  const { tempId, filename } = node.attrs as { tempId?: string | null; filename?: string };
  const task = useUploadTask(tempId);
  const canceled = !task && !!tempId && uploadQueue.wasCanceled(tempId);
  const finished = task?.status === "done";

  // Убирает ИМЕННО свою карточку, найдя её в текущем документе по tempId.
  // Не deleteNode() из пропсов: тот удаляет «то, что стоит на моей
  // позиции», а к этому моменту карточку уже могло заменить готовое
  // вложение — и удалилось бы оно.
  function removeSelf() {
    if (!tempId) return;
    const { state, view } = editor;
    let range: { from: number; to: number } | null = null;
    state.doc.descendants((n, pos) => {
      if (range) return false;
      if (n.type.name === "uploadPlaceholder" && n.attrs.tempId === tempId) {
        range = { from: pos, to: pos + n.nodeSize };
        return false;
      }
    });
    const found = range as { from: number; to: number } | null;
    if (found) view.dispatch(state.tr.delete(found.from, found.to).setMeta("addToHistory", false));
  }

  // Загрузку отменили с общей панели, или файл в заметку дописал сервер
  // (заметка была закрыта или не готова) — карточке больше нечего показывать.
  useEffect(() => {
    if (canceled || finished) removeSelf();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canceled, finished]);

  const actionBtn =
    "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-subtle transition-colors hover:bg-muted-hover hover:text-primary";

  // Загрузка идёт не в этой вкладке: карточку видит другой участник
  // заметки. Прогресса у нас нет — только сам факт.
  if (!task) {
    return (
      <NodeViewWrapper as="div" className="my-1.5" contentEditable={false}>
        <div className="flex max-w-md items-center gap-3 rounded-2xl bg-muted px-3.5 py-3 text-sm text-subtle">
          <Spinner size={16} />
          <span className="min-w-0 flex-1 truncate">
            {filename ? t("uploads.foreign", { name: filename }) : t("uploads.foreignNoName")}
          </span>
          <button
            type="button"
            title={t("uploads.remove")}
            aria-label={t("uploads.remove")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={removeSelf}
            className={actionBtn}
          >
            <X size={16} />
          </button>
        </div>
      </NodeViewWrapper>
    );
  }

  const failed = task.status === "error";
  const percent = uploadPercent(task);
  return (
    <NodeViewWrapper as="div" className="my-1.5" contentEditable={false}>
      <div data-upload-status={task.status} className="max-w-md rounded-2xl bg-muted p-3.5">
        <div className="flex items-center gap-3">
          <span
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
              failed ? "bg-danger-soft text-danger" : "bg-brand-soft text-brand-text"
            }`}
          >
            {failed ? <TriangleAlert size={18} aria-hidden /> : finished ? <Check size={18} aria-hidden /> : <FileIcon type={task.file.type} />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-bold text-primary">{task.file.name}</div>
            <div className={`text-xs font-semibold tabular-nums ${failed ? "text-danger" : "text-subtle"}`}>
              {uploadStatusText(task)}
            </div>
          </div>
          {percent && <span className="shrink-0 text-sm font-extrabold tabular-nums text-primary">{percent}</span>}
          {failed && task.canRetry && (
            <button
              type="button"
              title={t("uploads.retry")}
              aria-label={t("uploads.retry")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => uploadQueue.retry(task.id)}
              className={actionBtn}
            >
              <RotateCw size={16} />
            </button>
          )}
          {!finished && (
            <button
              type="button"
              title={failed ? t("uploads.remove") : t("uploads.cancel")}
              aria-label={failed ? t("uploads.remove") : t("uploads.cancel")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => uploadQueue.cancel(task.id)}
              className={actionBtn}
            >
              <X size={16} />
            </button>
          )}
        </div>
        <div className="mt-3">
          <UploadProgressBar fraction={uploadFraction(task)} paused={failed} />
        </div>
      </div>
    </NodeViewWrapper>
  );
}
