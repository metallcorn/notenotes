"""Ответ бота на присланный файл и досылка итога распознавания.

Жалоба 02.12: на снимок экрана с назначенной встречей бот ответил голым
«Сохранено ✅» и замолчал, хотя текст распознался за секунды. Все данные
здесь выдуманные."""

import asyncio
import base64
import contextlib
import uuid

import pytest

from app import autotag, note_recording, pdf_processing, recognition_done, telegram_bot, telegram_followup
from app import tickets, transcription, vision
from app.models import Item, TelegramLink, Upload
from app.processing_status import STATUS_EMPTY
from app.telegram_followup import snippet

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

MEETING = (
    "### Mój doradca\n\n"
    "| Поле | Значение |\n"
    "|------|----------|\n"
    "| Imię Nazwisko | Jan Kowalski |\n"
    "| Placówka | ul. Przykładowa 1 |\n\n"
    "### Najbliższe spotkanie\n\n"
    "**Termin:** 04.12.2026, 09:30<br>Temat: ubezpieczenie\n"
)


def _session_factory(session):
    @contextlib.asynccontextmanager
    async def factory():
        yield session

    return factory


@pytest.fixture(autouse=True)
def _clean_waiting():
    telegram_followup._waiting.clear()
    _autotag_idle()
    yield
    telegram_followup._waiting.clear()
    _autotag_idle()


@pytest.fixture
def sent(monkeypatch, db_session):
    """Перехват отправки в Telegram + общая сессия теста для досылки."""
    messages: list[dict] = []

    async def fake_send(chat_id, text, reply_markup=None, *, silent=False, markdown=False, reply_to=None):
        messages.append({"chat_id": chat_id, "text": text, "markup": reply_markup, "reply_to": reply_to})
        return len(messages)

    monkeypatch.setattr(telegram_bot, "send_message", fake_send)
    monkeypatch.setattr(telegram_bot, "async_session", _session_factory(db_session))
    monkeypatch.setattr(telegram_followup, "async_session", _session_factory(db_session))
    monkeypatch.setattr(autotag, "async_session", _session_factory(db_session))
    return messages


def _drain(queue: asyncio.Queue) -> None:
    """Очередь воркера общая на процесс — в ней могло остаться чужое."""
    while not queue.empty():
        queue.get_nowait()
        queue.task_done()


def _autotag_idle() -> None:
    """Автотеггер в тестах не крутится: заметка, созданная через бота,
    так и висела бы «на разборе», и досылка ждала бы её вечно."""
    _drain(autotag._queue)
    autotag._pending.clear()
    autotag._running = None


async def _run_autotag(monkeypatch, events: list[dict]) -> None:
    """Разобрать очередь автотеггера настоящим воркером, LLM подменён."""

    async def fake_classify(title, content, existing, tz_name=None, written_at=None):
        return [], events, []

    monkeypatch.setattr(autotag, "_classify", fake_classify)
    worker = asyncio.create_task(autotag.run_worker())
    try:
        await asyncio.wait_for(autotag._queue.join(), timeout=5)
    finally:
        worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await worker


async def _space(auth_client, name="Telegram") -> uuid.UUID:
    return uuid.UUID((await auth_client.post("/api/spaces", json={"name": name})).json()["id"])


async def _file_in_note(db_session, space_id, user, *, status="processing", transcript=None, content_type="image/jpeg"):
    upload = Upload(
        space_id=space_id,
        author_id=user.id,
        filename="file_1.jpg",
        content_type=content_type,
        transcription_status=status,
        transcript=transcript,
    )
    db_session.add(upload)
    await db_session.flush()
    item = Item(
        space_id=space_id,
        author_id=user.id,
        material_type="note",
        title="Фото",
        content=f"![](/api/uploads/{upload.id})\n",
    )
    db_session.add(item)
    await db_session.commit()
    return upload, item


# --- выжимка распознанного текста ---


def test_выжимка_разворачивает_таблицу_и_снимает_разметку():
    assert snippet(MEETING) == (
        "Mój doradca\n"
        "Imię Nazwisko: Jan Kowalski\n"
        "Placówka: ul. Przykładowa 1\n"
        "Najbliższe spotkanie\n"
        "Termin: 04.12.2026, 09:30\n"
        "Temat: ubezpieczenie"
    )


def test_выжимка_широкая_таблица_списки_и_черта_между_страницами():
    text = "**Страница 1:**\n\n| пн | вт | ср |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n\n---\n\n- pierwszy\n* drugi\n`kod`"
    assert snippet(text) == "Страница 1:\nпн · вт · ср\n1 · 2 · 3\n• pierwszy\n• drugi\nkod"


def test_выжимка_обрезается_по_строкам_и_по_длине():
    by_lines = snippet("\n".join(f"строка {i}" for i in range(20)))
    assert by_lines.split("\n") == [f"строка {i}" for i in range(7)] + ["строка 7…"]
    by_chars = snippet("слово " * 200)
    assert len(by_chars) <= telegram_followup._SNIPPET_CHARS + 1 and by_chars.endswith("…")
    assert snippet("   \n\n") == ""


# --- досылка ---


async def test_досылка_после_распознавания_ответом_на_исходное_сообщение(auth_client, db_session, test_user, sent):
    space_id = await _space(auth_client)
    upload, item = await _file_in_note(db_session, space_id, test_user)
    telegram_followup.expect(upload.id, 9, item.id, 41)

    # Воркер отчитался, а файл ещё в работе — молчим и продолжаем ждать.
    await telegram_followup.report(upload.id)
    assert sent == [] and upload.id in telegram_followup._waiting

    upload.transcription_status = "done"
    upload.transcript = MEETING
    await db_session.commit()
    await telegram_followup.report(upload.id)

    (message,) = sent
    assert message["chat_id"] == 9 and message["reply_to"] == 41
    assert message["text"].startswith("🔍 Распознал:\nMój doradca\nImię Nazwisko: Jan Kowalski\n")
    button = message["markup"]["inline_keyboard"][0][0]
    assert button["text"] == "Открыть" and button["web_app"]["url"].endswith(f"/?item={item.id}")

    # Одна досылка на файл: повторный отчёт (перераспознавание) молчит.
    await telegram_followup.report(upload.id)
    assert len(sent) == 1 and telegram_followup._waiting == {}


async def test_файл_не_из_telegram_досылки_не_даёт(auth_client, db_session, test_user, sent):
    space_id = await _space(auth_client)
    upload, _item = await _file_in_note(db_session, space_id, test_user, status="done", transcript="tekst")
    await telegram_followup.report(upload.id)
    await telegram_followup.report(upload.id, from_tickets=True)
    await telegram_followup.report(upload.id, crashed=True)
    assert sent == []


async def test_сбой_распознавания_не_остаётся_молчанием(auth_client, db_session, test_user, sent):
    space_id = await _space(auth_client)
    failed, item = await _file_in_note(db_session, space_id, test_user, status="failed")
    telegram_followup.expect(failed.id, 9, item.id)
    await telegram_followup.report(failed.id)
    assert sent[-1]["text"].startswith("⚠️ Распознать не получилось") and sent[-1]["reply_to"] is None

    # Воркер упал посреди файла: статус так и остался «в работе».
    crashed, item2 = await _file_in_note(db_session, space_id, test_user, status="processing")
    telegram_followup.expect(crashed.id, 9, item2.id)
    await telegram_followup.report(crashed.id, crashed=True)
    assert sent[-1]["text"].startswith("⚠️ Распознать не получилось")

    empty, item3 = await _file_in_note(db_session, space_id, test_user, status=STATUS_EMPTY)
    telegram_followup.expect(empty.id, 9, item3.id)
    await telegram_followup.report(empty.id)
    assert sent[-1]["text"].startswith("🔍 Распознавать оказалось нечего")
    assert len(sent) == 3 and telegram_followup._waiting == {}


async def test_билет_итог_говорит_разбор_билета_а_не_распознавание(auth_client, db_session, test_user, sent):
    space_id = await _space(auth_client)
    upload, item = await _file_in_note(db_session, space_id, test_user, transcript="Bilet kolejowy")
    telegram_followup.expect(upload.id, 9, item.id, 5)

    _drain(tickets._queue)
    tickets.enqueue_ticket_extraction(upload.id)
    assert tickets._queue.get_nowait() == upload.id
    tickets._queue.task_done()
    assert telegram_followup._waiting[upload.id].ticket_pending

    # vision передал файл дальше и закончил — это ещё не итог, даже если
    # статус к этому моменту уже успел смениться.
    upload.transcription_status = "done"
    await db_session.commit()
    await telegram_followup.report(upload.id)
    assert sent == []

    item.material_type = "ticket"
    item.title = "Pociąg Poznań — Warszawa"
    item.properties = {
        "ticket_type": "train",
        "datetime_start": "2026-12-04T09:30:00",
        "location_from": "Poznań Główny",
        "location_to": "Warszawa Centralna",
        "upload_id": str(upload.id),
    }
    await db_session.commit()
    await telegram_followup.report(upload.id, from_tickets=True)
    assert sent[-1]["text"] == (
        "🎫 ЖД-билет: «Pociąg Poznań — Warszawa»\n04.12.2026, 09:30\nPoznań Główny → Warszawa Centralna"
    )
    assert sent[-1]["reply_to"] == 5


async def test_приняли_за_билет_а_билета_не_вышло_текст_всё_равно_досылается(auth_client, db_session, test_user, sent):
    """tickets.py в этом случае ставит статус «пусто», хотя текст с
    картинки прочитан и лежит в заметке обычной карточкой."""
    space_id = await _space(auth_client)
    upload, item = await _file_in_note(db_session, space_id, test_user, status=STATUS_EMPTY, transcript="Karta gościa")
    telegram_followup.expect(upload.id, 9, item.id)
    telegram_followup.hold_for_ticket(upload.id)
    await telegram_followup.report(upload.id, from_tickets=True)
    assert sent[-1]["text"] == "🔍 Распознал:\nKarta gościa"


async def test_удалённая_заметка_и_сбой_отправки_не_роняют_воркер(auth_client, db_session, test_user, sent, monkeypatch):
    from datetime import datetime, timezone

    space_id = await _space(auth_client)
    upload, item = await _file_in_note(db_session, space_id, test_user, status="done", transcript="tekst")
    item.deleted_at = datetime.now(timezone.utc)
    await db_session.commit()
    telegram_followup.expect(upload.id, 9, item.id)
    await telegram_followup.report(upload.id)
    assert sent == [] and telegram_followup._waiting == {}

    async def broken_send(*args, **kwargs):
        raise RuntimeError("Telegram недоступен")

    upload2, item2 = await _file_in_note(db_session, space_id, test_user, status="done", transcript="tekst")
    telegram_followup.expect(upload2.id, 9, item2.id)
    monkeypatch.setattr(telegram_bot, "send_message", broken_send)
    await telegram_followup.report(upload2.id)  # не бросает


def test_список_ждущих_не_растёт_без_предела():
    first = uuid.uuid4()
    telegram_followup.expect(first, 9, uuid.uuid4())
    for _ in range(telegram_followup._MAX_WAITING):
        telegram_followup.expect(uuid.uuid4(), 9, uuid.uuid4())
    assert len(telegram_followup._waiting) == telegram_followup._MAX_WAITING
    assert first not in telegram_followup._waiting


@pytest.mark.parametrize(
    ("module", "extra"),
    [(vision, {}), (pdf_processing, {}), (transcription, {}), (note_recording, {}), (tickets, {"from_tickets": True})],
)
async def test_каждый_воркер_распознавания_отчитывается(module, extra, monkeypatch):
    """Новый воркер распознавания без отчёта — это снова молчащий бот и
    заметка, в которой не нашли ни дат, ни тегов."""
    good, bad = uuid.uuid4(), uuid.uuid4()
    reports: list[tuple] = []

    async def fake_process(upload_id):
        if upload_id == bad:
            raise RuntimeError("boom")

    async def fake_report(upload_id, **kwargs):
        reports.append((upload_id, {k: v for k, v in kwargs.items() if v}))

    async def fake_enqueue(upload_id, **kwargs):
        # Порядок важен: досылка смотрит, стоит ли заметка на разборе.
        assert not reports or reports[-1][0] != upload_id
        retagged.append(upload_id)

    retagged: list[uuid.UUID] = []
    monkeypatch.setattr(module, "_process", fake_process)
    monkeypatch.setattr(telegram_followup, "report", fake_report)
    monkeypatch.setattr(autotag, "enqueue_for_upload", fake_enqueue)
    monkeypatch.setattr(telegram_followup, "hold_for_ticket", lambda upload_id: None)
    _drain(module._queue)
    worker = asyncio.create_task(module.run_worker())
    try:
        module._queue.put_nowait(good)
        module._queue.put_nowait(bad)
        await asyncio.wait_for(module._queue.join(), timeout=5)
    finally:
        worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await worker
    assert reports == [(good, extra), (bad, {**extra, "crashed": True})]
    assert retagged == [good, bad]


# --- события из распознанного текста ---


async def test_досылка_ждёт_автотеггер_но_не_дольше_положенного(auth_client, db_session, test_user, sent, monkeypatch):
    space_id = await _space(auth_client)
    upload, item = await _file_in_note(db_session, space_id, test_user, status="done", transcript=MEETING)
    telegram_followup.expect(upload.id, 9, item.id, reply_to=5)
    monkeypatch.setattr(telegram_followup, "_EVENTS_WAIT_SECONDS", 0.01)

    await recognition_done.finished(upload.id)
    assert sent == [] and telegram_followup._waiting[upload.id].events_pending

    # Автотеггер так и не ответил (LLM лежит) — текст уходит без события.
    await asyncio.sleep(0.1)
    (message,) = sent
    assert message["text"].startswith("🔍 Распознал:") and "📅" not in message["text"]

    # Опоздавший автотеггер второго сообщения не шлёт.
    await _run_autotag(monkeypatch, [{"title": "Spotkanie", "at": "2026-12-04T08:30:00+00:00"}])
    assert len(sent) == 1


async def test_событие_без_времени_и_несколько_событий(auth_client, db_session, test_user, sent):
    space_id = await _space(auth_client)
    upload, item = await _file_in_note(db_session, space_id, test_user, status="done", transcript=MEETING)
    # Дата без времени хранится как полночь по месту: 03.12, 23:00 UTC.
    item.properties = {"detected_events": [{"title": "Termin płatności", "at": "2026-12-03T23:00:00+00:00"}]}
    await db_session.commit()
    assert telegram_followup.compose(upload, item, tz_name="Europe/Warsaw").endswith(
        "📅 Нашёл событие — оно в «Активности»:\n04.12.2026 — Termin płatności"
    )

    item.properties = {
        "detected_events": [{"title": f"Spotkanie {n}", "at": f"2026-12-0{n}T08:30:00+00:00"} for n in range(1, 6)]
    }
    text = telegram_followup.compose(upload, item, tz_name="Europe/Warsaw")
    assert "📅 Нашёл события — они в «Активности»:\n01.12.2026, 09:30 — Spotkanie 1" in text
    assert text.endswith("03.12.2026, 09:30 — Spotkanie 3\n…и ещё 2")


# --- ответ бота на сам файл ---


async def _bot_with_link(auth_client, db_session, test_user, monkeypatch, *, download=(PNG, "photos/file_1.jpg")):
    space_id = await _space(auth_client)
    db_session.add(TelegramLink(user_id=test_user.id, chat_id=9, space_id=space_id))
    await db_session.commit()
    queued: list[uuid.UUID] = []

    async def fake_download(file_id):
        return download

    monkeypatch.setattr(telegram_bot, "_download_file", fake_download)
    monkeypatch.setattr(telegram_bot, "enqueue_vision", queued.append)
    monkeypatch.setattr(telegram_bot, "enqueue_transcription", queued.append)
    monkeypatch.setattr(telegram_bot, "enqueue_pdf_ocr", queued.append)
    return space_id, queued


async def test_на_фото_бот_говорит_что_и_куда_сохранил_и_ждёт_итога(auth_client, db_session, test_user, sent, monkeypatch):
    _space_id, queued = await _bot_with_link(auth_client, db_session, test_user, monkeypatch)
    message = {"chat": {"id": 9}, "message_id": 41, "photo": [{"file_id": "f", "file_size": 10}]}
    await telegram_bot._process({"message": message})

    (reply,) = sent
    assert reply["text"] == "Сохранено ✅ «Фото»\nTelegram\n⏳ Распознаю — пришлю, что получилось."
    item_url = reply["markup"]["inline_keyboard"][0][0]["web_app"]["url"]
    (upload_id,) = queued
    waiting = telegram_followup._waiting[upload_id]
    assert (waiting.chat_id, waiting.reply_to) == (9, 41)
    assert item_url.endswith(f"/?item={waiting.item_id}")

    # Конец пути: распознавание закончилось — досылка приходит на то же фото.
    # Досылка ждёт автотеггер и называет встречу, найденную в тексте, —
    # одним сообщением, по часам человека (Варшава зимой: UTC+1).
    upload = await db_session.get(Upload, upload_id)
    upload.transcription_status = "done"
    upload.transcript = MEETING
    await db_session.commit()
    await recognition_done.finished(upload_id)
    assert len(sent) == 1
    await _run_autotag(monkeypatch, [{"title": "Spotkanie z doradcą", "at": "2026-12-04T08:30:00+00:00"}])
    assert len(sent) == 2
    assert sent[-1]["reply_to"] == 41 and "Jan Kowalski" in sent[-1]["text"]
    assert sent[-1]["text"].endswith("📅 Нашёл событие — оно в «Активности»:\n04.12.2026, 09:30 — Spotkanie z doradcą")
    item = await db_session.get(Item, waiting.item_id)
    assert item.properties["detected_events"] == [{"title": "Spotkanie z doradcą", "at": "2026-12-04T08:30:00+00:00"}]


async def test_подпись_к_фото_становится_названием_в_ответе(auth_client, db_session, test_user, sent, monkeypatch):
    await _bot_with_link(auth_client, db_session, test_user, monkeypatch)
    message = {"chat": {"id": 9}, "caption": "Spotkanie w banku", "photo": [{"file_id": "f", "file_size": 10}]}
    await telegram_bot._process({"message": message})
    assert sent[-1]["text"].startswith("Сохранено ✅ «Spotkanie w banku»\nTelegram\n⏳")


async def test_файл_без_распознавания_ничего_не_обещает(auth_client, db_session, test_user, sent, monkeypatch):
    _space_id, queued = await _bot_with_link(
        auth_client, db_session, test_user, monkeypatch, download=(b"zwykly tekst", "documents/notatka.txt")
    )
    document = {"file_id": "f", "file_name": "notatka.txt", "mime_type": "text/plain", "file_size": 12}
    await telegram_bot._process({"message": {"chat": {"id": 9}, "message_id": 7, "document": document}})
    assert sent[-1]["text"] == "Сохранено ✅ «notatka.txt»\nTelegram"
    assert queued == [] and telegram_followup._waiting == {}


async def test_несохранённый_файл_не_называется_сохранённым(auth_client, db_session, test_user, sent, monkeypatch):
    await _bot_with_link(auth_client, db_session, test_user, monkeypatch, download=None)
    await telegram_bot._process({"message": {"chat": {"id": 9}, "photo": [{"file_id": "f", "file_size": 10}]}})
    (reply,) = sent
    assert reply["text"].startswith("🖼 Фото больше 20 МБ") and "Сохранено" not in reply["text"]
    assert reply["markup"] is None and telegram_followup._waiting == {}


async def test_пересланное_одно_фото_ждёт_итога_а_альбом_нет(auth_client, db_session, test_user, sent, monkeypatch):
    space_id, queued = await _bot_with_link(auth_client, db_session, test_user, monkeypatch)
    photo = {"photo": [{"file_id": "f", "file_size": 10}]}

    telegram_bot._forward_batches["9:Jan"] = {
        "messages": [{**photo, "message_id": 12, "forward_origin": {"type": "user", "date": 1780000000}}],
        "chat_id": 9,
        "sender_name": "Jan",
        "last_seen": 0.0,
    }
    await telegram_bot._flush_forward_batch("9:Jan")
    assert sent[-1]["text"].endswith("Telegram › Jan\n⏳ Распознаю — пришлю, что получилось.")
    (upload_id,) = queued
    assert telegram_followup._waiting[upload_id].reply_to == 12

    # Альбом: на каждый файл досылки нет — итог остаётся в заметке.
    # Содержимое у файлов разное, иначе второй сочли бы повтором первого.
    telegram_followup._waiting.clear()
    files = iter([(PNG, "photos/a.jpg"), (PNG + b"\x00", "photos/b.jpg")])

    async def two_files(file_id):
        return next(files)

    monkeypatch.setattr(telegram_bot, "_download_file", two_files)
    telegram_bot._media_groups["g1"] = {
        "messages": [{**photo, "message_id": 20}, {**photo, "message_id": 21}],
        "chat_id": 9,
        "last_seen": 0.0,
    }
    await telegram_bot._flush_media_group("g1")
    assert sent[-1]["text"].startswith("Сохранено ✅") and "⏳" not in sent[-1]["text"]
    assert len(queued) == 3 and telegram_followup._waiting == {}
