"""Распознавание файла закончилось — что из этого следует.

Одна точка для всех воркеров (vision, pdf_processing, transcription,
tickets), потому что порядок важен: сначала заметка встаёт на разбор
(теги, события, адреса — app/autotag.py), потом бот решает, досылать итог
в Telegram сразу или дождаться, найдутся ли в тексте события.

Зовётся после каждого файла, чем бы распознавание ни кончилось, и не
бросает исключений — оба шага ловят свои ошибки сами.
"""

from __future__ import annotations

import uuid

from app import autotag, telegram_followup


async def finished(upload_id: uuid.UUID, *, from_tickets: bool = False, crashed: bool = False) -> None:
    await autotag.enqueue_for_upload(upload_id, from_tickets=from_tickets)
    await telegram_followup.report(upload_id, from_tickets=from_tickets, crashed=crashed)
