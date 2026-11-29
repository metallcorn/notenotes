import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canGrow,
  canShrink,
  formatPercent,
  getContentScale,
  nearestStep,
  resetContentScaleForTests,
  setContentScale,
  stepScale,
  subscribeContentScale,
} from "./contentScale";

beforeEach(() => {
  localStorage.clear();
  resetContentScaleForTests();
});

describe("шаги масштаба", () => {
  it("произвольное значение прилипает к ближайшему шагу", () => {
    expect(nearestStep(1.07)).toBe(1);
    expect(nearestStep(1.1)).toBe(1.15);
    expect(nearestStep(1.62)).toBe(1.5);
    expect(nearestStep(9)).toBe(2);
    expect(nearestStep(0.1)).toBe(0.85);
  });

  it("мусор из хранилища не ломает страницу — обычный размер", () => {
    expect(nearestStep(Number.NaN)).toBe(1);
    expect(nearestStep(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("шаг вверх и вниз упирается в края шкалы", () => {
    expect(stepScale(1, 1)).toBe(1.15);
    expect(stepScale(1, -1)).toBe(0.85);
    expect(stepScale(2, 1)).toBe(2);
    expect(stepScale(0.85, -1)).toBe(0.85);
    expect(canGrow(2)).toBe(false);
    expect(canShrink(0.85)).toBe(false);
    expect(canGrow(1)).toBe(true);
  });

  it("процент без дробей", () => {
    expect(formatPercent(1.15)).toBe("115%");
    expect(formatPercent(0.85)).toBe("85%");
  });
});

describe("хранилище масштаба", () => {
  it("по умолчанию 100%", () => {
    expect(getContentScale()).toBe(1);
  });

  it("выбор переживает перезагрузку страницы", () => {
    setContentScale(1.5);
    expect(JSON.parse(localStorage.getItem("notenotes:contentScale")!)).toBe(1.5);
    resetContentScaleForTests(); // «перезагрузка»: модуль забыл значение
    expect(getContentScale()).toBe(1.5);
  });

  it("сохранённое не по шагу значение читается как ближайший шаг", () => {
    localStorage.setItem("notenotes:contentScale", "1.42");
    expect(getContentScale()).toBe(1.5);
  });

  it("подписчики узнают о смене, а повтор того же значения их не дёргает", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeContentScale(listener);
    setContentScale(1.3);
    setContentScale(1.31); // тот же шаг
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    setContentScale(2);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
