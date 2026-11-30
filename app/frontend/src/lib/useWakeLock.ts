import { useEffect } from "react";

type Sentinel = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
};
type WakeLockApi = { request: (type: "screen") => Promise<Sentinel> };

// Экран не гаснет, пока компонент с этим хуком на экране (полный экран с
// текстом песни: руки заняты инструментом, тронуть телефон нечем).
//
// Блокировку браузер отбирает сам и молча — свернули вкладку, включилась
// экономия заряда, — а может и не дать с первого раза. Поэтому берём её
// заново каждый раз, когда вкладка снова видна, и на любое касание, если
// сейчас её нет. Там, где такого API нет вовсе (iPhone до iOS 16.4), хук
// ничего не делает: экран погаснет по настройке телефона.
export function useWakeLock(): void {
  useEffect(() => {
    const api = (navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock;
    if (!api) return;
    let sentinel: Sentinel | null = null;
    let pending = false;
    let gone = false;
    const acquire = async () => {
      if (gone || pending || (sentinel && !sentinel.released) || document.visibilityState !== "visible") return;
      pending = true;
      try {
        const next = await api.request("screen");
        if (gone) {
          void next.release().catch(() => {});
          return;
        }
        sentinel = next;
        next.addEventListener?.("release", () => {
          if (sentinel === next) sentinel = null;
        });
      } catch {
        // экономия заряда, вкладка в фоне — попробуем на следующее касание
      } finally {
        pending = false;
      }
    };
    const retry = () => void acquire();
    retry();
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("pointerdown", retry, { capture: true, passive: true });
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", retry);
      window.removeEventListener("pointerdown", retry, { capture: true });
      void sentinel?.release().catch(() => {});
      sentinel = null;
    };
  }, []);
}
