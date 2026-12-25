"""Файл дописывается в заметку на сервере (app/note_attachments.py) —
путь фоновой загрузки, когда заметка файла уже закрыта."""
import uuid

from sqlalchemy import select

from app import collab
from app.models import ItemVersion, Upload
from app.note_attachments import attachment_block


async def _space(auth_client, **extra) -> str:
    r = await auth_client.post("/api/spaces", json={"name": "Вложения", **extra})
    assert r.status_code == 201
    return r.json()["id"]


async def _note(auth_client, space_id: str, content: str = "") -> str:
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Zielony Ptak", "content": content})
    assert r.status_code == 201
    return r.json()["id"]


async def _upload(auth_client, space_id: str, name: str, body: bytes, content_type: str) -> dict:
    r = await auth_client.post(f"/api/uploads?space_id={space_id}", files={"file": (name, body, content_type)})
    assert r.status_code == 201
    return r.json()


async def test_video_is_appended_to_the_end_with_a_version(auth_client, db_session):
    space_id = await _space(auth_client)
    item_id = await _note(auth_client, space_id, "Первый абзац.")
    video = await _upload(auth_client, space_id, "koncert.mp4", b"video-bytes", "video/mp4")

    r = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": video["id"]})
    assert r.status_code == 200
    content = r.json()["content"]
    assert content.startswith("Первый абзац.\n\n<video ")
    assert f'src="/api/uploads/{video["id"]}"' in content
    assert 'data-filename="koncert.mp4"' in content
    assert f'data-size="{len(b"video-bytes")}"' in content
    # Расшифровка поставлена в очередь при загрузке — ей нужен плейсхолдер.
    assert f"⏳ Расшифровка {video['id']} обрабатывается…" in content

    versions = (
        await db_session.execute(select(ItemVersion).where(ItemVersion.item_id == uuid.UUID(item_id)))
    ).scalars().all()
    assert [v.content for v in versions] == ["Первый абзац."]


async def test_repeat_is_harmless(auth_client, db_session):
    """Очередь повторяет запрос после обрыва сети, не зная, дошёл ли первый."""
    space_id = await _space(auth_client)
    item_id = await _note(auth_client, space_id)
    doc = await _upload(auth_client, space_id, "umowa.bin", b"doc", "application/octet-stream")

    first = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": doc["id"]})
    second = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": doc["id"]})
    assert first.status_code == second.status_code == 200
    assert second.json()["content"] == first.json()["content"]
    assert first.json()["content"].count(doc["id"]) == 1
    assert 'data-doc-attachment data-url="/api/uploads/' in first.json()["content"]
    assert 'data-filename="umowa.bin"' in first.json()["content"]

    versions = (
        await db_session.execute(select(ItemVersion).where(ItemVersion.item_id == uuid.UUID(item_id)))
    ).scalars().all()
    assert len(versions) == 1


async def test_open_room_is_invalidated(auth_client, monkeypatch):
    """Заметка открыта у другого участника — его редактор обязан узнать
    о правке, иначе автосохранение затрёт вложение."""
    invalidated = []

    async def fake_invalidate(item_id):
        invalidated.append(str(item_id))

    monkeypatch.setattr(collab, "invalidate_room", fake_invalidate)
    space_id = await _space(auth_client)
    item_id = await _note(auth_client, space_id)
    doc = await _upload(auth_client, space_id, "plan.txt", b"plan", "text/plain")

    r = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": doc["id"]})
    assert r.status_code == 200
    assert invalidated == [item_id]


async def test_file_from_another_space_is_not_attached(auth_client):
    space_id = await _space(auth_client)
    other_space_id = await _space(auth_client)
    item_id = await _note(auth_client, space_id)
    foreign = await _upload(auth_client, other_space_id, "obcy.txt", b"obcy", "text/plain")

    r = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": foreign["id"]})
    assert r.status_code == 404
    r = await auth_client.get(f"/api/items/{item_id}")
    assert foreign["id"] not in r.json()["content"]


async def test_vault_note_is_never_written_by_the_server(auth_client):
    vault_id = await _space(auth_client, is_vault=True, vault_salt="s", vault_verifier="v")
    item_id = await _note(auth_client, vault_id, "🔒")
    blob = await _upload(auth_client, vault_id, "encrypted", b"ciphertext", "video/mp4")

    r = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": blob["id"]})
    assert r.status_code == 400
    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.json()["content"] == "🔒"


async def test_note_weight_limit_still_applies(auth_client):
    """Общий вес не-медиа вложений заметки (100 МБ) — тот же, что при
    обычном сохранении: шестой файл по 18 МБ не прикрепляется."""
    space_id = await _space(auth_client)
    item_id = await _note(auth_client, space_id)
    statuses = []
    for i in range(6):
        body = bytes([i]) + b"x" * (18 * 1024 * 1024 - 1)
        doc = await _upload(auth_client, space_id, f"f{i}.bin", body, "application/octet-stream")
        r = await auth_client.post(f"/api/items/{item_id}/attachments", json={"upload_id": doc["id"]})
        statuses.append(r.status_code)
    assert statuses == [200, 200, 200, 200, 200, 400]


def _upload_row(content_type: str, status: str, transcript: str | None = None, filename: str = "plik") -> Upload:
    return Upload(
        id=uuid.uuid4(),
        filename=filename,
        content_type=content_type,
        transcription_status=status,
        transcript=transcript,
        size_bytes=1234,
    )


def test_block_reflects_the_state_of_recognition():
    """Распознавание могло закончиться, пока файл ждал заметку: тогда
    плейсхолдер «обрабатывается…» уже никто бы не заменил."""
    waiting = _upload_row("image/png", "pending")
    block = attachment_block(waiting)
    assert block == f"![](/api/uploads/{waiting.id})\n\n⏳ Описание изображения {waiting.id} обрабатывается…"

    done = _upload_row("image/png", "done", transcript="Афиша концерта Zielony Ptak")
    block = attachment_block(done)
    assert "обрабатывается" not in block
    assert f'<div data-image-ocr-result data-upload-id="{done.id}" data-can-reprocess="1"></div>' in block

    plain = _upload_row("image/png", "none")
    assert attachment_block(plain) == f"![](/api/uploads/{plain.id})"

    audio = _upload_row("audio/mpeg", "none", filename="proba.mp3")
    assert attachment_block(audio) == (
        f'<audio src="/api/uploads/{audio.id}" controls preload="metadata" '
        'style="max-width: 100%;" data-filename="proba.mp3"></audio>'
    )

    # Имя с кавычками не ломает тег.
    video = _upload_row("video/mp4", "none", filename='koncert "live".mp4')
    assert 'data-filename="koncert &quot;live&quot;.mp4" data-size="1234"></video>' in attachment_block(video)

    pdf = _upload_row("application/pdf", "pending", filename="bilet.pdf")
    assert 'data-processing=""' in attachment_block(pdf)
    assert 'data-processing' not in attachment_block(_upload_row("application/pdf", "done", filename="bilet.pdf"))
