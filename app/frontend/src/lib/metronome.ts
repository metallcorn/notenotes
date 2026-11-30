// Метроном плеера (просьба 30.11: гитарист вступает без барабанщика и должен
// видеть темп). Здесь только арифметика, без DOM и таймеров — её проверяют
// юнит-тесты, а мигает components/BeatPulse.tsx.
//
// Главное требование — метроном не должен уплывать. Поэтому доля не
// отсчитывается таймером от предыдущей (каждая задержка кадра копилась бы),
// а вычисляется из времени, прошедшего с пуска: номер доли — это
// «сколько периодов уже уместилось». Опоздавший кадр мигнёт позже, но
// следующий встанет на своё место.

import type { PlayerSettings } from "./player";

// Те же границы, что в схеме бэкенда (schemas/item.py, PlayerSettings.bpm).
export const MIN_BPM = 30;
export const MAX_BPM = 300;
export const DEFAULT_BPM = 120;

/** Как метроном показан на этом устройстве. */
export type BeatLook = "off" | "edge" | "dot";
export const BEAT_LOOKS: readonly BeatLook[] = ["off", "edge", "dot"];

// Размер точки — выбор устройства: на пюпитре в двух метрах от глаз она
// нужна крупнее, чем на телефоне в руке. Ступени — доля обычного размера.
export const BEAT_SCALES: readonly number[] = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];
export const BEAT_DOT_PX = 48;

export const normalizeBeatScale = (raw: unknown): number => BEAT_SCALES.find((step) => step === raw) ?? 1;

export function stepBeatScale(scale: number, direction: 1 | -1): number {
  const at = BEAT_SCALES.indexOf(normalizeBeatScale(scale));
  return BEAT_SCALES[clamp(at + direction, 0, BEAT_SCALES.length - 1)];
}

// Скругление рамки «Края экрана», px. Какие углы у экрана, страница узнать
// не может (браузер этого не сообщает) — человек подбирает сам, чтобы
// свечение шло вдоль углов, а не пряталось за ними.
export const MAX_BEAT_CORNER = 72;
export const BEAT_CORNER_STEP = 4;
// У телефонов и планшетов углы скруглены почти всегда, у мониторов — нет.
export const TOUCH_BEAT_CORNER = 32;

/** Годное скругление или null — «не выбирали». */
export function normalizeBeatCorner(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? clamp(Math.round(raw), 0, MAX_BEAT_CORNER) : null;
}

export function stepBeatCorner(corner: number, direction: 1 | -1): number {
  const next = direction > 0 ? Math.floor(corner / BEAT_CORNER_STEP) + 1 : Math.ceil(corner / BEAT_CORNER_STEP) - 1;
  return clamp(next * BEAT_CORNER_STEP, 0, MAX_BEAT_CORNER);
}

// Вспышка гаснет за долю периода, но не быстрее и не медленнее этого:
// на 30 уд/мин она не должна тлеть секунду, на 300 — успевать погаснуть.
const FLASH_SHARE = 0.45;
const FLASH_MIN_MS = 90;
const FLASH_MAX_MS = 220;
// Пауза между тапами длиннее — человек начал настукивать заново.
const TAP_RESET_MS = 2000;
const TAP_KEEP = 8;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const clampBpm = (bpm: number): number => clamp(Math.round(bpm), MIN_BPM, MAX_BPM);

/** Что бы ни пришло — либо годный темп, либо «не задан». */
export function normalizeBpm(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? clampBpm(raw) : null;
}

export const beatPeriodMs = (bpm: number): number => 60000 / bpm;

/**
 * Доля на момент elapsedMs после пуска: её номер (с нуля) и яркость вспышки
 * (1 — сам удар, дальше гаснет до 0).
 */
export function beatAt(elapsedMs: number, bpm: number): { index: number; level: number } {
  const period = beatPeriodMs(bpm);
  const elapsed = Math.max(0, elapsedMs);
  // Поправка на округление: ровно на границе доли деление может дать
  // 3.9999999 вместо 4 — и удар показался бы кадром позже.
  const index = Math.floor(elapsed / period + 1e-9);
  const since = Math.max(0, elapsed - index * period);
  const flash = clamp(period * FLASH_SHARE, FLASH_MIN_MS, FLASH_MAX_MS);
  return { index, level: Math.max(0, 1 - since / flash) };
}

/**
 * Темп по тапам (моменты в мс, по возрастанию). Считается по ровной серии
 * в конце: пауза дольше двух секунд начинает серию заново. Одного тапа мало.
 */
export function tapTempo(taps: readonly number[]): number | null {
  let from = taps.length - 1;
  while (from > 0 && taps[from] - taps[from - 1] <= TAP_RESET_MS && taps.length - from < TAP_KEEP) from--;
  const series = taps.slice(from);
  if (series.length < 2) return null;
  const span = series[series.length - 1] - series[0];
  if (span <= 0) return null;
  return clampBpm((60000 * (series.length - 1)) / span);
}

/** Новый тап в журнал: старую серию после долгой паузы выбрасываем. */
export function pushTap(taps: readonly number[], now: number): number[] {
  const fresh = taps.length > 0 && now - taps[taps.length - 1] > TAP_RESET_MS ? [] : taps;
  return [...fresh, now].slice(-TAP_KEEP);
}

/** Темп песни в настройке плеера; null — убрать. */
export function withBpm(s: PlayerSettings, bpm: number | null): PlayerSettings {
  const { bpm: _old, ...rest } = s;
  return bpm === null ? rest : { ...rest, bpm: clampBpm(bpm) };
}

/** Шаг темпа на 1 уд/мин; с незаданного — сразу 120. */
export function stepBpm(s: PlayerSettings, direction: 1 | -1): PlayerSettings {
  return withBpm(s, s.bpm ? s.bpm + direction : DEFAULT_BPM);
}
