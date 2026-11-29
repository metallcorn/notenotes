import { expect, type Page } from "@playwright/test";

// Создание на телефоне — через «+» нижней панели (шторка «Создать»), на
// десктопе — кнопки в шапке списка. Один помощник на оба случая.
export async function create(page: Page, title: "Новая заметка" | "Новый список" | "Новая таблица") {
  // После goto приложение может открыться сразу в редакторе последней
  // заметки — там нижней панели нет; возвращаемся к списку и пробуем снова.
  await expect(async () => {
    const sheet = page.getByRole("dialog", { name: "Создать" });
    const plus = page.locator('[title="Создать"]:visible');
    if ((await sheet.count()) || (await plus.count())) {
      if (!(await sheet.count())) await plus.first().click();
      await expect(sheet).toBeVisible();
      // Шторка выезжает снизу 0.26 с — WebKit считает кнопку нестабильной,
      // пока идёт анимация, и клик не проходит.
      await page.waitForTimeout(400);
      // На планшетной ширине за шторкой видны и кнопки шапки списка с теми
      // же title — ищем только внутри шторки.
      try {
        await sheet.locator(`[title="${title}"]`).click({ timeout: 5000 });
      } catch (e) {
        // WebKit: клик выполнен, экран уже сменился (переход анимирован), а
        // Playwright так и не считает действие завершённым. Повтор создал бы
        // вторую заметку и увёл со страницы — если шторка закрылась, значит
        // создание случилось.
        if (await sheet.count()) throw e;
      }
      return;
    }
    const header =
      title === "Новая заметка"
        ? page.getByRole("button", { name: "+ Заметка" })
        : page.locator(`[title="${title}"]:visible`).first();
    if (await header.isVisible()) {
      await header.click({ timeout: 3000 });
      return;
    }
    await page.locator("button:visible:has(svg.lucide-chevron-left)").first().click({ timeout: 1500 });
    throw new Error("ещё не на списке");
  }).toPass({ timeout: 20_000 });
}
