import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { getContentScale, resetContentScaleForTests, setContentScale, useZoomGestures } from "../lib/contentScale";
import ContentScaleButton, { ContentScaleBadge, ContentScaleStepper } from "./ContentScaleControl";

beforeEach(() => {
  localStorage.clear();
  resetContentScaleForTests();
});

describe("ContentScaleStepper", () => {
  it("A+ и A− ходят по шагам, процент сбрасывает к 100%", () => {
    render(<ContentScaleStepper />);
    const reset = screen.getByTitle("Вернуть обычный размер");
    expect(reset).toHaveTextContent("100%");

    fireEvent.click(screen.getByTitle("Крупнее"));
    fireEvent.click(screen.getByTitle("Крупнее"));
    expect(reset).toHaveTextContent("130%");
    expect(getContentScale()).toBe(1.3);

    fireEvent.click(screen.getByTitle("Мельче"));
    expect(reset).toHaveTextContent("115%");

    fireEvent.click(reset);
    expect(reset).toHaveTextContent("100%");
  });

  it("на краях шкалы кнопка гаснет", () => {
    setContentScale(2);
    render(<ContentScaleStepper />);
    expect(screen.getByTitle("Крупнее")).toBeDisabled();
    expect(screen.getByTitle("Мельче")).toBeEnabled();
  });

  it("два экземпляра (заметка и таблица рядом) показывают одно значение", () => {
    render(
      <>
        <ContentScaleStepper />
        <ContentScaleStepper tone="dark" />
      </>,
    );
    fireEvent.click(screen.getAllByTitle("Крупнее")[0]);
    for (const el of screen.getAllByTitle("Вернуть обычный размер")) expect(el).toHaveTextContent("115%");
  });
});

describe("ContentScaleButton", () => {
  it("«Aa» открывает плашку, тап мимо и Escape закрывают", () => {
    render(
      <div>
        <ContentScaleButton />
        <p>текст заметки</p>
      </div>,
    );
    const button = screen.getByTitle("Размер содержимого");
    expect(screen.queryByTitle("Крупнее")).toBeNull();

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByTitle("Крупнее"));
    // Плашка не закрывается от нажатия внутри: размер подбирают в несколько тапов.
    expect(screen.getByTitle("Крупнее")).toBeInTheDocument();

    fireEvent.pointerDown(screen.getByText("текст заметки"));
    expect(screen.queryByTitle("Крупнее")).toBeNull();

    fireEvent.click(button);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTitle("Крупнее")).toBeNull();
    expect(getContentScale()).toBe(1.15);
  });

  it("при размере не 100% на закрытой кнопке метка «+» или «−»", () => {
    setContentScale(1.5);
    const { unmount } = render(<ContentScaleButton />);
    expect(screen.getByTitle("Размер содержимого")).toHaveTextContent("+");
    unmount();

    act(() => setContentScale(0.85));
    render(<ContentScaleButton />);
    expect(screen.getByTitle("Размер содержимого")).toHaveTextContent("−");
  });
});

function GestureArea() {
  const ref = useRef<HTMLDivElement>(null);
  const active = useZoomGestures(ref, true);
  return (
    <div className="relative">
      <ContentScaleBadge visible={active} />
      <div ref={ref} data-testid="area">
        текст
      </div>
    </div>
  );
}

const touches = (distance: number) => [
  { clientX: 100, clientY: 100 },
  { clientX: 100 + distance, clientY: 100 },
];

describe("жесты", () => {
  it("Ctrl + колесо меняет размер и показывает плашку с процентом", () => {
    render(<GestureArea />);
    const area = screen.getByTestId("area");
    expect(screen.queryByTestId("content-scale-badge")).toBeNull();

    fireEvent.wheel(area, { deltaY: -100, ctrlKey: true });
    expect(getContentScale()).toBe(1.15);
    expect(screen.getByTestId("content-scale-badge")).toHaveTextContent("115%");

    fireEvent.wheel(area, { deltaY: 100, ctrlKey: true });
    expect(getContentScale()).toBe(1);
  });

  it("обычная прокрутка колесом размер не трогает", () => {
    render(<GestureArea />);
    fireEvent.wheel(screen.getByTestId("area"), { deltaY: -300 });
    expect(getContentScale()).toBe(1);
    expect(screen.queryByTestId("content-scale-badge")).toBeNull();
  });

  it("мелкие события тачпада копятся до порога, а не пролетают всю шкалу", () => {
    render(<GestureArea />);
    const area = screen.getByTestId("area");
    for (let i = 0; i < 5; i++) fireEvent.wheel(area, { deltaY: -10, ctrlKey: true });
    expect(getContentScale()).toBe(1);
    fireEvent.wheel(area, { deltaY: -10, ctrlKey: true });
    expect(getContentScale()).toBe(1.15);
  });

  it("щипок двумя пальцами: развели в полтора раза — 150%", () => {
    render(<GestureArea />);
    const area = screen.getByTestId("area");
    fireEvent.touchStart(area, { touches: touches(100) });
    fireEvent.touchMove(area, { touches: touches(150) });
    expect(getContentScale()).toBe(1.5);
    expect(screen.getByTestId("content-scale-badge")).toHaveTextContent("150%");
    fireEvent.touchEnd(area, { touches: [] });
  });

  it("один палец — это прокрутка, размер не меняется", () => {
    render(<GestureArea />);
    const area = screen.getByTestId("area");
    fireEvent.touchStart(area, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchMove(area, { touches: [{ clientX: 10, clientY: 200 }] });
    expect(getContentScale()).toBe(1);
  });
});
