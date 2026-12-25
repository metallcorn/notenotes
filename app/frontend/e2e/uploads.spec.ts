import { test, expect, type Page } from "@playwright/test";

// Загрузка файлов в фоне (lib/uploadQueue.ts). Жалоба, с которой всё
// началось: положил тяжёлое видео в заметку, перешёл к следующей — и
// загрузки стало не видно, а готовый файл вставлялся не туда. Здесь
// проверяется то, чего юнит-тесты очереди не видят: настоящий редактор,
// настоящий сервер, настоящий переход между заметками.
//
// Передачу придерживаем сами (page.route), а не большим файлом: так тест
// не зависит от скорости сети и точно знает, что загрузка ещё идёт.

const FILE_INPUT = 'input[type="file"]:not([accept])';

async function makeNote(page: Page, title: string, content = "") {
  const spaces = await (await page.request.get("/api/spaces")).json();
  const resp = await page.request.post("/api/items", { data: { space_id: spaces[0].id, title, content } });
  return (await resp.json()) as { id: string; space_id: string };
}

async function noteContent(page: Page, id: string): Promise<string> {
  return (await (await page.request.get(`/api/items/${id}`)).json()).content as string;
}

/** Придерживает отправку файла, пока тест не отпустит. */
async function holdUploads(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/uploads\?/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await gate;
    await route.continue();
  });
  return release;
}

/** Карточка заметки в средней колонке (то же название есть и в скрытых блоках). */
const listCard = (page: Page, title: string) =>
  page.getByText(title, { exact: true }).filter({ visible: true }).first();

const textFile = (name: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from("Zielony Ptak, sala B, 19:00\n") });

test.describe("десктоп", () => {
  test.skip(({ isMobile }) => isMobile, "раскладка в три колонки");

  test("файл больше предела не отправляется: сразу окно с пределом", async ({ page }) => {
    const note = await makeNote(page, "Wyciąg z konta");
    let sent = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/api/uploads")) sent++;
    });
    await page.goto(`/?item=${note.id}`);
    await expect(page.locator(".ProseMirror")).toBeVisible();
    await page.locator(FILE_INPUT).setInputFiles({
      name: "skan.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.alloc(21 * 1024 * 1024),
    });
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Файл слишком большой");
    await expect(dialog).toContainText("skan.pdf");
    await expect(dialog).toContainText("можно до 20 МБ");
    await expect(dialog).toContainText("до 300 МБ");
    await page.screenshot({ path: "test-results/uploads-too-big.png" });
    await dialog.getByRole("button", { name: "Понятно" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("uploads-dock")).toHaveCount(0);
    expect(sent).toBe(0);
  });

  test("ушёл к другой заметке посреди загрузки — файл ложится в свою", async ({ page }) => {
    const first = await makeNote(page, "Koncert Zielony Ptak", "Bilety kupione.");
    const second = await makeNote(page, "Lista zakupów", "Chleb, mleko.");
    const release = await holdUploads(page);

    await page.goto(`/?item=${first.id}`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toContainText("Bilety kupione.");
    await page.locator(FILE_INPUT).setInputFiles(textFile("program.txt"));

    // Карточка с прогрессом — в заметке, панель загрузок — в углу.
    const card = editor.locator("[data-upload-status]");
    await expect(card).toContainText("program.txt");
    const dock = page.getByTestId("uploads-dock");
    await expect(dock).toContainText("1 файл загружается");
    await page.screenshot({ path: "test-results/uploads-in-note.png" });

    // Уходим к другой заметке, не дожидаясь.
    await listCard(page, "Lista zakupów").click();
    await expect(editor).toContainText("Chleb, mleko.");
    await expect(editor.locator("[data-upload-status]")).toHaveCount(0);
    await expect(dock).toContainText("1 файл загружается");
    await dock.getByTitle("Показать загрузки").click();
    await expect(dock).toContainText("program.txt");
    await expect(dock).toContainText("Koncert Zielony Ptak");
    await page.screenshot({ path: "test-results/uploads-other-note.png" });

    release();
    // Файл дописал сервер — в ТУ заметку, из которой его клали.
    await expect.poll(() => noteContent(page, first.id), { timeout: 15_000 }).toContain("/api/uploads/");
    expect(await noteContent(page, first.id)).toContain("Bilety kupione.");
    expect(await noteContent(page, second.id)).not.toContain("/api/uploads/");
    await expect(dock).toHaveCount(0, { timeout: 10_000 });

    // И в открытой заметке он не появился задним числом.
    await expect(editor).toContainText("Chleb, mleko.");
    await expect(editor).not.toContainText("program.txt");

    // Возвращаемся: файл на месте.
    await listCard(page, "Koncert Zielony Ptak").click();
    await expect(editor).toContainText("Bilety kupione.");
    await expect(editor).toContainText("program.txt");
  });

  test("вернулся в заметку, пока файл грузится, — карточка снова на месте и файл встаёт в неё", async ({ page }) => {
    const first = await makeNote(page, "Koncert Zielony Ptak", "Bilety kupione.");
    await makeNote(page, "Lista zakupów", "Chleb, mleko.");
    const release = await holdUploads(page);

    await page.goto(`/?item=${first.id}`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toContainText("Bilety kupione.");
    await page.locator(FILE_INPUT).setInputFiles(textFile("program.txt"));
    await expect(editor.locator("[data-upload-status]")).toHaveCount(1);

    await listCard(page, "Lista zakupów").click();
    await expect(editor).toContainText("Chleb, mleko.");
    await expect(editor.locator("[data-upload-status]")).toHaveCount(0);

    // Обратно — через панель загрузок, по названию заметки.
    const dock = page.getByTestId("uploads-dock");
    await dock.getByTitle("Показать загрузки").click();
    await dock.getByRole("button", { name: "Koncert Zielony Ptak" }).click();
    await expect(editor).toContainText("Bilety kupione.");
    await expect(editor.locator("[data-upload-status]")).toHaveCount(1);
    await expect(editor.locator("[data-upload-status]")).toContainText("program.txt");

    release();
    await expect(editor.locator("[data-upload-status]")).toHaveCount(0, { timeout: 15_000 });
    await expect(editor).toContainText("program.txt");
    await expect.poll(() => noteContent(page, first.id), { timeout: 15_000 }).toContain("/api/uploads/");
    // Ровно один раз: не и редактор, и сервер.
    expect((await noteContent(page, first.id)).split("/api/uploads/").length - 1).toBe(1);
  });

  test("открытая заметка: файл встаёт на место карточки, между уже набранным", async ({ page }) => {
    const note = await makeNote(page, "Koncert Zielony Ptak");
    const release = await holdUploads(page);

    await page.goto(`/?item=${note.id}`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type("Przed plikiem");
    await page.keyboard.press("Enter");
    await page.locator(FILE_INPUT).setInputFiles(textFile("program.txt"));
    await expect(editor.locator("[data-upload-status]")).toHaveCount(1);
    // Пока грузится — продолжаем печатать ниже.
    await page.keyboard.press("Control+End");
    await page.keyboard.type("Po pliku");

    release();
    await expect(editor.locator("[data-upload-status]")).toHaveCount(0, { timeout: 15_000 });
    await expect(editor).toContainText("program.txt");
    await expect
      .poll(async () => {
        const content = await noteContent(page, note.id);
        return content.includes("/api/uploads/") && content.includes("Po pliku");
      }, { timeout: 15_000 })
      .toBe(true);
    const content = await noteContent(page, note.id);
    expect(content.indexOf("Przed plikiem")).toBeLessThan(content.indexOf("/api/uploads/"));
    expect(content.indexOf("/api/uploads/")).toBeLessThan(content.indexOf("Po pliku"));
  });

  test("выход во время загрузки — своё окно; «Остаться» ничего не обрывает, отмена убирает карточку", async ({ page }) => {
    const note = await makeNote(page, "Koncert Zielony Ptak", "Bilety kupione.");
    await holdUploads(page);

    await page.goto(`/?item=${note.id}`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toContainText("Bilety kupione.");
    await page.locator(FILE_INPUT).setInputFiles(textFile("program.txt"));
    await expect(editor.locator("[data-upload-status]")).toHaveCount(1);

    await page.getByRole("button", { name: /E2E Test/ }).first().click();
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    const guard = page.getByTestId("uploads-leave-guard");
    await expect(guard).toContainText("Файлы ещё загружаются");
    await page.screenshot({ path: "test-results/uploads-leave-guard.png" });
    await guard.getByRole("button", { name: "Остаться" }).click();
    await expect(guard).toHaveCount(0);
    // Не вышли, загрузка жива.
    await expect(page.getByTestId("uploads-dock")).toContainText("1 файл загружается");
    await expect(editor.locator("[data-upload-status]")).toHaveCount(1);

    // Меню профиля осталось открытым — закрываем щелчком мимо.
    await page.mouse.click(900, 500);
    await editor.locator("[data-upload-status]").getByRole("button", { name: "Отменить загрузку" }).click();
    await expect(editor.locator("[data-upload-status]")).toHaveCount(0);
    await expect(page.getByTestId("uploads-dock")).toHaveCount(0);
    await expect(editor).toContainText("Bilety kupione.");
  });
});

test.describe("телефон", () => {
  test.skip(({ isMobile }) => !isMobile, "одна панель за раз");

  test("положил файл, вернулся к списку — загрузка видна и доходит до заметки", async ({ page }, testInfo) => {
    // WebKit в контейнере проходит те же шаги втрое медленнее Chrome.
    test.setTimeout(60_000);
    const note = await makeNote(page, "Koncert Zielony Ptak", "Bilety kupione.");
    const release = await holdUploads(page);

    // На телефоне заметка открывается в «Просмотре» — файл кладём оттуда.
    await page.goto(`/?item=${note.id}`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toContainText("Bilety kupione.");
    await page.locator(FILE_INPUT).setInputFiles(textFile("program.txt"));
    await expect(editor.locator("[data-upload-status]")).toContainText("program.txt");
    const dock = page.getByTestId("uploads-dock");
    await expect(dock).toContainText("1 файл загружается");
    await page.screenshot({ path: `test-results/uploads-${testInfo.project.name}-note.png` });

    await page.locator("button:visible:has(svg.lucide-chevron-left)").first().click();
    await expect(page.getByRole("navigation", { name: "Разделы" })).toBeVisible();
    await expect(dock).toContainText("1 файл загружается");
    await dock.getByTitle("Показать загрузки").click();
    await expect(dock).toContainText("Koncert Zielony Ptak");
    await page.waitForTimeout(300);
    await page.screenshot({ path: `test-results/uploads-${testInfo.project.name}-list.png` });

    release();
    await expect.poll(() => noteContent(page, note.id), { timeout: 15_000 }).toContain("/api/uploads/");
    expect(await noteContent(page, note.id)).toContain("Bilety kupione.");
    expect((await noteContent(page, note.id)).split("/api/uploads/").length - 1).toBe(1);
    await expect(dock).toHaveCount(0, { timeout: 10_000 });
  });
});
