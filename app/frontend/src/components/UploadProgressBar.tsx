// Полоса загрузки — одна на карточку в заметке и на общую панель загрузок.
// fraction === null — «идёт, но доли нет» (очередь, вписывание в заметку).
export default function UploadProgressBar({
  fraction,
  tone = "brand",
  paused = false,
}: {
  fraction: number | null;
  /** brand — на светлой карточке заметки, lime — на тёмной панели. */
  tone?: "brand" | "lime";
  /** Ошибка или ожидание человека: полоса стоит, блик не бежит. */
  paused?: boolean;
}) {
  const track = tone === "lime" ? "bg-white/15" : "bg-muted-active";
  const fill = paused ? (tone === "lime" ? "bg-nav-muted" : "bg-strong") : tone === "lime" ? "bg-lime" : "bg-brand";
  const percent = fraction === null ? null : Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      className={`h-1.5 w-full overflow-hidden rounded-full ${track}`}
    >
      {percent === null ? (
        <div className={`upload-bar-waiting h-full rounded-full ${fill}`} />
      ) : (
        <div
          className={`h-full rounded-full ${fill} ${paused ? "" : "upload-bar-fill"}`}
          // Пустая полоса выглядит сломанной — оставляем видимое начало.
          style={{ width: `${Math.max(percent, 2)}%` }}
        />
      )}
    </div>
  );
}
