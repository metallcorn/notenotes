"""Утренняя сводка: «что у меня сегодня» — в Telegram с кнопками и в push.

Запрос владельца: в установленное время (по умолчанию 9 утра) получать
напоминания и события на сегодня — включая те, что распознаны в письмах
и билетах автоматически, — и прямо из Telegram отмечать сделанное или
неактуальное.

ТРИ РЕШЕНИЯ.

1. Содержимое собирает тот же код, что отвечает ассистенту на «что у
   меня сегодня» (tools/agenda.collect_agenda). Иначе утром человек
   получал бы одно, а на вопрос — другое.

2. Пустую сводку не шлём. «На сегодня ничего» каждое утро — это
   уведомление, которое учат смахивать не глядя; а потом смахнут и то,
   в котором что-то было.

3. Кнопки — только в Telegram: «сделано» для напоминания (resolve),
   «не актуально» для распознанного события (dismiss, как в
   ActivityView) и «завтра» для висящего с прошлых дней (snooze, см.
   reminder_actions.py). В push кнопок нет — там сводка просто
   текстом, а действия в приложении.

Воркер проверяет раз в минуту, у кого локальное время совпало с
digest_time и сводка за сегодня ещё не уходила (digest_sent_on). Отметка
в БД, а не в памяти: после перезапуска в 09:00:30 иначе ушло бы второй
раз.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import select

from app.db import async_session
from app.models import Item, Notification, PushSubscription, TelegramLink, User
from app.tools.agenda import collect_agenda

logger = logging.getLogger(__name__)

_CHECK_INTERVAL_SECONDS = 60

# Префикс callback_data кнопок сводки. «sr:» занят вариантами ответа
# ассистента (telegram_bot.py), пересекаться нельзя.
CALLBACK_PREFIX = "dg:"


def event_key(at: str, title: str) -> str:
    """Короткий ключ распознанного события для callback_data.

    Telegram даёт 64 байта на callback_data. uuid заметки — 36, префикс и
    разделители — ещё 6, на само событие остаётся мало. Индекс в массиве
    брать нельзя: события переупорядочиваются при переиндексации заметки,
    и кнопка «не актуально» закрыла бы соседнее. Хэш от (дата, название)
    — то же, чем событие опознаёт dismiss в routers/items.py.
    """
    return hashlib.sha256(f"{at}|{title}".encode()).hexdigest()[:8]


def _local_now(tz_name: str | None) -> datetime:
    try:
        return datetime.now(ZoneInfo(tz_name or "UTC"))
    except Exception:
        return datetime.now(ZoneInfo("UTC"))


def _entry_time(e: dict) -> datetime | None:
    try:
        at = datetime.fromisoformat(e["at"])
    except (ValueError, KeyError):
        return None
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)


def _format(agenda: dict, tz_name: str | None, *, now: datetime | None = None) -> tuple[str, list[list[dict]]]:
    """Текст сводки и клавиатура.

    Сегодняшнее, ЕЩЁ НЕ ПРОШЕДШЕЕ, плюс завтрашнее раннее — то, о чём
    завтрашняя сводка сообщит уже поздно.
    """
    tz = ZoneInfo(tz_name or "UTC")
    now = now or datetime.now(timezone.utc)
    today = agenda["today"]
    lines: list[str] = []
    keyboard: list[list[dict]] = []
    broken = 0
    for e in agenda["entries"]:
        # «День» — по часам человека (tools/agenda.py). Раньше сверяли с
        # началом строки «at», а она в UTC: событие без времени лежит как
        # вчерашние 23:00 и в «сегодня» не попадало никогда.
        if e.get("день") != today:
            continue
        # Рутины — отдельно, сводка — отдельно (решение владельца 29.11).
        # У приёма свой пинг в свой час, свои кнопки и свой дневной итог
        # (routines.py); в сводке «что сегодня» таблеткам по расписанию
        # делать нечего — они одни и те же каждый день.
        if e["kind"] == "приём":
            continue
        all_day = bool(e.get("весь_день"))
        at = _entry_time(e)
        # Прошедшее не показываем. Живой случай 23.09: запись на приём в
        # 08:00 попала в сводку, ушедшую в 09:00 — через час после. Для
        # уведомления «сегодня в 08:00» в 09:00 нет никакого смысла, а
        # доверие к сводке оно подрывает сразу. Событие без времени идёт
        # весь день и прошедшим не считается.
        if not all_day and at is not None and at <= now:
            continue
        try:
            when = at.astimezone(tz).strftime("%H:%M") if at and not all_day else ""
        except Exception:
            when = ""
        # Одна запись, которую не удалось оформить, не должна отнимать всю
        # сводку — но и молча пропадать не должна (строка в конце).
        try:
            line, row = _entry_line(e, when)
        except Exception:
            logger.exception("Запись адженды не оформилась для сводки: kind=%s", e.get("kind"))
            broken += 1
            continue
        lines.append(line)
        keyboard.append(row)
    if broken:
        lines.append(f"⚠️ Ещё {broken} на сегодня не показано из-за ошибки — загляните в «Активность»")
    return "\n".join(lines), keyboard


def _entry_line(e: dict, when: str) -> tuple[str, list[dict]]:
    """Строка и ряд кнопок одной записи.

    Развилка — по тому, ЧЕМ запись закрывается, а не по названию вида.
    Случай 29.11: развилка была «напоминание / всё остальное», и когда в
    адженде появились новые виды (срок документа, приём рутины), они
    пошли по ветке распознанных событий, где нужен item_id. Его у них
    нет — KeyError ронял сводку целиком, каждое утро, у всех, месяц.
    (Приёмы сюда не доходят вовсе, см. _format.)
    """
    title = e["title"]
    head = " ".join(x for x in (when, title) if x)
    if e.get("reminder_id"):
        row = [{
            "text": f"✓ Сделано: {title[:30]}",
            "callback_data": f"{CALLBACK_PREFIX}r:{e['reminder_id']}",
        }]
        # У напоминания заметка-источник есть не всегда (его могли
        # поставить «просто так»), поэтому кнопка — только когда есть
        # куда вести.
        if e.get("url"):
            row.append({"text": "📄 Открыть", "url": e["url"]})
        return f"⏰ {head}", row
    # Названия заметки-источника в строке нет. Событий в одной заметке
    # бывает несколько, и общий хвост после тире читался то как повтор
    # (два события из одной новости — две строки с одинаковым окончанием),
    # то как бессмыслица (список дат на год, озаглавленный по первой из
    # них: сегодняшнее событие шло с подписью про давно прошедший месяц).
    # Откуда событие, показывает кнопка «Открыть» в той же строке.
    return f"📌 {head}", [
        # Кнопка «открыть» — прямой запрос владельца 10.10: сводка
        # сообщает о событии, распознанном в заметке, а попасть в
        # саму заметку было неоткуда. Это обычная URL-кнопка, не
        # callback: Telegram открывает ссылку сам, лишнего хода
        # через наш сервер не нужно.
        *([{"text": "📄 Открыть", "url": e["url"]}] if e.get("url") else []),
        {
            "text": f"✗ Не актуально: {title[:26]}",
            "callback_data": f"{CALLBACK_PREFIX}e:{e['item_id']}:{event_key(e['at'], title)}",
        },
    ]


def _early_tomorrow(agenda: dict, user: User, now: datetime) -> list[str]:
    """Завтрашнее ДО времени сводки — про это завтра узнавать поздно.

    Вторая половина того же случая: сводка в 09:00 физически не может
    вовремя сообщить о приёме в 08:00. Раз она приходит раз в сутки,
    про раннее завтрашнее надо говорить сегодня.
    """
    if not user.digest_time:
        return []
    tz = ZoneInfo(user.timezone or "UTC")
    tomorrow = (now.astimezone(tz).date() + timedelta(days=1)).isoformat()
    lines: list[str] = []
    for e in agenda["entries"]:
        # Событие без времени завтрашняя сводка покажет вовремя — оно на
        # весь день. Приёмов рутин в сводке нет вовсе (см. _format).
        if e.get("день") != tomorrow or e.get("весь_день") or e["kind"] == "приём":
            continue
        at = _entry_time(e)
        if at is None:
            continue
        local = at.astimezone(tz)
        if local.strftime("%H:%M") >= user.digest_time:
            continue
        mark = "⏰" if e["kind"] == "напоминание" else "📌"
        lines.append(f"{mark} {local:%H:%M} {e['title']}")
    return lines


# Сколько висящих показывать. Каждое — ряд кнопок, а сводка с двадцатью
# рядами перестаёт читаться; остальное — строкой «и ещё N».
_MAX_HANGING = 8


async def _hanging(db, user: User, now: datetime) -> tuple[list[str], list[list[dict]]]:
    """Незакрытое с ПРОШЛЫХ дней — то, что «висит».

    Жалоба 18.10: напоминание сработало в августе, его открыли и забыли —
    два месяца оно больше ни разу не напомнило о себе, а сводка показывала
    только то, что впереди. Теперь висящее приходит каждое утро, пока его
    не закроют или не отложат: ровно этого и просили.

    Только до начала СЕГОДНЯШНЕГО дня по месту человека. Сегодняшнее
    прошедшее сюда не идёт — оно только что пришло само, с теми же
    кнопками (reminder_actions.py), и показывать его ещё раз как новость
    было бы ошибкой 23.09 (см. _format).
    """
    from app.reminder_actions import ACTIONABLE_TYPES
    from app.tools.agenda import _local_midnight_utc

    since = _local_midnight_utc(now, user.timezone)
    rows = (
        await db.execute(
            select(Notification)
            .where(
                Notification.user_id == user.id,
                Notification.resolved_at.is_(None),
                Notification.type.in_(ACTIONABLE_TYPES),
                Notification.trigger_at.isnot(None),
                Notification.trigger_at < since,
            )
            .order_by(Notification.trigger_at.asc())
        )
    ).scalars().all()
    tz = ZoneInfo(user.timezone or "UTC")
    lines: list[str] = []
    keyboard: list[list[dict]] = []
    for n in rows[:_MAX_HANGING]:
        lines.append(f"⏳ с {n.trigger_at.astimezone(tz):%d.%m} {n.title}")
        keyboard.append([
            {"text": f"✓ Сделано: {n.title[:24]}", "callback_data": f"{CALLBACK_PREFIX}r:{n.id}"},
            {"text": "⏰ Завтра", "callback_data": f"{CALLBACK_PREFIX}z:{n.id}"},
        ])
    if len(rows) > _MAX_HANGING:
        lines.append(f"…и ещё {len(rows) - _MAX_HANGING} — в «Активности»")
    return lines, keyboard


async def build_digest(db, user: User) -> tuple[str, list[list[dict]]] | None:
    """Готовая сводка или None, если сказать нечего."""
    now = datetime.now(timezone.utc)
    # days=2: нужен и завтрашний день — ради раннего завтрашнего.
    agenda = await collect_agenda(db, user.id, days=2, tz_name=user.timezone)
    text, keyboard = _format(agenda, user.timezone, now=now)

    early = _early_tomorrow(agenda, user, now)
    hanging, hanging_keyboard = await _hanging(db, user, now)
    parts = []
    if text:
        parts.append(f"Сегодня, {agenda['today']}:\n\n{text}")
    if hanging:
        parts.append("Висит, не закрыто:\n\n" + "\n".join(hanging))
        keyboard = keyboard + hanging_keyboard
    if early:
        # Кнопок к завтрашнему намеренно нет: закрывать то, что ещё не
        # наступило, незачем, а лишние кнопки делают сводку нечитаемой.
        parts.append("Завтра рано утром (сводка придёт позже):\n\n" + "\n".join(early))

    # Самопроверка — одной строкой и только когда есть что сказать.
    #
    # Почему здесь, а не отдельным уведомлением: все промахи ассистента
    # до сих пор находил человек и приносил их сам (см. self_check.py).
    # Отдельная тревога про это была бы ещё одним каналом, который учатся
    # смахивать; сводку он и так читает каждое утро. «Всё хорошо» не
    # пишем никогда — ровно по той же причине, по которой не шлём пустую
    # сводку.
    trouble = await _self_check_line(db)
    if trouble:
        parts.append(trouble)

    if not parts:
        return None
    return "\n\n".join(parts), keyboard


async def _self_check_line(db) -> str | None:
    """Что нашла самопроверка — коротко, без машинных полей."""
    from app.self_check import collect_findings

    try:
        findings = await collect_findings(db)
    except Exception:
        # Сводка про дела человека важнее нашей диагностики: если
        # самопроверка упала, он всё равно должен получить сводку.
        logger.exception("Самопроверка для сводки не отработала")
        return None
    if not findings:
        return None
    lines = [f"• {f.text} («{f.dialog_title[:30]}»)" for f in findings[:3]]
    more = f"\n…и ещё {len(findings) - 3}" if len(findings) > 3 else ""
    return "⚠️ Самопроверка:\n" + "\n".join(lines) + more


async def _send_for(db, user: User) -> bool:
    """Отправить сводку одному человеку. True — что-то ушло."""
    from app import telegram_bot

    built = await build_digest(db, user)
    if built is None:
        return False
    text, keyboard = built

    sent = False
    link = (await db.execute(select(TelegramLink).where(TelegramLink.user_id == user.id))).scalar_one_or_none()
    if link is not None:
        await telegram_bot.send_message(link.chat_id, text, reply_markup={"inline_keyboard": keyboard})
        sent = True

    # Push и колокольчик — через обычное уведомление, без кнопок: его
    # доставит notification_dispatch. Если Telegram есть, туда уже ушло
    # с кнопками, и дублировать в Telegram не надо — поэтому type другой,
    # и dispatch его в Telegram не отправит (см. там).
    has_push = (
        await db.execute(select(PushSubscription.id).where(PushSubscription.user_id == user.id).limit(1))
    ).scalar_one_or_none()
    if has_push is not None and link is None:
        db.add(Notification(user_id=user.id, type="digest", title="Что сегодня", body=text))
        sent = True
    return sent


async def _report_failure(db, user: User) -> None:
    """Сказать человеку, что сводка НЕ СОБРАЛАСЬ — вместо тишины.

    Тишина у сводки значит «на сегодня ничего» (пустую не шлём). Поэтому
    упавшая сводка неотличима от пустого дня: с конца октября по 29.11
    она падала каждое утро, в логе была ошибка, а человек видел просто
    спокойные дни — и узнал, только пропустив событие. Ошибку здесь не
    исправить, но выдавать её за пустой день нельзя.
    """
    from app import telegram_bot

    try:
        await db.rollback()
        link = (await db.execute(select(TelegramLink).where(TelegramLink.user_id == user.id))).scalar_one_or_none()
        if link is None:
            return
        await telegram_bot.send_message(
            link.chat_id,
            "⚠️ Утренняя сводка сегодня не собралась — это ошибка, а не пустой день. "
            "Что запланировано, видно в «Активности».",
        )
    except Exception:
        logger.exception("Не удалось сообщить о несобранной сводке пользователю %s", user.id)


async def _tick() -> None:
    async with async_session() as db:
        users = (
            await db.execute(select(User).where(User.digest_time.isnot(None), User.digest_time != ""))
        ).scalars().all()
        for user in users:
            now = _local_now(user.timezone)
            today = now.date().isoformat()
            if user.digest_sent_on == today or now.strftime("%H:%M") != user.digest_time:
                continue
            # Отметку ставим ДО отправки: упавшая отправка лучше, чем
            # отправка дважды. Повторить руками можно, отозвать — нет.
            user.digest_sent_on = today
            await db.commit()
            try:
                if await _send_for(db, user):
                    await db.commit()
                    logger.info("Утренняя сводка отправлена пользователю %s", user.id)
            except Exception:
                logger.exception("Не удалось отправить сводку пользователю %s", user.id)
                await _report_failure(db, user)


async def run_worker() -> None:
    while True:
        try:
            await _tick()
        except Exception:
            logger.exception("Ошибка воркера утренней сводки")
        await asyncio.sleep(_CHECK_INTERVAL_SECONDS)


# --- кнопки ---------------------------------------------------------------


async def handle_callback(db, user_id: uuid.UUID, data: str) -> str | None:
    """Нажатие кнопки в сводке. Возвращает текст подтверждения или None,
    если данные не наши.

    user_id — владелец Telegram-чата, из которого пришло нажатие. Всё, что
    здесь меняется, сверяется с ним: чужое напоминание или чужую заметку
    кнопкой закрыть нельзя, даже если угадать id.
    """
    if not data.startswith(CALLBACK_PREFIX):
        return None
    payload = data[len(CALLBACK_PREFIX):]

    if payload.startswith("r:"):
        try:
            reminder_id = uuid.UUID(payload[2:])
        except ValueError:
            return None
        n = await db.get(Notification, reminder_id)
        if n is None or n.user_id != user_id:
            return "Напоминание не найдено"
        if n.resolved_at is None:
            from datetime import timezone

            n.resolved_at = datetime.now(timezone.utc)
            await db.commit()
        return f"Сделано: {n.title}"

    if payload.startswith("z:"):
        try:
            reminder_id = uuid.UUID(payload[2:])
        except ValueError:
            return None
        n = await db.get(Notification, reminder_id)
        if n is None or n.user_id != user_id:
            return "Напоминание не найдено"
        from app import reminder_actions

        user = await db.get(User, user_id)
        reminder_actions.snooze(db, n, reminder_actions.snooze_until("tomorrow", user))
        await db.commit()
        return f"Отложено: {n.title}"

    if payload.startswith("e:"):
        try:
            item_part, key = payload[2:].rsplit(":", 1)
            item_id = uuid.UUID(item_part)
        except ValueError:
            return None
        item = await db.get(Item, item_id)
        if item is None or item.deleted_at is not None:
            return "Заметка не найдена"
        from app.deps import ensure_space_access

        try:
            await ensure_space_access(db, item.space_id, user_id)
        except Exception:
            return "Заметка не найдена"
        events = item.properties.get("detected_events") or []
        remaining = [e for e in events if event_key(e.get("at", ""), e.get("title", "")) != key]
        if len(remaining) == len(events):
            return "Событие уже убрано"
        title = next(e["title"] for e in events if event_key(e.get("at", ""), e.get("title", "")) == key)
        item.properties = (
            {**item.properties, "detected_events": remaining}
            if remaining
            else {k: v for k, v in item.properties.items() if k != "detected_events"}
        )
        await db.commit()
        return f"Убрано: {title}"

    return None
