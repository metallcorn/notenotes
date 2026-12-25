import { describe, expect, it } from "vitest";
import { recognitionMarkdown, recognitionNode } from "./recognitionBlock";

const PLACEHOLDER = "⏳ Описание изображения u1 обрабатывается…";
const upload = (recognition: "waiting" | "done" | null) => ({ id: "u1", recognition });

describe("что встаёт рядом с загруженным файлом", () => {
  it("идёт распознавание — плейсхолдер, который заменит сервер", () => {
    expect(recognitionNode(upload("waiting"), PLACEHOLDER, false)).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: PLACEHOLDER }],
    });
    expect(recognitionMarkdown(upload("waiting"), PLACEHOLDER, false)).toBe(`${PLACEHOLDER}\n`);
  });

  it("файл уже распознан — сразу карточка с текстом, без «обрабатывается…»", () => {
    expect(recognitionNode(upload("done"), PLACEHOLDER, false)).toEqual({
      type: "imageOcrResult",
      attrs: { uploadId: "u1", canReprocess: true },
    });
    const markdown = recognitionMarkdown(upload("done"), PLACEHOLDER, false);
    expect(markdown).toContain('data-upload-id="u1"');
    expect(markdown).not.toContain("обрабатывается");
  });

  it("распознавания не будет — ничего: заменить надпись было бы некому", () => {
    expect(recognitionNode(upload(null), PLACEHOLDER, false)).toBeNull();
    expect(recognitionMarkdown(upload(null), PLACEHOLDER, false)).toBe("");
  });

  it("в сейфе — ничего, что бы ни ответил сервер", () => {
    expect(recognitionNode(upload("waiting"), PLACEHOLDER, true)).toBeNull();
    expect(recognitionNode(upload("done"), PLACEHOLDER, true)).toBeNull();
    expect(recognitionMarkdown(upload("waiting"), PLACEHOLDER, true)).toBe("");
  });
});
