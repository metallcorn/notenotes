// Какие сохранения заметок сейчас в пути.
//
// Нужно фоновой загрузке (uploadQueue.ts): файл догрузился, когда его
// заметка уже закрыта, и сервер дописывает его в конец сам. Если в эту
// секунду ещё летит «досохранение при уходе» той же заметки, оно придёт
// вторым и затрёт только что дописанное — последний записавший побеждает
// (routers/items.py). Поэтому дописывание ждёт, пока сохранения этой
// заметки улягутся.
const inFlight = new Map<string, Set<Promise<unknown>>>();

export function trackSave<T>(itemId: string, promise: Promise<T>): Promise<T> {
  let set = inFlight.get(itemId);
  if (!set) {
    set = new Set();
    inFlight.set(itemId, set);
  }
  const bucket = set;
  bucket.add(promise);
  const forget = () => {
    bucket.delete(promise);
    if (bucket.size === 0 && inFlight.get(itemId) === bucket) inFlight.delete(itemId);
  };
  promise.then(forget, forget);
  return promise;
}

export async function whenSavesSettle(itemId: string): Promise<void> {
  for (;;) {
    const set = inFlight.get(itemId);
    if (!set || set.size === 0) return;
    await Promise.allSettled([...set]);
  }
}
