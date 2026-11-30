import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

// Кнопка шага, которую можно держать: одно нажатие — один шаг, удержание —
// шаги подряд. Нужна там, где шаг мелкий, а путь длинный (темп метронома:
// со 120 до 84 — тридцать шесть нажатий).
export function useHoldRepeat(step: () => void, { delay = 400, every = 70 }: { delay?: number; every?: number } = {}) {
  const stepRef = useRef(step);
  stepRef.current = step;
  const wait = useRef<ReturnType<typeof setTimeout>>();
  const tick = useRef<ReturnType<typeof setInterval>>();

  // Отпускание ловим на окне: кнопка, упёршаяся в границу, становится
  // disabled и своего pointerup уже не получит.
  const stop = useCallback(() => {
    clearTimeout(wait.current);
    clearInterval(tick.current);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
  }, []);
  useEffect(() => stop, [stop]);

  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      stop();
      stepRef.current();
      wait.current = setTimeout(() => {
        tick.current = setInterval(() => stepRef.current(), every);
      }, delay);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    },
    // Шаг уже сделан на нажатие; щелчок без указателя — это клавиатура.
    onClick: (e: MouseEvent) => {
      if (e.detail === 0) stepRef.current();
    },
  };
}
