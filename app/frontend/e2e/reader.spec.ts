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

// Одним запросом к странице, а не по строке за раз: пока плеер едет, перебор
// девяноста строк в WebKit занимает секунды, и песня успевает кончиться.
async function visibleMiddle(page: Page, lines: Locator) {
  const point = await lines.evaluateAll((els) => {
    const vh = window.innerHeight;
    for (const el of els) {
      const b = el.getBoundingClientRect();
      if (b.top > vh * 0.35 && b.bottom < vh * 0.55) return { x: b.left + Math.min(40, b.width / 2), y: b.top + b.height / 2 };
    }
    return null;
  });
  if (!point) throw new Error("в середине экрана нет строки текста");
  return point;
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
  await expect.poll(savedPlayer).toEqual({ intro: 5, duration: 25, bpm: null, by_tempo: false });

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

test("отсчёт вступления: не закрывает кнопки, перетаскивается и помнит место", async ({ page, hasTouch, browserName }, testInfo) => {
  test.setTimeout(90_000);
  const shot = (step: string) => page.screenshot({ path: `test-results/reader-countdown-${testInfo.project.name}-${step}.png` });
  const spaces = await (await page.request.get("/api/spaces")).json();
  const id = await createNote(page, spaces[0].id, "Песня с длинным вступлением");
  // Вступление длинное: за время проверок отсчёт не должен кончиться сам.
  expect((await page.request.patch(`/api/items/${id}`, { data: { player: { intro: 60, duration: 180 } } })).ok()).toBeTruthy();

  await page.goto(`/?item=${id}`);
  await expect(page.locator(".ProseMirror")).toContainText("Строка 1: ла-ла-ла", { timeout: 15_000 });
  await page.waitForTimeout(1500); // коллаборация подключается
  const { width: vw, height: vh } = page.viewportSize()!;
  const countdown = page.getByTestId("reader-countdown");
  const box = async (loc: Locator) => (await loc.boundingBox())!;
  const start = async () => {
    await enterButton(page).click();
    await expect(panel(page)).toBeVisible();
    await page.getByTestId("reader-toggle").click();
    await expect(countdown).toBeVisible();
  };

  // Пока кнопки на экране, отсчёт стоит между шапкой и панелью.
  await start();
  await page.waitForTimeout(300); // поле отсчёта доезжает
  const withChrome = await box(countdown);
  expect(withChrome.y + withChrome.height).toBeLessThanOrEqual((await box(panel(page))).y);
  const bar = await box(top(page));
  expect(withChrome.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await shot("1-with-controls");

  // Кнопки ушли — отсчёт опускается к нижнему краю, а не висит посреди текста.
  // Подсказку «тап по экрану» он при этом не закрывает: стоит над ней, пока она видна.
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  const hint = page.getByTestId("reader-hint");
  await expect(hint).toBeVisible();
  await page.waitForTimeout(300); // поле отсчёта доезжает
  const aboveHint = await box(countdown);
  expect(aboveHint.y + aboveHint.height).toBeLessThanOrEqual((await box(hint)).y);
  await expect(hint).toHaveCount(0, { timeout: 5000 });
  await expect.poll(async () => vh - (await box(countdown)).y - (await box(countdown)).height).toBeLessThan(40);
  const home = await box(countdown);
  expect(Math.abs(home.x + home.width / 2 - vw / 2)).toBeLessThanOrEqual(2);
  await shot("2-home");

  // Перетащили в правый верхний угол: встал там, за край не ушёл, а вступление идёт дальше.
  await page.mouse.move(home.x + home.width / 2, home.y + home.height / 2);
  await page.mouse.down();
  await page.mouse.move(vw / 2, vh / 2, { steps: 5 });
  await page.mouse.move(vw - 2, 90, { steps: 8 });
  await page.mouse.up();
  const inCorner = async () => {
    const b = await box(countdown);
    expect(b.x + b.width).toBeLessThanOrEqual(vw - 11);
    expect(b.x + b.width).toBeGreaterThanOrEqual(vw - 14);
    expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.y + b.height / 2).toBeLessThan(vh / 2);
  };
  await inCorner();
  await expect(countdown).toBeVisible();
  expect(await scrollTop(page)).toBeLessThanOrEqual(2);
  await shot("3-dragged");

  // Место запомнено на устройстве: вышли, вошли — отсчёт там же.
  await page.keyboard.press("Escape");
  await expect(top(page)).toHaveCount(0);
  await start();
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  await page.waitForTimeout(300);
  await inCorner();
  await expect(hint).toHaveCount(0, { timeout: 5000 });

  if (hasTouch && browserName === "chromium") {
    // То же пальцем (настоящие касания есть только в Chromium): страница под
    // плашкой не должна перехватить жест как прокрутку.
    const cdp = await page.context().newCDPSession(page);
    const from = await box(countdown);
    const fx = from.x + from.width / 2;
    const fy = from.y + from.height / 2;
    const touch = (type: string, x?: number, y?: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y: y! }] } as never);
    await touch("touchStart", fx, fy);
    for (let i = 1; i <= 8; i++) await touch("touchMove", fx + ((40 - fx) * i) / 8, fy + ((vh / 2 - fy) * i) / 8);
    await touch("touchEnd");
    const moved = await box(countdown);
    expect(moved.x).toBeLessThanOrEqual(14);
    expect(Math.abs(moved.y + moved.height / 2 - vh / 2)).toBeLessThan(30);
    await expect(countdown).toBeVisible();
    expect(await scrollTop(page)).toBeLessThanOrEqual(2);
  }

  // Короткое касание по-прежнему «слова пошли»: отсчёт уходит, текст едет.
  // В мобильном Chrome оно идёт сразу за перетаскиванием — такой тап браузер
  // щелчком не считает, а сработать он обязан. Кнопки при этом не появляются:
  // тап был по плашке, а не по тексту под ней.
  const b = await box(countdown);
  if (hasTouch) await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  else await countdown.click();
  await expect(countdown).toHaveCount(0);
  if (hasTouch) {
    await page.waitForTimeout(400);
    await expect(panel(page)).toBeHidden();
  }
  await expect.poll(() => scrollTop(page), { timeout: 8000 }).toBeGreaterThan(10);
});

// Метроном (30.11): «чтобы гитарист, который вступает без барабанщика, мог
// по этой точке ориентироваться… только важно, чтобы этот метроном точно
// нигде не съезжал».
test("метроном: вспышка идёт по часам, темп запоминается у заметки, точка перетаскивается", async ({ page, hasTouch }, testInfo) => {
  test.setTimeout(150_000);
  const shot = (step: string) => page.screenshot({ path: `test-results/reader-beat-${testInfo.project.name}-${step}.png` });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}\n${e.stack ?? ""}`));
  const spaces = await (await page.request.get("/api/spaces")).json();
  const id = await createNote(page, spaces[0].id, "Песня под метроном");
  // Вступление длинное: метроном нужен как раз в нём, и отсчёт не кончится сам.
  expect((await page.request.patch(`/api/items/${id}`, { data: { player: { intro: 90, duration: 300 } } })).ok()).toBeTruthy();
  const savedPlayer = async () => (await (await page.request.get(`/api/items/${id}`)).json()).player;

  await page.goto(`/?item=${id}`);
  await expect(page.locator(".ProseMirror")).toContainText("Строка 1: ла-ла-ла", { timeout: 15_000 });
  await page.waitForTimeout(1500); // коллаборация подключается
  const { width: vw, height: vh } = page.viewportSize()!;
  const box = async (loc: Locator) => (await loc.boundingBox())!;
  const edge = page.getByTestId("reader-beat-edge");
  const dot = page.getByTestId("reader-beat-dot");
  const tempo = page.getByTestId("reader-tempo-value");
  const toggle = page.getByTestId("reader-toggle");
  const openSheet = async () => {
    await page.getByRole("button", { name: "Настроить прокрутку" }).click();
    const sheet = page.getByRole("dialog", { name: "Прокрутка" });
    await expect(sheet).toBeVisible();
    await page.waitForTimeout(400); // шторка выезжает
    return sheet;
  };
  // Яркость вспышки за две секунды: кадр за кадром.
  const levels = (testId: string) =>
    page.evaluate(
      (tid) =>
        new Promise<number[]>((resolve) => {
          const el = document.querySelector(`[data-testid="${tid}"]`) as HTMLElement;
          const seen: number[] = [];
          const until = performance.now() + 2000;
          const frame = () => {
            seen.push(Number(getComputedStyle(el).opacity));
            if (performance.now() < until) requestAnimationFrame(frame);
            else resolve(seen);
          };
          requestAnimationFrame(frame);
        }),
      testId,
    );

  await enterButton(page).click();
  await expect(panel(page)).toBeVisible();

  // Пока человек сам не включил, метронома на экране нет.
  await expect(edge).toHaveCount(0);
  await expect(dot).toHaveCount(0);
  let sheet = await openSheet();
  await expect(sheet.getByRole("button", { name: "Выкл" })).toHaveAttribute("aria-pressed", "true");
  // Темп — свойство песни, он в шторке всегда; у этой его ещё нет.
  await expect(tempo).toHaveText("—");
  await expect(sheet.getByRole("button", { name: "По времени" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("reader-corner-value")).toHaveCount(0);
  await expect(page.getByTestId("reader-dot-size-value")).toHaveCount(0);

  // Включили «Края экрана».
  await sheet.getByRole("button", { name: "Края экрана" }).click();
  await expect(sheet).toContainText("не задан");
  await expect(sheet.getByRole("button", { name: "Без темпа" })).toHaveCount(0);

  // «+» с незаданного — сразу 120; шаг — 1; удержание шагает само.
  const faster = sheet.getByRole("button", { name: "Темп быстрее" });
  const slower = sheet.getByRole("button", { name: "Темп медленнее" });
  await faster.click();
  await expect(tempo).toHaveText("120");
  await slower.click();
  await slower.click();
  await expect(tempo).toHaveText("118");
  const fb = await box(faster);
  await page.mouse.move(fb.x + fb.width / 2, fb.y + fb.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(1000);
  await page.mouse.up();
  const held = Number(await tempo.textContent());
  expect(held).toBeGreaterThanOrEqual(122);
  await page.waitForTimeout(300);
  expect(Number(await tempo.textContent())).toBe(held); // отпустили — остановилось

  // Настучали: пять тапов через полсекунды — 120. Тапы шлёт сама страница
  // по своим часам: мышь Playwright доходит до браузера то раньше, то позже
  // (в одном прогоне выходило 88 и 128), и тест мерил бы её, а не метроном.
  const tap = sheet.getByRole("button", { name: "Настучать темп" });
  await tap.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        const start = performance.now() + 50;
        let sent = 0;
        const tick = () => {
          if (performance.now() >= start + sent * 500) {
            el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 7, button: 0 }));
            if (++sent === 5) return resolve();
          }
          setTimeout(tick, 1);
        };
        tick();
      }),
  );
  const tapped = Number(await tempo.textContent());
  expect(tapped).toBeGreaterThanOrEqual(116);
  expect(tapped).toBeLessThanOrEqual(124);
  // В шторке темп видно сразу: точка рядом с числом мигает.
  await expect(page.getByTestId("reader-beat-preview")).toHaveAttribute("data-beat", /^\d+$/);

  // «Без темпа» убирает его у заметки; дальше ставим ровно 120.
  await sheet.getByRole("button", { name: "Без темпа" }).click();
  await expect(tempo).toHaveText("—");
  await expect.poll(async () => (await savedPlayer()).bpm, { timeout: 6000 }).toBeNull();
  await faster.click();
  await expect(tempo).toHaveText("120");

  // Скорость по темпу: темп медленнее — вступление и песня во столько же
  // раз дольше; вернули темп — времена ровно прежние. У заметки запомнилось.
  const introValue = page.getByTestId("reader-intro-value");
  const totalValue = page.getByTestId("reader-total-value");
  await sheet.getByRole("button", { name: "По темпу" }).click();
  await expect(sheet.getByRole("button", { name: "По темпу" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("reader-speed-hint")).toContainText("меняете темп");
  await expect(totalValue).toHaveText("5:00");
  for (let i = 0; i < 20; i++) await slower.click();
  await expect(tempo).toHaveText("100");
  await expect(introValue).toHaveText("1:48");
  await expect(totalValue).toHaveText("6:00");
  await expect.poll(savedPlayer, { timeout: 6000 }).toEqual({ intro: 108, duration: 360, bpm: 100, by_tempo: true });
  await shot("1-sheet-by-tempo");
  for (let i = 0; i < 20; i++) await faster.click();
  await expect(tempo).toHaveText("120");
  await expect(introValue).toHaveText("1:30");
  await expect(totalValue).toHaveText("5:00");
  // «По времени»: тот же шаг темпа времена уже не трогает.
  await sheet.getByRole("button", { name: "По времени" }).click();
  await expect(page.getByTestId("reader-speed-hint")).toContainText("темп на это не влияет");
  await slower.click();
  await expect(tempo).toHaveText("119");
  await expect(totalValue).toHaveText("5:00");
  await faster.click();
  await expect(tempo).toHaveText("120");

  // Скругление рамки под углы экрана. Страница их не видит: на тач-экране
  // рамка скруглена сразу, на мониторе — прямая; дальше человек подбирает.
  const corner = page.getByTestId("reader-corner-value");
  const edgeDemo = page.getByTestId("reader-beat-edge-demo");
  const coarse = await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches);
  console.log(`[corner] ${testInfo.project.name}: тач-экран по мнению страницы — ${coarse}`);
  await expect(corner).toHaveText(coarse ? "32" : "0");
  expect(await edgeDemo.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
  const rounder = sheet.getByRole("button", { name: "Углы круглее" });
  for (let i = 0; i < 12 && (await corner.textContent()) !== "40"; i++) await rounder.click();
  await expect(corner).toHaveText("40");
  // Пока подбирают, рамка горит ровно и поверх шторки — видно углы.
  await expect.poll(() => edgeDemo.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  expect(await edgeDemo.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("40px");
  expect(await edgeDemo.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");
  await shot("1-sheet-corner-demo");
  await expect.poll(() => edgeDemo.evaluate((el) => getComputedStyle(el).opacity), { timeout: 4000 }).toBe("0");

  // Шторка целиком на экране, до «Готово» можно добраться и на телефоне.
  expect((await box(sheet)).y).toBeGreaterThanOrEqual(0);
  expect((await box(sheet)).y + (await box(sheet)).height).toBeLessThanOrEqual(vh + 1);
  // На маленьком телефоне шторка прокручивается, но «Готово» всегда под рукой.
  const done = await box(sheet.getByRole("button", { name: "Готово" }));
  expect(done.y + done.height).toBeLessThanOrEqual(vh);
  await sheet.evaluate((el) => (el.scrollTop = 0));
  await shot("1-sheet");
  await sheet.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await shot("1-sheet-bottom");
  await sheet.getByRole("button", { name: "Готово" }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(savedPlayer, { timeout: 6000 }).toEqual({ intro: 90, duration: 300, bpm: 120, by_tempo: false });
  await expect(page.getByTestId("reader-tempo")).toHaveText("120 уд/мин");
  // Рамка идёт вдоль углов экрана.
  expect(await edge.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("40px");

  // До пуска края не мигают.
  await expect(edge).toHaveCount(1);
  await expect(edge).not.toHaveAttribute("data-beat", /\d/);
  expect(await edge.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
  // Рамка — не помеха тапам: под ней по-прежнему текст.
  expect(await edge.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");

  // Пуск: идёт вступление, текст стоит, а метроном уже мигает — и по часам.
  // Семь секунд записываем, когда пришла каждая доля, и сверяем с ровной
  // сеткой в полсекунды: ни одна не должна уйти от своего места.
  await toggle.click();
  await expect(page.getByTestId("reader-countdown")).toBeVisible();
  const beats = await page.evaluate(
    () =>
      new Promise<{ t: number; i: number }[]>((resolve) => {
        const el = document.querySelector('[data-testid="reader-beat-edge"]') as HTMLElement;
        const seen: { t: number; i: number }[] = [];
        const observer = new MutationObserver(() => {
          if (el.dataset.beat !== undefined) seen.push({ t: performance.now(), i: Number(el.dataset.beat) });
        });
        observer.observe(el, { attributes: true, attributeFilter: ["data-beat"] });
        setTimeout(() => {
          observer.disconnect();
          resolve(seen);
        }, 7000);
      }),
  );
  expect(beats.length).toBeGreaterThanOrEqual(12);
  // Доля показывается первым кадром после своего момента: раньше сетки она
  // прийти не может, позже — на сколько опоздал кадр (тестовая машина занята,
  // WebKit под нагрузкой замирал на треть секунды). Поэтому сетку ставим по
  // самой точной доле и проверяем главное: опоздания не копятся — во второй
  // половине записи сетка там же, где в первой.
  const raw = beats.map((b) => b.t - b.i * 500);
  const late = raw.map((v) => v - Math.min(...raw));
  const sorted = [...late].sort((x, y) => x - y);
  const half = Math.floor(raw.length / 2);
  const drift = Math.min(...raw.slice(half)) - Math.min(...raw.slice(0, half));
  console.log(
    `[beat] ${testInfo.project.name}: долей ${beats.length}, опоздание медиана ${sorted[half].toFixed(1)} мс, ` +
      `худшее ${sorted[sorted.length - 1].toFixed(1)} мс, уход сетки ${drift.toFixed(1)} мс`,
  );
  expect(Math.abs(drift)).toBeLessThan(35); // два кадра: доля падает ровно на границу кадра
  expect(sorted[half]).toBeLessThan(60);
  expect(sorted[sorted.length - 1]).toBeLessThan(450); // долю не проспали целиком
  // Доли идут подряд, и за семь секунд их столько, сколько положено на 120.
  for (let k = 1; k < beats.length; k++) expect(beats[k].i - beats[k - 1].i).toBe(1);
  expect(beats.length).toBeLessThanOrEqual(15);
  // Вспышка настоящая: загорается и гаснет до темноты.
  const edgeLevels = await levels("reader-beat-edge");
  expect(Math.max(...edgeLevels)).toBeGreaterThan(0.6);
  expect(Math.min(...edgeLevels)).toBe(0);
  // Вступление при этом идёт своим чередом: текст стоит.
  await expect(page.getByTestId("reader-countdown")).toBeVisible();
  expect(await scrollTop(page)).toBeLessThanOrEqual(2);

  // Пауза гасит метроном, новый пуск начинает с удара.
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  await tapText(page, hasTouch);
  await expect(panel(page)).toBeVisible();
  await toggle.click();
  await expect(edge).not.toHaveAttribute("data-beat", /\d/);
  expect(await edge.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
  // Как выглядит удар: на паузе зажигаем рамку вручную и снимаем.
  await edge.evaluate((el) => ((el as HTMLElement).style.opacity = "1"));
  await shot("2-edge-flash");
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await shot("2-edge-flash-dark");
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await edge.evaluate((el) => ((el as HTMLElement).style.opacity = "0"));
  await toggle.click();
  await expect(edge).toHaveAttribute("data-beat", /^[0-2]$/);
  await toggle.click(); // пауза

  // «Точка» вместо краёв: стоит в правом верхнем углу под шапкой.
  sheet = await openSheet();
  await sheet.getByRole("button", { name: "Точка" }).click();
  await expect(page.getByTestId("reader-corner-value")).toHaveCount(0);
  // Размер точки: два шага — в полтора раза крупнее. Пока подбирают, точка
  // показывается поверх шторки и мигает, хотя плеер стоит.
  const light = page.getByTestId("reader-beat-light");
  const dotSize = page.getByTestId("reader-dot-size-value");
  const dotLayer = () => dot.evaluate((el) => getComputedStyle(el.parentElement!).zIndex);
  await expect(dotSize).toHaveText("100%");
  expect(Math.round((await box(dot)).width)).toBe(48);
  expect(await dotLayer()).toBe("70");
  await sheet.getByRole("button", { name: "Точка больше" }).click();
  await sheet.getByRole("button", { name: "Точка больше" }).click();
  await expect(dotSize).toHaveText("150%");
  expect(Math.round((await box(dot)).width)).toBe(72);
  expect(Math.round((await box(dot)).height)).toBe(72);
  expect(await dotLayer()).toBe("76");
  await expect(light).toHaveAttribute("data-beat", /^\d+$/);
  await shot("3-dot-size-demo");
  await expect.poll(dotLayer, { timeout: 4000 }).toBe("70");
  await expect(light).not.toHaveAttribute("data-beat", /\d/);
  await sheet.getByRole("button", { name: "Готово" }).click();
  await expect(edge).toHaveCount(0);
  await expect(dot).toBeVisible();
  await page.waitForTimeout(300); // поле доезжает
  const home = await box(dot);
  expect(Math.round(home.width)).toBe(72);
  const bar = await box(top(page));
  expect(home.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(home.x + home.width).toBeLessThanOrEqual(vw - 11);
  expect(home.x + home.width).toBeGreaterThanOrEqual(vw - 14);

  // Перетащили к левому краю, на середину высоты: встала там и запомнила место.
  await page.mouse.move(home.x + home.width / 2, home.y + home.height / 2);
  await page.mouse.down();
  await page.mouse.move(vw / 2, vh / 3, { steps: 5 });
  await page.mouse.move(2, vh / 2 - 40, { steps: 8 });
  await page.mouse.up();
  const moved = await box(dot);
  expect(moved.x).toBeGreaterThanOrEqual(11);
  expect(moved.x).toBeLessThanOrEqual(14);
  await page.keyboard.press("Escape");
  await expect(top(page)).toHaveCount(0);
  await enterButton(page).click();
  await expect(panel(page)).toBeVisible();
  // Выбор «Точка» и её место — на устройстве; темп пришёл с заметки.
  await expect(dot).toBeVisible();
  await expect(page.getByTestId("reader-tempo")).toHaveText("120 уд/мин");
  await page.waitForTimeout(300);
  const again = await box(dot);
  expect(Math.abs(again.x - moved.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(again.y - moved.y)).toBeLessThanOrEqual(2);
  // И размер — тоже на устройстве.
  expect(Math.round(again.width)).toBe(72);

  // Пуск — точка мигает; до пуска она потухшая, но на месте.
  expect(await light.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
  await toggle.click();
  await expect(light).toHaveAttribute("data-beat", /^\d+$/);
  const dotLevels = await levels("reader-beat-light");
  expect(Math.max(...dotLevels)).toBeGreaterThan(0.6);
  expect(Math.min(...dotLevels)).toBe(0);
  await expect(panel(page)).toBeHidden({ timeout: 6000 });
  await page.waitForTimeout(3000); // подсказка «тап по экрану» уходит
  await shot("3-dot");

  // «Выкл» убирает метроном с этого устройства, темп у заметки остаётся.
  await tapText(page, hasTouch);
  await expect(panel(page)).toBeVisible();
  sheet = await openSheet();
  await sheet.getByRole("button", { name: "Выкл" }).click();
  await expect(tempo).toHaveText("120");
  await expect(page.getByTestId("reader-dot-size-value")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Готово" }).click();
  await expect(dot).toHaveCount(0);
  await expect(edge).toHaveCount(0);
  await expect(page.getByTestId("reader-tempo")).toHaveCount(0);
  await page.waitForTimeout(1200);
  expect((await savedPlayer()).bpm).toBe(120);
});

test("экран не гаснет, пока открыт полный экран", async ({ page }) => {
  test.setTimeout(60_000);
  // Настоящую блокировку тест не увидит (и не во всех браузерах она есть) —
  // подменяем её счётчиком: сколько блокировок экрана держит страница.
  await page.addInitScript(() => {
    const state = { held: 0, requests: 0, drop: () => {} };
    (window as unknown as { __wake: typeof state }).__wake = state;
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: {
        request: async () => {
          state.requests++;
          state.held++;
          const listeners: (() => void)[] = [];
          const sentinel = {
            released: false,
            release: async () => {
              if (sentinel.released) return;
              sentinel.released = true;
              state.held--;
              listeners.forEach((fn) => fn());
            },
            addEventListener: (_type: string, fn: () => void) => listeners.push(fn),
          };
          // Так блокировку отбирает сам браузер (экономия заряда, фон).
          state.drop = () => void sentinel.release();
          return sentinel;
        },
      },
    });
  });
  const wake = () => page.evaluate(() => (window as unknown as { __wake: { held: number; requests: number } }).__wake);

  const spaces = await (await page.request.get("/api/spaces")).json();
  const id = await createNote(page, spaces[0].id, "Песня при свете");
  await page.goto(`/?item=${id}`);
  await expect(page.locator(".ProseMirror")).toContainText("Строка 1: ла-ла-ла", { timeout: 15_000 });
  await page.waitForTimeout(1500); // коллаборация подключается
  // Обычная заметка экран не держит.
  expect((await wake()).held).toBe(0);

  // Вошли в полный экран — блокировка взята, плеер при этом ещё стоит.
  await enterButton(page).click();
  await expect(panel(page)).toBeVisible();
  await expect.poll(async () => (await wake()).held).toBe(1);

  // Пуск, пауза, шторка — блокировка та же, новых не копится.
  await page.getByTestId("reader-toggle").click();
  await page.waitForTimeout(500);
  await page.getByTestId("reader-toggle").click();
  await page.getByRole("button", { name: "Настроить прокрутку" }).click();
  await page.getByRole("dialog", { name: "Прокрутка" }).getByRole("button", { name: "Готово" }).click();
  expect(await wake()).toEqual(expect.objectContaining({ held: 1, requests: 1 }));

  // Браузер отобрал блокировку сам — первое же нажатие берёт её заново.
  await page.evaluate(() => (window as unknown as { __wake: { drop: () => void } }).__wake.drop());
  expect((await wake()).held).toBe(0);
  await page.getByTestId("reader-toggle").click();
  await expect.poll(async () => (await wake()).held).toBe(1);
  expect((await wake()).requests).toBe(2);

  // Вышли — экран снова гаснет как обычно.
  await page.keyboard.press("Escape");
  await expect(top(page)).toHaveCount(0);
  await expect.poll(async () => (await wake()).held).toBe(0);
});

test("публичная страница: гость включает размер, полный экран и плеер с настройкой автора", async ({ page: owner, browser }, testInfo) => {
  test.setTimeout(120_000);

  const space = await (await owner.request.post("/api/spaces", { data: { name: "Песни для гостей", is_public_pages: true } })).json();
  // Гость — отдельный браузерный контекст без входа (устройство то же).
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const id = await createNote(owner, space.id, "Песня для гостей");
    const authored = { intro: 0, duration: 10, bpm: 96, by_tempo: true };
    expect((await owner.request.patch(`/api/items/${id}`, { data: { player: authored } })).ok()).toBeTruthy();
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
    // Темп и «скорость по темпу» гостю достались от автора: темп вдвое
    // медленнее — песня у гостя вдвое дольше. Только у него.
    await expect(page.getByTestId("reader-tempo-value")).toHaveText("96");
    await expect(sheet.getByRole("button", { name: "По темпу" })).toHaveAttribute("aria-pressed", "true");
    const slower = sheet.getByRole("button", { name: "Темп медленнее" });
    for (let i = 0; i < 48; i++) await slower.click();
    await expect(page.getByTestId("reader-tempo-value")).toHaveText("48");
    await expect(page.getByTestId("reader-total-value")).toHaveText("0:30");
    await sheet.getByRole("button", { name: "По времени" }).click();
    for (let i = 0; i < 48; i++) await sheet.getByRole("button", { name: "Темп быстрее" }).click();
    await expect(page.getByTestId("reader-tempo-value")).toHaveText("96");
    await expect(page.getByTestId("reader-total-value")).toHaveText("0:30");
    await sheet.getByRole("button", { name: "Песня короче" }).click();
    await sheet.getByRole("button", { name: "Песня короче" }).click();
    await sheet.getByRole("button", { name: "Песня короче" }).click();
    await expect(page.getByTestId("reader-total-value")).toHaveText("0:15");
    // Метроном: включить вспышку гость решает сам.
    await sheet.getByRole("button", { name: "Края экрана" }).click();
    await sheet.getByRole("button", { name: "Темп быстрее" }).click();
    await expect(page.getByTestId("reader-tempo-value")).toHaveText("97");
    await sheet.getByRole("button", { name: "Готово" }).click();
    await expect(page.getByTestId("reader-total")).toHaveText("0:15");
    await expect(page.getByTestId("reader-tempo")).toHaveText("97 уд/мин");
    await page.waitForTimeout(1200);
    expect(writes).toEqual([]);
    expect((await (await owner.request.get(`/api/items/${id}`)).json()).player).toEqual(authored);

    // Пуск после конца — с начала, и края экрана мигают в такт.
    await page.getByTestId("reader-toggle").click();
    await expect.poll(() => scrollTop(page)).toBeLessThan(end.max / 2);
    await expect(page.getByTestId("reader-beat-edge")).toHaveAttribute("data-beat", /^\d+$/);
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
