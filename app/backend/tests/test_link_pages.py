"""Страница за сохранённой ссылкой: выписка в заметку, разбор и досылка.

Жалоба 19.12: пересланная боту ссылка на анонс концерта осталась в базе
карточкой сайта — без даты, места и условий, а событие встало на первое
число месяца, которого в заголовке не было. Все данные здесь выдуманные."""

import asyncio
import contextlib
import json
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app import autotag, collab, link_pages, read_website, telegram_bot, telegram_followup
from app.autotag import _build_prompt, _parse_events
from app.link_pages import Digest, followup_text, parse_digest, render_block, sole_link
from app.models import Item, ItemVersion, TelegramLink

URL = "https://afisza.example/koncert-zielony-ptak"
CARD = f'<a href="{URL}" data-linkpreview></a>'
HEADER = "_Переслано из Telegram · Kanał Przykład · 18.12.2026, 14:45_"
LINK_NOTE = f"{HEADER}\n\n**Zielony Ptak zagra za darmo w Gdyni**\n\n{CARD}"

PAGE = {
    "title": "Zielony Ptak zagra za darmo w Gdyni",
    "url": URL,
    "text": (
        "Zespół Zielony Ptak wystąpi na festiwalu Lato w Gdyni.\n"
        "Festiwal odbędzie się 14–16 sierpnia 2028 roku w klubie Przykład, ul. Przykładowa 1.\n"
        "Wstęp wolny, ale potrzebna jest rejestracja."
    ),
    "truncated": False,
}
ANSWER = {
    "summary": "Zielony Ptak бесплатно выступит на фестивале Lato w Gdyni.",
    "facts": [
        {"label": "Когда", "value": "14–16 августа 2028"},
        {"label": "Где", "value": "klub Przykład, ul. Przykładowa 1"},
        {"label": "Вход", "value": "бесплатный, нужна регистрация"},
    ],
}
DIGEST = Digest(
    summary=ANSWER["summary"],
    facts=[(f["label"], f["value"]) for f in ANSWER["facts"]],
)
FESTIVAL_DAYS = [
    {"title": "Zielony Ptak na Lato w Gdyni", "at": f"2028-08-{day}T22:00:00+00:00"} for day in (13, 14, 15)
]


def _session_factory(session):
    @contextlib.asynccontextmanager
    async def factory():
        yield session

    return factory


def _drain(queue: asyncio.Queue) -> None:
    while not queue.empty():
        queue.get_nowait()
        queue.task_done()


@pytest.fixture(autouse=True)
def _clean_queues():
    def clean():
        _drain(link_pages._queue)
        link_pages._jobs.clear()
        _drain(autotag._queue)
        autotag._pending.clear()
        autotag._running = None

    clean()
    yield
    clean()


@pytest.fixture
def wired(monkeypatch, db_session):
    """Общая сессия теста для воркеров, сеть и LLM подменены: страница
    отдаёт PAGE, модель — ANSWER. В state — что отправлено в Telegram, что
    увидел автотеггер и какие комнаты редактора сброшены."""
    state = SimpleNamespace(sent=[], classified=[], invalidated=[], embedded=[], page=dict(PAGE), answer=ANSWER)

    async def fake_send(chat_id, text, reply_markup=None, *, silent=False, markdown=False, reply_to=None):
        state.sent.append({"chat_id": chat_id, "text": text, "markup": reply_markup, "reply_to": reply_to})
        return len(state.sent)

    async def fake_fetch(url):
        return state.page

    class FakeClient:
        async def chat(self, messages, tools):
            return SimpleNamespace(message=SimpleNamespace(content=json.dumps(state.answer, ensure_ascii=False)))

    async def fake_classify(title, content, existing, tz_name=None, written_at=None):
        state.classified.append(content)
        return ["концерты"], (FESTIVAL_DAYS if "14–16 августа 2028" in content else []), []

    async def fake_invalidate(item_id):
        state.invalidated.append(item_id)

    for module in (link_pages, autotag, telegram_bot, telegram_followup):
        monkeypatch.setattr(module, "async_session", _session_factory(db_session))
    monkeypatch.setattr(telegram_bot, "send_message", fake_send)
    monkeypatch.setattr(read_website, "fetch", fake_fetch)
    monkeypatch.setattr(link_pages, "available", lambda: True)
    monkeypatch.setattr(link_pages, "get_llm_client", lambda: FakeClient())
    monkeypatch.setattr(link_pages, "enqueue_embedding", state.embedded.append)
    monkeypatch.setattr(autotag, "_classify", fake_classify)
    monkeypatch.setattr(collab, "invalidate_room", fake_invalidate)
    return state


async def _space(auth_client, name="Telegram") -> uuid.UUID:
    return uuid.UUID((await auth_client.post("/api/spaces", json={"name": name})).json()["id"])


async def _note(db_session, space_id, user, content=LINK_NOTE) -> Item:
    item = Item(
        space_id=space_id,
        author_id=user.id,
        material_type="note",
        title="Zielony Ptak zagra za darmo w Gdyni",
        content=content,
    )
    db_session.add(item)
    await db_session.commit()
    return item


# --- какая заметка считается «просто ссылкой» ---


def test_заметка_из_заголовка_и_карточки_сайта_это_ссылка():
    assert sole_link(LINK_NOTE) == URL
    assert sole_link(f"Глянуть потом\n\n{URL}") == URL
    assert sole_link(f"[афиша]({URL})") == URL
    # Адрес с параметрами лежит в атрибуте экранированным.
    assert sole_link('<a href="https://afisza.example/?a=1&amp;b=2" data-linkpreview></a>') == (
        "https://afisza.example/?a=1&b=2"
    )


def test_подпись_канала_со_ссылкой_на_telegram_не_мешает():
    assert sole_link(f"{LINK_NOTE}\n\nПодписаться: https://t.me/kanal_przyklad") == URL
    assert sole_link("Наш канал: https://t.me/kanal_przyklad") is None


def test_длинный_пост_несколько_ссылок_и_вложения_не_трогаются():
    assert sole_link("Просто мысль без ссылок") is None
    assert sole_link(f"{'Очень подробный пост. ' * 30}\n\n{CARD}") is None
    assert sole_link(f"{CARD}\n\nhttps://bilety.example/kup") is None
    # У файла своё распознавание и своя досылка.
    assert sole_link(f"{CARD}\n\n![](/api/uploads/{uuid.uuid4()})") is None


def test_уже_выписанная_страница_второй_раз_не_читается():
    enriched = f"{LINK_NOTE}\n\n{render_block(URL, DIGEST)}"
    assert sole_link(enriched) is None
    # Редактор при сохранении пишет курсив звёздочками.
    assert sole_link(enriched.replace("_Со страницы", "*Со страницы").replace(HEADER, HEADER.replace("_", "*"))) is None


# --- выписка ---


def test_выписка_цитатой_с_пометкой_что_она_автоматическая():
    assert render_block(URL, DIGEST) == (
        "> 🔗 _Со страницы afisza.example — выписано автоматически_\n"
        ">\n"
        "> Zielony Ptak бесплатно выступит на фестивале Lato w Gdyni.\n"
        ">\n"
        "> - **Когда:** 14–16 августа 2028\n"
        "> - **Где:** klub Przykład, ul. Przykładowa 1\n"
        "> - **Вход:** бесплатный, нужна регистрация"
    )
    assert render_block("https://www.afisza.example/x", Digest("", [("Когда", "завтра")])).startswith(
        "> 🔗 _Со страницы afisza.example —"
    )


def test_ответ_модели_разбирается_и_в_ограждении():
    raw = json.dumps(ANSWER, ensure_ascii=False)
    assert parse_digest(raw, PAGE["text"]) == DIGEST
    assert parse_digest(f"```json\n{raw}\n```", PAGE["text"]) == DIGEST
    assert parse_digest("страница про концерт", PAGE["text"]) is None
    assert parse_digest('{"summary": "", "facts": []}', PAGE["text"]) is None


def test_числа_которых_нет_на_странице_в_заметку_не_попадают():
    answer = {
        "summary": "Концерт пройдёт 3 августа.",
        "facts": [
            {"label": "Когда", "value": "3 августа 2028, 19:00"},
            {"label": "Где", "value": "klub Przykład, ul. Przykładowa 1"},
        ],
    }
    digest = parse_digest(json.dumps(answer, ensure_ascii=False), PAGE["text"])
    assert digest == Digest(summary="", facts=[("Где", "klub Przykład, ul. Przykładowa 1")])


def test_ссылки_и_разметка_из_ответа_модели_в_заметку_не_попадают():
    answer = {
        "summary": 'Концерт <img src="https://zly.example/x.png"> в клубе, подробности на https://zly.example/kup',
        "facts": [{"label": "Вход:", "value": "wolny\n<b>всем</b>"}, {"label": "", "value": "пусто"}, "мусор"],
    }
    digest = parse_digest(json.dumps(answer, ensure_ascii=False), PAGE["text"])
    assert digest is not None
    assert "http" not in digest.summary and "<" not in digest.summary and ">" not in digest.summary
    assert digest.facts == [("Вход", "wolny bвсем/b")]


def test_сведений_не_больше_положенного():
    answer = {"summary": "", "facts": [{"label": f"Пункт {n}", "value": "wstęp wolny"} for n in range(20)]}
    digest = parse_digest(json.dumps(answer, ensure_ascii=False), "Пункт 0 1 2 3 4 5 6 7 8 9")
    assert digest is not None and len(digest.facts) == link_pages._MAX_FACTS


# --- запись в заметку ---


async def test_выписка_дописывается_в_конец_а_прежний_текст_остаётся_в_истории(
    auth_client, db_session, test_user, wired
):
    item = await _note(db_session, await _space(auth_client), test_user)

    assert await link_pages.read_into_note(item.id) == DIGEST

    await db_session.refresh(item)
    assert item.content == f"{LINK_NOTE}\n\n{render_block(URL, DIGEST)}"
    versions = (await db_session.execute(select(ItemVersion).where(ItemVersion.item_id == item.id))).scalars().all()
    assert [v.content for v in versions] == [LINK_NOTE]
    # Открытый редактор и векторный поиск должны узнать о новом тексте.
    assert wired.invalidated == [item.id] and wired.embedded == [item.id]

    # Слова со страницы теперь находит обычный поиск.
    found = (await auth_client.get("/api/search", params={"q": "регистрация"})).json()
    assert [i["id"] for i in found] == [str(item.id)]

    # Второй проход ничего не дописывает.
    assert await link_pages.read_into_note(item.id) is None
    await db_session.refresh(item)
    assert item.content.count("Со страницы") == 1


async def test_страница_не_открылась_или_пуста_заметка_не_меняется(auth_client, db_session, test_user, wired):
    item = await _note(db_session, await _space(auth_client), test_user)

    wired.page = {"error": "Не удалось загрузить страницу"}
    assert await link_pages.read_into_note(item.id) is None

    wired.page = dict(PAGE)
    wired.answer = {"summary": "", "facts": []}
    assert await link_pages.read_into_note(item.id) is None

    await db_session.refresh(item)
    assert item.content == LINK_NOTE and wired.invalidated == []
    assert (await db_session.execute(select(ItemVersion).where(ItemVersion.item_id == item.id))).first() is None


async def test_заметку_переписали_пока_читали_страницу_выписка_не_пишется(
    auth_client, db_session, test_user, wired, monkeypatch
):
    item = await _note(db_session, await _space(auth_client), test_user)

    async def slow_fetch(url):
        item.content = "Передумал, это не нужно"
        await db_session.commit()
        return dict(PAGE)

    monkeypatch.setattr(read_website, "fetch", slow_fetch)
    assert await link_pages.read_into_note(item.id) is None
    await db_session.refresh(item)
    assert item.content == "Передумал, это не нужно"


async def test_сейф_не_читается(auth_client, db_session, test_user, wired):
    r = await auth_client.post("/api/spaces", json={"name": "V", "is_vault": True, "vault_salt": "s", "vault_verifier": "{}"})
    item = await _note(db_session, uuid.UUID(r.json()["id"]), test_user)
    assert await link_pages.read_into_note(item.id) is None
    await db_session.refresh(item)
    assert item.content == LINK_NOTE


# --- разбор заметки ждёт страницу ---


async def test_автотеггер_ждёт_страницу_а_потом_разбирает_заметку_с_выпиской(
    auth_client, db_session, test_user, wired
):
    item = await _note(db_session, await _space(auth_client), test_user)
    assert link_pages.enqueue(item.id) and link_pages.is_pending(item.id)
    assert not link_pages.enqueue(item.id)

    # Очередь автотеггера дошла до заметки раньше, чем прочитана страница.
    await autotag._process(item.id, wait_for_files=True)
    assert wired.classified == []

    await link_pages._process(item.id)

    assert not link_pages.is_pending(item.id)
    (content,) = wired.classified
    assert "**Когда:** 14–16 августа 2028" in content
    await db_session.refresh(item)
    assert item.properties["detected_events"] == FESTIVAL_DAYS
    # Чата нет (заметка не из Telegram) — досылать некому.
    assert wired.sent == []


async def test_страница_не_прочиталась_заметка_всё_равно_разобрана_а_бот_говорит_как_есть(
    auth_client, db_session, test_user, wired
):
    item = await _note(db_session, await _space(auth_client), test_user)
    wired.page = {"error": "Не удалось загрузить страницу"}
    link_pages.enqueue(item.id)
    assert link_pages.attach_chat(item.id, 9, 12)

    await link_pages._process(item.id)

    assert wired.classified == [LINK_NOTE]
    (message,) = wired.sent
    assert message["text"] == "🔗 Страницу по ссылке прочитать не получилось — в заметке осталась только ссылка."
    assert message["reply_to"] == 12


async def test_воркер_дочитывает_очередь_и_переживает_сбой(auth_client, db_session, test_user, wired, monkeypatch):
    space_id = await _space(auth_client)
    broken = await _note(db_session, space_id, test_user)
    good = await _note(db_session, space_id, test_user)
    real = link_pages.read_into_note

    async def flaky(item_id):
        if item_id == broken.id:
            raise RuntimeError("сеть")
        return await real(item_id)

    monkeypatch.setattr(link_pages, "read_into_note", flaky)
    link_pages.enqueue(broken.id)
    link_pages.enqueue(good.id)
    worker = asyncio.create_task(link_pages.run_worker())
    try:
        await asyncio.wait_for(link_pages._queue.join(), timeout=5)
    finally:
        worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await worker

    assert link_pages._jobs == {}
    await db_session.refresh(good)
    assert "Со страницы" in good.content
    # Упавшая заметка тоже разобрана — по тому, что в ней есть.
    assert len(wired.classified) == 2


def test_без_ключа_llm_ничего_не_ставится_в_очередь(monkeypatch):
    monkeypatch.setattr(link_pages, "available", lambda: False)
    item_id = uuid.uuid4()
    assert not link_pages.enqueue(item_id)
    assert not link_pages.is_pending(item_id) and not link_pages.attach_chat(item_id, 9)


# --- бот ---


def _forwarded(text: str, message_id: int = 12) -> dict:
    return {"text": text, "message_id": message_id, "forward_origin": {"type": "user", "date": 1797000000}}


async def _bot(auth_client, db_session, test_user) -> uuid.UUID:
    space_id = await _space(auth_client)
    db_session.add(TelegramLink(user_id=test_user.id, chat_id=9, space_id=space_id))
    await db_session.commit()
    return space_id


async def _forward(messages: list[dict]) -> None:
    telegram_bot._forward_batches["9:Kanał"] = {
        "messages": messages,
        "chat_id": 9,
        "sender_name": "Kanał",
        "last_seen": 0.0,
    }
    await telegram_bot._flush_forward_batch("9:Kanał")


async def test_пересланная_ссылка_бот_обещает_прочитать_и_досылает_что_на_странице(
    auth_client, db_session, test_user, wired
):
    await _bot(auth_client, db_session, test_user)

    await _forward([_forwarded(f"Zielony Ptak zagra za darmo w Gdyni\n\n{URL}")])

    (reply,) = wired.sent
    assert reply["text"].endswith("Telegram › Kanał\n⏳ Читаю страницу по ссылке — пришлю, что там.")
    (item_id,) = link_pages._jobs
    assert link_pages._queue.get_nowait() == item_id
    link_pages._queue.task_done()

    await link_pages._process(item_id)

    followup = wired.sent[-1]
    assert followup["reply_to"] == 12 and followup["chat_id"] == 9
    assert followup["text"] == (
        "🔗 Прочитал страницу — главное выписал в заметку:\n"
        "Zielony Ptak бесплатно выступит на фестивале Lato w Gdyni.\n"
        "Когда: 14–16 августа 2028\n"
        "Где: klub Przykład, ul. Przykładowa 1\n"
        "Вход: бесплатный, нужна регистрация\n\n"
        "📅 Нашёл событие — оно в «Активности»:\n"
        "14–16.08.2028 — Zielony Ptak na Lato w Gdyni"
    )
    assert followup["markup"]["inline_keyboard"][0][0]["text"] == "Открыть"
    item = await db_session.get(Item, item_id)
    await db_session.refresh(item)
    assert item.content.startswith("_Переслано из Telegram · Kanał") and "> - **Когда:** 14–16 августа 2028" in item.content


async def test_пересланный_текст_без_ссылки_и_длинный_пост_ничего_не_обещают(
    auth_client, db_session, test_user, wired
):
    await _bot(auth_client, db_session, test_user)

    await _forward([_forwarded("Купить хлеб и молоко")])
    await _forward([_forwarded(f"{'Подробный рассказ о концерте. ' * 20}\n\n{URL}", 13)])

    assert len(wired.sent) == 2 and all("⏳" not in m["text"] for m in wired.sent)
    assert link_pages._jobs == {}


def test_досылка_короче_заметки():
    many = Digest("Коротко о главном.", [(f"Пункт {n}", "да") for n in range(6)])
    text = followup_text(many)
    assert text.count("\n") == 1 + link_pages._FOLLOWUP_FACTS and "Пункт 4" not in text
    assert followup_text(None, "📅 событие") == (
        "🔗 Страницу по ссылке прочитать не получилось — в заметке осталась только ссылка.\n\n📅 событие"
    )


# --- дата, которой в тексте нет ---


def test_событие_без_названного_дня_в_активность_не_попадает():
    raw = [
        {"title": "Фестиваль осенью", "at": "2028-09-01T00:00:00", "precision": "month"},
        {"title": "Фестиваль в 2028-м", "at": "2028-01-01", "precision": "year"},
        {"title": "Концерт", "at": "2028-08-14T19:00:00", "precision": "day"},
        # Поля нет — как до его появления: день считается названным.
        {"title": "Встреча", "at": "2028-08-15T10:00:00"},
    ]
    assert [e["title"] for e in _parse_events(raw)] == ["Концерт", "Встреча"]
    assert '"precision"' in _build_prompt([], "2026-12-19, Saturday")


# --- многодневное событие в досылке ---


def _events(*pairs: tuple[str, str]) -> SimpleNamespace:
    return SimpleNamespace(properties={"detected_events": [{"title": t, "at": at} for t, at in pairs]})


def test_дни_подряд_с_одним_названием_идут_одной_строкой():
    text = telegram_followup.events_text(SimpleNamespace(properties={"detected_events": FESTIVAL_DAYS}), "Europe/Warsaw")
    assert text == "📅 Нашёл событие — оно в «Активности»:\n14–16.08.2028 — Zielony Ptak na Lato w Gdyni"

    across = _events(("Zlot", "2028-05-30T22:00:00+00:00"), ("Zlot", "2028-05-31T22:00:00+00:00"))
    assert telegram_followup.events_text(across, "Europe/Warsaw").endswith("31.05–01.06.2028 — Zlot")


def test_разные_названия_дни_с_пропуском_и_события_со_временем_не_склеиваются():
    separate = _events(
        ("Próba", "2028-08-12T22:00:00+00:00"),
        ("Koncert", "2028-08-13T22:00:00+00:00"),
        ("Koncert", "2028-08-15T22:00:00+00:00"),
    )
    assert telegram_followup.events_text(separate, "Europe/Warsaw").splitlines()[1:] == [
        "13.08.2028 — Próba",
        "14.08.2028 — Koncert",
        "16.08.2028 — Koncert",
    ]
    timed = _events(("Próba", "2028-08-13T17:00:00+00:00"), ("Próba", "2028-08-14T17:00:00+00:00"))
    assert telegram_followup.events_text(timed, "Europe/Warsaw").splitlines()[1:] == [
        "13.08.2028, 19:00 — Próba",
        "14.08.2028, 19:00 — Próba",
    ]
