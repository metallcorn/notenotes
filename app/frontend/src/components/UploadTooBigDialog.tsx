import { t } from "../i18n";
import { formatBytes } from "../lib/format";
import { MAX_GENERIC_UPLOAD_BYTES, MAX_MEDIA_UPLOAD_BYTES, type RejectedUpload } from "../lib/uploadLimits";

// Отказ ДО отправки: файл больше предела. Раньше об этом узнавали после
// того, как он ушёл на сервер целиком, — и то если заметить ошибку.
export default function UploadTooBigDialog({
  rejected,
  someAccepted,
  onClose,
}: {
  rejected: RejectedUpload[];
  /** В той же пачке были файлы, которые прошли и уже грузятся. */
  someAccepted: boolean;
  onClose: () => void;
}) {
  return (
    <div
      className="modal-in fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
      role="alertdialog"
      aria-modal="true"
    >
      <div onClick={(e) => e.stopPropagation()} className="w-full max-w-sm rounded-3xl bg-surface p-5 shadow-xl">
        <div className="mb-3 text-[15px] font-bold leading-snug text-primary">
          {rejected.length > 1 ? t("uploads.tooBigMany") : t("uploads.tooBigOne")}
        </div>
        <ul className="mb-3 max-h-[40dvh] space-y-2 overflow-y-auto">
          {rejected.map((file, i) => (
            <li key={`${file.name}-${i}`} className="rounded-2xl bg-muted px-3.5 py-2.5">
              <div className="truncate text-sm font-bold text-primary">{file.name}</div>
              <div className="text-xs font-semibold tabular-nums text-danger">
                {t("uploads.tooBigRow", { size: formatBytes(file.size), limit: formatBytes(file.limit) })}
              </div>
            </li>
          ))}
        </ul>
        <div className="mb-5 text-sm leading-snug text-secondary">
          {t("uploads.tooBigHint", {
            media: formatBytes(MAX_MEDIA_UPLOAD_BYTES),
            generic: formatBytes(MAX_GENERIC_UPLOAD_BYTES),
          })}
          {someAccepted && <> {t("uploads.tooBigRest")}</>}
        </div>
        <div className="flex justify-end">
          <button
            autoFocus
            onClick={onClose}
            className="h-11 rounded-2xl bg-accent px-5 text-sm font-extrabold text-on-accent"
          >
            {t("uploads.ok")}
          </button>
        </div>
      </div>
    </div>
  );
}
