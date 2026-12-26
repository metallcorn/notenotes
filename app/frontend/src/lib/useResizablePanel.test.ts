import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLAPSE_MS, useCollapsibleWidth } from "./useResizablePanel";

describe("сворачиваемая панель", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const settle = () => act(() => void vi.advanceTimersByTime(COLLAPSE_MS + 50));

  it("развёрнутая ничего не обрезает — меню вправе выйти за её край", () => {
    const { result } = renderHook(() => useCollapsibleWidth(false, 260));

    expect(result.current.width).toBe(260);
    expect(result.current.overflowX).toBeUndefined();
    expect(result.current.visibility).toBeUndefined();
  });

  it("свёрнутая обрезает содержимое сразу, а прячет — когда доехала", () => {
    const { result, rerender } = renderHook(({ collapsed }) => useCollapsibleWidth(collapsed, 260), {
      initialProps: { collapsed: false },
    });

    rerender({ collapsed: true });
    expect(result.current.width).toBe(0);
    expect(result.current.overflowX).toBe("clip");
    expect(result.current.visibility).toBeUndefined();

    settle();
    expect(result.current.overflowX).toBe("clip");
    expect(result.current.visibility).toBe("hidden");
  });

  it("при разворачивании обрезает, пока едет, потом отпускает", () => {
    const { result, rerender } = renderHook(({ collapsed }) => useCollapsibleWidth(collapsed, 260), {
      initialProps: { collapsed: true },
    });
    expect(result.current.visibility).toBe("hidden");

    rerender({ collapsed: false });
    expect(result.current.width).toBe(260);
    expect(result.current.overflowX).toBe("clip");
    expect(result.current.visibility).toBeUndefined();

    settle();
    expect(result.current.overflowX).toBeUndefined();
  });

  it("открытая свёрнутой с самого начала — спрятана без анимации", () => {
    const { result } = renderHook(() => useCollapsibleWidth(true, 260));

    expect(result.current.width).toBe(0);
    expect(result.current.overflowX).toBe("clip");
    expect(result.current.visibility).toBe("hidden");
  });
});
