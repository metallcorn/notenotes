import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import {
  canGrow,
  canShrink,
  DEFAULT_SCALE,
  formatPercent,
  setContentScale,
  stepScale,
  useContentScale,
} from "../lib/contentScale";

type Tone = "light" | "dark";

/**
 * «A− 130% A+»: мельче, сброс к 100% по проценту, крупнее. Живёт во
 * всплывающей плашке под кнопкой «Aa».
 */
export function ContentScaleStepper({ tone = "light" }: { tone?: Tone }) {
  const scale = useContentScale();
  const dark = tone === "dark";
  const side = "flex h-11 w-12 shrink-0 items-center justify-center rounded-xl text-sm font-extrabold disabled:opacity-30";
  return (
    <div role="group" aria-label={t("zoom.title")} className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        title={t("zoom.smaller")}
        aria-label={t("zoom.smaller")}
        // Кнопка не должна забирать фокус у редактора: иначе на телефоне
        // при каждом нажатии прячется клавиатура, а на компе теряется курсор.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setContentScale(stepScale(scale, -1))}
        disabled={!canShrink(scale)}
        className={`${side} ${dark ? "bg-white/10 text-nav-text" : "text-secondary hover:bg-muted-hover"}`}
      >
        A−
      </button>
      <button
        type="button"
        title={t("zoom.reset")}
        aria-label={t("zoom.reset")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setContentScale(DEFAULT_SCALE)}
        className={`h-11 min-w-[64px] shrink-0 px-1 text-[15px] font-extrabold tabular-nums ${
          dark ? "text-lime" : scale === DEFAULT_SCALE ? "text-subtle" : "text-brand-text"
        }`}
      >
        {formatPercent(scale)}
      </button>
      <button
        type="button"
        title={t("zoom.larger")}
        aria-label={t("zoom.larger")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setContentScale(stepScale(scale, 1))}
        disabled={!canGrow(scale)}
        className={`${side} text-lg ${dark ? "bg-white text-black" : "text-secondary hover:bg-muted-hover"}`}
      >
        A+
      </button>
    </div>
  );
}

/**
 * Кнопка «Aa» в шапке: тап открывает под ней плашку «A− % A+». Отдельной
 * строки на экране нет (замечание к первому макету — она съедала место).
 * Если размер не 100%, кнопка подсвечена и несёт метку «+»/«−»: видно, что
 * содержимое увеличено, даже когда плашка закрыта.
 *
 * Стоит в шапке на всех ширинах, а не в панели редактора: панель на планшете
 * не помещается в строку и прокручивается, тройка оказывалась за правым
 * краем (поймано снимком e2e), а в режиме чтения панели нет вовсе.
 * `variant="pill"` — мелкая кнопка для плашки действий в шапке заметки на
 * планшете и компьютере; по умолчанию — круглая кнопка шапки телефона.
 */
export default function ContentScaleButton({
  className = "",
  variant = "header",
}: {
  className?: string;
  variant?: "header" | "pill";
}) {
  const pill = variant === "pill";
  const scale = useContentScale();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const changed = scale !== DEFAULT_SCALE;
  return (
    <div ref={rootRef} className={`relative shrink-0 ${className}`}>
      <button
        type="button"
        title={t("zoom.title")}
        aria-label={t("zoom.title")}
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
        className={`relative flex items-baseline justify-center font-extrabold leading-none ${
          pill
            ? "h-8 w-8 rounded-[10px] pt-[8px]"
            : "h-11 w-11 rounded-2xl pt-[11px] shadow-card lg:h-9 lg:w-9 lg:rounded-xl lg:pt-[9px] lg:shadow-none"
        } ${
          open
            ? "bg-accent text-on-accent"
            : changed
              ? "bg-brand-soft text-brand-text"
              : pill
                ? "text-secondary hover:bg-muted"
                : "bg-surface text-primary lg:bg-transparent lg:text-subtle lg:hover:bg-muted"
        }`}
      >
        <span aria-hidden className={pill ? "text-[10px]" : "text-[13px] lg:text-[11px]"}>A</span>
        <span aria-hidden className={pill ? "text-[15px]" : "text-[19px] lg:text-base"}>a</span>
        {changed && !open && (
          <span
            aria-hidden
            className="absolute -right-1 -top-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-lime px-1 text-[10px] font-extrabold leading-none text-on-lime"
          >
            {scale > DEFAULT_SCALE ? "+" : "−"}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 rounded-[18px] bg-nav p-1.5 shadow-nav">
          <div aria-hidden className={`absolute -top-1.5 h-3 w-3 rotate-45 rounded-[2px] bg-nav ${pill ? "right-2.5" : "right-4 lg:right-3"}`} />
          <div className="relative">
            <ContentScaleStepper tone="dark" />
          </div>
        </div>
      )}
    </div>
  );
}

/** Плашка с процентом, пока идёт щипок или Ctrl + колесо. */
export function ContentScaleBadge({ visible }: { visible: boolean }) {
  const scale = useContentScale();
  if (!visible) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-6 z-20 flex justify-center" data-testid="content-scale-badge">
      <div className="rounded-full bg-nav/90 px-4 py-2.5 text-[15px] font-extrabold tabular-nums text-nav-text shadow-nav">
        {formatPercent(scale)}
      </div>
    </div>
  );
}
