const BASE = "/api";

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Живой пояс браузера — отличается от "домашнего" User.timezone (Настройки):
// нужен для действий, где важно, где пользователь физически находится
// ПРЯМО СЕЙЧАС ("напомни в 9 утра"), а не где он обычно живёт. См.
// app/user_timezone.py — бэкенд читает этот заголовок там, где это уместно
// (create_reminder/create_notification/"сегодня" в промпте ассистента), и
// игнорирует его во всех остальных эндпоинтах, поэтому шлём его всегда —
// не нужно помнить о нём по месту каждого отдельного вызова.
function clientTimezoneHeader(): Record<string, string> {
  try {
    return { "X-Client-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone };
  } catch {
    return {};
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const isFormData = options.body instanceof FormData;
  const res = await fetch(`${BASE}${path}`, {
    credentials: "include",
    ...options,
    headers: isFormData
      ? { ...clientTimezoneHeader(), ...options.headers }
      : { "Content-Type": "application/json", ...clientTimezoneHeader(), ...options.headers },
  });

  if (!res.ok) {
    let message = res.statusText;
    try {
      const data = await res.json();
      message = data.detail ?? message;
    } catch {
      // тело не JSON — оставляем statusText
    }
    throw new ApiError(res.status, message);
  }

  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

// Отдельно от request<T>: тот всегда читает тело как JSON, а /voice/speak
// отдаёт audio/wav — бинарь нужно забрать как Blob, не пытаясь распарсить.
async function postForBlob(path: string, body: unknown): Promise<Blob> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const data = await res.json();
      message = data.detail ?? message;
    } catch {
      // тело не JSON — оставляем statusText
    }
    throw new ApiError(res.status, message);
  }
  return res.blob();
}

// fetch() не даёт события прогресса аплоада ни в каком широко совместимом
// виде — только XMLHttpRequest умеет xhr.upload.onprogress. Видео на
// десятки-сотни МБ грузится не мгновенно, и раньше пользователь просто не
// видел, что вообще происходит (жалоба).
//
// signal — отмена и обрыв по «тишине». Без второго передача по умершей
// мобильной сети висела бы бесконечно: соединение формально живо, байты
// не идут, и ни ошибки, ни конца.
const UPLOAD_STALL_MS = 90_000;
// Тело ушло целиком — сервер считает хэш и разбирает файл; ждём дольше.
const UPLOAD_RESPONSE_MS = 300_000;

function uploadWithProgress<T>(
  path: string,
  form: FormData,
  onProgress?: (pct: number, fraction: number) => void,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const watch = (ms: number) => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, ms);
    };
    const onAbortSignal = () => xhr.abort();
    const settle = () => {
      clearTimeout(stallTimer);
      signal?.removeEventListener("abort", onAbortSignal);
    };

    xhr.open("POST", `${BASE}${path}`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      watch(UPLOAD_STALL_MS);
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100), e.loaded / e.total);
    };
    xhr.upload.onload = () => watch(UPLOAD_RESPONSE_MS);
    xhr.onload = () => {
      settle();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T);
        } catch {
          reject(new ApiError(xhr.status, "Некорректный ответ сервера"));
        }
        return;
      }
      let message = xhr.statusText;
      try {
        message = JSON.parse(xhr.responseText).detail ?? message;
      } catch {
        // тело не JSON — оставляем statusText
      }
      reject(new ApiError(xhr.status, message));
    };
    xhr.onerror = () => {
      settle();
      reject(new ApiError(0, "Сетевая ошибка"));
    };
    xhr.onabort = () => {
      settle();
      reject(new ApiError(0, stalled ? "Сетевая ошибка" : "Отменено"));
    };
    if (signal?.aborted) {
      reject(new ApiError(0, "Отменено"));
      return;
    }
    signal?.addEventListener("abort", onAbortSignal);
    watch(UPLOAD_STALL_MS);
    xhr.send(form);
  });
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, {
      method: "POST",
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
      signal,
    }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: "PUT", body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
  postForBlob,
  uploadWithProgress,
};
