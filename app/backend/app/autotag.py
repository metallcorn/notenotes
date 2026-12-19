from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import datetime, timezone

from sqlalchemy import select

from app import realtime, telegram_followup
from app.core.config import get_settings
from app.db import async_session
from app.llm.base import Message
from app.llm.factory import get_llm_client
from app.models import Item, ItemTag, Tag, Upload, User
from app.user_timezone import assume_default_timezone, resolve_timezone
from app.attachment_text import readable_content, referenced_upload_ids

logger = logging.getLogger(__name__)

# Авто-теги через LLM (ТЗ §8.2, CLAUDE.md — "предлагают, а не молча
# перекладывают"): визуально помечаются на фронте (ItemTag.auto) и легко
# удаляются, но сама простановка происходит в фоне без блокирующего
# подтверждения — то же решение, что уже принято для видео/картинок,
# только тут результат не текст в заметке, а сама пометка тега.
#
# Один воркер — один запрос к LLM за раз, тот же принцип троттлинга, что у
# transcription.py/vision.py. Только для заметок (не списков — у списков
# нет UI для тегов, автоматически размечать то, что нельзя посмотреть и
# убрать, противоречило бы самому смыслу правила).
_queue: "asyncio.Queue[uuid.UUID]" = asyncio.Queue()

_MAX_SUGGESTIONS = 5
_MAX_CONTENT_CHARS = 4000
_MAX_EVENTS = 5
_MAX_ADDRESSES = 5
_VAGUE_PRECISIONS = ("month", "year")


# Что стоит в очереди и в каком режиме (True — прогон после распознавания
# вложения, см. enqueue_for_upload). Одна заметка — одно место в очереди:
# альбом из десяти фото не должен дать десять запросов к LLM подряд.
_pending: dict[uuid.UUID, bool] = {}
_running: uuid.UUID | None = None


def enqueue_autotag(item_id: uuid.UUID, *, after_recognition: bool = False) -> None:
    queued = _pending.get(item_id)
    if queued is None:
        _pending[item_id] = after_recognition
        _queue.put_nowait(item_id)
    elif queued and not after_recognition:
        # Обычный прогон шире (теги ставит всегда) — он и остаётся.
        _pending[item_id] = False


def is_busy(item_id: uuid.UUID) -> bool:
    """Заметка ждёт разбора или разбирается прямо сейчас."""
    return item_id in _pending or item_id == _running


async def _files_in_progress(db, content: str, *, skip: uuid.UUID | None = None) -> bool:
    ids = referenced_upload_ids(content) - {skip}
    if not ids:
        return False
    row = await db.execute(
        select(Upload.id)
        .where(Upload.id.in_(ids), Upload.transcription_status.in_(("pending", "processing")))
        .limit(1)
    )
    return row.first() is not None


async def enqueue_for_upload(upload_id: uuid.UUID, *, from_tickets: bool = False) -> None:
    """Распознавание файла закончилось — перечитать заметки, в которые он
    вложен.

    Жалоба владельца (02.12): снимок экрана с назначенной встречей лёг в
    базу картинкой с текстом, а встреча в «Активность» не попала. Причина
    в порядке: заметку разбирали один раз, при создании, когда текста
    файла ещё не было, — а после распознавания к ней никто не возвращался.

    Зовётся воркерами после каждого файла (app/recognition_done.py) и не
    бросает исключений. Билеты сюда не попадают: у них свой разбор и своё
    напоминание (tickets.py), а пока он идёт, заметку не трогаем — её
    вот-вот превратят в билет.
    """
    try:
        from app import tickets  # отложенно: tickets → vision → recognition_done → этот модуль

        if not from_tickets and tickets.is_extracting(upload_id):
            return
        async with async_session() as db:
            items = (
                await db.execute(
                    select(Item).where(
                        Item.content.like(f"%{upload_id}%"),
                        Item.material_type == "note",
                        Item.deleted_at.is_(None),
                    )
                )
            ).scalars().all()
            for item in items:
                # В заметке ещё распознаются другие файлы — разберёт тот,
                # кто закончит последним, один раз и по полному тексту.
                if await _files_in_progress(db, item.content or "", skip=upload_id):
                    continue
                enqueue_autotag(item.id, after_recognition=True)
    except Exception:
        logger.exception("Не удалось поставить на разбор заметки с файлом %s", upload_id)


def _build_prompt(existing_tag_names: list[str], today: str, written: str | None = None) -> str:
    # Теги, события и адреса — в ОДНОМ вызове, не в трёх: реальная жалоба
    # на "разбухание", а тут это ещё и деньги — заметка и так уже гоняется
    # через LLM на каждое автосохранение ради тегов, отдельный вызов на
    # каждую новую задачу удваивал/утраивал бы стоимость без необходимости.
    existing = ", ".join(existing_tag_names) if existing_tag_names else "(тегов пока нет)"
    return (
        "Изучи заметку пользователя и ответь ТОЛЬКО одним JSON-объектом с "
        'тремя полями — без markdown-ограждений и пояснений.\n\n'
        '1) "tags": от 1 до 5 тегов по смыслу содержимого, коротких (1-2 '
        "слова), на языке заметки. Уже существующие теги пользователя: "
        f"{existing}. Если подходящий тег уже есть среди существующих — "
        "используй его дословно (то же написание), не создавай почти "
        "дубликат нового слова (например, если есть тег 'покупки' — не "
        "предлагай 'покупка' или 'shopping'). Новый тег предлагай, только "
        "если среди существующих действительно ничего подходящего нет. "
        "Если заметка слишком короткая/бессодержательная для осмысленных "
        "тегов — пустой массив.\n\n"
        '2) "events": конкретные даты/события из заметки — встречи, '
        "дедлайны, поездки, дни рождения, мероприятия и т.п. с определённой "
        f"датой, в том числе относительной (сегодня {today} — 'завтра', 'в "
        "пятницу', 'через неделю' переведи в абсолютную дату от этого дня). "
        + (
            f"ВАЖНО: этот текст написан {written}, а не сегодня — 'завтра', "
            "'в пятницу', 'через неделю' отсчитывай от дня написания, не от "
            "сегодняшнего. "
            if written
            else ""
        )
        +
        'Каждый элемент — {"title": короткое (до 60 символов) описание '
        'события, "at": дата или дата-время в ISO 8601, "precision": '
        '"day", если в тексте назван день (числом или словами: «завтра», '
        '«в пятницу»), "month" — если известен только месяц, "year" — '
        "если только год или время года}. Не включай явно "
        "прошедшие, уже неактуальные даты, если заметка не исторический "
        "архив. Если дат/событий нет — пустой массив.\n\n"
        '3) "addresses": физические адреса (улица/дом, город и т.п. — не '
        "просто название города или страны само по себе, нужен адрес, по "
        'которому имеет смысл открыть карту). Каждый элемент — {"text": '
        "ДОСЛОВНО тот же фрагмент текста, СИМВОЛ В СИМВОЛ, как он "
        'записан в заметке (это критично — по нему потом ищут точное '
        'совпадение в тексте), "query": то, что нужно ввести в поиск карт, '
        "чтобы найти именно ЭТО место}. Если у адреса рядом в тексте есть "
        "название места/организации/компании (магазин, станция, клиника, "
        "ресторан и т.п.) — ОБЯЗАТЕЛЬНО добавь это название в НАЧАЛО query "
        "перед адресом (например, 'Stacja Kontroli Pojazdów, "
        "ul. Przykładowa 6, 00-001 Warszawa', а не просто голый адрес) "
        "— иначе поиск на карте покажет случайную точку по адресу, а не "
        "нужное место с его карточкой/отзывами/часами работы. Если такого "
        "названия рядом нет — query это просто адрес. Если в исходном "
        "тексте адрес разбит на несколько строк — text всё равно должен "
        "быть точной подстрокой заметки (со всеми переносами строк внутри "
        "как есть), а query можно склеить в одну строку. Если адресов нет "
        "— пустой массив.\n\n"
        'Пример: {"tags": ["рецепты"], "events": [{"title": "Встреча с '
        'врачом", "at": "2026-08-20T10:00:00", "precision": "day"}], "addresses": '
        '[{"text": "ул. Ленина, 15", "query": "Кофейня Пуля, ул. Ленина, '
        '15, Москва"}]}'
    )


def source_written_at(properties: dict | None) -> datetime | None:
    """Когда написан исходный текст заметки, если он пришёл со стороны
    (properties.source.written_at — пересылка из Telegram). None — заметка
    своя или дата неизвестна."""
    raw = ((properties or {}).get("source") or {}).get("written_at")
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _parse_events(raw: object, tz_name: str | None = None) -> list[dict]:
    if not isinstance(raw, list):
        return []
    events: list[dict] = []
    for entry in raw[:_MAX_EVENTS]:
        if not isinstance(entry, dict):
            continue
        at_raw = entry.get("at")
        title = str(entry.get("title") or "").strip()[:60]
        if not at_raw or not title:
            continue
        # День в тексте не назван — модель всё равно обязана отдать дату и
        # ставит первое число: «концерт осенью» ложился в «Активность»
        # на 1 сентября. Событие без дня — не событие календаря.
        # Поля нет вовсе — считаем, что день назван, как до его появления.
        if str(entry.get("precision") or "day").strip().lower() in _VAGUE_PRECISIONS:
            continue
        try:
            at = datetime.fromisoformat(str(at_raw))
        except ValueError:
            continue
        # Как и tickets.py._add_event_notification — модель почти всегда
        # отдаёт наивную дату без пояса. Реальный найденный баг: раньше это
        # трактовалось как UTC — время "17:30" из письма про встречу в
        # Познани превращалось в заметке в 19:30 на экране (Польша летом на
        # 2 часа впереди UTC). assume_default_timezone трактует наивную
        # дату как ДОМАШНИЙ пояс автора заметки (tz_name), не UTC и не
        # текущий пояс того, кто сейчас читает заметку — письмо описывает
        # факт о конкретном месте в мире, не зависящий от того, где
        # получатель физически находится (app/user_timezone.py).
        at = assume_default_timezone(at, tz_name)
        events.append({"title": title, "at": at.isoformat()})
    return events


def _parse_addresses(raw: object, content: str) -> list[dict]:
    if not isinstance(raw, list):
        return []
    addresses: list[dict] = []
    for entry in raw[:_MAX_ADDRESSES]:
        if not isinstance(entry, dict):
            continue
        text = str(entry.get("text") or "")
        query = str(entry.get("query") or "").strip()[:200]
        if not text or not query:
            continue
        # "Дословно" в промпте — инструкция, не гарантия: модель иногда
        # слегка перефразирует. Точное вхождение в текст заметки —
        # обязательное условие (фронт находит и подсвечивает СТРОГО по
        # этой строке, DetectedAddressLinks.ts), иначе ссылка появится в
        # никуда не указывающем месте или не появится вовсе — отбрасываем
        # такие, а не подсвечиваем наугад.
        if text not in content:
            continue
        addresses.append({"text": text, "query": query})
    return addresses


async def _classify(
    title: str,
    content: str,
    existing_tag_names: list[str],
    tz_name: str | None = None,
    written_at: datetime | None = None,
) -> tuple[list[str], list[dict], list[dict]]:
    settings = get_settings()
    if not settings.llm_api_key:
        return [], [], []

    client = get_llm_client()
    text = f"{title}\n\n{content}"[:_MAX_CONTENT_CHARS]
    # Домашний пояс автора (tz_name), не UTC — та же причина, что у
    # assume_default_timezone ниже: у границы полуночи (Польша летом на 2
    # часа впереди UTC) "сегодня"/"завтра" по UTC резолвились бы не в тот
    # локальный день.
    tz = resolve_timezone(tz_name)
    today = datetime.now(tz).strftime("%Y-%m-%d, %A")
    # Пересланное из Telegram «завтра» написано не сегодня (реальный
    # случай: вчерашнее «у нас завтра консультация» легло на послезавтра).
    # Дата оригинала лежит в properties.source.written_at (telegram_bot.py).
    written = written_at.astimezone(tz).strftime("%Y-%m-%d, %A") if written_at else None
    if written == today:
        written = None
    response = await client.chat(
        [
            Message(role="system", content=_build_prompt(existing_tag_names, today, written)),
            Message(role="user", content=text),
        ],
        [],
    )
    raw = response.message.content.strip()
    # Та же привычка моделей заворачивать JSON в ```-блок, что уже ловили
    # в ai_text.py — здесь тоже не полагаемся на промпт-запрет, парсим
    # терпимо, а не падаем на первом же несовпадении.
    if raw.startswith("```"):
        raw = raw.strip("`")
        if raw.startswith("json"):
            raw = raw[4:]
        raw = raw.strip()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("Не удалось распарсить ответ автотегирования: %r", raw[:200])
        return [], [], []
    if not isinstance(parsed, dict):
        return [], [], []
    names = [str(n).strip() for n in parsed.get("tags") or [] if str(n).strip()][:_MAX_SUGGESTIONS]
    events = _parse_events(parsed.get("events"), tz_name)
    addresses = _parse_addresses(parsed.get("addresses"), content)
    return names, events, addresses


async def _process(item_id: uuid.UUID, *, after_recognition: bool = False, wait_for_files: bool = False) -> None:
    async with async_session() as db:
        item = await db.get(Item, item_id)
        if item is None or item.material_type != "note" or item.deleted_at is not None:
            return
        # Вложение ещё распознаётся: без его текста разбирать нечего (у
        # фото из Telegram в заметке одна ссылка на файл). Вернёмся, когда
        # распознавание закончится, — enqueue_for_upload.
        if wait_for_files and await _files_in_progress(db, item.content or ""):
            return
        # Заметка из одной ссылки, страницу по ней ещё читают: по одному
        # заголовку разбирать рано (так событию досталась дата, которой в
        # заголовке не было). app/link_pages.py позовёт разбор сам.
        from app import link_pages  # отложенно: link_pages зовёт этот модуль

        if wait_for_files and link_pages.is_pending(item_id):
            return
        # Журнал объявлений (app/announcements.py) сам ведёт detected_events
        # из своих записей; автотеггер перезаписал бы их целиком.
        if (item.properties or {}).get("kind") == "announcements":
            return
        # Сейф — title/content зашифрованы на клиенте, бэкенд видит только
        # непрозрачный blob. Классифицировать нечего и незачем.
        from app.deps import is_vault_space

        if await is_vault_space(db, item.space_id):
            return

        existing = (await db.execute(select(Tag.name).where(Tag.user_id == item.author_id))).scalars().all()
        author = await db.get(User, item.author_id)
        tz_name = author.timezone if author else None

        try:
            # С раскрытыми вложениями: о чём скан или PDF, видно только по
            # его тексту, а он с 18.10 живёт в загрузке (app/attachment_text.py).
            readable = await readable_content(db, item.content or "")
            names, events, addresses = await _classify(
                item.title, readable, list(existing), tz_name, written_at=source_written_at(item.properties)
            )
        except Exception:
            logger.exception("Ошибка автотегирования для заметки %s", item_id)
            return

        # Запрос к LLM шёл секунды. За это время заметку могли удалить или
        # превратить в билет (tickets.py пишет в те же properties) — запись
        # по старой копии затёрла бы его поля.
        await db.refresh(item)
        if item.material_type != "note" or item.deleted_at is not None:
            return

        changed = False

        # Даты/события — НЕ Notification (по решению пользователя): не
        # уходит в диспетчер/Telegram/push, только пассивно лежит на самой
        # заметке и подхватывается ActivityView (GET /api/items/detected-events).
        # Перезаписываем целиком при каждом прогоне, не копим — контент
        # заметки мог измениться, старые найденные даты могут быть уже не
        # актуальны.
        if events != item.properties.get("detected_events", []):
            item.properties = {**item.properties, "detected_events": events} if events else {
                k: v for k, v in item.properties.items() if k != "detected_events"
            }
            changed = True

        # Адреса — тоже не Notification, чисто визуальная фича: фронт
        # (extensions/DetectedAddressLinks.ts) ищет "text" дословно в
        # документе и подсвечивает ссылкой на карту, тем же decoration-
        # приёмом, что уже есть у телефонов/карт (DataRecognition.ts).
        # Свободный текст адреса — слишком гибкий формат для регулярки
        # (в отличие от строгих телефона/номера карты), поэтому здесь —
        # LLM, а не паттерн, как было решено раньше и явно пересмотрено
        # сейчас пользователем.
        if addresses != item.properties.get("detected_addresses", []):
            item.properties = {**item.properties, "detected_addresses": addresses} if addresses else {
                k: v for k, v in item.properties.items() if k != "detected_addresses"
            }
            changed = True

        if names:
            already_tagged = (
                (
                    await db.execute(
                        select(Tag.name)
                        .join(ItemTag, ItemTag.tag_id == Tag.id)
                        .where(ItemTag.item_id == item_id, ItemTag.user_id == item.author_id)
                    )
                )
                .scalars()
                .all()
            )
            already_lower = {n.lower() for n in already_tagged}
            # После распознавания вложения — то же правило, что при правке
            # текста (routers/items.py): теги предлагаем один раз, заметке
            # без тегов. События и адреса выше обновляются всегда.
            if after_recognition and already_lower:
                names = []

            for name in names:
                if name.lower() in already_lower:
                    continue
                existing_tag = (
                    await db.execute(select(Tag).where(Tag.user_id == item.author_id, Tag.name == name))
                ).scalar_one_or_none()
                if existing_tag is None:
                    existing_tag = Tag(user_id=item.author_id, name=name)
                    db.add(existing_tag)
                    await db.flush()
                db.add(ItemTag(item_id=item.id, tag_id=existing_tag.id, user_id=item.author_id, auto=True))
                already_lower.add(name.lower())
                changed = True

        if changed:
            await db.commit()
            await realtime.notify_space(item.space_id, "items")


async def suggest_tags_now(item_id: uuid.UUID) -> None:
    """Ручной запуск по кнопке «Предложить теги» — в обход очереди, чтобы
    пользователь увидел результат сразу, а не ждал своей позиции в фоновой
    обработке (тут это оправдано: запрос один и явно инициирован)."""
    await _process(item_id)


async def run_worker() -> None:
    global _running
    while True:
        item_id = await _queue.get()
        after_recognition = _pending.pop(item_id, False)
        _running = item_id
        try:
            await _process(item_id, after_recognition=after_recognition, wait_for_files=not after_recognition)
        except Exception:
            logger.exception("Необработанная ошибка при автотегировании %s", item_id)
        finally:
            _running = None
        try:
            # Бот мог придержать досылку в Telegram, чтобы назвать в ней
            # найденные события.
            await telegram_followup.report_item(item_id)
        finally:
            _queue.task_done()
