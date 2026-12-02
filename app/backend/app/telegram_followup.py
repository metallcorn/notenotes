"""Досылка в Telegram после распознавания: что удалось прочитать в файле.

Жалоба владельца (02.12): прислал боту снимок экрана с назначенной
встречей — в ответ одно «Сохранено ✅», и дальше тишина. Распознавание
при этом отработало за семь секунд, текст лёг в заметку, но узнать об
этом можно было, только открыв её. В тот же день полдня не отвечал
распознающий сервис — и бот точно так же молчал бы о том, что текста в
заметке нет вовсе.

Бот, сохранив файл, отмечает здесь, что ждёт результата (expect). Воркер
распознавания (vision / pdf_processing / transcription / tickets), закончив
файл, зовёт report — тот читает итог из базы (статус и текст у Upload,
карточку билета у заметки) и шлёт одно сообщение в тот же чат ответом на
исходное. Воркеру неоткуда знать, из Telegram ли файл: для загрузок через
веб и почту записи нет, и report ничего не делает.

Список ждущих живёт в памяти процесса. Перезапуск посреди распознавания
его обнуляет: файл дораспознается (resume_pending у воркеров), досылки
не будет. Держать ради этого отметку в базе незачем — окно в секунды.
"""

from __future__ import annotations

import logging
import re
import uuid
from dataclasses import dataclass
from datetime import datetime

from app.core.config import get_settings
from app.db import async_session
from app.models import Item, Upload

logger = logging.getLogger(__name__)


@dataclass
class _Waiting:
    chat_id: int
    item_id: uuid.UUID
    reply_to: int | None
    # Файл ушёл в tickets.py за разбором билета: итог скажет он, а не
    # воркер, который его туда передал.
    ticket_pending: bool = False


_waiting: dict[uuid.UUID, _Waiting] = {}
# Запись снимается досылкой; потолок — на случай файлов, чей воркер до
# report так и не дошёл (перезапуск очереди, потерянная задача).
_MAX_WAITING = 200

# Досылка — подсказка «что это», а не копия документа в чат: целиком текст
# лежит в заметке, до неё одна кнопка.
_SNIPPET_CHARS = 350
_SNIPPET_LINES = 8

# Разделитель под шапкой таблицы и горизонтальная черта между страницами.
_RULE_RE = re.compile(r"^\|?[\s:|]*-[\s:|-]*\|?$")
_BREAK_RE = re.compile(r"<br\s*/?>", re.IGNORECASE)
_TAG_RE = re.compile(r"<[^>]+>")
_TABLE_HEADER = ("поле", "значение")

_FAILED_TEXT = (
    "⚠️ Распознать не получилось — файл сохранён, но без текста. "
    "Попросите меня распознать его заново чуть позже."
)
_EMPTY_TEXT = "🔍 Распознавать оказалось нечего: текста или речи в файле не нашлось."


def expect(upload_id: uuid.UUID, chat_id: int, item_id: uuid.UUID, reply_to: int | None = None) -> None:
    """Бот сохранил файл и ждёт, что распознавание отчитается в этот чат."""
    while len(_waiting) >= _MAX_WAITING:
        _waiting.pop(next(iter(_waiting)))
    _waiting[upload_id] = _Waiting(chat_id=chat_id, item_id=item_id, reply_to=reply_to)


def hold_for_ticket(upload_id: uuid.UUID) -> None:
    waiting = _waiting.get(upload_id)
    if waiting is not None:
        waiting.ticket_pending = True


def snippet(text: str) -> str:
    """Начало распознанного текста простыми строками, без разметки:
    Markdown-таблица в чате — частокол из палок, а не таблица."""
    lines: list[str] = []
    for raw in _TAG_RE.sub(" ", _BREAK_RE.sub("\n", text)).splitlines():
        line = raw.strip()
        if not line or _RULE_RE.match(line):
            continue
        if line.startswith("|"):
            cells = [c.strip() for c in line.strip("|").split("|")]
            cells = [c for c in cells if c]
            if tuple(c.lower() for c in cells) == _TABLE_HEADER:
                continue
            line = ": ".join(cells) if len(cells) == 2 else " · ".join(cells)
        line = re.sub(r"^#{1,6}\s*", "", line)
        line = re.sub(r"^[-*]\s+", "• ", line)
        line = line.replace("**", "").replace("__", "").replace("`", "")
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            lines.append(line)
    cut = len(lines) > _SNIPPET_LINES
    result = "\n".join(lines[:_SNIPPET_LINES])
    if len(result) > _SNIPPET_CHARS:
        result = result[:_SNIPPET_CHARS].rstrip()
        cut = True
    return f"{result}…" if cut else result


def _ticket_text(item: Item) -> str:
    from app.tickets import _TICKET_LABELS  # отложенно: tickets импортирует этот модуль

    props = item.properties or {}
    label = _TICKET_LABELS.get(props.get("ticket_type") or "other", _TICKET_LABELS["other"])
    lines = [f"🎫 {label}: «{(item.title or '').strip() or 'Без названия'}»"]
    start = props.get("datetime_start")
    if start:
        try:
            lines.append(datetime.fromisoformat(str(start)).strftime("%d.%m.%Y, %H:%M"))
        except ValueError:
            lines.append(str(start))
    route = " → ".join(p for p in (props.get("location_from"), props.get("location_to")) if p)
    if route:
        lines.append(route)
    return "\n".join(lines)


def compose(upload: Upload, item: Item, *, crashed: bool = False) -> str:
    """Текст досылки по тому, чем распознавание закончилось."""
    props = item.properties or {}
    if item.material_type == "ticket" and props.get("upload_id") == str(upload.id):
        return _ticket_text(item)
    if crashed or upload.transcription_status == "failed":
        return _FAILED_TEXT
    # Не только «done»: картинка, принятая за билет, из которой билет не
    # вышел, остаётся со статусом «пусто», хотя текст с неё прочитан.
    recognized = snippet(upload.transcript or "")
    return f"🔍 Распознал:\n{recognized}" if recognized else _EMPTY_TEXT


async def report(upload_id: uuid.UUID, *, from_tickets: bool = False, crashed: bool = False) -> None:
    """Воркер закончил файл. Зовётся после каждого файла, откуда бы тот ни
    пришёл, поэтому не бросает исключений: досылка не должна уронить
    очередь распознавания."""
    waiting = _waiting.get(upload_id)
    if waiting is None:
        return
    if waiting.ticket_pending and not from_tickets and not crashed:
        return
    try:
        async with async_session() as db:
            upload = await db.get(Upload, upload_id)
            item = await db.get(Item, waiting.item_id)
            if upload is None or item is None or item.deleted_at is not None:
                _waiting.pop(upload_id, None)
                return
            if not crashed and upload.transcription_status in ("pending", "processing"):
                # Ещё в работе — отчитается тот, кто доделает.
                return
            text = compose(upload, item, crashed=crashed)
            item_id = item.id
        _waiting.pop(upload_id, None)

        # Отложенный импорт: telegram_bot сам импортирует воркеры
        # распознавания, а те — этот модуль.
        from app.telegram_bot import open_button, send_message

        base_url = get_settings().public_base_url.rstrip("/")
        markup = {"inline_keyboard": [[open_button("Открыть", f"{base_url}/?item={item_id}")]]}
        await send_message(waiting.chat_id, text, markup, reply_to=waiting.reply_to)
    except Exception:
        logger.exception("Не удалось дослать в Telegram итог распознавания %s", upload_id)
