import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import type { Item, UploadResult } from "../api/types";
import { createUploadQueue, type DeliveryResult, type UploadQueueDeps, type UploadTask } from "./uploadQueue";

/**
 * Очередь решает судьбу файла: куда он ляжет, когда человек давно ушёл в
 * другую заметку. Редактор (TipTap + Yjs) юнит-тестами не покрыт намеренно,
 * поэтому всё, что можно проверить без него, проверяется здесь: сеть,
 * сервер и открытая заметка подменены.
 */

type Send = {
  task: UploadTask;
  progress: (fraction: number) => void;
  resolve: (result: UploadResult) => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
};

function setup() {
  const sends: Send[] = [];
  const attached: { itemId: string; uploadId: string }[] = [];
  let attachImpl: (itemId: string, uploadId: string) => Promise<Item> = async (itemId) => ({ id: itemId }) as Item;
  let online = true;
  let savesGate: Promise<void> = Promise.resolve();
  const deps: UploadQueueDeps = {
    send: (task, progress, signal) =>
      new Promise<UploadResult>((resolve, reject) => {
        sends.push({ task, progress, resolve, reject, signal });
      }),
    attach: (itemId, uploadId) => {
      attached.push({ itemId, uploadId });
      return attachImpl(itemId, uploadId);
    },
    savesSettled: () => savesGate,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    isOnline: () => online,
  };
  const queue = createUploadQueue(deps);
  let n = 0;
  const add = (itemId: string, vault = false) => {
    const id = `t${++n}`;
    queue.add({
      id,
      file: new File(["x"], `koncert-${n}.mp4`, { type: "video/mp4" }),
      itemId,
      spaceId: "space",
      itemTitle: "Zielony Ptak",
      vault,
    });
    return id;
  };
  const uploaded = (id: string): UploadResult =>
    ({ id: `upload-${id}`, url: `/api/uploads/upload-${id}`, filename: "koncert.mp4", content_type: "video/mp4" }) as UploadResult;
  return {
    queue,
    sends,
    attached,
    add,
    uploaded,
    setOnline: (value: boolean) => (online = value),
    setAttach: (impl: typeof attachImpl) => (attachImpl = impl),
    holdSaves: () => {
      let release = () => {};
      savesGate = new Promise((resolve) => (release = resolve));
      return release;
    },
  };
}

const status = (queue: ReturnType<typeof setup>["queue"], id: string) => queue.getTask(id)?.status;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("очередь", () => {
  it("грузит не больше двух файлов сразу, остальные ждут", async () => {
    const { queue, sends, add, uploaded } = setup();
    const ids = [add("A"), add("B"), add("C")];
    expect(sends).toHaveLength(2);
    expect(ids.map((id) => status(queue, id))).toEqual(["uploading", "uploading", "queued"]);

    sends[0].resolve(uploaded(ids[0]));
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(3);
    expect(status(queue, ids[2])).toBe("uploading");
  });

  it("показывает долю переданного", async () => {
    const { queue, sends, add } = setup();
    const id = add("A");
    sends[0].progress(0.4);
    expect(queue.getTask(id)?.progress).toBe(0.4);
  });

  it("отмена обрывает передачу и освобождает место следующему", async () => {
    const { queue, sends, add } = setup();
    const ids = [add("A"), add("B"), add("C")];
    queue.cancel(ids[0]);
    expect(sends[0].signal.aborted).toBe(true);
    expect(queue.getTask(ids[0])).toBeUndefined();
    expect(queue.wasCanceled(ids[0])).toBe(true);
    expect(sends).toHaveLength(3);
    // Оборванный запрос падает уже после отмены — задача не воскресает.
    sends[0].reject(new ApiError(0, "Отменено"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getTask(ids[0])).toBeUndefined();
  });
});

describe("куда ложится готовый файл", () => {
  it("заметка открыта и готова — вставляет редактор, сервер не трогаем", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("A");
    const handler = vi.fn((_task: UploadTask): DeliveryResult => "inserted");
    queue.registerNote("A", handler);
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].uploaded?.id).toBe(`upload-${id}`);
    expect(status(queue, id)).toBe("done");
    expect(attached).toEqual([]);
    // Отметка «готово» повисит и уйдёт сама.
    await vi.advanceTimersByTimeAsync(5000);
    expect(queue.getTask(id)).toBeUndefined();
  });

  it("человек ушёл в другую заметку — файл дописывает сервер в СВОЮ заметку", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("A");
    // Открыта заметка B: её редактор чужой файл получить не должен.
    const handlerB = vi.fn((): DeliveryResult => "inserted");
    queue.registerNote("B", handlerB);
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(1000);
    expect(handlerB).not.toHaveBeenCalled();
    expect(attached).toEqual([{ itemId: "A", uploadId: `upload-${id}` }]);
    expect(status(queue, id)).toBe("done");
  });

  it("дописывание ждёт, пока улягутся сохранения этой заметки", async () => {
    const { queue, sends, attached, add, uploaded, holdSaves } = setup();
    const release = holdSaves();
    const id = add("A");
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(5000);
    // «Досохранение при уходе» ещё в пути: придя вторым, оно затёрло бы файл.
    expect(attached).toEqual([]);
    expect(status(queue, id)).toBe("attaching");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(attached).toHaveLength(1);
  });

  it("заметка догружается — ждём её, а не пишем мимо", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("A");
    let ready = false;
    queue.registerNote("A", () => (ready ? "inserted" : "later"));
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(2000);
    expect(status(queue, id)).toBe("attaching");
    expect(attached).toEqual([]);
    ready = true;
    await vi.advanceTimersByTimeAsync(600);
    expect(status(queue, id)).toBe("done");
    expect(attached).toEqual([]);
  });

  it("заметка так и не стала готова — через несколько секунд дописывает сервер", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("A");
    queue.registerNote("A", () => "later");
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(attached).toHaveLength(1);
    expect(status(queue, id)).toBe("done");
  });

  it("устаревшая вкладка сама не сохраняет — сразу просит сервер", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("A");
    queue.registerNote("A", () => "server");
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(400);
    expect(attached).toHaveLength(1);
  });

  it("заметку удалили, пока файл грузился, — говорит об этом, а не молчит", async () => {
    const { queue, sends, add, uploaded, setAttach } = setup();
    setAttach(async () => {
      throw new ApiError(404, "Not found");
    });
    const id = add("A");
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(1000);
    expect(status(queue, id)).toBe("error");
    expect(queue.getTask(id)?.canRetry).toBe(false);
  });

  it("сбой при дописывании повторяется сам: запрос безвреден", async () => {
    const { queue, sends, attached, add, uploaded, setAttach } = setup();
    let calls = 0;
    setAttach(async (itemId) => {
      if (++calls < 3) throw new ApiError(0, "Сетевая ошибка");
      return { id: itemId } as Item;
    });
    const id = add("A");
    sends[0].resolve(uploaded(id));
    // Паузы 3 с и 6 с между попытками; дольше ждать нельзя — отметка
    // «готово» через несколько секунд уходит сама.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attached).toHaveLength(3);
    expect(status(queue, id)).toBe("done");
    // Сам файл заново не передавался.
    expect(sends).toHaveLength(1);
  });
});

describe("сейф", () => {
  it("сервер не дописывает никогда: файл ждёт, пока заметку откроют", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("V", true);
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(attached).toEqual([]);
    expect(status(queue, id)).toBe("waiting");
    // Ждущий файл — ещё не законченное дело: уходить со страницы рано.
    expect(queue.hasUnfinished()).toBe(true);

    queue.registerNote("V", () => "inserted");
    await vi.advanceTimersByTimeAsync(0);
    expect(status(queue, id)).toBe("done");
    expect(attached).toEqual([]);
  });

  it("устаревшая вкладка: файл не вставляется туда, где его не сохранят", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("V", true);
    queue.registerNote("V", () => "server");
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(1000);
    expect(attached).toEqual([]);
    expect(queue.getTask(id)).toMatchObject({ status: "error", canRetry: true });
  });

  it("открытая, но не готовая заметка сейфа — ждём сколько угодно", async () => {
    const { queue, sends, attached, add, uploaded } = setup();
    const id = add("V", true);
    queue.registerNote("V", () => "later");
    sends[0].resolve(uploaded(id));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attached).toEqual([]);
    expect(status(queue, id)).toBe("attaching");
  });
});

describe("обрыв сети", () => {
  it("пробует ещё раз сам, а после трёх неудач ждёт человека", async () => {
    const { queue, sends, add } = setup();
    const id = add("A");
    for (let attempt = 0; attempt < 3; attempt++) {
      sends[attempt].reject(new ApiError(0, "Сетевая ошибка"));
      await vi.advanceTimersByTimeAsync(0);
      expect(status(queue, id)).toBe("queued");
      expect(queue.getTask(id)?.retrying).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sends).toHaveLength(attempt + 2);
    }
    sends[3].reject(new ApiError(0, "Сетевая ошибка"));
    await vi.advanceTimersByTimeAsync(0);
    expect(status(queue, id)).toBe("error");
    expect(queue.getTask(id)?.canRetry).toBe(true);

    queue.retry(id);
    expect(sends).toHaveLength(5);
    expect(status(queue, id)).toBe("uploading");
  });

  it("пока сети нет, попытки не тратятся — файл уходит, когда она вернулась", async () => {
    const { queue, sends, add, setOnline } = setup();
    const id = add("A");
    setOnline(false);
    sends[0].reject(new ApiError(0, "Сетевая ошибка"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sends).toHaveLength(1);
    expect(status(queue, id)).toBe("queued");
    expect(queue.getTask(id)?.attempt).toBe(0);

    setOnline(true);
    queue.networkBack();
    expect(sends).toHaveLength(2);
  });

  it("ждущий повтора файл не занимает место — остальные идут", async () => {
    const { queue, sends, add } = setup();
    const ids = [add("A"), add("B"), add("C")];
    sends[0].reject(new ApiError(0, "Сетевая ошибка"));
    await vi.advanceTimersByTimeAsync(0);
    expect(status(queue, ids[2])).toBe("uploading");
  });

  it("отказ по существу (файл велик) не повторяется", async () => {
    const { queue, sends, add } = setup();
    const id = add("A");
    sends[0].reject(new ApiError(413, "Файл больше 300 МБ"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sends).toHaveLength(1);
    expect(queue.getTask(id)).toMatchObject({ status: "error", error: "Файл больше 300 МБ", canRetry: false });
  });
});

describe("уход со страницы", () => {
  it("загрузок нет — действие выполняется сразу", () => {
    const { queue } = setup();
    const action = vi.fn();
    queue.guardLeave("reload", action);
    expect(action).toHaveBeenCalled();
    expect(queue.getLeaveRequest()).toBeNull();
  });

  it("идёт загрузка — сначала вопрос; «остаться» ничего не обрывает", () => {
    const { queue, sends, add } = setup();
    add("A");
    const action = vi.fn();
    queue.guardLeave("reload", action);
    expect(action).not.toHaveBeenCalled();
    expect(queue.getLeaveRequest()?.kind).toBe("reload");

    queue.dismissLeave();
    expect(queue.getLeaveRequest()).toBeNull();
    expect(sends[0].signal.aborted).toBe(false);
    expect(queue.isLeaving()).toBe(false);
  });

  it("согласие на выход обрывает загрузки и снимает предупреждение браузера", () => {
    const { queue, sends, add } = setup();
    add("A");
    const action = vi.fn();
    queue.guardLeave("logout", action);
    queue.confirmLeave();
    expect(action).toHaveBeenCalled();
    expect(sends[0].signal.aborted).toBe(true);
    expect(queue.getTasks()).toEqual([]);
    expect(queue.isLeaving()).toBe(true);
  });

  it("выход без идущих загрузок всё равно очищает список — следующему он не виден", async () => {
    const { queue, sends, add } = setup();
    add("A");
    sends[0].reject(new ApiError(413, "Файл больше 300 МБ"));
    await vi.advanceTimersByTimeAsync(0);
    const action = vi.fn();
    queue.guardLeave("logout", action);
    expect(action).toHaveBeenCalled();
    expect(queue.getTasks()).toEqual([]);
  });

  it("ошибка — не незаконченное дело: уйти можно без вопроса", async () => {
    const { queue, sends, add } = setup();
    add("A");
    sends[0].reject(new ApiError(413, "Файл больше 300 МБ"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.hasUnfinished()).toBe(false);
  });
});
