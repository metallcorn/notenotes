"""Заметку разбирают (теги, события, адреса) после распознавания вложения.

Жалоба 02.12: снимок экрана с назначенной встречей лёг в базу картинкой
с текстом, а встреча в «Активность» не попала — заметку разбирали один
раз, при создании, когда текста файла ещё не было. Все данные здесь
выдуманные."""

import asyncio
import contextlib
import uuid

import pytest

from app import autotag, tickets
from app.models import Item, ItemTag, Tag, Upload
from app.vision import serialize_image_ocr_result

MEETING_EVENT = {"title": "Spotkanie z doradcą", "at": "2026-12-04T08:30:00+00:00"}


def _session_factory(session):
    @contextlib.asynccontextmanager
    async def factory():
        yield session

    return factory


def _idle() -> None:
    while not autotag._queue.empty():
        autotag._queue.get_nowait()
        autotag._queue.task_done()
    autotag._pending.clear()
    autotag._running = None
    tickets._extracting.clear()


@pytest.fixture(autouse=True)
def _clean(monkeypatch, db_session):
    _idle()
    monkeypatch.setattr(autotag, "async_session", _session_factory(db_session))
    yield
    _idle()


@pytest.fixture
def classified(monkeypatch):
    """Подмена LLM: считает вызовы и отдаёт заданный ответ."""
    calls: list[str] = []
    answer = {"tags": ["spotkania"], "events": [MEETING_EVENT]}

    async def fake_classify(title, content, existing, tz_name=None, written_at=None):
        calls.append(content)
        if answer.get("during"):
            await answer["during"]()
        return answer["tags"], answer["events"], []

    monkeypatch.setattr(autotag, "_classify", fake_classify)
    return calls, answer


async def _space(auth_client) -> uuid.UUID:
    return uuid.UUID((await auth_client.post("/api/spaces", json={"name": "Telegram"})).json()["id"])


async def _upload(db_session, space_id, user, status="done", transcript="Termin: 04.12.2026, 09:30"):
    upload = Upload(
        space_id=space_id,
        author_id=user.id,
        filename="file_1.jpg",
        content_type="image/jpeg",
        transcription_status=status,
        transcript=transcript,
    )
    db_session.add(upload)
    await db_session.flush()
    return upload


async def _note(db_session, space_id, user, *uploads, material_type="note"):
    item = Item(
        space_id=space_id,
        author_id=user.id,
        material_type=material_type,
        title="Фото",
        # Как в жизни: картинка и под ней карточка распознанного текста
        # (у нераспознанной на этом месте плейсхолдер, блока ещё нет).
        content="".join(
            f"![](/api/uploads/{u.id})\n"
            + (serialize_image_ocr_result(u.id, u.content_type) if u.transcript else "")
            + "\n"
            for u in uploads
        ),
    )
    db_session.add(item)
    await db_session.commit()
    return item


async def _tag_names(db_session, item) -> list[str]:
    from sqlalchemy import select

    rows = await db_session.execute(
        select(Tag.name, ItemTag.auto).join(ItemTag, ItemTag.tag_id == Tag.id).where(ItemTag.item_id == item.id)
    )
    return sorted(f"{name}{'*' if auto else ''}" for name, auto in rows.all())


async def test_распознанный_файл_ставит_заметку_на_разбор(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)

    await autotag.enqueue_for_upload(upload.id)
    assert autotag._pending == {item.id: True}
    assert autotag.is_busy(item.id) and not autotag.is_busy(uuid.uuid4())

    # Одна заметка — одно место в очереди, сколько бы файлов ни закончилось.
    await autotag.enqueue_for_upload(upload.id)
    assert autotag._queue.qsize() == 1
    # Обычный прогон (теги ставятся всегда) шире — он и остаётся.
    autotag.enqueue_autotag(item.id)
    assert autotag._pending == {item.id: False} and autotag._queue.qsize() == 1


async def test_альбом_разбирается_один_раз_когда_готов_последний_файл(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    first = await _upload(db_session, space_id, test_user)
    second = await _upload(db_session, space_id, test_user, status="pending", transcript=None)
    item = await _note(db_session, space_id, test_user, first, second)

    await autotag.enqueue_for_upload(first.id)
    assert autotag._pending == {}

    second.transcription_status = "failed"  # закончился ничем — тоже закончился
    await db_session.commit()
    await autotag.enqueue_for_upload(second.id)
    assert autotag._pending == {item.id: True}


async def test_билет_и_файл_на_разборе_билета_не_трогаются(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    ticket_file = await _upload(db_session, space_id, test_user)
    await _note(db_session, space_id, test_user, ticket_file, material_type="ticket")
    await autotag.enqueue_for_upload(ticket_file.id)
    assert autotag._pending == {}

    # Файл передан на разбор билета: заметку вот-вот превратят в билет.
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)
    tickets._extracting.add(upload.id)
    await autotag.enqueue_for_upload(upload.id)
    assert autotag._pending == {}
    # Билета не вышло — воркер билетов сам отдаёт заметку на разбор.
    await autotag.enqueue_for_upload(upload.id, from_tickets=True)
    assert autotag._pending == {item.id: True}


async def test_пока_файл_распознаётся_заметку_не_разбирают(auth_client, db_session, test_user, classified):
    calls, _answer = classified
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user, status="processing", transcript=None)
    item = await _note(db_session, space_id, test_user, upload)

    await autotag._process(item.id, wait_for_files=True)
    assert calls == [] and "detected_events" not in item.properties

    # Кнопка «Предложить теги» — явная просьба, она не ждёт.
    await autotag.suggest_tags_now(item.id)
    assert len(calls) == 1


async def test_после_распознавания_событие_в_заметке_и_теги_если_их_не_было(auth_client, db_session, test_user, classified):
    calls, _answer = classified
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)

    await autotag._process(item.id, after_recognition=True)
    # Модель видит текст файла, а не одну ссылку на него.
    assert "Termin: 04.12.2026, 09:30" in calls[0]
    await db_session.refresh(item)
    assert item.properties["detected_events"] == [MEETING_EVENT]
    assert await _tag_names(db_session, item) == ["spotkania*"]


async def test_после_распознавания_свои_теги_не_дополняются_а_события_обновляются(auth_client, db_session, test_user, classified):
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)
    tag = Tag(user_id=test_user.id, name="bank")
    db_session.add(tag)
    await db_session.flush()
    db_session.add(ItemTag(item_id=item.id, tag_id=tag.id, user_id=test_user.id, auto=False))
    await db_session.commit()

    await autotag._process(item.id, after_recognition=True)
    await db_session.refresh(item)
    assert item.properties["detected_events"] == [MEETING_EVENT]
    assert await _tag_names(db_session, item) == ["bank"]


async def test_заметка_ставшая_билетом_за_время_запроса_не_перезаписывается(auth_client, db_session, test_user, classified):
    _calls, answer = classified
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)

    async def becomes_ticket():
        item.material_type = "ticket"
        item.properties = {"upload_id": str(upload.id), "ticket_type": "train"}
        await db_session.commit()

    answer["during"] = becomes_ticket
    await autotag._process(item.id, after_recognition=True)
    await db_session.refresh(item)
    assert item.properties == {"upload_id": str(upload.id), "ticket_type": "train"}
    assert await _tag_names(db_session, item) == []


async def test_воркер_разбирает_в_нужном_режиме_и_отпускает_заметку(auth_client, db_session, test_user, monkeypatch):
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)
    other = await _note(db_session, space_id, test_user)
    seen: list[tuple] = []
    released: list[tuple] = []

    async def fake_process(item_id, *, after_recognition=False, wait_for_files=False):
        seen.append((item_id, after_recognition, wait_for_files, autotag.is_busy(item_id)))

    async def fake_report_item(item_id):
        released.append((item_id, autotag.is_busy(item_id)))

    monkeypatch.setattr(autotag, "_process", fake_process)
    monkeypatch.setattr(autotag.telegram_followup, "report_item", fake_report_item)
    await autotag.enqueue_for_upload(upload.id)
    autotag.enqueue_autotag(other.id)
    worker = asyncio.create_task(autotag.run_worker())
    try:
        await asyncio.wait_for(autotag._queue.join(), timeout=5)
    finally:
        worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await worker
    assert seen == [(item.id, True, False, True), (other.id, False, True, True)]
    assert released == [(item.id, False), (other.id, False)]


async def test_исправленный_текст_файла_ставит_заметку_на_разбор(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    upload = await _upload(db_session, space_id, test_user)
    item = await _note(db_session, space_id, test_user, upload)

    response = await auth_client.patch(f"/api/uploads/{upload.id}/transcript", json={"text": "Termin: 05.12.2026, 10:00"})
    assert response.status_code == 200, response.text
    assert autotag._pending == {item.id: True}
