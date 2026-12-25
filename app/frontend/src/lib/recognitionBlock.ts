import type { UploadResult } from "../api/types";
import { serializeImageOcrResult } from "../extensions/ImageOcrResult";

// Что встаёт в заметке рядом с только что загруженной картинкой или видео.
//
// Плейсхолдер — только пока распознавание действительно идёт: бэкенд найдёт
// его и заменит результатом. Текст уже есть (файл был в спейсе раньше и
// давно распознан) — сразу готовая карточка. Распознавания не будет
// (выключено в настройках; сейф — бэкенд не видит plaintext) — ничего.
//
// Раньше плейсхолдер ставился всегда, кроме сейфа, и в двух последних
// случаях оставался в заметке навсегда: заменить его было некому.
type Recognizable = Pick<UploadResult, "id" | "recognition">;

export function recognitionNode(
  uploaded: Recognizable,
  placeholder: string,
  isVault: boolean,
): Record<string, unknown> | null {
  if (isVault) return null;
  if (uploaded.recognition === "waiting") return { type: "paragraph", content: [{ type: "text", text: placeholder }] };
  if (uploaded.recognition === "done") return { type: "imageOcrResult", attrs: { uploadId: uploaded.id, canReprocess: true } };
  return null;
}

// То же для режима Markdown — строкой.
export function recognitionMarkdown(uploaded: Recognizable, placeholder: string, isVault: boolean): string {
  if (isVault) return "";
  if (uploaded.recognition === "waiting") return `${placeholder}\n`;
  if (uploaded.recognition === "done") return `${serializeImageOcrResult(uploaded.id, "", true)}\n`;
  return "";
}
