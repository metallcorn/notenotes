import { describe, expect, it } from "vitest";
import { offsetMinutes, travelMinutes, wallClock, zoneLabel, zonesWorthShowing } from "./ticketTime";

// Данные вымышленные: Poznań → Lizbona зимой, час разницы.
const DEPART = "2026-12-08T21:30:00+01:00";
const ARRIVE = "2026-12-08T23:55:00+00:00";
const warsaw = () => 60;

describe("время на билете", () => {
  it("показывает часы как на билете", () => {
    expect(wallClock(DEPART)).toBe("2026-12-08T21:30:00");
    expect(wallClock("2026-12-08T21:30:00")).toBe("2026-12-08T21:30:00");
  });

  it("читает смещение, а дату без времени за него не принимает", () => {
    expect(offsetMinutes(DEPART)).toBe(60);
    expect(offsetMinutes("2026-12-08T21:30:00-03:30")).toBe(-210);
    expect(offsetMinutes("2026-12-08T21:30:00")).toBeNull();
    expect(offsetMinutes("2026-12-08")).toBeNull();
  });

  it("подписывает пояс", () => {
    expect(zoneLabel(DEPART)).toBe("UTC+1");
    expect(zoneLabel(ARRIVE)).toBe("UTC");
    expect(zoneLabel("2026-12-08T21:30:00-03:30")).toBe("UTC−3:30");
    expect(zoneLabel("2026-12-08T21:30:00")).toBeNull();
  });

  it("время в пути считает по настоящим моментам, а не по показаниям часов", () => {
    // На часах 21:30 → 23:55, то есть 2:25; на деле перелёт идёт 3:25.
    expect(travelMinutes(DEPART, ARRIVE)).toBe(205);
    // Перелёт на восток через четыре пояса: на часах 7:50, в пути 3:50.
    expect(travelMinutes("2026-12-08T22:15:00+01:00", "2026-12-09T06:05:00+05:00")).toBe(230);
  });

  it("не выдумывает время в пути без пояса, назад во времени и на неделю", () => {
    expect(travelMinutes("2026-12-08T21:30:00", "2026-12-08T23:55:00")).toBeNull();
    expect(travelMinutes(ARRIVE, DEPART)).toBeNull();
    expect(travelMinutes(DEPART, "2026-12-15T21:30:00+01:00")).toBeNull();
  });

  it("пояс подписывается, когда концы в разных поясах", () => {
    expect(zonesWorthShowing(DEPART, ARRIVE, warsaw)).toBe(true);
  });

  it("поездка в своём поясе обходится без подписи", () => {
    expect(zonesWorthShowing(DEPART, "2026-12-08T22:25:00+01:00", warsaw)).toBe(false);
    expect(zonesWorthShowing(DEPART, null, warsaw)).toBe(false);
  });

  it("чужой пояс подписывается и у поездки в одном поясе", () => {
    // Трансфер в другой стране: оба конца там, смотрят из дома.
    expect(zonesWorthShowing("2026-12-09T09:10:00+05:00", null, warsaw)).toBe(true);
    // И наоборот: домашний рейс, а смотрят из поездки.
    expect(zonesWorthShowing(DEPART, "2026-12-08T22:25:00+01:00", () => 300)).toBe(true);
  });

  it("время без пояса подписывать нечем", () => {
    expect(zonesWorthShowing("2026-12-08T21:30:00", null, warsaw)).toBe(false);
    expect(zonesWorthShowing("2026-12-08", null, warsaw)).toBe(false);
  });
});
