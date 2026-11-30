import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLAYER,
  MAX_DURATION,
  MAX_INTRO,
  formatClock,
  formatCountdown,
  normalizePlayer,
  progressDelta,
  retime,
  samePlayer,
  scrollSeconds,
  stepDuration,
  stepIntro,
  timeAt,
  withByTempo,
  withIntro,
  type PlayerSettings,
} from "./player";

describe("настройка плеера", () => {
  it("пустая настройка — умолчания", () => {
    expect(normalizePlayer(null)).toEqual(DEFAULT_PLAYER);
    expect(normalizePlayer(undefined)).toEqual(DEFAULT_PLAYER);
    expect(normalizePlayer({})).toEqual(DEFAULT_PLAYER);
  });

  it("мусор не ломает плеер — получается годная пара", () => {
    expect(normalizePlayer({ intro: Number.NaN, duration: Number.POSITIVE_INFINITY })).toEqual(DEFAULT_PLAYER);
    expect(normalizePlayer({ intro: -5, duration: 3 })).toEqual({ intro: 0, duration: 10 });
    expect(normalizePlayer({ intro: 99999, duration: 99999 })).toEqual({ intro: MAX_INTRO, duration: MAX_DURATION });
    expect(normalizePlayer({ intro: 12.4, duration: 180.6 })).toEqual({ intro: 12, duration: 181 });
  });

  it("на сам текст всегда остаётся хотя бы 10 секунд", () => {
    expect(normalizePlayer({ intro: 100, duration: 60 })).toEqual({ intro: 50, duration: 60 });
    expect(scrollSeconds({ intro: 50, duration: 60 })).toBe(10);
  });
});

describe("шаги", () => {
  it("вступление шагает по 5 секунд и не уходит ниже нуля", () => {
    expect(stepIntro({ intro: 15, duration: 210 }, 1)).toEqual({ intro: 20, duration: 210 });
    expect(stepIntro({ intro: 15, duration: 210 }, -1)).toEqual({ intro: 10, duration: 210 });
    expect(stepIntro({ intro: 0, duration: 210 }, -1)).toEqual({ intro: 0, duration: 210 });
  });

  it("вступление, пойманное тапом, следующим шагом встаёт на ровное число", () => {
    expect(stepIntro({ intro: 3, duration: 210 }, 1).intro).toBe(5);
    expect(stepIntro({ intro: 3, duration: 210 }, -1).intro).toBe(0);
    expect(stepIntro({ intro: 17, duration: 210 }, -1).intro).toBe(15);
  });

  it("вступление не съедает всю песню", () => {
    expect(stepIntro({ intro: 50, duration: 60 }, 1)).toEqual({ intro: 50, duration: 60 });
    expect(stepIntro({ intro: 45, duration: 60 }, 1).intro).toBe(50);
  });

  it("«быстрее» укорачивает песню, «медленнее» — удлиняет", () => {
    expect(stepDuration({ intro: 15, duration: 210 }, -1).duration).toBe(205);
    expect(stepDuration({ intro: 15, duration: 210 }, 1).duration).toBe(215);
    expect(stepDuration({ intro: 15, duration: 212 }, 1).duration).toBe(215);
    expect(stepDuration({ intro: 15, duration: 212 }, -1).duration).toBe(210);
  });

  it("песня не становится короче вступления плюс 10 секунд и длиннее часа", () => {
    expect(stepDuration({ intro: 15, duration: 25 }, -1).duration).toBe(25);
    expect(stepDuration({ intro: 0, duration: MAX_DURATION }, 1).duration).toBe(MAX_DURATION);
  });

  it("упёрлись в границу — настройка та же, кнопку можно гасить", () => {
    const s = { intro: 0, duration: 10 };
    expect(samePlayer(stepIntro(s, -1), s)).toBe(true);
    expect(samePlayer(stepDuration(s, -1), s)).toBe(true);
    expect(samePlayer(stepDuration(s, 1), s)).toBe(false);
  });

  it("вступление «по факту»: тапнули на третьей секунде", () => {
    expect(withIntro({ intro: 15, duration: 210 }, 3.4)).toEqual({ intro: 3, duration: 210 });
    expect(withIntro({ intro: 15, duration: 210 }, 0.2)).toEqual({ intro: 0, duration: 210 });
    // Длину песни тап не меняет — даже если ждали дольше, чем она идёт.
    expect(withIntro({ intro: 15, duration: 30 }, 500)).toEqual({ intro: 20, duration: 30 });
  });
});

describe("время и положение текста", () => {
  const s = { intro: 15, duration: 215 };

  it("начало текста — конец вступления, конец текста — конец песни", () => {
    expect(timeAt(0, s)).toBe(15);
    expect(timeAt(1, s)).toBe(215);
    expect(timeAt(0.5, s)).toBe(115);
    expect(timeAt(7, s)).toBe(215);
    expect(timeAt(-1, s)).toBe(15);
  });

  it("за всё время прокрутки текст проходит ровно от начала до конца", () => {
    expect(progressDelta(scrollSeconds(s), s)).toBeCloseTo(1, 10);
    expect(progressDelta(20, s)).toBeCloseTo(0.1, 10);
  });

  it("сменили длину песни — текст на месте, сдвинулись только часы", () => {
    const p = 0.5;
    expect(timeAt(p, s)).toBe(115);
    expect(timeAt(p, stepDuration(s, -1))).toBe(112.5);
  });
});

describe("скорость по темпу", () => {
  const song = { intro: 15, duration: 210, bpm: 120, by_tempo: true };

  it("выбор хранится только включённым: выключенный — та же настройка, что раньше", () => {
    expect(normalizePlayer({ intro: 15, duration: 210, by_tempo: true })).toEqual({ intro: 15, duration: 210, by_tempo: true });
    expect(normalizePlayer({ intro: 15, duration: 210, by_tempo: false })).toEqual({ intro: 15, duration: 210 });
    expect("by_tempo" in normalizePlayer({ intro: 15, duration: 210, by_tempo: false })).toBe(false);
    // @ts-expect-error — чужие руки: не true, значит выключено
    expect("by_tempo" in normalizePlayer({ intro: 15, duration: 210, by_tempo: "да" })).toBe(false);
    expect(withByTempo({ intro: 15, duration: 210, bpm: 96 }, true)).toEqual({ intro: 15, duration: 210, bpm: 96, by_tempo: true });
    expect(withByTempo(song, false)).toEqual({ intro: 15, duration: 210, bpm: 120 });
  });

  it("переключение — это изменение настройки: её надо сохранить", () => {
    const off = { intro: 15, duration: 210, bpm: 120 };
    expect(samePlayer(off, song)).toBe(false);
    expect(samePlayer(off, { ...off, by_tempo: false })).toBe(true);
    expect(samePlayer(song, { ...song })).toBe(true);
  });

  it("темп вдвое медленнее — вступление и песня вдвое дольше, и наоборот", () => {
    expect(retime(song, 60)).toEqual({ intro: 30, duration: 420, bpm: 60, by_tempo: true });
    expect(retime(song, 240)).toEqual({ intro: 8, duration: 105, bpm: 240, by_tempo: true });
    expect(retime(song, 120)).toEqual(song);
  });

  it("доли песни сохраняются: темп × время остаётся тем же с точностью до секунды", () => {
    for (let bpm = 60; bpm <= 200; bpm++) {
      const next = retime(song, bpm);
      expect(Math.abs((next.duration * bpm) / 60 - 420)).toBeLessThanOrEqual(bpm / 120 + 1e-9);
      expect(next.duration - next.intro).toBeGreaterThanOrEqual(10);
    }
  });

  it("считаем от опорной настройки, а не шаг от шага: мелкий шаг иначе теряется в округлении", () => {
    let fromAnchor: PlayerSettings = song;
    let stepByStep: PlayerSettings = song;
    for (let bpm = 119; bpm >= 84; bpm--) {
      fromAnchor = retime(song, bpm);
      stepByStep = retime(stepByStep, bpm);
    }
    expect(fromAnchor).toEqual({ intro: 21, duration: 300, bpm: 84, by_tempo: true });
    // Шаг от шага вступление не выросло бы вовсе: 15 с × 120/119 — всё те же 15.
    expect(stepByStep).toEqual({ intro: 15, duration: 299, bpm: 84, by_tempo: true });
    // И обратный путь возвращает песню ровно к прежней.
    for (let bpm = 85; bpm <= 120; bpm++) fromAnchor = retime(song, bpm);
    expect(fromAnchor).toEqual(song);
  });

  it("границы держатся: песня не длиннее часа, тексту остаётся 10 секунд", () => {
    const long = { intro: 500, duration: 3000, bpm: 120, by_tempo: true };
    expect(retime(long, 30)).toEqual({ intro: 600, duration: 3600, bpm: 30, by_tempo: true });
    const short = { intro: 20, duration: 30, bpm: 60, by_tempo: true };
    expect(retime(short, 300)).toEqual({ intro: 0, duration: 10, bpm: 300, by_tempo: true });
  });

  it("темпа ещё не было — он просто появляется, времена на месте", () => {
    expect(retime({ intro: 15, duration: 210, by_tempo: true }, 96)).toEqual({ intro: 15, duration: 210, bpm: 96, by_tempo: true });
  });

  it("шаги вступления и длины выбор не теряют", () => {
    expect(stepIntro(song, 1).by_tempo).toBe(true);
    expect(stepDuration(song, -1).by_tempo).toBe(true);
    expect(withIntro(song, 7).by_tempo).toBe(true);
  });
});

describe("часы", () => {
  it("минуты и секунды", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(9.99)).toBe("0:09");
    expect(formatClock(75)).toBe("1:15");
    expect(formatClock(3600)).toBe("60:00");
    expect(formatClock(-4)).toBe("0:00");
  });

  it("обратный отсчёт показывает 0:01 до самого конца", () => {
    expect(formatCountdown(15)).toBe("0:15");
    expect(formatCountdown(14.2)).toBe("0:15");
    expect(formatCountdown(0.3)).toBe("0:01");
    expect(formatCountdown(0)).toBe("0:00");
    expect(formatCountdown(-2)).toBe("0:00");
  });
});
