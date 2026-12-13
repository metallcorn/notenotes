from __future__ import annotations

import asyncio
import io
import re
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pymupdf
import zxingcpp
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import collab, realtime, recognition_done, telegram_followup
from app.core.config import get_settings
from app.db import async_session
from app.llm.base import Message
from app.llm.factory import get_llm_client
from app.models import Item, Notification, Upload, User
from app.attachment_text import find_attachments
from app.user_timezone import assume_default_timezone
from app.vision import _replace_in_referencing_items
from app.vision import placeholder_text as image_placeholder_text
from app.vision import serialize_image_ocr_result
from app.processing_status import STATUS_EMPTY

logger = logging.getLogger(__name__)

# Второй шаг пайплайна билетов (первый — классификация внутри vision.py).
# Один воркер, тот же принцип, что у остальных фоновых пайплайнов проекта.
_queue: "asyncio.Queue[uuid.UUID]" = asyncio.Queue()

# Посадочные на четыре рейса или квитанция «туда и обратно» в одном PDF —
# это 8–10 тысяч знаков; при прежних 4000 второй билет обрезался бы.
_MAX_TEXT_CHARS = 12000
# Потолок на число билетов из одного файла: карточек в заметке и
# напоминаний должно остаться обозримое количество, даже если модель
# примет за билеты каждую строку расписания.
_MAX_TICKETS = 8
_MAX_CODE_PAGES = 12
_TICKET_TYPES = {"train", "flight", "bus", "event", "other"}

# Вход — уже готовые description+OCR-текст из upload.transcript (их
# получил и сохранил vision.py при классификации), не картинка заново:
# извлечение полей — обычный текстовый LLM-вызов через существующую
# swappable-абстракцию (app.llm), как autotag.py, а не второй запрос к
# vision-API — дешевле и не завязано на конкретного vision-провайдера.
_PROMPT = (
    "Тебе дано описание и распознанный текст файла с билетом (жд/авиа/"
    "автобусным/на мероприятие, посадочным талоном и т.п.). В одном файле "
    "билетов бывает несколько: посадочные на каждый рейс, маршрутная "
    "квитанция с пересадками или «туда и обратно», несколько поездок "
    "подряд. Извлеки структурированные данные и ответь ТОЛЬКО одним "
    "JSON-объектом (без markdown-ограждений и пояснений):\n"
    '{"is_ticket": "true, если это билет(ы), посадочный талон или ваучер '
    'на конкретные поездки или событие (заказанный трансфер — тоже поездка); '
    'false, если это афиша, программа, расписание или анонс с несколькими '
    'событиями либо вообще не билет", '
    '"title": "короткое (до 60 символов) общее название для заметки, '
    "например 'Билет Москва — Тула, 15.08' или 'Перелёт Москва — Сочи — "
    "Москва, 10–17.08'\", "
    '"tickets": [...]}\n'
    "В tickets — отдельный элемент на КАЖДЫЙ рейс, поездку или событие, в "
    "порядке времени: перелёт с пересадкой — два элемента, «туда и "
    "обратно» с пересадками — четыре. Не объединяй несколько рейсов в один "
    "элемент. В ваучере на трансфер элементы — сами поездки на машине; "
    "рейс, с которого встречают или на который везут, отдельным элементом "
    "не делай. Поля элемента:\n"
    '{"ticket_type": "train|flight|bus|event|other", '
    '"datetime_start": "дата или дата и время начала/отправления в формате '
    "ISO 8601 БЕЗ смещения — местное время места отправления, ровно как "
    'напечатано на билете; null если не удалось определить", '
    '"datetime_end": "то же самое для окончания/прибытия (местное время '
    'места прибытия), null если не применимо или неизвестно", '
    '"timezone_from": "часовой пояс места отправления в формате IANA, '
    "например 'Europe/Warsaw' или 'Asia/Tbilisi'; null если город "
    'неизвестен", '
    '"timezone_to": "часовой пояс места прибытия в том же формате, null '
    'если не применимо или неизвестно", '
    '"location_from": "место отправления или название места проведения, '
    'null если не применимо", '
    '"location_to": "место назначения, null если не применимо (билеты на '
    'мероприятие обычно без этого поля)", '
    '"seat": "место/вагон/посадочная группа текстом, null если не '
    'указано", '
    '"flight_number": "номер рейса как на билете, например \'W6 1234\' или '
    '\'LO 123\' — только для авиабилетов, иначе null", '
    '"airport_from": "трёхбуквенный код IATA аэропорта отправления — '
    'только для авиабилетов, иначе null", '
    '"airport_to": "код IATA аэропорта прибытия — только для авиабилетов, '
    'иначе null", '
    '"title": "короткое (до 60 символов) название именно этого рейса или '
    "поездки, например 'Москва — Тула, 15.08'\"}\n"
    "Если что-то не удаётся определить — используй null, не выдумывай "
    "значения. Год, если он на билете не напечатан (на посадочных талонах "
    "пишут просто «08DEC»), выбирай так, чтобы дата была ближайшей к "
    "сегодняшней: сегодняшняя дата стоит в первой строке текста."
)


# Картинки классифицирует vision.py бесплатно — первой строкой того же
# OCR-ответа. У PDF такого шага не было вовсе: текстовый слой уходил в
# заметку документом, и билет в PDF (реальный случай 16.11: два жд-билета
# из Telegram) не получал ни карточки, ни напоминания о поездке. Для PDF
# классификация — отдельный короткий вызов по уже извлечённому тексту.
_CLASSIFY_PROMPT = (
    "Тебе дан текст, извлечённый из PDF-документа. Это билет — на поезд, "
    "самолёт, автобус, мероприятие, посадочный талон, электронный билет с "
    "конкретной датой поездки или события? Счёт, страховка, договор, "
    "бронирование отеля, письмо, статья — НЕ билет. Ответь одним словом: "
    "да или нет."
)
_CLASSIFY_MAX_CHARS = 3000
_YES_RE = re.compile(r"^\W*(да|yes)\b", re.IGNORECASE)


async def looks_like_ticket(transcript: str) -> bool:
    """Классификация текста PDF: билет ли это. Пустой/крошечный текст —
    нет без вызова модели."""
    text = (transcript or "").strip()
    if len(text) < 40:
        return False
    client = get_llm_client()
    response = await client.chat(
        [
            Message(role="system", content=_CLASSIFY_PROMPT),
            Message(role="user", content=text[:_CLASSIFY_MAX_CHARS]),
        ],
        [],
    )
    return bool(_YES_RE.match((response.message.content or "").strip()))


# Файлы, чей разбор билета ещё не закончен. Пока файл здесь, заметку с ним
# не разбирает автотеггер (autotag.enqueue_for_upload): она вот-вот станет
# билетом.
_extracting: set[uuid.UUID] = set()


def enqueue_ticket_extraction(upload_id: uuid.UUID) -> None:
    # Итог в Telegram скажет этот воркер, а не тот, что передал файл сюда.
    telegram_followup.hold_for_ticket(upload_id)
    _extracting.add(upload_id)
    _queue.put_nowait(upload_id)


def is_extracting(upload_id: uuid.UUID) -> bool:
    return upload_id in _extracting


def _upload_path(upload_id: uuid.UUID) -> Path:
    return Path(get_settings().upload_dir) / str(upload_id)


def is_pdf(filename: str | None, content_type: str | None) -> bool:
    return (content_type or "") == "application/pdf" or (filename or "").lower().endswith(".pdf")


def _document_card_pattern(upload_id: uuid.UUID) -> re.Pattern[str]:
    """Карточка PDF в заметке (pdf_processing.serialize_document_attachment)
    — тот же тег и тот же способ найти его по data-url, что у
    pdf_processing._replace_document_card. Дублируется здесь, а не
    импортируется: pdf_processing зовёт tickets, обратный импорт дал бы цикл."""
    url = f"/api/uploads/{upload_id}"
    return re.compile(rf'<div data-doc-attachment[^>]*data-url="{re.escape(url)}"[^>]*></div>')


def _decode_codes(upload_id: uuid.UUID, *, pdf: bool = False) -> list[str]:
    """QR/штрихкоды с исходного файла, по порядку страниц. У PDF каждая
    страница отрисовывается в картинку: посадочные на несколько рейсов
    лежат по одному на страницу, и у каждого свой код.

    zxing-cpp, не pyzbar/zbar: авиабилеты (IATA BCBP) почти всегда кодируют
    посадочный талон в Aztec, не QR — реальный случай поймал на живом
    посадочном Lufthansa, zbar вернул пустой результат на чёткой, хорошо
    читаемой картинке. zxing-cpp декодирует Aztec корректно (и QR тоже,
    без регресса) — подтверждено на обоих форматах."""
    path = _upload_path(upload_id)
    if not path.is_file():
        return []
    codes: list[str] = []
    try:
        if pdf:
            sources: list[Path | io.BytesIO] = []
            with pymupdf.open(path) as doc:
                for i, page in enumerate(doc):
                    if i >= _MAX_CODE_PAGES:
                        break
                    sources.append(io.BytesIO(page.get_pixmap(dpi=200).tobytes("png")))
        else:
            sources = [path]
        for source in sources:
            with Image.open(source) as img:
                for text in _read_codes(img):
                    if text not in codes:
                        codes.append(text)
    except Exception:
        logger.exception("Ошибка декодирования QR/штрихкода для %s", upload_id)
    return codes


# Больше этого увеличенный снимок в память не берём: на сервере 4 ГБ.
_MAX_UPSCALED_PIXELS = 16_000_000


def _read_codes(img: Image.Image) -> list[str]:
    """Коды с одной картинки. Не нашлось — ещё попытки на увеличенном
    снимке: фотография бумажного посадочного из мессенджера сжата до
    1280 точек по длинной стороне, и полоска PDF417 на ней слишком мелкая
    — как есть не читается, увеличенная вдвое читается (замер на живом
    снимке: другие приёмы — контраст, резкость — не помогли)."""
    found = [r.text for r in zxingcpp.read_barcodes(img) if r.text]
    if found:
        return found
    gray = img.convert("L")
    for factor in (2, 3):
        if gray.width * gray.height * factor * factor > _MAX_UPSCALED_PIXELS:
            break
        bigger = gray.resize((gray.width * factor, gray.height * factor), Image.LANCZOS)
        for binarizer in (zxingcpp.Binarizer.LocalAverage, zxingcpp.Binarizer.GlobalHistogram):
            found = [r.text for r in zxingcpp.read_barcodes(bigger, binarizer=binarizer) if r.text]
            if found:
                return found
    return []


def _assign_codes(tickets: list[dict], codes: list[str]) -> list[str | None]:
    """Какой код какому билету. Посадочный (BCBP) несёт номер рейса внутри
    кода — по нему и сопоставляем; иначе по порядку, если кодов столько
    же, сколько билетов. Один код на весь файл (общий билет на несколько
    поездок) достаётся каждому билету."""
    if not codes:
        return [None] * len(tickets)
    if len(codes) == 1:
        return [codes[0]] * len(tickets)
    assigned: list[str | None] = [None] * len(tickets)
    free = list(codes)
    for i, ticket in enumerate(tickets):
        flight = extract_flight_number(str(ticket.get("flight_number") or ""))
        if not flight:
            continue
        for code in free:
            if _plain_flight(flight) in _boarding_legs([code]):
                assigned[i] = code
                free.remove(code)
                break
    if len(codes) == len(tickets):
        for i in range(len(tickets)):
            if assigned[i] is None and codes[i] in free:
                assigned[i] = codes[i]
                free.remove(codes[i])
    elif len(tickets) == 1 and assigned[0] is None:
        assigned[0] = codes[0]
    return assigned


def _parse_json_response(raw: str) -> dict | None:
    raw = raw.strip()
    # Та же терпимость к ```json-ограждениям, что в autotag.py.
    if raw.startswith("```"):
        raw = raw.strip("`")
        if raw.startswith("json"):
            raw = raw[4:]
        raw = raw.strip()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        parsed = _concatenated_objects(raw)
    if isinstance(parsed, list):
        # Массив билетов без обёртки — тоже ответ, а не мусор.
        objects = [x for x in parsed if isinstance(x, dict)]
        if not objects:
            return None
        return objects[0] if len(objects) == 1 else {"tickets": objects}
    return parsed if isinstance(parsed, dict) else None


def _concatenated_objects(raw: str) -> list[dict]:
    """Несколько JSON-объектов подряд, по одному на билет. Случай 13.12:
    PDF с посадочными на два рейса — модель ответила двумя объектами друг
    за другом, разбор ждал один и отбросил ответ целиком: файл остался
    документом без карточки и без напоминаний."""
    decoder = json.JSONDecoder()
    found: list[dict] = []
    pos = 0
    while pos < len(raw):
        while pos < len(raw) and raw[pos] in " \t\r\n,":
            pos += 1
        if pos >= len(raw):
            break
        try:
            value, pos = decoder.raw_decode(raw, pos)
        except json.JSONDecodeError:
            return []
        if isinstance(value, dict):
            found.append(value)
    return found


# Посадочный талон в штрихкоде (IATA BCBP, обязательная часть): после
# имени и брони — откуда, куда, перевозчик, номер рейса.
_BCBP_RE = re.compile(r"^M\d.{20}.{8}([A-Z]{3})([A-Z]{3})([A-Z0-9]{2}[A-Z0-9 ])([0-9 ]{4})[A-Z0-9 ]\d{3}")


def _boarding_legs(codes: list[str]) -> dict[str, tuple[str, str]]:
    """Что записано в штрихкодах посадочных: рейс → (откуда, куда), коды
    аэропортов IATA."""
    legs: dict[str, tuple[str, str]] = {}
    for code in codes:
        m = _BCBP_RE.match(code.upper())
        if not m:
            continue
        number = m.group(4).strip().lstrip("0")
        if number:
            legs[f"{m.group(3).strip()}{number}"] = (m.group(1), m.group(2))
    return legs


def _fix_direction(ticket: dict, legs: dict[str, tuple[str, str]]) -> dict:
    """Разворачивает рейс, если текст и штрихкод расходятся в том, откуда
    и куда. Текстовый слой посадочного бывает перепутан: случай 13.12 —
    подписи FROM/TO стоят отдельно от значений, аэропорты в тексте шли в
    обратном порядке, и модель честно развернула оба рейса, а время вылета
    второго отнесла к чужому часовому поясу. В коде маршрут записан
    однозначно. Время не трогаем: отправление и прибытие в тексте
    подписаны, перепутаны только места — и пояса вместе с ними."""
    flight = extract_flight_number(str(ticket.get("flight_number") or ""))
    leg = legs.get(_plain_flight(flight)) if flight else None
    if leg is None:
        return ticket
    airports = tuple(str(ticket.get(k) or "").strip().upper() for k in ("airport_from", "airport_to"))
    if airports != (leg[1], leg[0]):
        return ticket
    fixed = dict(ticket)
    for a, b in (("location_from", "location_to"), ("timezone_from", "timezone_to"), ("airport_from", "airport_to")):
        fixed[a], fixed[b] = ticket.get(b), ticket.get(a)
    # Название модель составила по перевёрнутому маршруту — соберём своё
    # (_route_title).
    fixed["title"] = None
    fixed["direction_fixed"] = True
    return fixed


def _route_title(ticket: dict) -> str | None:
    """Название билета из его же полей — когда названию модели верить
    нельзя или его нет."""
    route = " — ".join(str(p) for p in (ticket.get("location_from"), ticket.get("location_to")) if p)
    raw = ticket.get("datetime_start")
    try:
        day = datetime.fromisoformat(str(raw).strip()).strftime("%d.%m") if raw else ""
    except ValueError:
        day = ""
    return ", ".join(p for p in (route, day) if p)[:60] or None


def _plain_flight(flight: str) -> str:
    """«LO0079» и «LO79» — один рейс: в посадочном номер дополнен нулями."""
    return flight[:2] + flight[2:].lstrip("0")


def _pdf_text_layer(upload_id: uuid.UUID) -> str:
    """Текстовый слой PDF как есть — второй источник для разбора билета,
    см. _best_reading."""
    from app import pdf_processing  # отложенный импорт: pdf_processing → vision ← tickets

    path = _upload_path(upload_id)
    if not path.is_file():
        return ""
    try:
        text = pdf_processing.extract_text(path.read_bytes())
    except Exception:
        logger.exception("Не удалось прочитать текстовый слой PDF %s", upload_id)
        return ""
    return "" if pdf_processing.looks_like_broken_encoding(text) else text


def _complete(ticket: dict) -> bool:
    """Билет, по которому можно и напомнить, и понять, куда ехать."""
    if not ticket.get("datetime_start"):
        return False
    if ticket.get("ticket_type") == "event":
        return True
    return bool(ticket.get("location_from") and ticket.get("location_to"))


async def _best_reading(texts: list[str], codes: list[str]) -> tuple[dict | None, list[dict], bool]:
    """Разбирает билет по каждому из текстов файла и берёт разбор, где
    полных билетов больше; при равенстве — первый. Возвращает ответ
    модели, билеты и «модель сказала, что это не билет».

    У PDF текстов два: transcript (переформатирован для чтения,
    pdf_processing.reflow_document_text) и текстовый слой как есть. ЗАМЕР
    13.12 на трёх живых файлах, по 3–5 прогонов: из маршрутной квитанции
    на четыре рейса при переформатировании выпал рейс целиком, а время
    его вылета приклеилось к чужому городу — по transcript выходило два
    «рейса» вместо четырёх, по слою все четыре; ваучер на трансфер,
    наоборот, по слою разбирался верно в 2 прогонах из 5 (подписи в нём
    оторваны от значений), по transcript — во всех. Оба текста в одном
    запросе не помогли: модель читала только первый."""
    readings: list[tuple[dict | None, list[dict], bool]] = []
    answers = await asyncio.gather(*(_extract(text) for text in texts), return_exceptions=True)
    for text, answer in zip(texts, answers):
        if isinstance(answer, BaseException):
            logger.error("Ошибка извлечения данных билета", exc_info=answer)
            continue
        declined = _not_a_ticket(answer)
        readings.append((answer, [] if declined else _tickets_of(answer, codes, text), declined))
    if not readings:
        return None, [], False
    best = max(readings, key=lambda r: sum(_complete(t) for t in r[1]))
    if not best[1]:
        best = next((r for r in readings if r[1]), best)
    return best[0], best[1], not best[1] and any(r[2] for r in readings)


async def _extract(text: str) -> dict | None:
    client = get_llm_client()
    response = await client.chat(
        [
            Message(role="system", content=_PROMPT),
            Message(role="user", content=f"Сегодня: {_now().date().isoformat()}\n\n{text[:_MAX_TEXT_CHARS]}"),
        ],
        [],
    )
    return _parse_json_response(response.message.content)


def _not_a_ticket(data: dict | None) -> bool:
    """Второе мнение о том, билет ли это. Первое даёт классификация
    (vision.py по картинке, looks_like_ticket по тексту PDF), и она
    ошибается на всём, что на билет похоже: афиша с программой на месяц
    становилась «билетом» на первую дату из неё, остальные даты терялись.
    Отказ здесь оставляет файл обычным вложением с текстом — и события из
    него находит автотеггер, все, а не одно. Поля нет или оно не разобрано
    — верим классификации: старое поведение."""
    if not data:
        return False

    def said_no(flag: object) -> bool:
        if isinstance(flag, str):
            return flag.strip().lower() in ("false", "нет", "no")
        return flag is False

    if said_no(data.get("is_ticket")):
        return True
    elements = data.get("tickets")
    if isinstance(elements, list) and elements and "is_ticket" not in data:
        return all(isinstance(t, dict) and said_no(t.get("is_ticket")) for t in elements)
    return False


_TICKET_FIELDS = ("datetime_start", "datetime_end", "location_from", "location_to", "seat", "flight_number", "title")


_ISO_YEAR_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(.*)$", re.DOTALL)
_FAR_FROM_TODAY = timedelta(days=366)


_MONTH_STEMS = (
    "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec"
    "|sty|lut|kwi|maj|cze|lip|sie|wrz|pa[zź]|lis|gru"
    "|янв|фев|мар|апр|ма[йя]|июн|июл|авг|сен|окт|ноя|дек"
)


def _year_printed(year: int, text: str) -> bool:
    """Есть ли год в тексте билета: четырьмя цифрами или двумя в конце
    даты («08.12.26», «08DEC26», «8 Dec '26»). Месяц словом — только из
    списка: иначе годом становится номер выхода («16:35 GATE 23»)."""
    short = f"{year % 100:02d}"
    numeric = rf"\d{{1,2}}[./-]\d{{1,2}}[./-]{short}(?![\d:])"
    worded = rf"(?<![\d:])\d{{1,2}}\s?(?:{_MONTH_STEMS})[a-zа-яё]*\.?,?\s?'?{short}(?![\d:])"
    return bool(
        re.search(rf"(?<!\d){year}(?!\d)", text)
        or re.search(numeric, text)
        or re.search(worded, text, re.IGNORECASE)
    )


def _settle_year(ticket: dict, text: str | None) -> dict:
    """Год, которого на билете нет. На посадочном печатают «08DEC», и год
    модель берёт из головы: сегодняшний талон становился билетом
    трёхлетней давности — без напоминания и с чужой датой на карточке.
    Подсказка в запросе это лечит, но ответ модели — не гарантия: если год
    в тексте не напечатан, а дата вышла дальше года от сегодня, берём
    ближайшую к сегодня такую дату. Напечатанный год и дату в пределах
    года не трогаем — билет на следующее лето остаётся на следующее лето."""
    m = _ISO_YEAR_RE.match(str(ticket.get("datetime_start") or "").strip())
    if not m or not text:
        return ticket
    today = _now().date()
    year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))

    def on(y: int):
        try:
            return today.replace(year=y, month=month, day=day)
        except ValueError:
            return None

    stated = on(year)
    if stated is None or abs(stated - today) <= _FAR_FROM_TODAY or _year_printed(year, text):
        return ticket
    nearby = [d for d in (on(today.year + shift) for shift in (-1, 0, 1)) if d]
    if not nearby:
        return ticket
    shift = min(nearby, key=lambda d: abs(d - today)).year - year
    fixed = dict(ticket)
    for key in ("datetime_start", "datetime_end"):
        part = _ISO_YEAR_RE.match(str(ticket.get(key) or "").strip())
        if part:
            fixed[key] = f"{int(part.group(1)) + shift:04d}-{part.group(2)}-{part.group(3)}{part.group(4)}"
    # В названии модель могла написать тот же выдуманный год.
    if str(year) in str(fixed.get("title") or ""):
        fixed["title"] = None
    return fixed


def _tickets_of(data: dict | None, codes: list[str] | None = None, text: str | None = None) -> list[dict]:
    """Билеты из ответа модели: список tickets или, по-старому, один
    объект с полями билета. Пустые элементы отбрасываются. codes —
    штрихкоды файла: по ним выправляется направление рейса. text — то,
    что читала модель: по нему проверяется год (_settle_year)."""
    if not data:
        return []
    legs = _boarding_legs(codes or [])
    raw = data.get("tickets")
    elements = [t for t in raw if isinstance(t, dict)] if isinstance(raw, list) else [data]
    found = [t for t in elements if any(t.get(k) for k in _TICKET_FIELDS)]
    if len(found) > 1:
        # Среди нескольких билетов элемент без времени отправления — не
        # билет, а обрывок: упомянутый для справки рейс, строка итога.
        found = [t for t in found if t.get("datetime_start")]
    result = []
    for ticket in _fill_zones([_fix_direction(_settle_year(t, text), legs) for t in found[:_MAX_TICKETS]]):
        ticket = _with_local_times(ticket)
        if not str(ticket.get("title") or "").strip():
            ticket["title"] = _route_title(ticket)
        result.append(ticket)
    return result


def _fill_zones(tickets: list[dict]) -> list[dict]:
    """Дописывает пояс, который модель пропустила, если он однозначен:
    то же место названо с поясом в соседнем билете файла, а у поездки не
    самолётом — пояс другого её конца. Случай 13.12: в ваучере на две
    поездки по одному городу пояс стоял у одной, вторая без него ушла бы
    в пояс владельца — на несколько часов мимо. Рейсу чужой конец не подходит:
    он как раз и пересекает пояса."""
    known: dict[str, str] = {}
    for ticket in tickets:
        for place_key, zone_key in (("location_from", "timezone_from"), ("location_to", "timezone_to")):
            place, zone = str(ticket.get(place_key) or "").strip().lower(), ticket.get(zone_key)
            if place and zone:
                known.setdefault(place, zone)
    result = []
    for ticket in tickets:
        ticket = dict(ticket)
        for place_key, zone_key in (("location_from", "timezone_from"), ("location_to", "timezone_to")):
            if not ticket.get(zone_key):
                ticket[zone_key] = known.get(str(ticket.get(place_key) or "").strip().lower())
        if ticket.get("ticket_type") != "flight":
            zone = ticket.get("timezone_from") or ticket.get("timezone_to")
            ticket["timezone_from"] = ticket.get("timezone_from") or zone
            ticket["timezone_to"] = ticket.get("timezone_to") or zone
        result.append(ticket)
    return result


def _is_date_only(raw: object) -> bool:
    text = str(raw).strip()
    return "T" not in text and " " not in text


def _with_local_times(ticket: dict) -> dict:
    """Время на билете — местное для места отправления и прибытия, и для
    обратного рейса из другой страны это не пояс владельца. Случай 13.12:
    обратный вылет из другого часового пояса — без пояса напоминание
    пришло бы на несколько часов позже нужного. Модель называет пояс
    города (IANA), смещение на нужную дату считаем сами: так летнее время
    не зависит от её арифметики. Показания часов — всегда те, что на
    билете; пояс только уточняет, какой это момент."""
    result = dict(ticket)
    for key, zone_key in (("datetime_start", "timezone_from"), ("datetime_end", "timezone_to")):
        raw, zone_name = result.get(key), result.get(zone_key)
        if not raw or not zone_name or _is_date_only(raw):
            continue
        try:
            zone = ZoneInfo(str(zone_name).strip())
            wall = datetime.fromisoformat(str(raw).strip())
        except Exception:
            continue
        result[key] = wall.replace(tzinfo=zone).isoformat()
    return result


def _instant(raw: object, tz_name: str | None) -> datetime | None:
    """Момент времени из поля билета. Без пояса — домашний пояс автора
    (см. _add_event_notifications)."""
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(str(raw).strip())
    except ValueError:
        return None
    return assume_default_timezone(parsed, tz_name).astimezone(timezone.utc)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _build_properties(upload_id: uuid.UUID, data: dict, code: str | None) -> dict:
    ticket_type = data.get("ticket_type")
    if ticket_type not in _TICKET_TYPES:
        ticket_type = "other"
    return {
        "ticket_type": ticket_type,
        "datetime_start": data.get("datetime_start") or None,
        "datetime_end": data.get("datetime_end") or None,
        "location_from": data.get("location_from") or None,
        "location_to": data.get("location_to") or None,
        "seat": data.get("seat") or None,
        "flight_number": data.get("flight_number") or None,
        "title": str(data.get("title") or "").strip()[:60] or None,
        "code": code,
        "upload_id": str(upload_id),
        # Обиходные слова для поиска («авиабилет», «жд билет») — см.
        # _SEARCH_SYNONYMS. Раньше их приклеивали перед OCR-текстом в
        # data-text карточки; теперь — отдельное поле, его индексирует
        # routers/search.py::_document.
        "search_keywords": _SEARCH_SYNONYMS.get(ticket_type, ""),
    }


def _esc(s: str) -> str:
    # Тот же порядок экранирования, что serialize_document_attachment в
    # pdf_processing.py — весь тег должен остаться на одной строке
    # (markdown-it иначе оборвал бы html_block на первой пустой строке).
    return s.replace("&", "&amp;").replace("\n", "&#10;").replace('"', "&quot;")


# search_base — буквальный полнотекстовый поиск без понимания синонимов
# (см. промпт: "'купить'/'покупка'/'закупка' — разные слова"). OCR-описание
# билета говорит "посадочный талон"/"билет на автобус" и т.п., а реальный
# пользователь чаще спрашивает обиходным словом — "авиабилет", "жд билет" —
# которое буквально нигде в распознанном тексте не встречается. Реальный
# случай: "какие у меня авиабилеты" не нашёл НИ ОДНОГО реального билета
# (оба были в базе), модель полезла в теги вместо list_all_items и
# нафантазировала билеты из совершенно посторонних заметок. Тот же
# приём, что transliterate.py для транслитерации — закрываем словарный
# разрыв детерминированно на стороне данных, а не понадеявшись на то, что
# модель сама пойдёт по запасному пути.
_SEARCH_SYNONYMS: dict[str, str] = {
    "flight": "авиабилет самолёт рейс перелёт",
    "train": "жд билет поезд ЖД",
    "bus": "автобусный билет автобус",
    "event": "билет на мероприятие",
}

# Те же подписи, что TICKET_LABELS в TicketAttachmentCard.tsx (кнопка
# "Напомнить") — автоматическое уведомление ниже должно звучать так же,
# как уже сделанное вручную.
# За сколько до начала напоминать. Живой случай 15.09.2026: напоминание
# об авиарейсе пришло РОВНО в момент вылета — когда человек уже сидел в
# самолёте. Ноль опережения бессмыслен для всего, куда надо приехать
# заранее.
#
# Самолёт — три часа: регистрация, досмотр, дорога в аэропорт. Поезд и
# автобус — час: вокзал ближе и без досмотра. Мероприятие — два часа:
# собраться и доехать. «Другое» — час, как самое частое.
_LEAD_TIME: dict[str, timedelta] = {
    "flight": timedelta(hours=3),
    "train": timedelta(hours=1),
    "bus": timedelta(hours=1),
    "event": timedelta(hours=2),
    "other": timedelta(hours=1),
}

_FLIGHT_NUMBER_RE = re.compile(r"\b([A-Z][A-Z0-9]|[0-9][A-Z])\s?(\d{1,4})\b")


def extract_flight_number(*sources: str | None) -> str | None:
    """Номер рейса — из поля распознавания или, для старых билетов, из
    заголовка («Рейс W6 1234 Познань — Рим»). IATA-код авиакомпании —
    две буквы/цифры, дальше 1–4 цифры."""
    for src in sources:
        if not src:
            continue
        cleaned = src.strip().upper()
        found = _FLIGHT_NUMBER_RE.search(cleaned)
        if found:
            return f"{found.group(1)}{found.group(2)}"
    return None


def flight_tracking_url(flight_number: str) -> str:
    """Где смотреть статус рейса — задержан, отменён, с какого гейта.

    Flightradar24 понимает код рейса в адресе напрямую и показывает и
    сегодняшний вылет, и историю задержек этого рейса. Запрос владельца:
    если рейс отменяется, узнать об этом хочется из того же уведомления,
    а не искать сайт.
    """
    return f"https://www.flightradar24.com/data/flights/{flight_number.lower()}"


_TICKET_LABELS: dict[str, str] = {
    "train": "ЖД-билет",
    "flight": "Авиабилет",
    "bus": "Автобусный билет",
    "event": "Билет на мероприятие",
    "other": "Билет",
}


def _serialize_ticket_card(url: str, filename: str, data: dict, code: str | None) -> str:
    parts = [f'data-url="{_esc(url)}"']
    if filename:
        parts.append(f'data-filename="{_esc(filename)}"')
    ticket_type = data.get("ticket_type") or "other"
    if ticket_type not in _TICKET_TYPES:
        ticket_type = "other"
    parts.append(f'data-ticket-type="{_esc(ticket_type)}"')
    for key, attr in (
        ("datetime_start", "data-datetime-start"),
        ("datetime_end", "data-datetime-end"),
        ("location_from", "data-location-from"),
        ("location_to", "data-location-to"),
        ("seat", "data-seat"),
        ("title", "data-title"),
    ):
        value = data.get(key)
        if value:
            parts.append(f'{attr}="{_esc(str(value))}"')
    if code:
        parts.append(f'data-code="{_esc(code)}"')
    # Распознанного текста в теге нет — он в uploads.transcript, и поиск
    # находит билет через него (routers/search.py). Синонимы типа билета —
    # в properties.search_keywords (_build_properties).
    return f"<div data-ticket-attachment {' '.join(parts)}></div>"


_REPLACE_RETRY_ATTEMPTS = 5
_REPLACE_RETRY_DELAY_SECONDS = 2.0


# Два билета считаются одной поездкой, если отправление совпадает с этой
# точностью: посадочный и маршрутная квитанция на один рейс лежат в одной
# заметке разными файлами, и напоминание на рейс нужно одно.
_SAME_EVENT = timedelta(minutes=5)


def _lead_text(lead: timedelta) -> str:
    minutes = max(int(lead.total_seconds() // 60), 0)
    hours, rest = divmod(minutes, 60)
    if hours and rest:
        return f"{hours} ч {rest} мин"
    return f"{hours} ч" if hours else f"{rest} мин"


async def _already_reminded(
    db: AsyncSession, item: Item, upload_id: str | None, event_at: datetime, lead: timedelta, label: str
) -> bool:
    """Есть ли уже напоминание об этой поездке. Повторное распознавание
    («Распознать снова») не должно давать второе; не должен и тот же файл,
    пересланный дважды: загрузки в спейсе не дублируются, и обе заметки
    ссылаются на один файл. Не должна и та же поездка из другого файла в
    другой заметке: квитанцию присылают при покупке, посадочный — перед
    вылетом. Отправиться дважды в одну минуту нельзя, так что на вид
    билета (label — начало заголовка напоминания) и минуту хватит одного
    напоминания у человека. У напоминаний, созданных до 13.12, времени
    события в payload нет — оно восстанавливается из времени срабатывания
    (тогда опережение всегда было полным)."""
    rows = (
        await db.execute(
            select(Notification).where(
                Notification.type == "ticket_event",
                Notification.user_id == item.author_id,
                Notification.trigger_at >= event_at - lead - _SAME_EVENT,
                Notification.trigger_at <= event_at + _SAME_EVENT,
            )
        )
    ).scalars().all()
    for row in rows:
        payload = row.payload or {}
        known = _instant(payload.get("event_at"), "UTC") if payload.get("event_at") else None
        other_at = known or row.trigger_at + lead
        if abs(other_at - event_at) > _SAME_EVENT:
            continue
        if payload.get("item_id") == str(item.id) or row.title.startswith(f"{label}:"):
            return True
        if not upload_id:
            continue
        if payload.get("upload_id") == upload_id:
            return True
        if payload.get("upload_id") is None and payload.get("item_id"):
            try:
                other = await db.get(Item, uuid.UUID(str(payload["item_id"])))
            except ValueError:
                other = None
            if other is not None and upload_id in (other.content or ""):
                return True
    return False


async def _add_event_notifications(
    db: AsyncSession, item: Item, tickets: list[dict], note_title: str | None, *, timeline: list[dict] | None = None
) -> None:
    """Реальная жалоба: билет с датой сегодня/завтра распознавался и лежал
    в заметке, но пользователь узнавал о нём, только если сам догадывался
    зайти и посмотреть — колокольчик молчал, пока кто-то вручную не нажмёт
    "Напомнить" на карточке. Сразу при распознавании ставим уведомление
    заранее до начала (datetime_start) — тем же путём, что и ручная кнопка
    (тот же Notification, тот же дальнейший dispatcher/Telegram/push), без
    отдельного "утреннего" сигнала (осознанно, по решению пользователя).

    На каждый билет файла — своё напоминание. Случай 13.12: маршрутная
    квитанция на четыре рейса была одним «билетом» с началом в день вылета
    и концом в день возвращения — об обратном рейсе не напомнил бы никто.

    timeline — все билеты заметки (из всех файлов): по ним видно пересадку."""
    author = await db.get(User, item.author_id)
    tz_name = author.timezone if author else None
    # Пересадку ищем только после перелёта: в воздухе телефон молчит. У
    # наземной поездки «конец» ненадёжен — у трансфера до аэропорта модель
    # ставит туда время самого вылета, и напоминание о рейсе уехало бы на
    # минуту вылета.
    flights = [t for t in (timeline or tickets) if t.get("ticket_type") == "flight"]
    arrivals = [a for a in (_instant(t.get("datetime_end"), tz_name) for t in flights) if a]
    for properties in tickets:
        raw_start = properties.get("datetime_start")
        # Реальный найденный баг: наивное время билета (без пояса)
        # трактовалось как UTC — время события в Польше летом (CEST, UTC+2)
        # на экране сдвигалось на 2 часа вперёд. Наивное время — это
        # ДОМАШНИЙ пояс автора заметки (билет описывает факт о конкретном
        # рейсе/мероприятии, не зависящий от того, где автор сейчас
        # физически находится), не UTC (app/user_timezone.py). Пояс места
        # отправления, если модель его назвала, уже стоит в самом значении
        # (_with_local_times).
        event_at = _instant(raw_start, tz_name)
        if event_at is None:
            continue
        # Событие уже началось или прошло (билет загрузили задним числом,
        # для архива) — напоминать не о чем. Без этой проверки напоминание
        # создавалось сразу просроченным и каждое утро приходило в сводке
        # как «висит, не закрыто», пока его не закроют руками. Дата без
        # времени — событие на весь день: считается прошедшим с концом
        # этого дня.
        if event_at + (timedelta(days=1) if _is_date_only(raw_start) else timedelta(0)) <= _now():
            continue
        ticket_type = properties.get("ticket_type") or "other"
        # Напоминание — ЗАРАНЕЕ, не в момент начала. Если билет распознан
        # уже после этого момента (загрузили посадочный в аэропорту), шлём
        # сразу: trigger_at в прошлом диспетчер отправляет немедленно.
        full_lead = _LEAD_TIME.get(ticket_type, _LEAD_TIME["other"])
        trigger_at = event_at - full_lead
        # Пересадка короче опережения: «через 3 ч вылет» посреди
        # предыдущего рейса бессмысленно — напоминаем по прилёте.
        landed = [a for a in arrivals if trigger_at < a < event_at]
        if landed:
            trigger_at = max(landed)
        upload_id = properties.get("upload_id")
        label = _TICKET_LABELS.get(ticket_type, _TICKET_LABELS["other"])
        if await _already_reminded(db, item, upload_id, event_at, full_lead, label):
            continue

        title = properties.get("title") or note_title
        location_from = properties.get("location_from") or ""
        location_to = properties.get("location_to") or ""
        body = f"{location_from}{' → ' if location_from and location_to else ''}{location_to}"
        ahead = f"Через {_lead_text(event_at - trigger_at)}"
        if landed and not _is_date_only(raw_start):
            # Часы — как на билете: по месту отправления.
            wall = datetime.fromisoformat(str(raw_start).strip()).strftime("%H:%M")
            ahead = f"Пересадка: отправление в {wall}, {ahead[0].lower()}{ahead[1:]}"
        body = f"{body}\n{ahead}" if body else ahead
        if ticket_type == "flight":
            flight = extract_flight_number(properties.get("flight_number"), title, item.title)
            if flight:
                # Ссылка — в тексте уведомления: Telegram и push покажут её
                # кликабельной, и статус рейса в одном касании от напоминания.
                body = f"{body}\nСтатус рейса: {flight_tracking_url(flight)}"

        payload = {
            "item_id": str(item.id),
            "space_id": str(item.space_id),
            "material_type": "ticket",
            "event_at": event_at.isoformat(),
        }
        if upload_id:
            payload["upload_id"] = str(upload_id)
        db.add(
            Notification(
                user_id=item.author_id,
                type="ticket_event",
                title=f"{label}: {title or item.title or label}",
                body=body,
                payload=payload,
                trigger_at=trigger_at,
            )
        )
        # Следующий билет того же прохода должен увидеть только что
        # добавленное: посадочный и квитанция на один рейс в одном ответе.
        await db.flush()


async def _add_event_notification(db: AsyncSession, item: Item, properties: dict, title: str | None) -> None:
    await _add_event_notifications(db, item, [properties], title)


# Поля билета, которые лежат в properties заметки на верхнем уровне: по
# ним билет показывают чат ассистента, поиск и досылка в Telegram. Когда
# билетов в заметке несколько, наверху — самый ранний, все — в tickets.
_TOP_LEVEL_KEYS = (
    "ticket_type", "datetime_start", "datetime_end", "location_from", "location_to",
    "seat", "flight_number", "code", "upload_id",
)


def note_tickets(properties: dict | None) -> list[dict]:
    """Все билеты заметки. У заметок, распознанных до 13.12, списка нет —
    там один билет, и он лежит на верхнем уровне."""
    props = properties or {}
    listed = props.get("tickets")
    if isinstance(listed, list):
        return [t for t in listed if isinstance(t, dict)]
    if props.get("upload_id"):
        return [{k: props.get(k) for k in _TOP_LEVEL_KEYS}]
    return []


def _merge_properties(existing: dict | None, upload_id: uuid.UUID, tickets: list[dict], tz_name: str | None) -> dict:
    """properties заметки после распознавания файла: билеты других файлов
    остаются. Раньше поля последнего файла затирали предыдущий — заметка с
    двумя билетами помнила один."""
    existing = existing or {}
    kept = [t for t in note_tickets(existing) if t.get("upload_id") != str(upload_id)]
    far = datetime.max.replace(tzinfo=timezone.utc)
    everything = sorted(kept + tickets, key=lambda t: _instant(t.get("datetime_start"), tz_name) or far)
    first = everything[0]
    keywords: list[str] = []
    for t in everything:
        words = _SEARCH_SYNONYMS.get(t.get("ticket_type") or "", "")
        if words and words not in keywords:
            keywords.append(words)
    return {
        **existing,
        **{k: first.get(k) for k in _TOP_LEVEL_KEYS},
        "search_keywords": " ".join(keywords),
        "tickets": [{k: v for k, v in t.items() if k != "search_keywords"} for t in everything],
    }


def _swap_cards(content: str, upload_id: uuid.UUID, cards: list[str]) -> tuple[str, int]:
    """Ставит карточки билетов на место того, чем файл представлен в
    заметке сейчас: плейсхолдера картинки, карточки PDF-документа или
    прежних карточек билета этого же файла (повторное распознавание).
    Новые карточки встают на место первого найденного, остальные
    убираются. Возвращает текст и число найденных мест."""
    spans: list[tuple[int, int]] = []
    placeholder = image_placeholder_text(upload_id)
    pos = content.find(placeholder)
    while pos != -1:
        spans.append((pos, pos + len(placeholder)))
        pos = content.find(placeholder, pos + len(placeholder))
    spans += [m.span() for m in _document_card_pattern(upload_id).finditer(content)]
    spans += [
        (a.start, a.end)
        for a in find_attachments(content)
        if a.kind == "data-ticket-attachment" and a.upload_id == upload_id
    ]
    if not spans:
        return content, 0
    spans.sort()
    first_start, first_end = spans[0]
    parts = [content[:first_start], "\n\n".join(cards)]
    pos = first_end
    for start, end in spans[1:]:
        if start < pos:
            continue
        # Вместе с пустыми строками перед убираемой карточкой — иначе на
        # её месте остаётся дыра из переводов строк.
        parts.append(content[pos:start].rstrip())
        pos = end
    parts.append(content[pos:])
    return "".join(parts), len(spans)


async def _finalize_ticket_item(
    upload_id: uuid.UUID,
    cards: list[str],
    tickets: list[dict],
    title: str | None,
    *,
    filename: str | None = None,
) -> None:
    # Как vision._replace_in_referencing_items (тот же retry — плейсхолдер
    # может ещё не долететь до сервера дебаунсом автосохранения), но
    # дополнительно проставляет material_type/properties на том же Item в
    # той же транзакции: реиспользовать generic-хелпер напрямую нельзя, у
    # него нет места передать эти поля, а отдельным запросом — гонка с
    # этим же commit.
    #
    # Что именно заменяется — см. _swap_cards: у PDF карточка файла уже
    # стоит в заметке в готовом виде, её и заменяем на карточки билетов.
    generic_titles = {"", "Фото", filename or ""}
    for attempt in range(_REPLACE_RETRY_ATTEMPTS):
        async with async_session() as db:
            result = await db.execute(select(Item).where(Item.content.like(f"%{upload_id}%")))
            items = result.scalars().all()
            touched_spaces = set()
            touched_item_ids = []
            for item in items:
                replaced, n = _swap_cards(item.content, upload_id, cards)
                if n:
                    author = await db.get(User, item.author_id)
                    item.content = replaced
                    item.material_type = "ticket"
                    item.properties = _merge_properties(
                        item.properties, upload_id, tickets, author.timezone if author else None
                    )
                    # Раньше title не трогали вовсе — заметка так и оставалась
                    # с родовым названием исходного фото ("Фото"), хотя LLM
                    # уже извлёк нормальное короткое название ("Билет
                    # Дубай — Джакарта, 14.04"). Реальный найденный эффект:
                    # ассистент не мог найти собственные билеты пользователя
                    # ни по названию, ни по полнотекстовому поиску — заголовок
                    # ничего не говорил о содержимом.
                    # У PDF заголовок — имя файла («ticket_ABC123.pdf»), он
                    # так же ничего не говорит, как «Фото».
                    if title and (item.title or "") in generic_titles:
                        item.title = title
                    await _add_event_notifications(
                        db, item, tickets, title, timeline=note_tickets(item.properties)
                    )
                    touched_spaces.add(item.space_id)
                    touched_item_ids.append(item.id)
            if touched_spaces:
                await db.commit()
                for space_id in touched_spaces:
                    await realtime.notify_space(space_id, "items")
                # Заметка могла быть открыта с живой коллаборацией — её
                # Y.Doc ничего не знает про эту прямую правку в БД, см.
                # collab.invalidate_room.
                for item_id in touched_item_ids:
                    await collab.invalidate_room(item_id)
                return
        if attempt < _REPLACE_RETRY_ATTEMPTS - 1:
            await asyncio.sleep(_REPLACE_RETRY_DELAY_SECONDS)


async def _fail_stuck_ticket(upload_id: uuid.UUID) -> None:
    # Тот же класс бага, что чинили в vision.py/transcription.py: билет
    # остаётся "processing" (см. vision.py._process) до тех пор, пока
    # ЭТА функция не проставит финальный статус — если она сама выходит
    # раньше срока, плейсхолдер "⏳ ...обрабатывается…" висит навсегда.
    async with async_session() as db:
        upload = await db.get(Upload, upload_id)
        if upload is not None:
            upload.transcription_status = "failed"
            await db.commit()
    await _replace_in_referencing_items(
        upload_id, image_placeholder_text(upload_id), "⚠️ Не удалось обработать билет."
    )


async def _process(upload_id: uuid.UUID) -> None:
    settings = get_settings()
    if not settings.llm_api_key:
        logger.error("LLM_API_KEY не задан — извлечение данных билета %s невозможно", upload_id)
        await _fail_stuck_ticket(upload_id)
        return

    async with async_session() as db:
        upload = await db.get(Upload, upload_id)
        if upload is None:
            return
        transcript = upload.transcript or ""
        filename = upload.filename
        content_type = upload.content_type
    pdf = is_pdf(filename, content_type)

    if not transcript.strip():
        logger.warning("Пустой transcript для билета %s — извлечение пропущено", upload_id)
        if not pdf:
            await _fail_stuck_ticket(upload_id)
        return

    all_codes = _decode_codes(upload_id, pdf=pdf)
    texts = [transcript]
    if pdf:
        layer = _pdf_text_layer(upload_id)
        if layer.strip() and layer.strip() != transcript.strip():
            texts.append(layer)
    data, found, declined = await _best_reading(texts, all_codes)
    if declined:
        logger.info("Файл %s принят за билет, но это не билет — остаётся обычным вложением", upload_id)
    if not found:
        data = None

    if pdf and not data:
        # PDF уже лежит в заметке готовым документом с текстом
        # (pdf_processing) — без структуры он таким и остаётся, статус
        # «done» не трогаем.
        if not declined:
            logger.warning("PDF %s похож на билет, но структуру извлечь не удалось — остаётся документом", upload_id)
        return

    async with async_session() as db:
        upload = await db.get(Upload, upload_id)
        if upload is not None:
            # Не билет — значит, обычная распознанная картинка: текст с неё
            # прочитан, и статус у неё такой же, как у любой другой.
            upload.transcription_status = "done" if data or declined else STATUS_EMPTY
            await db.commit()

    if not data:
        # Не удалось извлечь структуру — не оставляем заметку висеть на
        # плейсхолдере вечно: показываем как обычное распознанное
        # изображение, тем же путём, что vision.py для не-билетов.
        formatted = serialize_image_ocr_result(upload_id, content_type)
        await _replace_in_referencing_items(upload_id, image_placeholder_text(upload_id), formatted)
        return

    codes = _assign_codes(found, all_codes)
    url = f"/api/uploads/{upload_id}"
    cards = [_serialize_ticket_card(url, filename, t, code) for t, code in zip(found, codes)]
    tickets = [_build_properties(upload_id, t, code) for t, code in zip(found, codes)]
    # Общее название модель составила по тому же тексту, что и маршрут:
    # если хоть один рейс пришлось развернуть, ему тоже нельзя верить.
    reliable = not any(t.get("direction_fixed") for t in found)
    title = (str(data.get("title") or "").strip()[:60] if reliable else "") or tickets[0]["title"]
    await _finalize_ticket_item(upload_id, cards, tickets, title, filename=filename)


async def run_worker() -> None:
    while True:
        upload_id = await _queue.get()
        try:
            await _process(upload_id)
        except Exception:
            logger.exception("Необработанная ошибка при извлечении данных билета %s", upload_id)
            await recognition_done.finished(upload_id, from_tickets=True, crashed=True)
        else:
            await recognition_done.finished(upload_id, from_tickets=True)
        finally:
            _extracting.discard(upload_id)
            _queue.task_done()
