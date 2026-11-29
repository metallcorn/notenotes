import { test, expect, type Locator, type Page } from "@playwright/test";
import { create } from "./helpers";

// Масштаб содержимого (29.11): «на планшете места много, хочу крупнее — но
// чтобы интерфейс не менялся, а увеличивалось только то, что внутри».
// Текст растёт размером шрифта, карточки — CSS zoom; jsdom не считает ни
// то, ни другое, поэтому проверяем настоящим браузером: содержимое стало
// крупнее, шапка осталась как была, вправо ничего не уехало, печатать можно.

const percent = (page: Page) => page.getByTitle("Вернуть обычный размер");
const storedScale = (page: Page) => page.evaluate(() => localStorage.getItem("notenotes:contentScale"));
const fontPx = (loc: Locator) => loc.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
const box = async (loc: Locator) => (await loc.boundingBox())!;

// Тройка «A− % A+» на всех ширинах спрятана за кнопкой «Aa» в шапке.
async function openStepper(page: Page) {
  // :visible — на телефоне в разметке есть и кнопка настольной шапки (скрыта CSS).
  if (!(await percent(page).isVisible())) await page.locator('[title="Размер содержимого"]:visible').click();
  await expect(percent(page)).toBeVisible();
}

async function grow(page: Page, times: number) {
  await openStepper(page);
  for (let i = 0; i < times; i++) await page.getByTitle("Крупнее").click();
}

async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

// Ближайший прокручиваемый предок: тело заметки не должно получить
// горизонтальную прокрутку оттого, что карточка стала крупнее.
async function scrollerOverflow(loc: Locator): Promise<number> {
  return loc.evaluate((el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if (oy === "auto" || oy === "scroll") return p.scrollWidth - p.clientWidth;
    }
    return 0;
  });
}

async function pinch(page: Page, target: Locator, browserName: string, from: number, to: number) {
  const b = await box(target);
  const cx = b.x + b.width / 2;
  const cy = b.y + Math.min(b.height / 2, 200);
  const points = (d: number) => [
    { x: cx - d / 2, y: cy },
    { x: cx + d / 2, y: cy },
  ];
  if (browserName === "chromium") {
    // Честные касания через CDP: проходят тот же путь, что пальцы, включая
    // touch-action и отмену жеста страницы.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(from) });
    for (let i = 1; i <= 8; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(from + ((to - from) * i) / 8) });
      await page.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return;
  }
  // В WebKit синтетических касаний нет — шлём события сами: проверяется
  // наш обработчик, а не то, как Safari делит жест со страницей.
  const touches = (d: number) => points(d).map((p, identifier) => ({ identifier, clientX: p.x, clientY: p.y }));
  await target.dispatchEvent("touchstart", { touches: touches(from), changedTouches: touches(from), targetTouches: touches(from) });
  for (let i = 1; i <= 8; i++) {
    const t = touches(from + ((to - from) * i) / 8);
    await target.dispatchEvent("touchmove", { touches: t, changedTouches: t, targetTouches: t });
  }
  await target.dispatchEvent("touchend", { touches: [], changedTouches: touches(to), targetTouches: [] });
}

for (const vp of [
  { name: "phone", width: 390, height: 844 },
  { name: "tablet", width: 820, height: 1180 },
  { name: "desktop", width: 1440, height: 900 },
]) {
  test.describe(vp.name, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test("заметка: крупнее становится содержимое, а не интерфейс", async ({ page, browserName, hasTouch }, testInfo) => {
      // Телефон — в мобильных проектах, компьютер — в настольном, планшет — везде.
      test.skip(vp.name === "phone" && !hasTouch, "телефон проверяется в мобильных проектах");
      test.skip(vp.name === "desktop" && hasTouch, "компьютер проверяется в настольном проекте");
      test.setTimeout(90_000);
      const shot = (step: string) =>
        page.screenshot({ path: `test-results/zoom-${testInfo.project.name}-${vp.name}-${step}.png` });

      await page.goto("/");
      await create(page, "Новая заметка");
      const editor = page.locator(".ProseMirror");
      await expect(async () => {
        await editor.click();
        await expect(editor).toBeFocused({ timeout: 1000 });
      }).toPass({ timeout: 10_000 });
      await page.keyboard.type("Абзац про масштаб");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      await expect(page.getByTestId("slash-command-menu")).toBeVisible();
      await page.keyboard.type("табл");
      await page.getByTestId("slash-command-menu").getByRole("button", { name: "Таблица", exact: true }).click();
      await page.getByPlaceholder("Название таблицы").fill("Замеры");
      await page.getByRole("button", { name: "Создать", exact: true }).last().click();
      const card = page.getByTestId("table-embed-card");
      await card.getByRole("button", { name: "Столбец" }).click();
      await card.getByPlaceholder("Название столбца").fill("Показатель");
      await card.getByRole("button", { name: "OK" }).click();
      // Мерим кнопку внутри карточки, а не ячейку: на телефоне таблица
      // открывается карточками, и <th> там нет.
      const inner = card.getByRole("button", { name: "+ Столбец", exact: true });
      await expect(card.getByPlaceholder("Показатель")).toBeVisible();

      const para = editor.locator("p").first();
      const title = page.locator('input[placeholder="Без названия"]:visible').first();
      const before = {
        font: await fontPx(para),
        inner: await box(inner),
        card: await box(card),
        title: await box(title),
        titleFont: await fontPx(title),
      };
      await shot("100");

      // 100 → 115 → 130 → 150
      await grow(page, 3);
      await expect(percent(page)).toHaveText("150%");
      const controls = await box(percent(page));
      await shot("150-controls");

      expect(await fontPx(para)).toBeCloseTo(before.font * 1.5, 0);
      // Карточка: текст внутри в полтора раза крупнее, а сама она — той же
      // ширины, что и колонка текста.
      const innerNow = await box(inner);
      expect(innerNow.height).toBeGreaterThan(before.inner.height * 1.4);
      expect(innerNow.height).toBeLessThan(before.inner.height * 1.6);
      expect(Math.abs((await box(card)).width - before.card.width)).toBeLessThanOrEqual(3);
      // Интерфейс не тронут: заголовок заметки и сами кнопки масштаба.
      expect(await fontPx(title)).toBe(before.titleFont);
      expect((await box(title)).height).toBeCloseTo(before.title.height, 0);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
      expect(await scrollerOverflow(editor)).toBeLessThanOrEqual(1);

      // Печатать при увеличении можно, курсор встаёт туда, куда ткнули.
      await para.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" крупно");
      await expect(para).toHaveText("Абзац про масштаб крупно");
      await shot("150");

      // Размер — настройка устройства: переживает перезагрузку.
      await page.waitForTimeout(1600); // автосохранение заметки
      await page.reload();
      // WebKit после перезагрузки сперва показывает пустой абзац, текст
      // приезжает с синхронизацией — дольше обычных 5 с.
      await expect(page.locator(".ProseMirror p").first()).toHaveText("Абзац про масштаб крупно", { timeout: 15_000 });
      await expect.poll(() => fontPx(page.locator(".ProseMirror p").first())).toBeCloseTo(before.font * 1.5, 0);
      await expect(page.getByTestId("table-embed-card").getByPlaceholder("Показатель")).toBeVisible();

      // Жесты: на тач-экране щипок, с мышью — Ctrl + колесо.
      if (hasTouch) {
        // Свели пальцы вдвое с небольшим запасом: 150% × 0.77 ≈ 115%.
        await pinch(page, page.locator(".ProseMirror"), browserName, 260, 200);
        await expect.poll(() => storedScale(page)).toBe("1.15");
        await expect(page.getByTestId("content-scale-badge")).toHaveText("115%");
      } else {
        await page.locator(".ProseMirror p").first().hover();
        await page.keyboard.down("Control");
        await page.mouse.wheel(0, 100);
        await page.keyboard.up("Control");
        await expect.poll(() => storedScale(page)).toBe("1.3");
        await expect(page.getByTestId("content-scale-badge")).toHaveText("130%");
      }
      // Плашка с процентом гаснет сама.
      await expect(page.getByTestId("content-scale-badge")).toHaveCount(0, { timeout: 3000 });
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);

      // Сброс по проценту возвращает всё как было.
      await openStepper(page);
      await percent(page).click();
      await expect(percent(page)).toHaveText("100%");
      await expect.poll(() => fontPx(page.locator(".ProseMirror p").first())).toBeCloseTo(before.font, 0);
      // Сама кнопка сброса за время опыта не выросла и не съехала по высоте.
      expect((await box(percent(page))).height).toBeCloseTo(controls.height, 0);
    });
  });
}

test.describe("отдельная таблица", () => {
  test.use({ viewport: { width: 820, height: 1180 } });

  test("кнопка «Aa» увеличивает сетку, шапка остаётся", async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.goto("/");
    await expect(async () => {
      const all = page.getByText("Все заметки").first();
      // В WebKit пункт сайдбара «виден», но лежит под списком — клик висит
      // до конца теста. Не вышло за 2 с — значит, список уже открыт.
      if (await all.isVisible()) await all.click({ timeout: 2000 }).catch(() => {});
      await create(page, "Новая таблица");
    }).toPass({ timeout: 40_000 });

    await page.getByRole("button", { name: "Столбец" }).click();
    await page.getByPlaceholder("Название столбца").fill("Показатель");
    await page.getByRole("button", { name: "OK" }).click();
    const th = page.locator("th", { hasText: "Показатель" });
    await expect(th).toBeVisible();
    const title = page.getByPlaceholder("Название таблицы");
    const before = { th: await box(th), title: await box(title) };

    // 100 → 115 → 130
    await grow(page, 2);
    await expect(percent(page)).toHaveText("130%");
    await page.screenshot({ path: `test-results/zoom-${testInfo.project.name}-table-130.png` });
    const thNow = await box(th);
    expect(thNow.height).toBeGreaterThan(before.th.height * 1.2);
    expect(thNow.height).toBeLessThan(before.th.height * 1.4);
    expect((await box(title)).height).toBeCloseTo(before.title.height, 0);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
});
