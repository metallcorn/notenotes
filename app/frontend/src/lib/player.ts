// Плеер: автопрокрутка заметки в полноэкранном режиме (просьба 29.11 — текст
// песни на репетиции). Здесь только арифметика, без DOM: её проверяют
// юнит-тесты, а экран рисует components/ReaderMode.tsx.
//
// Скорость не задаётся «попугаями». У песни два числа, которые человек и так
// знает: сколько длится вступление (текст стоит) и сколько идёт песня целиком
// (к этому моменту текст доезжает до конца). Скорость получается сама, и на
// другом экране или с другим размером шрифта подстраивается без настройки.

import { normalizeBpm } from "./metronome";

export interface PlayerSettings {
  /** Секунды, пока текст стоит. */
  intro: number;
  /** Секунды от старта до конца текста, вместе со вступлением. */
  duration: number;
  /** Темп песни для метронома (lib/metronome.ts), уд/мин. Нет — не задан. */
  bpm?: number | null;
  /**
   * Скорость по темпу: песня считается в долях, и смена темпа растягивает
   * или сжимает оба времени (retime). Нет — времена от темпа не зависят.
   */
  by_tempo?: boolean;
}

export const DEFAULT_PLAYER: PlayerSettings = { intro: 15, duration: 210 };

// Те же границы, что в схеме бэкенда (schemas/item.py, PlayerSettings).
export const PLAYER_STEP = 5;
export const MAX_INTRO = 600;
export const MAX_DURATION = 3600;
/** Меньше этого на сам текст не оставляем: это уже прыжок, а не прокрутка. */
export const MIN_SCROLL = 10;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Что бы ни пришло (старая запись, чужие руки) — получаем годную пару. */
export function normalizePlayer(raw: Partial<PlayerSettings> | null | undefined): PlayerSettings {
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback);
  const duration = clamp(num(raw?.duration, DEFAULT_PLAYER.duration), MIN_SCROLL, MAX_DURATION);
  const intro = clamp(num(raw?.intro, DEFAULT_PLAYER.intro), 0, Math.min(MAX_INTRO, duration - MIN_SCROLL));
  // Незаданный темп — это отсутствие поля, а не null: так настройка без
  // метронома остаётся той же парой чисел, что и раньше.
  const bpm = normalizeBpm(raw?.bpm);
  return {
    intro,
    duration,
    ...(bpm === null ? null : { bpm }),
    ...(raw?.by_tempo === true ? { by_tempo: true } : null),
  };
}

export const samePlayer = (a: PlayerSettings, b: PlayerSettings): boolean =>
  a.intro === b.intro && a.duration === b.duration && (a.bpm ?? null) === (b.bpm ?? null) && !a.by_tempo === !b.by_tempo;

// Шаг по сетке в 5 секунд: вступление, пойманное тапом («0:03»), следующим
// нажатием встаёт на ровное число, а не становится 0:08.
function stepOnGrid(value: number, direction: 1 | -1): number {
  return direction > 0
    ? Math.floor(value / PLAYER_STEP) * PLAYER_STEP + PLAYER_STEP
    : Math.ceil(value / PLAYER_STEP) * PLAYER_STEP - PLAYER_STEP;
}

export function stepIntro(s: PlayerSettings, direction: 1 | -1): PlayerSettings {
  const intro = clamp(stepOnGrid(s.intro, direction), 0, Math.min(MAX_INTRO, s.duration - MIN_SCROLL));
  return { ...s, intro };
}

/** «Быстрее» — песня короче (direction −1), «Медленнее» — длиннее (+1). */
export function stepDuration(s: PlayerSettings, direction: 1 | -1): PlayerSettings {
  const duration = clamp(stepOnGrid(s.duration, direction), s.intro + MIN_SCROLL, MAX_DURATION);
  return { ...s, duration };
}

/** Вступление, пойманное на ходу: «тапни, когда пошли слова». */
export function withIntro(s: PlayerSettings, elapsed: number): PlayerSettings {
  const intro = clamp(Math.round(elapsed), 0, Math.min(MAX_INTRO, s.duration - MIN_SCROLL));
  return { ...s, intro };
}

/** Скорость по темпу или по времени; выключенное — отсутствие поля. */
export function withByTempo(s: PlayerSettings, on: boolean): PlayerSettings {
  const { by_tempo: _old, ...rest } = s;
  return on ? { ...rest, by_tempo: true } : rest;
}

/**
 * Скорость по темпу: в песне столько-то долей, поэтому с новым темпом и
 * вступление, и вся песня длятся во столько же раз дольше или короче.
 *
 * Считать надо от опорной настройки (anchor) — той, с которой человек начал
 * крутить темп, — а не от предыдущего шага: времена — целые секунды, и
 * мелкий шаг теряется в округлении (вступление 15 с при шаге 120→119 так
 * и осталось бы 15, сколько ни шагай).
 */
export function retime(anchor: PlayerSettings, bpm: number): PlayerSettings {
  const from = normalizeBpm(anchor.bpm);
  const to = normalizeBpm(bpm);
  if (to === null) return anchor;
  if (from === null) return { ...anchor, bpm: to };
  const k = from / to;
  return normalizePlayer({ ...anchor, intro: anchor.intro * k, duration: anchor.duration * k, bpm: to });
}

/** Сколько секунд едет сам текст. */
export const scrollSeconds = (s: PlayerSettings): number => Math.max(MIN_SCROLL, s.duration - s.intro);

/**
 * Время песни для доли прокрутки p (0…1). Положение текста и есть время:
 * потянул текст пальцем — «перемотал»; сменил длину песни — текст остался
 * на месте, сдвинулись только часы.
 */
export const timeAt = (p: number, s: PlayerSettings): number => s.intro + clamp(p, 0, 1) * scrollSeconds(s);

/** На какую долю текст уезжает за dt секунд. */
export const progressDelta = (dt: number, s: PlayerSettings): number => dt / scrollSeconds(s);

export function formatClock(seconds: number): string {
  const v = Math.max(0, Math.floor(seconds + 1e-6));
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`;
}

/** Обратный отсчёт вступления: 0:01 держится до самого конца, а не 0:00. */
export const formatCountdown = (seconds: number): string => formatClock(Math.ceil(Math.max(0, seconds) - 1e-6));
