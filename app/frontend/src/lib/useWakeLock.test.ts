import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWakeLock } from "./useWakeLock";

// Поддельный navigator.wakeLock: считает, сколько блокировок держится.
function fakeWakeLock({ failFirst = 0 }: { failFirst?: number } = {}) {
  let refusals = failFirst;
  const held = new Set<{ released: boolean; drop: () => void }>();
  const request = vi.fn(async (type: string) => {
    expect(type).toBe("screen");
    if (refusals-- > 0) throw new DOMException("экономия заряда", "NotAllowedError");
    const listeners: (() => void)[] = [];
    const sentinel = {
      released: false,
      // Так блокировку отбирает сам браузер: вкладку свернули.
      drop: () => {
        sentinel.released = true;
        held.delete(sentinel);
        listeners.forEach((fn) => fn());
      },
      release: async () => sentinel.drop(),
      addEventListener: (_type: string, fn: () => void) => listeners.push(fn),
    };
    held.add(sentinel);
    return sentinel;
  });
  Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
  return { request, held };
}

const flush = () => act(async () => {});

let visibility: "visible" | "hidden" = "visible";
function setVisibility(state: "visible" | "hidden") {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});

afterEach(() => {
  // @ts-expect-error — убираем подделку
  delete navigator.wakeLock;
  // @ts-expect-error — возвращаем настоящее свойство прототипа
  delete document.visibilityState;
});

describe("экран не гаснет, пока открыт полный экран", () => {
  it("блокировка берётся при входе и отпускается при выходе", async () => {
    const lock = fakeWakeLock();
    const { unmount } = renderHook(() => useWakeLock());
    await flush();
    expect(lock.request).toHaveBeenCalledTimes(1);
    expect(lock.held.size).toBe(1);

    unmount();
    await flush();
    expect(lock.held.size).toBe(0);
  });

  it("лишних блокировок не копит: касания при живой блокировке её не дублируют", async () => {
    const lock = fakeWakeLock();
    renderHook(() => useWakeLock());
    await flush();
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("pointerdown"));
    await flush();
    expect(lock.request).toHaveBeenCalledTimes(1);
    expect(lock.held.size).toBe(1);
  });

  it("вкладку свернули и вернули — блокировка взята заново", async () => {
    const lock = fakeWakeLock();
    renderHook(() => useWakeLock());
    await flush();
    const first = [...lock.held][0];

    first.drop();
    setVisibility("hidden");
    await flush();
    // Пока вкладка в фоне, просить бесполезно: браузер откажет.
    expect(lock.request).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    await flush();
    expect(lock.request).toHaveBeenCalledTimes(2);
    expect(lock.held.size).toBe(1);
  });

  it("браузер отказал при входе — берём на следующее касание", async () => {
    const lock = fakeWakeLock({ failFirst: 1 });
    renderHook(() => useWakeLock());
    await flush();
    expect(lock.held.size).toBe(0);

    window.dispatchEvent(new Event("pointerdown"));
    await flush();
    expect(lock.request).toHaveBeenCalledTimes(2);
    expect(lock.held.size).toBe(1);
  });

  it("вышли раньше, чем браузер ответил, — опоздавшая блокировка не остаётся висеть", async () => {
    const lock = fakeWakeLock();
    const { unmount } = renderHook(() => useWakeLock());
    unmount();
    await flush();
    expect(lock.request).toHaveBeenCalledTimes(1);
    expect(lock.held.size).toBe(0);
  });

  it("браузер без такого API — режим работает, просто без блокировки", () => {
    expect("wakeLock" in navigator).toBe(false);
    const { unmount } = renderHook(() => useWakeLock());
    expect(() => unmount()).not.toThrow();
  });
});
