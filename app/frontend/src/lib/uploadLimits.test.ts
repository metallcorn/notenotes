import { describe, expect, it } from "vitest";
import { MAX_GENERIC_UPLOAD_BYTES, MAX_MEDIA_UPLOAD_BYTES, splitByUploadLimit } from "./uploadLimits";

const MB = 1024 * 1024;
const file = (name: string, size: number, type: string) => ({ name, size, type });

describe("проверка размера до отправки", () => {
  it("видео и аудио — до 300 МБ, остальное — до 20 МБ", () => {
    const { accepted, rejected } = splitByUploadLimit([
      file("koncert.mp4", 290 * MB, "video/mp4"),
      file("proba.mp3", 300 * MB, "audio/mpeg"),
      file("film.mov", 301 * MB, "video/quicktime"),
      file("skan.pdf", 19 * MB, "application/pdf"),
      file("archiwum.zip", 21 * MB, "application/zip"),
    ]);
    expect(accepted.map((f) => f.name)).toEqual(["koncert.mp4", "proba.mp3", "skan.pdf"]);
    expect(rejected).toEqual([
      { name: "film.mov", size: 301 * MB, limit: MAX_MEDIA_UPLOAD_BYTES },
      { name: "archiwum.zip", size: 21 * MB, limit: MAX_GENERIC_UPLOAD_BYTES },
    ]);
  });

  it("файл без типа считается обычным — так же решит и сервер", () => {
    const { rejected } = splitByUploadLimit([file("nagranie.mkv", 50 * MB, "")]);
    expect(rejected).toEqual([{ name: "nagranie.mkv", size: 50 * MB, limit: MAX_GENERIC_UPLOAD_BYTES }]);
  });
});
