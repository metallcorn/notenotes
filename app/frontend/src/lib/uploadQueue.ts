// Загрузка файлов в заметки — в фоне, одна очередь на всё приложение.
//
// Жалоба, ради которой это написано: человек кладёт тяжёлое видео в
// заметку, переходит к следующей, кладёт туда — и так восемь раз, уверенный,
// что всё грузится. Раньше загрузку вёл сам редактор: он один на все
// заметки, прогресс жил в его состоянии и после перехода показывать его
// было некому, а готовый файл вставлялся в ту заметку, что открыта сейчас.
//
// Теперь загрузка принадлежит очереди, а не редактору:
//  - файл привязан к заметке (itemId), а не к тому, что на экране;
//  - прогресс виден из любой точки приложения (components/UploadsDock.tsx)
//    и на карточке в самой заметке (components/UploadPlaceholderCard.tsx);
//  - готовый файл получает редактор, если заметка открыта и готова, иначе
//    его дописывает в конец заметки сервер (POST /items/{id}/attachments).
//
// ЧЕГО ЗДЕСЬ НЕТ НАМЕРЕННО — докачки. Оборванная передача начинается с
// нуля; чтобы продолжать с места обрыва, файл надо слать частями, и это
// отдельная работа и на сервере тоже. Обрыв сети лечится повтором.
import { useSyncExternalStore } from "react";
import { api, ApiError } from "../api/client";
import type { Item, UploadResult } from "../api/types";
import { t } from "../i18n";
import { whenSavesSettle } from "./savesInFlight";
import { encryptFileBlob } from "./vaultCrypto";
import { getVaultKey } from "./vaultSession";

export type UploadStatus =
  | "queued" // ждёт свободного места или повтора после обрыва
  | "uploading"
  | "attaching" // файл на сервере, вписывается в заметку
  | "waiting" // сейф: файл на сервере, ждёт, пока заметку откроют
  | "done"
  | "error";

export interface UploadTask {
  /** Он же tempId карточки-плейсхолдера в заметке. */
  id: string;
  file: File;
  itemId: string;
  spaceId: string;
  itemTitle: string;
  vault: boolean;
  status: UploadStatus;
  /** Доля переданного, 0..1. */
  progress: number;
  /** Сколько раз передача сама начиналась заново после обрыва. */
  attempt: number;
  /** Связь оборвалась — ждём и пробуем ещё раз сами. */
  retrying: boolean;
  error: string | null;
  canRetry: boolean;
  uploaded: UploadResult | null;
}

export interface NewUpload {
  id: string;
  file: File;
  itemId: string;
  spaceId: string;
  itemTitle: string;
  vault: boolean;
}

/**
 * Ответ открытой заметки на готовый файл:
 *  - inserted — вставила в документ, сохранит сама;
 *  - later — сейчас не может (догружается, переподключается);
 *  - server — сама не сохранит (вкладка устарела), пусть допишет сервер.
 */
export type DeliveryResult = "inserted" | "later" | "server";
export type NoteHandler = (task: UploadTask) => DeliveryResult;

export interface LeaveRequest {
  kind: "reload" | "logout";
  action: () => void;
}

export interface UploadQueueDeps {
  send(task: UploadTask, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<UploadResult>;
  attach(itemId: string, uploadId: string): Promise<Item>;
  savesSettled(itemId: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  isOnline(): boolean;
}

/** Две сразу: одна тяжёлая не держит за собой мелкие, а канал не делится на восемь. */
export const MAX_PARALLEL_UPLOADS = 2;
/** Паузы перед повтором после обрыва сети; кончились — ждём человека. */
export const AUTO_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];
const DELIVERY_RETRY_MS = 500;
/** Столько раз открытая заметка может ответить «позже», прежде чем файл допишет сервер (~8 с). */
const MAX_LATER_ANSWERS = 16;
/** «Досохранение при уходе» запускается в том же тике, что и уход, — даём ему появиться. */
const SAVE_GRACE_MS = 300;
const MAX_ATTACH_ATTEMPTS = 5;
const DONE_LINGER_MS = 4_000;
const PROGRESS_EMIT_MS = 120;

const UNFINISHED: UploadStatus[] = ["queued", "uploading", "attaching", "waiting"];
/** Отказ по существу: повтор того же файла даст тот же ответ. */
const FINAL_STATUSES = [400, 403, 404, 413];

/** Идентификатор задачи (он же — метка карточки в заметке).
 *
 * `crypto.randomUUID` есть только в защищённом контексте: по голому http
 * (прогон e2e, домашний адрес без сертификата) его нет, и выбор файла
 * падал бы исключением — без карточки, без панели, без слова. */
export function newUploadId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function isUnfinished(task: UploadTask): boolean {
  return UNFINISHED.includes(task.status);
}

function statusOf(err: unknown): number {
  return err instanceof ApiError ? err.status : -1;
}

function messageOf(err: unknown): string {
  const status = statusOf(err);
  if (status === 0) return t("uploads.errorNetwork");
  if (status === 401) return t("uploads.errorSession");
  if (err instanceof Error && err.message) return err.message;
  return t("uploads.errorUnknown");
}

export function createUploadQueue(deps: UploadQueueDeps) {
  let tasks: UploadTask[] = [];
  let leaveRequest: LeaveRequest | null = null;
  let leaving = false;
  let onAttached: ((item: Item) => void) | null = null;
  const listeners = new Set<() => void>();
  const handlers = new Map<string, NoteHandler>();
  const aborts = new Map<string, AbortController>();
  const onHold = new Set<string>();
  const canceled = new Set<string>();
  const lastEmit = new Map<string, number>();

  function emit() {
    for (const listener of listeners) listener();
  }

  function find(id: string): UploadTask | undefined {
    return tasks.find((task) => task.id === id);
  }

  function patch(id: string, changes: Partial<UploadTask>) {
    if (!find(id)) return;
    tasks = tasks.map((task) => (task.id === id ? { ...task, ...changes } : task));
    emit();
  }

  function remove(id: string) {
    tasks = tasks.filter((task) => task.id !== id);
    onHold.delete(id);
    lastEmit.delete(id);
    emit();
  }

  function pump() {
    let running = tasks.filter((task) => task.status === "uploading").length;
    for (const task of tasks) {
      if (running >= MAX_PARALLEL_UPLOADS) return;
      if (task.status !== "queued" || onHold.has(task.id)) continue;
      running++;
      void run(task.id);
    }
  }

  async function run(id: string) {
    const task = find(id);
    if (!task) return;
    const controller = new AbortController();
    aborts.set(id, controller);
    patch(id, { status: "uploading", retrying: false, error: null, progress: 0 });
    try {
      const uploaded = await deps.send(
        task,
        (fraction) => {
          const now = Date.now();
          if (fraction < 1 && now - (lastEmit.get(id) ?? 0) < PROGRESS_EMIT_MS) return;
          lastEmit.set(id, now);
          patch(id, { progress: fraction });
        },
        controller.signal,
      );
      aborts.delete(id);
      if (!find(id)) return;
      patch(id, { uploaded, progress: 1, status: "attaching" });
      pump();
      void deliver(id);
    } catch (err) {
      aborts.delete(id);
      const current = find(id);
      if (!current) {
        pump();
        return;
      }
      const status = statusOf(err);
      const transient = status === 0 || status === 502 || status === 503 || status === 504;
      if (transient && current.attempt < AUTO_RETRY_DELAYS_MS.length) {
        const delay = AUTO_RETRY_DELAYS_MS[current.attempt];
        // Без сети попытки не тратим: ждём её возвращения (release ниже).
        const spend = deps.isOnline() ? 1 : 0;
        onHold.add(id);
        patch(id, { status: "queued", retrying: true, attempt: current.attempt + spend, progress: 0 });
        void deps.sleep(delay).then(() => {
          if (deps.isOnline()) release(id);
        });
      } else {
        patch(id, { status: "error", retrying: false, error: messageOf(err), canRetry: !FINAL_STATUSES.includes(status) });
      }
      pump();
    }
  }

  function release(id: string) {
    if (onHold.delete(id)) pump();
  }

  function finish(id: string) {
    patch(id, { status: "done", progress: 1, error: null });
    void deps.sleep(DONE_LINGER_MS).then(() => {
      if (find(id)?.status === "done") remove(id);
    });
  }

  async function deliver(id: string) {
    let laterAnswers = 0;
    let attachAttempts = 0;
    for (;;) {
      const task = find(id);
      if (!task || !task.uploaded) return;
      const handler = handlers.get(task.itemId);
      let answer: DeliveryResult | null = null;
      if (handler) {
        try {
          answer = handler(task);
        } catch {
          answer = "later";
        }
        if (answer === "inserted") {
          finish(id);
          return;
        }
        if (answer === "server" && task.vault) {
          // Устаревшая вкладка не сохранит вставленное, а сервер в сейф
          // не пишет: остаётся сказать честно, а не вставить и потерять.
          patch(id, { status: "error", error: t("uploads.errorStaleTab"), canRetry: true });
          return;
        }
        // Сейф сервер не дописывает никогда — только ждать редактор.
        if (answer === "later" && (task.vault || laterAnswers < MAX_LATER_ANSWERS)) {
          laterAnswers++;
          await deps.sleep(DELIVERY_RETRY_MS);
          continue;
        }
      }
      if (task.vault) {
        if (!handler) {
          // Заметка закрыта: её содержимое на сервере — шифротекст, дописать
          // туда нечего и нечем. Файл подождёт (registerNote его подхватит).
          patch(id, { status: "waiting" });
          return;
        }
        await deps.sleep(DELIVERY_RETRY_MS);
        continue;
      }

      await deps.sleep(SAVE_GRACE_MS);
      await deps.savesSettled(task.itemId);
      if (!find(id)) return;
      // Заметку открыли, пока ждали, — пусть вставит редактор, у него точное место.
      if (!handler && handlers.has(task.itemId)) continue;
      try {
        const item = await deps.attach(task.itemId, task.uploaded.id);
        onAttached?.(item);
        finish(id);
        return;
      } catch (err) {
        const status = statusOf(err);
        if (status === 404) {
          patch(id, { status: "error", error: t("uploads.errorNoteGone"), canRetry: false });
          return;
        }
        if (FINAL_STATUSES.includes(status)) {
          patch(id, { status: "error", error: messageOf(err), canRetry: false });
          return;
        }
        attachAttempts++;
        if (attachAttempts >= MAX_ATTACH_ATTEMPTS) {
          patch(id, { status: "error", error: t("uploads.errorAttach"), canRetry: true });
          return;
        }
        // Запрос безвреден при повторе: сервер не вписывает файл дважды.
        await deps.sleep(Math.min(30_000, 3_000 * attachAttempts));
      }
    }
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getTasks: () => tasks,
    getTask: find,
    getLeaveRequest: () => leaveRequest,
    tasksForItem: (itemId: string) => tasks.filter((task) => task.itemId === itemId),
    hasUnfinished: () => tasks.some(isUnfinished),
    /** Страницу покидают с согласия человека — нативное предупреждение не нужно. */
    isLeaving: () => leaving,
    /** Карточка отменённой загрузки убирает себя из заметки сама. */
    wasCanceled: (id: string) => canceled.has(id),

    add(upload: NewUpload) {
      tasks = [
        ...tasks,
        { ...upload, status: "queued", progress: 0, attempt: 0, retrying: false, error: null, canRetry: true, uploaded: null },
      ];
      emit();
      pump();
    },

    cancel(id: string) {
      canceled.add(id);
      aborts.get(id)?.abort();
      aborts.delete(id);
      remove(id);
      pump();
    },

    cancelAll() {
      for (const task of [...tasks]) this.cancel(task.id);
    },

    retry(id: string) {
      const task = find(id);
      if (!task || task.status !== "error") return;
      if (task.uploaded) {
        patch(id, { status: "attaching", error: null });
        void deliver(id);
        return;
      }
      patch(id, { status: "queued", attempt: 0, retrying: false, error: null, progress: 0 });
      pump();
    },

    /** Сеть вернулась — отложенные после обрыва пробуем сразу. */
    networkBack() {
      for (const id of [...onHold]) release(id);
    },

    /** Открытая заметка берёт готовые файлы себе. Возвращает «снять». */
    registerNote(itemId: string, handler: NoteHandler): () => void {
      handlers.set(itemId, handler);
      for (const task of tasks) {
        if (task.itemId === itemId && task.status === "waiting") {
          patch(task.id, { status: "attaching" });
          void deliver(task.id);
        }
      }
      return () => {
        if (handlers.get(itemId) === handler) handlers.delete(itemId);
      };
    },

    setOnAttached(callback: ((item: Item) => void) | null) {
      onAttached = callback;
    },

    /**
     * Действие, которое оборвёт загрузки (перезагрузка страницы, выход).
     * Идут загрузки — сначала спросить (окно рисует UploadsDock).
     */
    guardLeave(kind: LeaveRequest["kind"], action: () => void) {
      if (!tasks.some(isUnfinished)) {
        // Чужие имена файлов следующему, кто войдёт в этом браузере, не показываем.
        if (kind === "logout") this.cancelAll();
        action();
        return;
      }
      leaveRequest = { kind, action };
      emit();
    },

    confirmLeave() {
      const request = leaveRequest;
      if (!request) return;
      leaveRequest = null;
      leaving = true;
      if (request.kind === "logout") this.cancelAll();
      emit();
      request.action();
    },

    dismissLeave() {
      leaveRequest = null;
      emit();
    },
  };
}

export type UploadQueue = ReturnType<typeof createUploadQueue>;

async function sendFile(
  task: UploadTask,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<UploadResult> {
  const form = new FormData();
  if (task.vault) {
    // Байты и имя шифруются здесь (ТЗ §16.2). Сейф успели закрыть, пока
    // файл ждал очереди, — шифровать нечем, и открытым он не уходит.
    const key = getVaultKey(task.spaceId);
    if (!key) throw new ApiError(400, t("uploads.errorVaultLocked"));
    const bytes = await task.file.arrayBuffer();
    const encrypted = await encryptFileBlob(key, bytes, task.file.type || "application/octet-stream");
    form.append("file", encrypted, "encrypted");
  } else {
    form.append("file", task.file);
  }
  return api.uploadWithProgress<UploadResult>(
    `/uploads?space_id=${task.spaceId}`,
    form,
    (_pct, fraction) => onProgress(fraction),
    signal,
  );
}

export const uploadQueue = createUploadQueue({
  send: sendFile,
  attach: (itemId, uploadId) => api.post<Item>(`/items/${itemId}/attachments`, { upload_id: uploadId }),
  savesSettled: whenSavesSettle,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isOnline: () => typeof navigator === "undefined" || navigator.onLine,
});

if (typeof window !== "undefined") {
  window.addEventListener("online", () => uploadQueue.networkBack());
  // Закрытие вкладки и перезагрузка — здесь возможно только окно самого
  // браузера: свой интерфейс в этот момент страница показать не может.
  // Кнопки внутри приложения спрашивают своим окном (guardLeave).
  window.addEventListener("beforeunload", (event) => {
    if (uploadQueue.isLeaving() || !uploadQueue.hasUnfinished()) return;
    event.preventDefault();
    event.returnValue = "";
  });
}

export function useUploadTasks(): UploadTask[] {
  return useSyncExternalStore(uploadQueue.subscribe, uploadQueue.getTasks);
}

export function useUploadTask(id: string | null | undefined): UploadTask | undefined {
  return useSyncExternalStore(uploadQueue.subscribe, () => (id ? uploadQueue.getTask(id) : undefined));
}

/** Есть ли у заметки незаконченные загрузки. Булево, а не список: редактор не перерисовывается на каждый процент. */
export function useHasActiveUploads(itemId: string | null | undefined): boolean {
  return useSyncExternalStore(
    uploadQueue.subscribe,
    () => !!itemId && uploadQueue.getTasks().some((task) => task.itemId === itemId && isUnfinished(task)),
  );
}

export function useLeaveRequest(): LeaveRequest | null {
  return useSyncExternalStore(uploadQueue.subscribe, uploadQueue.getLeaveRequest);
}
