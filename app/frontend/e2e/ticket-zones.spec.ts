import { test, expect } from "@playwright/test";

// Время на билете местное: вылет — по часам города вылета, прилёт — по
// часам города прилёта. Карточка показывает часы как на билете, и без
// подписи «21:30 → 23:55» через пояс читается как перелёт на 2:25, а
// владелец в поездке решил, что пояса не учитываются вовсе (14.12).
// Проверяем, что пояс и время в пути видны там, где пояса расходятся, и
// не шумят там, где поездка целиком в поясе смотрящего. Данные вымышлены.

const UPLOAD = "/api/uploads/00000000-0000-4000-8000-000000000001";
const card = (attrs: Record<string, string>) =>
  `<div data-ticket-attachment data-url="${UPLOAD}" ${Object.entries(attrs).map(([k, v]) => `data-${k}="${v}"`).join(" ")}></div>`;

const CONTENT = [
  card({
    "ticket-type": "flight", title: "ZZ 202",
    "datetime-start": "2026-12-08T21:30:00+01:00", "datetime-end": "2026-12-08T23:55:00+00:00",
    "location-from": "Poznań", "location-to": "Lizbona",
  }),
  card({
    "ticket-type": "flight", title: "ZZ 303",
    "datetime-start": "2026-12-12T22:40:00+00:00", "datetime-end": "2026-12-13T03:15:00+01:00",
    "location-from": "Lizbona", "location-to": "Poznań",
  }),
  card({
    "ticket-type": "train", title: "IC 1234",
    "datetime-start": "2026-12-14T09:30:00+01:00", "datetime-end": "2026-12-14T12:10:00+01:00",
    "location-from": "Poznań", "location-to": "Warszawa",
  }),
].join("\n\n");

test.use({ timezoneId: "Europe/Warsaw" });

test("карточка билета подписывает пояс и время в пути", async ({ page }, testInfo) => {
  const spaces = await (await page.request.get("/api/spaces")).json();
  const resp = await page.request.post("/api/items", {
    data: { space_id: spaces[0].id, title: "Перелёт Poznań — Lizbona", content: CONTENT },
  });
  const id = (await resp.json()).id;
  await page.goto(`/?item=${id}`);

  const cards = page.locator(".ProseMirror [data-node-view-wrapper]");
  await expect(cards).toHaveCount(3);

  // Туда: на часах 21:30 → 23:55, в пути на час больше — пояса разные.
  const out = cards.nth(0);
  await expect(out).toContainText("21:30");
  await expect(out).toContainText("23:55");
  await expect(out.getByTestId("ticket-zone-from")).toHaveText("UTC+1");
  await expect(out.getByTestId("ticket-zone-to")).toHaveText("UTC");
  await expect(out.getByTestId("ticket-travel")).toHaveText("3 ч 25 мин");

  // Обратно через полночь: дата прилёта рядом с поясом.
  const back = cards.nth(1);
  await expect(back.getByTestId("ticket-zone-from")).toHaveText("UTC");
  await expect(back.getByTestId("ticket-zone-to")).toHaveText("13 дек · UTC+1");
  await expect(back.getByTestId("ticket-travel")).toHaveText("3 ч 35 мин");

  // Поезд в своём поясе: время в пути есть, подписи пояса нет.
  const train = cards.nth(2);
  await expect(train.getByTestId("ticket-travel")).toHaveText("2 ч 40 мин");
  await expect(train.getByTestId("ticket-zone-from")).toHaveCount(0);
  await expect(train.getByTestId("ticket-zone-to")).toHaveCount(0);

  // Подписи не выталкивают карточку за край узкого экрана.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  for (const label of await page.getByTestId("ticket-zone-to").all()) {
    const box = (await label.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  await out.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `test-results/ticket-zones-${testInfo.project.name}.png` });
});
