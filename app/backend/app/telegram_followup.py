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

Если в распознанном тексте есть дата — встреча, приём, срок, — её находит
автотеггер (app/autotag.py) и кладёт в «Активность». Он работает следом за
распознаванием, поэтому досылка ждёт его несколько секунд и называет
найденное событие в том же сообщении (report_item). Не дождалась — уходит
без события: текст важнее.

Список ждущих живёт в памяти процесса. Перезапуск посреди распознавания
его обнуляет: файл дораспознается (resume_pending у воркеров), досылки
не будет. Держать ради этого отметку в базе незачем — окно в секунды.
"""

from __future__ import annotations

import asyncio
import logging
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone

from app.core.config import get_settings
from app.db import async_session
from app.models import Item, Upload, User
from app.user_timezone import resolve_timezone

logger = logging.getLogger(__name__)


@dataclass
class _Waiting:
    chat_id: int
    item_id: uuid.UUID
    reply_to: int | None
    # Файл ушёл в tickets.py за разбором билета: итог скажет он, а не
    # воркер, который его туда передал.
    ticket_pending: bool = False
    # Текст прочитан, ждём автотеггер: найдёт ли он в тексте события.
    events_pending: bool = False


_waiting: dict[uuid.UUID, _Waiting] = {}
# Запись снимается досылкой; потолок — на случай файлов, чей воркер до
# report так и не дошёл (перезапуск очереди, потерянная задача).
_MAX_WAITING = 200

# Досылка — подсказка «что это», а не копия документа в чат: целиком текст
# лежит в заметке, до неё одна кнопка.
_SNIPPET_CHARS = 350
_SNIPPET_LINES = 8
_EVENT_LINES = 3

# Сколько досылка ждёт автотеггер. Обычно он справляется за 2–4 секунды;
# если LLM не отвечает (у запроса свой таймаут — три минуты), человек не
# должен всё это время смотреть на «⏳ Распознаю».
_EVENTS_WAIT_SECONDS = 25.0
_timers: set[asyncio.Task] = set()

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


def _zone_label(at: datetime) -> str:
    """«UTC+5», «UTC−3:30» — пояс словами не называем: в билете хранится
    только смещение, а город и так стоит в маршруте."""
    minutes = int(at.utcoffset().total_seconds() // 60)
    if not minutes:
        return "UTC"
    hours, rest = divmod(abs(minutes), 60)
    return f"UTC{'−' if minutes < 0 else '+'}{hours}{f':{rest:02d}' if rest else ''}"


def _ticket_when(raw: object, tz_name: str | None = None) -> str:
    """Дата и время как на билете — по месту отправления, без пересчёта.
    Если это не пояс человека, пояс подписан: «09:10» из другой страны
    без подписи читается как своё время."""
    text = str(raw).strip()
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return text
    date_only = "T" not in text and " " not in text
    shown = parsed.strftime("%d.%m.%Y" if date_only else "%d.%m.%Y, %H:%M")
    if date_only or parsed.utcoffset() is None:
        return shown
    home = parsed.astimezone(resolve_timezone(tz_name))
    return shown if home.utcoffset() == parsed.utcoffset() else f"{shown} ({_zone_label(parsed)})"


def _tickets_of_upload(item: Item, upload_id: uuid.UUID) -> list[dict]:
    from app.tickets import note_tickets  # отложенно: tickets импортирует этот модуль

    return [t for t in note_tickets(item.properties) if t.get("upload_id") == str(upload_id)]


def _code_hint(tickets: list[dict]) -> list[str]:
    """Строка о считанном штрихкоде. Код читается не с каждого снимка, а
    кнопка «Предъявить билет» есть только у карточки с кодом — без этой
    строки человек открывает заметку за кодом и не знает, ждать ли его."""
    if not any(t.get("code") for t in tickets):
        return []
    return ["Код считан — откройте и нажмите «Предъявить билет»."]


def _ticket_text(item: Item, tickets: list[dict], tz_name: str | None = None) -> str:
    from app.tickets import _TICKET_LABELS  # отложенно: tickets импортирует этот модуль

    title = (item.title or "").strip() or "Без названия"
    if len(tickets) == 1:
        ticket = tickets[0]
        label = _TICKET_LABELS.get(ticket.get("ticket_type") or "other", _TICKET_LABELS["other"])
        lines = [f"🎫 {label}: «{title}»"]
        if ticket.get("datetime_start"):
            lines.append(_ticket_when(ticket["datetime_start"], tz_name))
        route = " → ".join(p for p in (ticket.get("location_from"), ticket.get("location_to")) if p)
        if route:
            lines.append(route)
        return "\n".join(lines + _code_hint(tickets))
    # Несколько билетов в одном файле (пересадки, «туда и обратно») —
    # строка на каждый: человек видит, что файл разобран по рейсам.
    lines = [f"🎫 Билеты ({len(tickets)}): «{title}»"]
    for ticket in tickets:
        route = " → ".join(p for p in (ticket.get("location_from"), ticket.get("location_to")) if p)
        when = _ticket_when(ticket["datetime_start"], tz_name) if ticket.get("datetime_start") else ""
        line = " · ".join(p for p in (when, route) if p)
        lines.append(f"• {line}" if line else "• без даты и маршрута")
    return "\n".join(lines + _code_hint(tickets))


def _day_span(first: datetime, last: datetime) -> str:
    if first.date() == last.date():
        return first.strftime("%d.%m.%Y")
    if (first.year, first.month) == (last.year, last.month):
        return f"{first.strftime('%d')}–{last.strftime('%d.%m.%Y')}"
    return f"{first.strftime('%d.%m')}–{last.strftime('%d.%m.%Y')}"


def events_text(item: Item, tz_name: str | None) -> str:
    """События, которые автотеггер нашёл в заметке, — по часам человека.
    Полночь по месту значит «дата без времени» (tools/agenda.py).

    Многодневное событие автотеггер отдаёт по записи на день (так оно и
    стоит в «Активности» — на каждом своём дне); здесь дни подряд с одним
    названием идут одной строкой, «14–16.08.2028 — фестиваль»."""
    tz = resolve_timezone(tz_name)
    # [первый день, последний день, название] для дат без времени; у
    # события со временем последний день не нужен — None.
    rows: list[tuple[datetime, datetime | None, str]] = []
    for event in (item.properties or {}).get("detected_events") or []:
        title = str(event.get("title") or "").strip()
        try:
            at = datetime.fromisoformat(str(event.get("at")))
        except ValueError:
            continue
        if not title:
            continue
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        local = at.astimezone(tz)
        all_day = (local.hour, local.minute, local.second) == (0, 0, 0)
        previous = rows[-1] if rows else None
        if (
            all_day
            and previous is not None
            and previous[1] is not None
            and previous[2] == title
            and (local.date() - previous[1].date()).days == 1
        ):
            rows[-1] = (previous[0], local, title)
        else:
            rows.append((local, local if all_day else None, title))
    lines = [
        f"{_day_span(first, last) if last is not None else first.strftime('%d.%m.%Y, %H:%M')} — {title}"
        for first, last, title in rows
    ]
    if not lines:
        return ""
    more = len(lines) - _EVENT_LINES
    shown = lines[:_EVENT_LINES] + ([f"…и ещё {more}"] if more > 0 else [])
    head = "📅 Нашёл событие — оно в «Активности»:" if len(lines) == 1 else "📅 Нашёл события — они в «Активности»:"
    return "\n".join([head, *shown])


def _has_text(upload: Upload, item: Item) -> bool:
    return item.material_type == "note" and upload.transcription_status != "failed" and bool(snippet(upload.transcript or ""))


def compose(upload: Upload, item: Item, *, crashed: bool = False, tz_name: str | None = None) -> str:
    """Текст досылки по тому, чем распознавание закончилось."""
    tickets = _tickets_of_upload(item, upload.id) if item.material_type == "ticket" else []
    if tickets:
        return _ticket_text(item, tickets, tz_name)
    if crashed or upload.transcription_status == "failed":
        return _FAILED_TEXT
    # Не только «done»: картинка, принятая за билет, из которой билет не
    # вышел, остаётся со статусом «пусто», хотя текст с неё прочитан.
    recognized = snippet(upload.transcript or "")
    if not recognized:
        return _EMPTY_TEXT
    events = events_text(item, tz_name) if item.material_type == "note" else ""
    return f"🔍 Распознал:\n{recognized}" + (f"\n\n{events}" if events else "")


async def report(upload_id: uuid.UUID, *, from_tickets: bool = False, crashed: bool = False) -> None:
    """Воркер закончил файл. Зовётся после каждого файла, откуда бы тот ни
    пришёл, поэтому не бросает исключений: досылка не должна уронить
    очередь распознавания."""
    waiting = _waiting.get(upload_id)
    if waiting is None:
        return
    if waiting.ticket_pending and not from_tickets and not crashed:
        return
    await _deliver(upload_id, waiting, crashed=crashed)


async def report_item(item_id: uuid.UUID) -> None:
    """Автотеггер закончил заметку: досылки, которые ждали его, уходят."""
    for upload_id, waiting in list(_waiting.items()):
        if waiting.item_id == item_id and waiting.events_pending:
            await _deliver(upload_id, waiting)


async def _give_up_on_events(upload_id: uuid.UUID) -> None:
    await asyncio.sleep(_EVENTS_WAIT_SECONDS)
    waiting = _waiting.get(upload_id)
    if waiting is not None and waiting.events_pending:
        await _deliver(upload_id, waiting, wait_for_events=False)


async def _deliver(
    upload_id: uuid.UUID, waiting: _Waiting, *, crashed: bool = False, wait_for_events: bool = True
) -> None:
    try:
        from app import autotag  # отложенно: autotag импортирует этот модуль

        async with async_session() as db:
            upload = await db.get(Upload, upload_id)
            item = await db.get(Item, waiting.item_id)
            if upload is None or item is None or item.deleted_at is not None:
                _waiting.pop(upload_id, None)
                return
            if not crashed and upload.transcription_status in ("pending", "processing"):
                # Ещё в работе — отчитается тот, кто доделает.
                return
            if wait_for_events and not crashed and _has_text(upload, item) and autotag.is_busy(item.id):
                if not waiting.events_pending:
                    waiting.events_pending = True
                    timer = asyncio.create_task(_give_up_on_events(upload_id))
                    _timers.add(timer)
                    timer.add_done_callback(_timers.discard)
                return
            author = await db.get(User, item.author_id)
            text = compose(upload, item, crashed=crashed, tz_name=author.timezone if author else None)
            item_id = item.id
        # Снята другим путём, пока читали базу (таймер и автотеггер
        # одновременно), — второе сообщение не нужно.
        if _waiting.pop(upload_id, None) is None:
            return

        # Отложенный импорт: telegram_bot сам импортирует воркеры
        # распознавания, а те — этот модуль.
        from app.telegram_bot import open_button, send_message

        base_url = get_settings().public_base_url.rstrip("/")
        markup = {"inline_keyboard": [[open_button("Открыть", f"{base_url}/?item={item_id}")]]}
        await send_message(waiting.chat_id, text, markup, reply_to=waiting.reply_to)
    except Exception:
        logger.exception("Не удалось дослать в Telegram итог распознавания %s", upload_id)
