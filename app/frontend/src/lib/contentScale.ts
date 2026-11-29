import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { uiStorage } from "./storage";

// Масштаб содержимого (просьба 29.11: «на планшете места много, хочу крупнее;
// чтобы сам интерфейс не менялся, а всё, что внутри, увеличивалось»).
//
// Это настройка устройства, а не заметки: живёт в localStorage рядом с шириной
// текста. Браузерный zoom не годится — он увеличивает и шапку, и панели, а в
// установленном приложении (standalone) на телефоне его нет вовсе. Поэтому
// масштабируем сами и только тело: текст — размером шрифта, карточки и
// таблицы — CSS zoom (см. index.css, блок «Масштаб содержимого»).
//
// Шаги, а не плавная шкала: текст при смене размера переверстывается, и на
// плавной шкале под пальцами всё дрожит.
export const SCALE_STEPS = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2] as const;
export const DEFAULT_SCALE = 1;

export function nearestStep(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SCALE;
  let best: number = SCALE_STEPS[0];
  for (const s of SCALE_STEPS) {
    if (Math.abs(s - value) < Math.abs(best - value)) best = s;
  }
  return best;
}

export function stepScale(current: number, direction: 1 | -1): number {
  const i = SCALE_STEPS.indexOf(nearestStep(current) as (typeof SCALE_STEPS)[number]);
  return SCALE_STEPS[Math.min(SCALE_STEPS.length - 1, Math.max(0, i + direction))];
}

export const canGrow = (scale: number): boolean => scale < SCALE_STEPS[SCALE_STEPS.length - 1];
export const canShrink = (scale: number): boolean => scale > SCALE_STEPS[0];
export const formatPercent = (scale: number): string => `${Math.round(scale * 100)}%`;

// Один источник на всё приложение: кнопка «Aa» в шапке, её плашка, щипок
// и график внутри заметки должны видеть одно и то же значение сразу, без
// проброса пропсов через редактор и его node view.
let current: number | null = null;
const listeners = new Set<() => void>();

export function getContentScale(): number {
  if (current === null) current = nearestStep(uiStorage.getContentScale());
  return current;
}

export function setContentScale(value: number): void {
  const next = nearestStep(value);
  if (next === getContentScale()) return;
  current = next;
  uiStorage.setContentScale(next);
  // Подписчики зовутся синхронно, ДО перерисовки React: useScaleScrollAnchor
  // успевает запомнить, какой абзац был вверху экрана при старом размере.
  listeners.forEach((fn) => fn());
}

export function subscribeContentScale(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useContentScale(): number {
  return useSyncExternalStore(subscribeContentScale, getContentScale, () => DEFAULT_SCALE);
}

// Только для тестов: модуль держит значение между тестами одного файла.
export function resetContentScaleForTests(): void {
  current = null;
}

const BADGE_MS = 900;
// Колесо мыши даёт ~100 за щелчок, тачпад — десятки мелких событий на один
// жест. Копим до порога, иначе один щипок на тачпаде пролетает всю шкалу.
const WHEEL_THRESHOLD = 60;

/**
 * Жесты над телом заметки: щипок двумя пальцами и Ctrl/⌘ + колесо (он же
 * щипок на тачпаде ноутбука — браузер присылает его как wheel с ctrlKey).
 * Возвращает true, пока жест идёт и чуть после — чтобы показать плашку с
 * процентом. `ready` — контейнер появляется в DOM не с первого рендера.
 */
export function useZoomGestures(ref: RefObject<HTMLElement>, ready: boolean): boolean {
  const [active, setActive] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!ready || !el) return;

    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    const flash = () => {
      setActive(true);
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => setActive(false), BADGE_MS);
    };

    let pinching = false;
    let startDistance = 0;
    let startScale = DEFAULT_SCALE;
    const distance = (touches: TouchList) =>
      Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) {
        pinching = false;
        return;
      }
      pinching = true;
      startDistance = distance(e.touches);
      startScale = getContentScale();
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!pinching || e.touches.length !== 2 || startDistance <= 0) return;
      // Иначе браузер (там, где щипок ему разрешён) увеличит всю страницу.
      e.preventDefault();
      setContentScale(startScale * (distance(e.touches) / startDistance));
      flash();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinching = false;
    };

    let wheelSum = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      wheelSum += e.deltaY;
      if (Math.abs(wheelSum) < WHEEL_THRESHOLD) return;
      setContentScale(stepScale(getContentScale(), wheelSum < 0 ? 1 : -1));
      wheelSum = 0;
      flash();
    };

    // passive: false — без этого preventDefault в touchmove/wheel молча не
    // работает (браузеры по умолчанию считают такие слушатели пассивными).
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      if (hideTimer) clearTimeout(hideTimer);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("wheel", onWheel);
    };
  }, [ref, ready]);

  return active;
}

/**
 * При смене размера текст переверстывается, и то, что читал человек, уезжает
 * вверх или вниз на несколько экранов. Запоминаем блок у верхней кромки до
 * смены и возвращаем его на то же место после.
 */
export function useScaleScrollAnchor(ref: RefObject<HTMLElement>, scale: number, blocksSelector = ".ProseMirror"): void {
  const anchor = useRef<{ el: Element; offset: number } | null>(null);

  useEffect(
    () =>
      subscribeContentScale(() => {
        const container = ref.current;
        const root = container?.querySelector(blocksSelector);
        anchor.current = null;
        if (!container || !root || container.scrollTop <= 0) return;
        const top = container.getBoundingClientRect().top;
        for (const el of Array.from(root.children)) {
          const rect = el.getBoundingClientRect();
          if (rect.bottom > top) {
            anchor.current = { el, offset: rect.top - top };
            return;
          }
        }
      }),
    [ref, blocksSelector],
  );

  useLayoutEffect(() => {
    const container = ref.current;
    const saved = anchor.current;
    anchor.current = null;
    if (!container || !saved || !saved.el.isConnected) return;
    const now = saved.el.getBoundingClientRect().top - container.getBoundingClientRect().top;
    container.scrollTop += now - saved.offset;
  }, [ref, scale]);
}
