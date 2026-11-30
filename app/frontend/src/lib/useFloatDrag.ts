import { useRef, useState, type PointerEvent, type RefObject } from "react";
import type { FloatPos } from "./storage";

// Палец сдвинулся дальше — это перетаскивание, а не тап.
const DRAG_PX = 8;

// Плавающая плашка полного экрана: её можно утащить туда, где она не
// закрывает текст (жалоба 29.11 на отсчёт вступления: «думал, он
// плавающий»). Место — доля свободного места поля area (0…1), а не пиксели:
// за край плашка не уходит и после поворота телефона стоит там же.
//
// Короткое касание остаётся тапом (onTap). Он срабатывает на отпускание, а
// не на click: тап сразу после перетаскивания мобильный Chrome за щелчок не
// считает, и click не приходит вовсе.
export function useFloatDrag<T extends HTMLElement>({
  area,
  load,
  save,
  onTap,
}: {
  area: RefObject<HTMLElement>;
  load: () => FloatPos | null;
  save: (pos: FloatPos) => void;
  onTap?: () => void;
}) {
  const [pos, setPos] = useState<FloatPos | null>(load);
  const posRef = useRef(pos);
  // Идущее перетаскивание: где палец взял плашку и сдвинул ли её.
  const drag = useRef<{ id: number; x: number; y: number; dx: number; dy: number; moved: boolean } | null>(null);

  const onPointerDown = (e: PointerEvent<T>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: e.clientX - rect.left, dy: e.clientY - rect.top, moved: false };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // указателя уже нет — доедем без захвата
    }
  };

  const onPointerMove = (e: PointerEvent<T>) => {
    const d = drag.current;
    const field = area.current;
    if (!d || d.id !== e.pointerId || !field) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_PX) return;
    d.moved = true;
    const box = field.getBoundingClientRect();
    const rect = e.currentTarget.getBoundingClientRect();
    const along = (pointer: number, grab: number, start: number, room: number) =>
      room > 0 ? Math.min(1, Math.max(0, (pointer - grab - start) / room)) : 0.5;
    const next = {
      x: along(e.clientX, d.dx, box.left, box.width - rect.width),
      y: along(e.clientY, d.dy, box.top, box.height - rect.height),
    };
    posRef.current = next;
    setPos(next);
  };

  const onPointerUp = (e: PointerEvent<T>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.moved) {
      if (posRef.current) save(posRef.current);
      return;
    }
    if (e.type === "pointerup") onTap?.();
  };

  return { pos, handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } };
}

/** Стиль плашки по её месту в поле: доля поля минус та же доля её размера. */
export const floatStyle = (pos: FloatPos) => ({
  left: `${pos.x * 100}%`,
  top: `${pos.y * 100}%`,
  transform: `translate(${-pos.x * 100}%, ${-pos.y * 100}%)`,
});
