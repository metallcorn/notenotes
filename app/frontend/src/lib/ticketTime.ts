// Время на билете. Оно местное: вылет — по часам города вылета, прилёт —
// по часам города прилёта, и хранится так же, со своим смещением
// («2026-12-08T21:30:00+01:00»). Показываем часы как на билете, а чтобы
// «21:30 → 23:55» через пояс не читалось как перелёт на 2:25,
// подписываем пояс и время в пути.

const OFFSET_RE = /([+-])(\d{2}):(\d{2})$/;

/** Часы как на билете: смещение убирается только для показа. */
export function wallClock(value: string): string {
  return value.replace(OFFSET_RE, "");
}

/** Смещение в минутах от UTC или null, если время без пояса. */
export function offsetMinutes(value: string): number | null {
  const m = value.match(OFFSET_RE);
  if (!m || !value.includes("T")) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -minutes : minutes;
}

/** «UTC+5», «UTC−3:30», «UTC». */
export function zoneLabel(value: string): string | null {
  const offset = offsetMinutes(value);
  if (offset === null) return null;
  if (offset === 0) return "UTC";
  const abs = Math.abs(offset);
  const rest = abs % 60;
  return `UTC${offset < 0 ? "−" : "+"}${Math.floor(abs / 60)}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`;
}

/** Сколько минут в пути. Считается только между двумя временами с поясом
 * — иначе это разница показаний двух разных часов, а не длительность. */
export function travelMinutes(start: string, end: string): number | null {
  if (offsetMinutes(start) === null || offsetMinutes(end) === null) return null;
  const minutes = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000);
  // Больше двух суток — не поездка, а ошибка распознавания или срок
  // действия; такую «длительность» лучше не показывать.
  return Number.isFinite(minutes) && minutes > 0 && minutes <= 48 * 60 ? minutes : null;
}

/** Подписывать ли пояс: да, если концы поездки в разных поясах или билет
 * не в поясе смотрящего — там «09:10» без подписи читается как своё время.
 * viewerOffset — смещение браузера в минутах на этот момент (параметр —
 * для тестов). */
export function zonesWorthShowing(
  start: string,
  end: string | null,
  viewerOffset: (at: Date) => number = (at) => -at.getTimezoneOffset(),
): boolean {
  const offsets = [start, end]
    .filter((v): v is string => !!v)
    .map((v) => ({ offset: offsetMinutes(v), at: new Date(v) }))
    .filter((v): v is { offset: number; at: Date } => v.offset !== null);
  if (offsets.length === 0) return false;
  if (offsets.some((v) => v.offset !== offsets[0].offset)) return true;
  return offsets.some((v) => v.offset !== viewerOffset(v.at));
}
