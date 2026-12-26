import { useEffect, useRef, useState, type CSSProperties } from "react";

// Реальный найденный баг: pointermove у браузера срабатывает просто при
// наведении курсора на элемент, независимо от того, зажата ли кнопка —
// без явного флага "идёт перетаскивание" ресайз запускался от одного
// ховера мышкой над полоской (реальная жалоба). drag.active выставляется
// только в pointerdown и снимается в pointerup — onPointerMove до/после
// перетаскивания не делает вообще ничего.
export function useResizeHandle({
  width,
  collapsed,
  min,
  max,
  onResize,
}: {
  width: number;
  collapsed: boolean;
  min: number;
  max: number;
  onResize: (next: number) => void;
}) {
  const drag = useRef({ active: false, startX: 0, startWidth: 0 });

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (collapsed) return;
    drag.current = { active: true, startX: e.clientX, startWidth: width };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag.current.active) return;
    const dx = e.clientX - drag.current.startX;
    onResize(Math.min(max, Math.max(min, drag.current.startWidth + dx)));
  }
  function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag.current.active) return;
    drag.current.active = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  }

  return { onPointerDown, onPointerMove, onPointerUp };
}

export const COLLAPSE_MS = 180;

// Ширина сворачиваемой панели вместе с тем, что с её содержимым делать,
// пока она свёрнута или едет.
//
// Реальная жалоба: боковую панель свернули — аватар, имя и колокольчик
// легли поверх списка заметок. Ширина становилась нулём, а содержимое
// ничем не обрезалось: overflow-x-hidden отсюда убрали раньше, потому что
// он превращал overflow-y в auto и резал всплывающие меню по вертикали.
//
// - overflow-x: clip, а не hidden — clip вторую ось не трогает, меню
//   по-прежнему вылезают вверх и вниз. И только пока панель свёрнута или
//   едет: у развёрнутой меню вправе выйти и вбок.
// - visibility: hidden у свёрнутой (после анимации, иначе содержимое
//   исчезло бы раньше, чем панель уехала) — чтобы Tab не заходил в
//   невидимые кнопки.
export function useCollapsibleWidth(collapsed: boolean, width: number): CSSProperties {
  const [seen, setSeen] = useState(collapsed);
  const [moving, setMoving] = useState(false);
  // Сравнение в рендере, а не в эффекте: эффект отработал бы после
  // отрисовки, и на кадр содержимое всё равно вылезло бы.
  if (seen !== collapsed) {
    setSeen(collapsed);
    setMoving(true);
  }
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(() => setMoving(false), COLLAPSE_MS + 40);
    return () => clearTimeout(timer);
  }, [moving, collapsed]);

  return {
    width: collapsed ? 0 : width,
    transition: `width ${COLLAPSE_MS}ms ease-out`,
    overflowX: collapsed || moving ? "clip" : undefined,
    visibility: collapsed && !moving ? "hidden" : undefined,
  };
}
