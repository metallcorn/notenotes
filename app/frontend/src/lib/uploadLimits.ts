// Пределы размера файла — те же числа, что проверяет сервер
// (app/backend/app/routers/uploads.py: MAX_UPLOAD_BYTES и
// MAX_GENERIC_UPLOAD_BYTES). Здесь они нужны, чтобы отказать ДО отправки.
//
// Живой случай: видео на 400–500 МБ уходили на сервер целиком, минуту-две
// каждое, и только после этого получали отказ — а отказ в интерфейсе не
// был виден вовсе. Человек был уверен, что файлы грузятся.
//
// Сервер остаётся последним словом: число здесь — подсказка, а не защита.
export const MAX_MEDIA_UPLOAD_BYTES = 300 * 1024 * 1024;
export const MAX_GENERIC_UPLOAD_BYTES = 20 * 1024 * 1024;

export function isMediaFile(file: { type: string }): boolean {
  return file.type.startsWith("video/") || file.type.startsWith("audio/");
}

export function uploadLimitFor(file: { type: string }): number {
  return isMediaFile(file) ? MAX_MEDIA_UPLOAD_BYTES : MAX_GENERIC_UPLOAD_BYTES;
}

export interface RejectedUpload {
  name: string;
  size: number;
  limit: number;
}

/** Делит выбранные файлы на те, что можно отправлять, и те, что велики. */
export function splitByUploadLimit<F extends { name: string; size: number; type: string }>(
  files: F[],
): { accepted: F[]; rejected: RejectedUpload[] } {
  const accepted: F[] = [];
  const rejected: RejectedUpload[] = [];
  for (const file of files) {
    const limit = uploadLimitFor(file);
    if (file.size > limit) rejected.push({ name: file.name, size: file.size, limit });
    else accepted.push(file);
  }
  return { accepted, rejected };
}
