import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerSettings } from "../lib/player";
import ReaderMode from "./ReaderMode";

// Геометрию, прокрутку и вспышку проверяют настоящие браузеры
// (e2e/reader.spec.ts). Здесь — то, что от экрана не зависит: как правка
// темпа меняет времена при «скорости по темпу» и что уходит на сохранение.

function open(settings: PlayerSettings, shared = true) {
  const onSave = vi.fn();
  const scrollRef = createRef<HTMLDivElement>();
  const view = render(
    <>
      <div ref={scrollRef} />
      <ReaderMode scrollRef={scrollRef} title="Песня" settings={settings} onSave={onSave} shared={shared} onExit={() => {}} />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Настроить прокрутку" }));
  return { onSave, ...view };
}

const value = (testId: string) => screen.getByTestId(testId).textContent;
// Щелчок без указателя — так шагает клавиатура; шаг один, как и у касания.
const press = (name: string, times = 1) => {
  for (let i = 0; i < times; i++) fireEvent.click(screen.getByRole("button", { name }));
};
const saved = (onSave: ReturnType<typeof vi.fn>) => {
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  return onSave.mock.calls.at(-1)?.[0];
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("скорость текста: по времени или по темпу", () => {
  it("по времени (как было): темп меняется, времена стоят", () => {
    const { onSave } = open({ intro: 15, duration: 210, bpm: 120 });
    expect(screen.getByRole("button", { name: "По времени" })).toHaveAttribute("aria-pressed", "true");
    press("Темп медленнее", 20);
    expect(value("reader-tempo-value")).toBe("100");
    expect(value("reader-intro-value")).toBe("0:15");
    expect(value("reader-total-value")).toBe("3:30");
    expect(saved(onSave)).toEqual({ intro: 15, duration: 210, bpm: 100 });
  });

  it("по темпу: медленнее темп — дольше и вступление, и песня; обратно — как было", () => {
    const { onSave } = open({ intro: 15, duration: 210, bpm: 120 });
    press("По темпу");
    expect(screen.getByRole("button", { name: "По темпу" })).toHaveAttribute("aria-pressed", "true");
    // Само переключение времена не трогает.
    expect(value("reader-total-value")).toBe("3:30");
    expect(saved(onSave)).toEqual({ intro: 15, duration: 210, bpm: 120, by_tempo: true });

    press("Темп медленнее", 36);
    expect(value("reader-tempo-value")).toBe("84");
    expect(value("reader-intro-value")).toBe("0:21");
    expect(value("reader-total-value")).toBe("5:00");
    expect(saved(onSave)).toEqual({ intro: 21, duration: 300, bpm: 84, by_tempo: true });

    press("Темп быстрее", 36);
    expect(value("reader-tempo-value")).toBe("120");
    expect(value("reader-intro-value")).toBe("0:15");
    expect(value("reader-total-value")).toBe("3:30");
    expect(saved(onSave)).toEqual({ intro: 15, duration: 210, bpm: 120, by_tempo: true });
  });

  it("по темпу: поправили время руками — дальше темп считает уже от него", () => {
    const { onSave } = open({ intro: 0, duration: 200, bpm: 100, by_tempo: true });
    press("Темп медленнее", 20); // 80 уд/мин → 250 с
    expect(value("reader-total-value")).toBe("4:10");
    press("Песня длиннее"); // 255 с при 80 уд/мин — новая точка отсчёта
    expect(value("reader-total-value")).toBe("4:15");
    press("Темп быстрее", 20); // 100 уд/мин → 255 × 80/100 = 204 с, а не прежние 200
    expect(value("reader-tempo-value")).toBe("100");
    expect(value("reader-total-value")).toBe("3:24");
    expect(saved(onSave)).toEqual({ intro: 0, duration: 204, bpm: 100, by_tempo: true });
  });

  it("по темпу без темпа: подсказка, первый темп времена не меняет, «Без темпа» — тоже", () => {
    const { onSave } = open({ intro: 15, duration: 210, by_tempo: true });
    expect(screen.getByTestId("reader-speed-hint")).toHaveTextContent("сначала задайте темп");
    press("Темп быстрее");
    expect(value("reader-tempo-value")).toBe("120");
    expect(value("reader-total-value")).toBe("3:30");
    expect(screen.getByTestId("reader-speed-hint")).toHaveTextContent("меняете темп");
    press("Темп быстрее", 20);
    expect(value("reader-total-value")).toBe("3:00");
    press("Без темпа");
    expect(value("reader-tempo-value")).toBe("—");
    expect(value("reader-total-value")).toBe("3:00");
    expect(saved(onSave)).toEqual({ intro: 13, duration: 180, by_tempo: true });
  });

  it("обратно «По времени» — выбор из настройки исчезает, времена остаются", () => {
    const { onSave } = open({ intro: 15, duration: 210, bpm: 120, by_tempo: true });
    press("Темп быстрее", 20);
    press("По времени");
    press("Темп быстрее", 20);
    expect(value("reader-tempo-value")).toBe("160");
    expect(value("reader-total-value")).toBe("3:00");
    expect(saved(onSave)).toEqual({ intro: 13, duration: 180, bpm: 160 });
  });

  it("настройку поменяли с другого устройства — темп считает от пришедшей", () => {
    const { onSave, rerender } = open({ intro: 0, duration: 200, bpm: 100, by_tempo: true });
    press("Темп медленнее", 20);
    expect(saved(onSave)).toEqual({ intro: 0, duration: 250, bpm: 80, by_tempo: true });
    const scrollRef = createRef<HTMLDivElement>();
    rerender(
      <>
        <div ref={scrollRef} />
        <ReaderMode
          scrollRef={scrollRef}
          title="Песня"
          settings={{ intro: 0, duration: 300, bpm: 60, by_tempo: true }}
          onSave={onSave}
          shared
          onExit={() => {}}
        />
      </>,
    );
    expect(value("reader-total-value")).toBe("5:00");
    press("Темп быстрее", 60); // 120 уд/мин — вдвое быстрее пришедших 60
    expect(value("reader-total-value")).toBe("2:30");
  });
});

describe("вид метронома — выбор устройства", () => {
  it("размер точки и скругление рамки запоминаются на устройстве, а не у заметки", () => {
    const { onSave, unmount } = open({ intro: 15, duration: 210, bpm: 120 });
    press("Точка");
    expect(value("reader-dot-size-value")).toBe("100%");
    press("Точка больше", 2);
    expect(value("reader-dot-size-value")).toBe("150%");
    expect(screen.getByTestId("reader-beat-dot")).toHaveStyle({ width: "72px", height: "72px" });

    press("Края экрана");
    expect(value("reader-corner-value")).toBe("0"); // не тач-экран — углы прямые
    press("Углы круглее", 6);
    expect(value("reader-corner-value")).toBe("24");
    expect(screen.getByTestId("reader-beat-edge")).toHaveStyle({ borderRadius: "24px" });

    expect(saved(onSave)).toBeUndefined();
    unmount();
    expect(onSave).not.toHaveBeenCalled();

    open({ intro: 15, duration: 210, bpm: 120 });
    expect(value("reader-corner-value")).toBe("24");
    press("Точка");
    expect(value("reader-dot-size-value")).toBe("150%");
  });

  it("на тач-экране рамка скруглена сразу: у телефонов углы круглые", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    try {
      open({ intro: 15, duration: 210, bpm: 120 });
      press("Края экрана");
      expect(value("reader-corner-value")).toBe("32");
      press("Углы прямее", 20);
      expect(value("reader-corner-value")).toBe("0");
      expect(screen.getByRole("button", { name: "Углы прямее" })).toBeDisabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
