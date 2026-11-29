import { test, expect, type Locator, type Page } from "@playwright/test";

// Полный экран и плеер (29.11): «на репетиции — чтобы видеть текст», и то же
// самое на публичной странице: «я настроил и пошарил, а он может включить».
// Прокрутка, наложение поверх приложения и автоскрытие кнопок — геометрия и
// время, jsdom их не считает; проверяем настоящими браузерами, включая
// телефонные (в мобильных проектах тот же файл).

const LYRICS = Array.from({ length: 90 }, (_, i) => `Строка ${i + 1}: ла-ла-ла, тестовая песня`).join("\n\n");

const top = (page: Page) => page.getByTestId("reader-top");
const panel = (page: Page) => page.getByTestId("reader-panel");
const enterButton = (page: Page) => page.locator('[title="На весь экран"]:visible');

// Прокручиваемый контейнер режима — ближайший предок заголовка с прокруткой.
const scrollerState = (page: Page) =>
  page.evaluate(() => {
    let el = document.querySelector('[data-testid="reader-title"]') as HTMLElement | null;
    for (; el; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY;
      if (oy === "auto" || oy === "scroll") break;
    }
    if (!el) return null;
    const r = el.getBoundingClientRect();
    // Что на самом деле лежит под пальцем в середине экрана: если режим
    // оказался ПОД шапкой или нижней панелью приложения, это будут они.
    const hit = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return {
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      covers: r.left <= 0.5 && r.top <= 0.5 && r.right >= window.innerWidth - 0.5 && r.bottom >= window.innerHeight - 0.5,
      hitInside: !!hit && el.contains(hit),
    };
  });

const scrollTop = async (page: Page) => (await scrollerState(page))!.top;

// Тап по тексту: на тач-экране — касанием, с мышью — щелчком.
async function tapText(page: Page, hasTouch: boolean) {
  const line = page.locator(".ProseMirror p:visible").filter({ hasText: "тестовая песня" });
  // Строка из середины экрана: верхние закрыты панелью с кнопкой выхода.
  const box = await visibleMiddle(page, line);
  if (hasTouch) await page.touchscreen.tap(box.x, box.y);
  else await page.mouse.click(box.x, box.y);
}

async function visibleMiddle(page: Page, lines: Locator) {
  const vh = page.viewportSize()!.height;
  const n = await lines.count();
  for (let i = 0; i < n; i++) {
    const b = await lines.nth(i).boundingBox();
    if (b && b.y > vh * 0.35 && b.y + b.height < vh * 0.55) return { x: b.x + Math.min(40, b.width / 2), y: b.y + b.height / 2 };
  }
  throw new Error("в середине экрана нет строки текста");
}

async function createNote(page: Page, spaceId: string, title: string) {
  const resp = await page.request.post("/api/items", { data: { space_id: spaceId, title, content: LYRICS } });
  expect(resp.ok()).toBeTruthy();
  return (await resp.json()).id as string;
}

test("заметка: полный экран прячет интерфейс, плеер прокручивает и запоминает настройку", async ({ page, hasTouch, browserName }, testInfo) => {
  test.setTimeout(120_000);
  const shot = (step: string) => page.screenshot({ path: `test-results/reader-${testInfo.project.name}-${step}.png` });
  const phone = page.viewportSize()!.width < 768;
  // Упавший экран («Что-то пошло не так») сам причину не называет — пишем её в лог прогона.
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}\n${e.stack ?? ""}`));
  page.on("console", (m) => {
    if (m.type() === "error") console.log(`[console.error] ${m.text().slice(0, 1500)}`);
  });

  const spaces = await (await page.request.get("/api/spaces")).json();
  const id = await createNote(page, spaces[0].id, "Тестовая песня");
  // Настройка «автора»: вступление 5 с, песня 30 с.
  expect((await page.request.patch(`/api/items/${id}`, { data: { player: { intro: 5, duration: 30 } } })).ok()).toBeTruthy();
  const savedPlayer = async () => (await (await page.request.get(`/api/items/${id}`)).json()).player;

  await page.goto(`/?item=${id}`);
  const editor = page.locator(".ProseMirror");
  await expect(editor).toContainText("Строка 1: ла-ла-ла", { timeout: 15_000 });
  await page.waitForTimeout(1500); // коллаборация подключается
  // На компьютере заметка открыта в правке, на телефоне — в чтении.
  if (!phone) await expect(editor).toHaveAttribute("contenteditable", "true");

  await enterButton(page).click();
  await expect(top(page)).toBeVisible();
  await expect(panel(page)).toBeVisible();
  await shot("1-controls");

  // На экране только заметка: шапки, панели инструментов и «Править» нет.
  await expect(page.getByTestId("reader-title")).toHaveText("Тестовая песня");
  await expect(page.locator('[title="Действия с заметкой"]:visible')).toHaveCount(0);
  await expect(page.locator('[aria-label="Назад"]:visible')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Править" }).locator("visible=true")).toHaveCount(0);
  await expect(editor).toHaveAttribute("contenteditable", "false");
  const state = (await scrollerState(page))!;
  expect(state.covers).toBe(true);
  expect(state.hitInside).toBe(true);
  expect(state.max).toBeGreaterThan(1000);
  // Настройка пришла с заметки.
  await expect(page.getByTestId("reader-total")).toHaveText("0:30");
  await expect(panel(page)).toContainText("вступление 0:05 — текст стоит");

  // Кнопки прячутся сами, тап возвращает.
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  await expect(top(page)).toBeHidden();
  await shot("2-clean");
  await tapText(page, hasTouch);
  await expect(panel(page)).toBeVisible();
  if (hasTouch && browserName === "chromium") {
    // Второй тап прячет, не дожидаясь трёх секунд.
    await tapText(page, hasTouch);
    await expect(panel(page)).toBeHidden({ timeout: 1000 });
    await tapText(page, hasTouch);
    await expect(panel(page)).toBeVisible();
    // Быстрые тапы подряд не выделяют текст и не вызывают меню «ИИ».
    for (let i = 0; i < 4; i++) await tapText(page, hasTouch);
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
    await expect(panel(page)).toBeVisible();
  }

  // Пуск с самого верха — сначала вступление: текст стоит.
  await page.getByTestId("reader-toggle").click();
  const countdown = page.getByTestId("reader-countdown");
  await expect(countdown).toBeVisible();
  await page.waitForTimeout(700);
  expect(await scrollTop(page)).toBeLessThanOrEqual(2);
  await shot("3-intro");

  // «Слова пошли раньше» — тап по отсчёту: поехали, вступление запомнено.
  await countdown.click();
  // Сколько секунд успело пройти, зависит от машины (снимок экрана в WebKit
  // идёт дольше секунды) — важно, что запомнено меньше исходных пяти.
  await expect(page.getByRole("status")).toContainText(/Вступление 0:0[0-3] — запомнено/);
  await expect.poll(() => scrollTop(page), { timeout: 8000 }).toBeGreaterThan(60);
  await expect.poll(async () => (await savedPlayer()).intro).toBeLessThanOrEqual(3);
  // Пока едет, кнопки снова уходят, остаётся только полоска внизу.
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  await expect(page.getByTestId("reader-progress")).toBeVisible();
  await shot("4-playing");

  // Пауза: текст встаёт, кнопки остаются на экране.
  await tapText(page, hasTouch);
  await page.getByTestId("reader-toggle").click();
  const paused = await scrollTop(page);
  await page.waitForTimeout(600);
  expect(Math.abs((await scrollTop(page)) - paused)).toBeLessThanOrEqual(1);
  await page.waitForTimeout(3500);
  await expect(panel(page)).toBeVisible();

  // «Быстрее» — песня на 5 секунд короче; запоминается у заметки.
  await page.getByRole("button", { name: "Быстрее", exact: true }).click();
  await expect(page.getByTestId("reader-total")).toHaveText("0:25");
  await expect.poll(async () => (await savedPlayer()).duration).toBe(25);

  // Шторка настройки.
  await page.getByRole("button", { name: "Настроить прокрутку" }).click();
  const sheet = page.getByRole("dialog", { name: "Прокрутка" });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("у всех, кто её открывает");
  await page.waitForTimeout(400); // шторка выезжает
  await sheet.getByRole("button", { name: "Вступление длиннее" }).click();
  await expect(page.getByTestId("reader-intro-value")).toHaveText("0:05");
  await shot("5-sheet");
  await sheet.getByRole("button", { name: "Готово" }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(savedPlayer).toEqual({ intro: 5, duration: 25 });

  // Пролистали сами на четверть — пуск едет оттуда, без вступления.
  await page.evaluate(() => {
    let el = document.querySelector('[data-testid="reader-title"]') as HTMLElement | null;
    for (; el; el = el.parentElement) if (["auto", "scroll"].includes(getComputedStyle(el).overflowY)) break;
    el!.scrollTop = (el!.scrollHeight - el!.clientHeight) / 4;
  });
  const middle = await scrollTop(page);
  await page.getByTestId("reader-toggle").click();
  await expect(countdown).toHaveCount(0);
  await expect.poll(() => scrollTop(page), { timeout: 8000 }).toBeGreaterThan(middle + 40);

  // «В начало» на ходу — снова вступление с нуля. Сначала ждём, пока кнопки
  // уйдут: тап по тексту их переключает, и на видимых он бы их спрятал.
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  await tapText(page, hasTouch);
  await expect(panel(page)).toBeVisible();
  await page.getByRole("button", { name: "В начало" }).click();
  await expect(countdown).toBeVisible();
  expect(await scrollTop(page)).toBeLessThanOrEqual(2);
  await page.getByTestId("reader-toggle").click(); // пауза

  // Выход: интерфейс на месте, режим — какой был до входа.
  await page.getByRole("button", { name: "Выйти из полного экрана" }).click();
  await expect(top(page)).toHaveCount(0);
  await expect(page.getByTestId("reader-title")).toHaveCount(0);
  await expect(enterButton(page)).toBeVisible();
  if (!phone) await expect(editor).toHaveAttribute("contenteditable", "true");
  await shot("6-after");

  if (phone) {
    // Телефон набок и обратно: ширина пересекает границу «телефон», шапка
    // заметки уходит и возвращается. Экран при этом не должен падать.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 900, height: 400 });
    await page.waitForTimeout(300);
    await page.setViewportSize(size);
    await expect(page.getByPlaceholder("Без названия").locator("visible=true")).toHaveValue("Тестовая песня");
    await expect(page.getByText("Что-то пошло не так")).toHaveCount(0);
  }
});

test("публичная страница: гость включает размер, полный экран и плеер с настройкой автора", async ({ page: owner, browser }, testInfo) => {
  test.setTimeout(120_000);

  const space = await (await owner.request.post("/api/spaces", { data: { name: "Песни для гостей", is_public_pages: true } })).json();
  // Гость — отдельный браузерный контекст без входа (устройство то же).
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const id = await createNote(owner, space.id, "Песня для гостей");
    expect((await owner.request.patch(`/api/items/${id}`, { data: { player: { intro: 0, duration: 10 } } })).ok()).toBeTruthy();
    const share = await (await owner.request.post(`/api/items/${id}/share`, { data: { single_use: false } })).json();
    expect(share.share_token).toBeTruthy();

    const page = await guest.newPage();
    const shot = (step: string) => page.screenshot({ path: `test-results/reader-public-${testInfo.project.name}-${step}.png` });
    expect((await page.request.get("/api/spaces")).status()).toBe(401);
    const writes: string[] = [];
    page.on("request", (r) => {
      if (!["GET", "HEAD"].includes(r.method())) writes.push(`${r.method()} ${r.url()}`);
    });

    await page.goto(`/s/${share.share_token}`);
    const para = page.locator(".ProseMirror p").first();
    await expect(para).toHaveText("Строка 1: ла-ла-ла, тестовая песня", { timeout: 15_000 });
    const fontPx = () => para.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    const before = await fontPx();

    // Размер содержимого — тот же «Aa», что в приложении.
    await page.locator('[title="Размер содержимого"]:visible').click();
    await page.getByTitle("Крупнее").click();
    expect(await fontPx()).toBeCloseTo(before * 1.15, 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await shot("1-page-115");
    await page.getByTitle("Вернуть обычный размер").click();

    await enterButton(page).click();
    await expect(top(page)).toBeVisible();
    await expect(page.getByTestId("reader-title")).toHaveText("Песня для гостей");
    const state = (await scrollerState(page))!;
    expect(state.covers).toBe(true);
    expect(state.hitInside).toBe(true);
    expect(state.top).toBeLessThanOrEqual(2);
    // Настройка автора.
    await expect(page.getByTestId("reader-total")).toHaveText("0:10");
    await expect(panel(page)).toContainText("без вступления");
    await shot("2-reader");

    // Пуск: без вступления едет сразу и за 10 секунд доезжает до конца.
    await page.getByTestId("reader-toggle").click();
    await expect(page.getByTestId("reader-countdown")).toHaveCount(0);
    await expect.poll(() => scrollTop(page), { timeout: 5000 }).toBeGreaterThan(100);
    await expect(page.getByTestId("reader-clock")).toHaveText("0:10", { timeout: 15_000 });
    const end = (await scrollerState(page))!;
    expect(end.max - end.top).toBeLessThanOrEqual(2);
    // В конце кнопки на экране — и не прячутся.
    await page.waitForTimeout(3500);
    await expect(panel(page)).toBeVisible();
    await shot("3-done");

    // Гость крутит настройку у себя: автору ничего не уходит.
    await page.getByRole("button", { name: "Настроить прокрутку" }).click();
    const sheet = page.getByRole("dialog", { name: "Прокрутка" });
    await expect(sheet).toContainText("Только на этом экране");
    await page.waitForTimeout(400); // шторка выезжает
    await sheet.getByRole("button", { name: "Песня длиннее" }).click();
    await expect(page.getByTestId("reader-total-value")).toHaveText("0:15");
    await sheet.getByRole("button", { name: "Готово" }).click();
    await expect(page.getByTestId("reader-total")).toHaveText("0:15");
    await page.waitForTimeout(1200);
    expect(writes).toEqual([]);
    expect((await (await owner.request.get(`/api/items/${id}`)).json()).player).toEqual({ intro: 0, duration: 10 });

    // Пуск после конца — с начала.
    await page.getByTestId("reader-toggle").click();
    await expect.poll(() => scrollTop(page)).toBeLessThan(end.max / 2);
    await page.getByTestId("reader-toggle").click();

    await page.getByRole("button", { name: "Выйти из полного экрана" }).click();
    await expect(top(page)).toHaveCount(0);
    await expect(enterButton(page)).toBeVisible();
    // Страница снова обычная: карточка в потоке, а не на весь экран.
    expect(await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight)).toBe(true);
  } finally {
    await guest.close();
    // Лишний спейс не должен достаться следующим тестам прогона.
    await owner.request.delete(`/api/spaces/${space.id}`);
  }
});
