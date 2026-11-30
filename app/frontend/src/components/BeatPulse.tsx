import { useEffect, useRef, type CSSProperties } from "react";
import { beatAt } from "../lib/metronome";

// Вспышка метронома: элемент, который загорается на каждую долю и гаснет
// до следующей. Как он выглядит (точка, рамка по краям экрана) — решает тот,
// кто его ставит, через className.
//
// Яркость считается на каждом кадре из времени, прошедшего с пуска
// (lib/metronome.ts), и пишется прямо в стиль, мимо React: так вспышка не
// зависит ни от перерисовок панели, ни от пропущенных кадров — темп не
// уплывает, сколько бы песня ни шла.
export default function BeatPulse({
  bpm,
  active,
  className,
  style,
  testId,
}: {
  bpm: number | null | undefined;
  /** Идёт ли отсчёт. Каждый пуск начинает с удара. */
  active: boolean;
  className: string;
  /** Размеры и свечение, если они считаются на ходу. Яркость сюда не входит. */
  style?: CSSProperties;
  testId?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !active || !bpm) return;
    let raf = 0;
    let startedAt = -1;
    let shown = -1;
    const frame = (now: number) => {
      // Первый кадр после пуска и есть первый удар.
      if (startedAt < 0) startedAt = now;
      const { index, level } = beatAt(now - startedAt, bpm);
      el.style.opacity = level.toFixed(3);
      if (index !== shown) {
        shown = index;
        // Номер доли — для тестов: по нему видно, что удары идут по часам.
        el.dataset.beat = String(index);
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      el.style.opacity = "0";
      delete el.dataset.beat;
    };
  }, [bpm, active]);

  // will-change: вспышка — отдельный слой, страница под ней не перерисовывается.
  return <span ref={ref} aria-hidden data-testid={testId} className={`${className} will-change-[opacity]`} style={{ ...style, opacity: 0 }} />;
}
