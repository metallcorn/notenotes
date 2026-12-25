"""Файл дописывается в заметку на сервере, без открытого редактора.

Нужен фоновой загрузке (lib/uploadQueue.ts на фронте): человек положил
тяжёлое видео в заметку и ушёл в другую, файл доехал через несколько
минут — вставить его в документ уже некому, редактор показывает другую
заметку. Раньше результат в таком случае либо терялся, либо мог лечь в ту
заметку, что открыта сейчас.

Разметка блока — та же, что пишет редактор (insertUploadedFileAt в
NoteEditor.tsx и сериализаторы узлов Video.ts/Audio.ts/
DocumentAttachment.ts): заметка, собранная здесь, должна открываться
теми же карточками, а фоновые обработчики — находить свои плейсхолдеры.
"""
import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from app import collab, realtime, transcription, vision
from app.attachment_text import recognition_state
from app.embeddings import INDEXABLE_TYPES, enqueue_embedding
from app.models import Item, ItemVersion, Upload
from app.pdf_processing import serialize_document_attachment

def _attr(value: str) -> str:
    return value.replace("&", "&amp;").replace('"', "&quot;").replace("\n", " ")


def attachment_block(upload: Upload) -> str:
    """Markdown-блок вложения в том состоянии, в каком файл находится
    СЕЙЧАС: распознавание могло и закончиться, пока файл ждал своей
    заметки, и тогда плейсхолдер «обрабатывается…» уже никто не заменит."""
    url = f"/api/uploads/{upload.id}"
    content_type = upload.content_type or ""
    state = recognition_state(upload.transcription_status, upload.transcript)
    waiting = state == "waiting"
    recognized = state == "done"
    card = vision.serialize_image_ocr_result(upload.id, content_type)

    if content_type.startswith("image/"):
        parts = [f"![]({url})"]
        if waiting:
            parts.append(vision.placeholder_text(upload.id))
        elif recognized:
            parts.append(card)
        return "\n\n".join(parts)

    if content_type.startswith("video/"):
        filename = f' data-filename="{_attr(upload.filename)}"' if upload.filename else ""
        size = f' data-size="{upload.size_bytes}"' if upload.size_bytes else ""
        parts = [
            f'<video src="{url}" controls preload="metadata" '
            f'style="max-width: 100%; max-height: 70vh;"{filename}{size}></video>'
        ]
        if waiting:
            parts.append(transcription.placeholder_text(upload.id))
        elif recognized:
            parts.append(card)
        return "\n\n".join(parts)

    if content_type.startswith("audio/"):
        filename = f' data-filename="{_attr(upload.filename)}"' if upload.filename else ""
        return f'<audio src="{url}" controls preload="metadata" style="max-width: 100%;"{filename}></audio>'

    return serialize_document_attachment(url, upload.filename, processing=waiting)


async def attach(db: AsyncSession, item: Item, upload: Upload, author_id: uuid.UUID) -> bool:
    """Дописывает файл в конец заметки. False — он там уже есть.

    Повторный вызов безвреден намеренно: очередь загрузок повторяет
    запрос после обрыва сети, не зная, дошёл ли первый.
    """
    if str(upload.id) in item.content:
        return False
    block = attachment_block(upload)
    # Прежнее содержимое — в историю: дописывание идёт мимо редактора, и
    # откатить его можно только отсюда (CLAUDE.md, история версий).
    db.add(ItemVersion(item_id=item.id, title=item.title, content=item.content, author_id=author_id))
    item.content = f"{item.content.rstrip()}\n\n{block}\n" if item.content.strip() else f"{block}\n"
    await db.commit()
    await db.refresh(item)
    await realtime.notify_space(item.space_id, "items")
    # Заметка может быть открыта у другого участника или в другой вкладке:
    # живая комната о правке в БД не знает и затёрла бы её автосохранением.
    await collab.invalidate_room(item.id)
    if item.material_type in INDEXABLE_TYPES:
        enqueue_embedding(item.id)
    return True
