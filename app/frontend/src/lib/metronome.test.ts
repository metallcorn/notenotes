import { describe, expect, it } from "vitest";
import { normalizePlayer, samePlayer, stepDuration, stepIntro, withIntro } from "./player";
import {
  BEAT_SCALES,
  DEFAULT_BPM,
  MAX_BEAT_CORNER,
  MAX_BPM,
  MIN_BPM,
  beatAt,
  beatPeriodMs,
  normalizeBeatCorner,
  normalizeBeatScale,
  normalizeBpm,
  pushTap,
  stepBeatCorner,
  stepBeatScale,
  stepBpm,
  tapTempo,
  withBpm,
} from "./metronome";

describe("доля по времени", () => {
  it("первый удар — в момент пуска, дальше — каждые 60/темп секунд", () => {
    expect(beatAt(0, 120)).toEqual({ index: 0, level: 1 });
    expect(beatAt(499, 120).index).toBe(0);
    expect(beatAt(500, 120)).toEqual({ index: 1, level: 1 });
    expect(beatAt(1000, 60).index).toBe(1);
  });

  it("вспышка гаснет между ударами и к следующему погасла", () => {
    const levels = [0, 50, 100, 200, 400].map((ms) => beatAt(ms, 120).level);
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) expect(levels[i]).toBeLessThan(levels[i - 1]);
    expect(beatAt(400, 120).level).toBe(0);
    // И на самом быстром темпе между ударами есть темнота.
    expect(beatAt(beatPeriodMs(MAX_BPM) - 20, MAX_BPM).level).toBe(0);
  });

  it("не уплывает: через час удар там же, где ему положено по часам", () => {
    // Темп с «некруглым» периодом: 60000/130 = 461.538… мс.
    for (const bpm of [130, 97, 171]) {
      const period = beatPeriodMs(bpm);
      const beatsPerHour = bpm * 60;
      const onTheHour = beatAt(beatsPerHour * period, bpm);
      expect(onTheHour.index).toBe(beatsPerHour);
      expect(onTheHour.level).toBeCloseTo(1, 6);
      expect(beatAt(beatsPerHour * period - 1, bpm).index).toBe(beatsPerHour - 1);
      expect(beatAt(3_600_000, bpm).index).toBe(beatsPerHour);
    }
  });

  it("кадр опоздал — следующий удар всё равно на своём месте", () => {
    // Кадры идут как попало (16, 40, 200 мс), номер доли зависит только от часов.
    let t = 0;
    for (const step of [16, 40, 200, 16, 700, 33, 16, 16, 1500, 16]) {
      t += step;
      expect(beatAt(t, 100).index).toBe(Math.floor(t / 600));
    }
  });

  it("время до пуска — нулевая доля, а не отрицательная", () => {
    expect(beatAt(-50, 120)).toEqual({ index: 0, level: 1 });
  });
});

describe("темп тапами", () => {
  it("ровные тапы дают темп", () => {
    expect(tapTempo([0, 500, 1000, 1500])).toBe(120);
    expect(tapTempo([1000, 1750])).toBe(80);
  });

  it("одного тапа мало", () => {
    expect(tapTempo([])).toBeNull();
    expect(tapTempo([1234])).toBeNull();
  });

  it("после паузы серия начинается заново", () => {
    expect(tapTempo([0, 1000, 2000, 9000, 9400, 9800])).toBe(150);
    let taps: number[] = [];
    for (const at of [0, 1000, 2000, 9000]) taps = pushTap(taps, at);
    expect(taps).toEqual([9000]);
    expect(tapTempo(taps)).toBeNull();
  });

  it("считает по последним восьми тапам и не выходит за границы", () => {
    let taps: number[] = [];
    for (let i = 0; i < 20; i++) taps = pushTap(taps, i * 600);
    expect(taps).toHaveLength(8);
    expect(tapTempo(taps)).toBe(100);
    expect(tapTempo([0, 50, 100])).toBe(MAX_BPM);
    expect(tapTempo([0, 1990, 3980])).toBe(30);
  });
});

describe("темп в настройке плеера", () => {
  it("темп не задан — настройка остаётся парой чисел", () => {
    expect(normalizePlayer({ intro: 15, duration: 210 })).toEqual({ intro: 15, duration: 210 });
    expect(normalizePlayer({ intro: 15, duration: 210, bpm: null })).not.toHaveProperty("bpm");
    expect(normalizePlayer({ intro: 15, duration: 210, bpm: 0 })).not.toHaveProperty("bpm");
  });

  it("темп приводится к границам", () => {
    expect(normalizePlayer({ intro: 15, duration: 210, bpm: 96 }).bpm).toBe(96);
    expect(normalizePlayer({ intro: 15, duration: 210, bpm: 96.4 }).bpm).toBe(96);
    expect(normalizeBpm(5)).toBe(MIN_BPM);
    expect(normalizeBpm(5000)).toBe(MAX_BPM);
    expect(normalizeBpm("быстро")).toBeNull();
    expect(normalizeBpm(Number.NaN)).toBeNull();
  });

  it("смена темпа — это изменение настройки: её надо сохранить", () => {
    const base = { intro: 15, duration: 210 };
    expect(samePlayer(base, { ...base, bpm: null })).toBe(true);
    expect(samePlayer(base, { ...base, bpm: 96 })).toBe(false);
    expect(samePlayer({ ...base, bpm: 96 }, { ...base, bpm: 97 })).toBe(false);
    expect(samePlayer({ ...base, bpm: 96 }, { ...base, bpm: 96 })).toBe(true);
  });

  it("шаг — 1 уд/мин; с незаданного — сразу 120; в границы упирается", () => {
    const base = { intro: 15, duration: 210 };
    expect(stepBpm(base, 1).bpm).toBe(DEFAULT_BPM);
    expect(stepBpm(base, -1).bpm).toBe(DEFAULT_BPM);
    expect(stepBpm({ ...base, bpm: 96 }, 1).bpm).toBe(97);
    expect(stepBpm({ ...base, bpm: 96 }, -1).bpm).toBe(95);
    expect(stepBpm({ ...base, bpm: MAX_BPM }, 1).bpm).toBe(MAX_BPM);
    expect(stepBpm({ ...base, bpm: MIN_BPM }, -1).bpm).toBe(MIN_BPM);
  });

  it("убрать темп — поле исчезает, остальное на месте", () => {
    expect(withBpm({ intro: 15, duration: 210, bpm: 96 }, null)).toEqual({ intro: 15, duration: 210 });
    expect(withBpm({ intro: 15, duration: 210 }, 140)).toEqual({ intro: 15, duration: 210, bpm: 140 });
  });

  it("шаги вступления и длины песни темп не теряют", () => {
    const s = { intro: 15, duration: 210, bpm: 96 };
    expect(stepIntro(s, 1).bpm).toBe(96);
    expect(stepDuration(s, -1).bpm).toBe(96);
    expect(withIntro(s, 7).bpm).toBe(96);
  });
});

describe("вид метронома на устройстве", () => {
  it("размер точки шагает по ступеням и упирается в края", () => {
    expect(stepBeatScale(1, 1)).toBe(1.25);
    expect(stepBeatScale(1, -1)).toBe(0.75);
    expect(stepBeatScale(0.75, -1)).toBe(0.75);
    const largest = BEAT_SCALES[BEAT_SCALES.length - 1];
    expect(stepBeatScale(largest, 1)).toBe(largest);
    let scale = BEAT_SCALES[0];
    for (let i = 0; i < 20; i++) scale = stepBeatScale(scale, 1);
    expect(scale).toBe(largest);
  });

  it("мусор вместо размера — обычная точка", () => {
    expect(normalizeBeatScale(2)).toBe(2);
    expect(normalizeBeatScale(1.1)).toBe(1);
    expect(normalizeBeatScale("большая")).toBe(1);
    expect(normalizeBeatScale(null)).toBe(1);
    expect(stepBeatScale(7, 1)).toBe(1.25);
  });

  it("скругление шагает по 4 px от прямых углов до предела", () => {
    expect(stepBeatCorner(0, 1)).toBe(4);
    expect(stepBeatCorner(0, -1)).toBe(0);
    expect(stepBeatCorner(32, 1)).toBe(36);
    expect(stepBeatCorner(32, -1)).toBe(28);
    // Не на сетке — встаёт на ближайшую ступень в свою сторону.
    expect(stepBeatCorner(30, 1)).toBe(32);
    expect(stepBeatCorner(30, -1)).toBe(28);
    expect(stepBeatCorner(MAX_BEAT_CORNER, 1)).toBe(MAX_BEAT_CORNER);
  });

  it("сохранённое скругление: число в границах или «не выбирали»", () => {
    expect(normalizeBeatCorner(24)).toBe(24);
    expect(normalizeBeatCorner(0)).toBe(0);
    expect(normalizeBeatCorner(-8)).toBe(0);
    expect(normalizeBeatCorner(999)).toBe(MAX_BEAT_CORNER);
    expect(normalizeBeatCorner(null)).toBeNull();
    expect(normalizeBeatCorner("круглые")).toBeNull();
  });
});
