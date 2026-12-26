import { test, expect } from "@playwright/test";

// Десктоп (1440×900, проект chromium): скриншоты трёх колонок после
// редизайна — боковая колонка, список, заметка с панелью форматирования.
// Проверка одна: всё, что должно быть на экране, видно; остальное — глазами
// по test-results/desktop-*.png.

test("десктоп: боковая колонка, список, заметка", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "+ Заметка" })).toBeVisible();
  await page.getByText("Все заметки").first().click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: "test-results/desktop-list.png" });

  await page.getByRole("button", { name: "+ Заметка" }).click();
  const editor = page.locator(".ProseMirror");
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type("Проверка десктопной шапки");
  await page.getByPlaceholder("Без названия").fill("Десктопная заметка");
  await expect(page.getByTitle("Заголовок 1")).toBeVisible();
  await expect(page.getByTitle("WYSIWYG")).toBeVisible();
  await page.waitForTimeout(600);
  await page.screenshot({ path: "test-results/desktop-editor.png" });
});

// Жалоба 26.12: боковую панель свернули — её аватар, имя и колокольчик
// легли поверх списка заметок. Ширина панели становилась нулём, а
// содержимое ничем не обрезалось. jsdom раскладку не считает — проверяем
// браузером: у свёрнутой панели ничего не видно, соседняя начинается с
// левого края, развёрнутая возвращается как была.
test("десктоп: свёрнутая панель не вылезает поверх соседней", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "+ Заметка" })).toBeVisible();
  // По роли: такой поиск не видит спрятанное, свёрнутая панель даст ноль.
  const profile = page.getByRole("button", { name: /E2E Test/ });
  const search = page.getByPlaceholder("Найти что угодно").last();
  await expect(profile).toBeVisible();
  const searchBefore = (await search.boundingBox())!;

  await page.getByTitle("Скрыть панель").click();
  await expect(profile).toHaveCount(0);
  await expect(search).toBeVisible();
  // Список уехал влево на ширину панели, а не остался под её содержимым.
  await expect.poll(async () => (await search.boundingBox())!.x).toBeLessThan(searchBefore.x - 150);
  await page.screenshot({ path: "test-results/desktop-sidebar-collapsed.png" });

  await page.getByTitle("Скрыть список").click();
  await expect(search).toBeHidden();
  // Кнопки «показать» обеих панелей целиком на экране и не друг на друге.
  await page.waitForTimeout(300);
  const showSidebar = (await page.getByTitle("Показать панель").boundingBox())!;
  const showList = (await page.getByTitle("Показать список").boundingBox())!;
  expect(showSidebar.x).toBeGreaterThanOrEqual(0);
  expect(showList.x).toBeGreaterThanOrEqual(showSidebar.x + showSidebar.width);
  await page.screenshot({ path: "test-results/desktop-both-collapsed.png" });

  await page.getByTitle("Показать список").click();
  await page.getByTitle("Показать панель").click();
  await expect(profile).toBeVisible();
  await expect.poll(async () => Math.round((await search.boundingBox())!.x)).toBe(Math.round(searchBefore.x));

  // Развёрнутая панель меню не режет: профиль открывается и виден целиком.
  await profile.click();
  await expect(page.getByText("Выйти").first()).toBeVisible();
});
