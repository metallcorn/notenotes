"""Утренняя сводка «что сегодня» и её кнопки в Telegram.

Половина тестов — про то, чего сводка НЕ должна: слать пустое, слать
дважды, закрывать чужое по кнопке.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest_asyncio

from app import daily_digest
from app.models import Item, Notification, Space, SpaceMember, User
from app.security import hash_password


class _FrozenDatetime(datetime):
    """datetime с прибитым now(). Остальное — как у настоящего.

    Нужно, потому что сводка теперь прячет прошедшее: без фиксации
    «сейчас» тесты про содержимое зеленели только до 15:00 и краснели
    после. Поймано на себе же.
    """

    _now = datetime.now(timezone.utc)

    @classmethod
    def now(cls, tz=None):
        return cls._now.astimezone(tz) if tz else cls._now


@pytest_asyncio.fixture
async def base(db_session, test_user, monkeypatch):
    test_user.timezone = "Europe/Warsaw"
    space = Space(name="Личное", owner_id=test_user.id)
    db_session.add(space)
    await db_session.flush()
    db_session.add(SpaceMember(space_id=space.id, user_id=test_user.id))
    await db_session.commit()

    tz = ZoneInfo("Europe/Warsaw")
    # «Сейчас» — сегодня в 09:00 по месту человека; события ставим на
    # 15:00, то есть всегда впереди.
    frozen = datetime.now(tz).replace(hour=9, minute=0, second=0, microsecond=0)
    _FrozenDatetime._now = frozen.astimezone(timezone.utc)
    monkeypatch.setattr("app.daily_digest.datetime", _FrozenDatetime)
    today_local = frozen.replace(hour=15)

    async def reminder(title, at=None, *, user=None):
        n = Notification(user_id=(user or test_user).id, type="reminder", title=title, body="",
                         trigger_at=(at or today_local).astimezone(timezone.utc))
        db_session.add(n)
        await db_session.flush()
        await db_session.commit()
        return n

    async def event_note(title, at=None, *, owner=None, in_space=None):
        target = in_space or space
        item = Item(space_id=target.id, author_id=(owner or test_user).id, title="Письмо", content="",
                    material_type="note",
                    properties={"detected_events": [{"at": (at or today_local).isoformat(), "title": title}]})
        db_session.add(item)
        await db_session.flush()
        await db_session.commit()
        return item

    from types import SimpleNamespace

    return SimpleNamespace(space=space, reminder=reminder, event_note=event_note,
                           today_local=today_local, tz=tz, now_local=frozen)


class TestСодержимое:
    async def test_напоминания_и_события_на_сегодня(self, base, db_session, test_user):
        await base.reminder("Позвонить в клинику")
        await base.event_note("Оплата налогов")

        text, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert "Позвонить в клинику" in text
        assert "Оплата налогов" in text
        assert len(keyboard) == 2

    async def test_завтрашнее_не_попадает(self, base, db_session, test_user):
        """Сводка «на сегодня» — не «на неделю»."""
        await base.reminder("Завтрашнее", base.today_local + timedelta(days=1))

        assert await daily_digest.build_digest(db_session, test_user) is None

    async def test_пустая_сводка_не_собирается(self, base, db_session, test_user):
        """«На сегодня ничего» каждое утро учит смахивать не глядя."""
        assert await daily_digest.build_digest(db_session, test_user) is None

    async def test_кнопки_разные_для_напоминания_и_события(self, base, db_session, test_user):
        n = await base.reminder("Дело")
        item = await base.event_note("Событие")

        _, keyboard = await daily_digest.build_digest(db_session, test_user)

        # По всем кнопкам строки, не по row[0]: рядом с действием теперь
        # стоит ещё и «Открыть», а у неё callback_data нет вовсе (это
        # URL-кнопка, Telegram открывает ссылку сам).
        datas = [b["callback_data"] for row in keyboard for b in row if "callback_data" in b]
        assert f"dg:r:{n.id}" in datas
        assert any(d.startswith(f"dg:e:{item.id}:") for d in datas)
        # Telegram даёт 64 байта на callback_data.
        assert all(len(d.encode()) <= 64 for d in datas)


class TestКнопки:
    async def test_сделано_закрывает_напоминание(self, base, db_session, test_user):
        n = await base.reminder("Дело")

        reply = await daily_digest.handle_callback(db_session, test_user.id, f"dg:r:{n.id}")

        await db_session.refresh(n)
        assert n.resolved_at is not None
        assert "Сделано" in reply

    async def test_не_актуально_убирает_событие(self, base, db_session, test_user):
        item = await base.event_note("Событие")
        key = daily_digest.event_key(item.properties["detected_events"][0]["at"], "Событие")

        reply = await daily_digest.handle_callback(db_session, test_user.id, f"dg:e:{item.id}:{key}")

        await db_session.refresh(item)
        assert "detected_events" not in item.properties
        assert "Убрано" in reply

    async def test_убирается_только_нужное_событие(self, base, db_session, test_user):
        """Индекс в массиве брать нельзя — события переупорядочиваются.
        Ключ от (дата, название) закрывает ровно то, что нажали."""
        at = base.today_local.isoformat()
        item = Item(space_id=base.space.id, author_id=test_user.id, title="x", content="", material_type="note",
                    properties={"detected_events": [{"at": at, "title": "Первое"}, {"at": at, "title": "Второе"}]})
        db_session.add(item)
        await db_session.flush()
        await db_session.commit()

        await daily_digest.handle_callback(db_session, test_user.id, f"dg:e:{item.id}:{daily_digest.event_key(at, 'Второе')}")

        await db_session.refresh(item)
        assert [e["title"] for e in item.properties["detected_events"]] == ["Первое"]

    async def test_чужое_напоминание_не_закрыть(self, base, db_session, test_user):
        """user_id — владелец чата, из которого пришло нажатие. Угадать id
        чужого напоминания и закрыть его кнопкой нельзя."""
        other = User(username=f"o_{uuid.uuid4().hex[:8]}", password_hash=hash_password("x"), name="Чужой")
        db_session.add(other)
        await db_session.flush()
        n = await base.reminder("Чужое", user=other)

        reply = await daily_digest.handle_callback(db_session, test_user.id, f"dg:r:{n.id}")

        await db_session.refresh(n)
        assert n.resolved_at is None
        assert "не найдено" in reply

    async def test_чужое_событие_не_убрать(self, base, db_session, test_user):
        other = User(username=f"o_{uuid.uuid4().hex[:8]}", password_hash=hash_password("x"), name="Чужой")
        db_session.add(other)
        await db_session.flush()
        other_space = Space(name="Чужое", owner_id=other.id)
        db_session.add(other_space)
        await db_session.flush()
        db_session.add(SpaceMember(space_id=other_space.id, user_id=other.id))
        await db_session.commit()
        item = await base.event_note("Чужое", owner=other, in_space=other_space)
        key = daily_digest.event_key(item.properties["detected_events"][0]["at"], "Чужое")

        reply = await daily_digest.handle_callback(db_session, test_user.id, f"dg:e:{item.id}:{key}")

        await db_session.refresh(item)
        assert item.properties["detected_events"]
        assert "не найдена" in reply

    async def test_чужой_префикс_игнорируется(self, db_session, test_user):
        assert await daily_digest.handle_callback(db_session, test_user.id, "sr:0") is None

    async def test_мусор_в_данных_не_роняет(self, db_session, test_user):
        for bad in ("dg:r:не-uuid", "dg:e:x", "dg:e:не-uuid:abc", "dg:"):
            assert await daily_digest.handle_callback(db_session, test_user.id, bad) is None


class TestКогдаСлать:
    async def test_только_в_своё_время_и_один_раз_в_день(self, base, db_session, test_user, monkeypatch):
        """Воркер проверяет раз в минуту. Без отметки слал бы в 09:00,
        09:01, 09:02 и ещё раз после перезапуска."""
        import contextlib

        sent: list = []

        async def fake_send(db, user):
            sent.append(user.id)
            return True

        @contextlib.asynccontextmanager
        async def same_session():
            yield db_session

        monkeypatch.setattr(daily_digest, "_send_for", fake_send)
        monkeypatch.setattr(daily_digest, "async_session", same_session)

        # Время берём ЗАМОРОЖЕННОЕ: _tick смотрит на него же, а не на
        # настоящие часы (см. фикстуру).
        now_local = base.now_local
        test_user.digest_time = now_local.strftime("%H:%M")
        test_user.digest_sent_on = None
        await db_session.commit()

        await daily_digest._tick()
        await daily_digest._tick()  # та же минута — второй раз не должно

        assert sent == [test_user.id]
        await db_session.refresh(test_user)
        assert test_user.digest_sent_on == now_local.date().isoformat()

    async def test_выключенная_не_шлётся(self, base, db_session, test_user, monkeypatch):
        import contextlib

        sent: list = []

        async def fake_send(db, user):
            sent.append(user.id)
            return True

        @contextlib.asynccontextmanager
        async def same_session():
            yield db_session

        monkeypatch.setattr(daily_digest, "_send_for", fake_send)
        monkeypatch.setattr(daily_digest, "async_session", same_session)
        test_user.digest_time = None
        await db_session.commit()

        await daily_digest._tick()

        assert sent == []


class TestНастройка:
    async def test_смена_времени(self, auth_client):
        r = await auth_client.patch("/api/auth/me", json={"digest_time": "07:30"})
        assert r.status_code == 200
        assert r.json()["digest_time"] == "07:30"

    async def test_выключение_пустой_строкой(self, auth_client):
        r = await auth_client.patch("/api/auth/me", json={"digest_time": ""})
        assert r.status_code == 200
        assert r.json()["digest_time"] is None

    async def test_кривое_время_отклоняется(self, auth_client):
        for bad in ("9:00", "25:00", "09:60", "утром"):
            r = await auth_client.patch("/api/auth/me", json={"digest_time": bad})
            assert r.status_code == 400, bad

    async def test_по_умолчанию_девять_утра(self, auth_client):
        assert (await auth_client.get("/api/auth/me")).json()["digest_time"] == "09:00"


class TestПерерисовкаПослеКнопки:
    async def test_закрытый_пункт_пропадает_из_сводки(self, base, db_session, test_user):
        """Не «ответ „убрано“ под сообщением», а то же сообщение без пункта.

        Бот после нажатия собирает сводку заново из базы и редактирует
        исходное сообщение — здесь проверяется, что заново собранная
        действительно короче на закрытое.
        """
        n = await base.reminder("Позвонить")
        await base.event_note("Фестиваль")

        before, kb_before = await daily_digest.build_digest(db_session, test_user)
        await daily_digest.handle_callback(db_session, test_user.id, f"dg:r:{n.id}")
        after, kb_after = await daily_digest.build_digest(db_session, test_user)

        assert "Позвонить" in before and "Позвонить" not in after
        assert len(kb_before) == 2 and len(kb_after) == 1

    async def test_когда_всё_закрыто_сводки_нет(self, base, db_session, test_user):
        """Бот в этом случае УДАЛЯЕТ сообщение из чата: неактуальное
        удаляется, актуальное остаётся, а когда актуального не осталось —
        не остаётся и сообщения."""
        n = await base.reminder("Единственное")

        await daily_digest.handle_callback(db_session, test_user.id, f"dg:r:{n.id}")

        assert await daily_digest.build_digest(db_session, test_user) is None


class TestПрошедшееИРаннееЗавтра:
    """Живой случай 23.09.2026.

    Запись на приём в 08:00 попала в сводку, ушедшую в 09:00 — через час
    ПОСЛЕ. Две ошибки в одной: прошедшее показывалось как новость, и
    сводка в 09:00 физически не может вовремя сообщить о событии в 08:00.
    """

    async def test_прошедшее_сегодня_не_показывается(self, base, db_session, test_user):
        now = base.now_local
        await base.reminder("Было в восемь", now.replace(hour=8))
        await base.reminder("Будет в шесть", now.replace(hour=18))

        built = await daily_digest.build_digest(db_session, test_user)

        text, _ = built
        assert "Было в восемь" not in text
        assert "Будет в шесть" in text

    async def test_раннее_завтрашнее_предупреждается_сегодня(self, base, db_session, test_user):
        """Про приём в 08:00 завтра надо сказать сегодня — завтрашняя
        сводка в 09:00 придёт уже поздно."""
        now = base.now_local
        test_user.digest_time = "09:00"
        await db_session.commit()
        await base.reminder("Приём завтра рано", (now + timedelta(days=1)).replace(hour=8))

        built = await daily_digest.build_digest(db_session, test_user)

        text, _ = built
        assert "Завтра рано утром" in text
        assert "Приём завтра рано" in text

    async def test_позднее_завтрашнее_не_дублируется(self, base, db_session, test_user):
        """Про завтрашний вечер завтрашняя сводка скажет вовремя."""
        now = base.now_local
        await base.reminder("Завтра вечером", (now + timedelta(days=1)).replace(hour=19))

        built = await daily_digest.build_digest(db_session, test_user)

        assert built is None

    async def test_у_завтрашнего_нет_кнопок(self, base, db_session, test_user):
        """Закрывать то, что ещё не наступило, незачем."""
        now = base.now_local
        await base.reminder("Приём завтра рано", (now + timedelta(days=1)).replace(hour=7))

        text, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert "Приём завтра рано" in text
        assert keyboard == []


class TestНачалоДняПоМесту:
    async def test_ночное_событие_не_выпадает(self, db_session, test_user):
        """Начало дня — в поясе человека, не в UTC. Для Варшавы (UTC+2)
        окно начиналось в 02:00 по местному, и всё между полуночью и
        двумя выпадало из «сегодня»."""
        from app.tools.agenda import _local_midnight_utc

        now = datetime(2026, 9, 23, 7, 0, tzinfo=timezone.utc)  # 09:00 в Варшаве

        assert _local_midnight_utc(now, "Europe/Warsaw") == datetime(2026, 9, 22, 22, 0, tzinfo=timezone.utc)
        assert _local_midnight_utc(now, "UTC") == datetime(2026, 9, 23, 0, 0, tzinfo=timezone.utc)
        # Кривой пояс не роняет.
        assert _local_midnight_utc(now, "Нет/Такого") is not None


class TestКнопкаОткрыть:
    """Прямой запрос владельца 10.10: «а кнопок перейти в записи или
    посмотреть запись в чате нет». Сводка сообщала о событии, распознанном
    в заметке, а попасть в саму заметку было неоткуда."""

    async def test_у_события_есть_ссылка_на_заметку(self, base, db_session, test_user):
        item = await base.event_note("Marsz Kejterka в Познани")

        _, keyboard = await daily_digest.build_digest(db_session, test_user)

        row = keyboard[0]
        opener = next(b for b in row if "url" in b)
        assert str(item.id) in opener["url"]
        assert opener["url"].startswith("https://"), "Telegram принимает только https в URL-кнопке"

    async def test_действие_осталось_рядом(self, base, db_session, test_user):
        """Кнопка «Открыть» добавлена, а не поставлена вместо «не актуально»."""
        item = await base.event_note("Событие")

        _, keyboard = await daily_digest.build_digest(db_session, test_user)

        row = keyboard[0]
        assert any("url" in b for b in row)
        assert any(b.get("callback_data", "").startswith(f"dg:e:{item.id}:") for b in row)

    async def test_у_напоминания_без_заметки_лишней_кнопки_нет(self, base, db_session, test_user):
        """Напоминание могли поставить «просто так» — вести некуда."""
        await base.reminder("Позвонить в клинику")

        _, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert all("url" not in b for row in keyboard for b in row)

    async def test_у_напоминания_из_заметки_ссылка_есть(self, base, db_session, test_user):
        """Срок документа, билет, «напомни про эту заметку» — у таких
        напоминаний источник есть, и вести в него надо."""
        from app.models import Notification

        note = await base.event_note("Срок")
        n = Notification(
            user_id=test_user.id, type="document_expiry", title="Срок истекает", body="",
            payload={"item_id": str(note.id)},
            trigger_at=base.today_local.astimezone(timezone.utc),
        )
        db_session.add(n)
        await db_session.commit()

        _, keyboard = await daily_digest.build_digest(db_session, test_user)

        openers = [b["url"] for row in keyboard for b in row if "url" in b]
        assert any(str(note.id) in u for u in openers)


class TestСтрокаСамопроверки:
    """Промахи ассистента до сих пор находил человек и приносил сам.
    Отдельная тревога про это была бы ещё одним каналом, который учатся
    смахивать; сводку он и так читает каждое утро."""

    async def test_замечание_попадает_в_сводку(self, base, db_session, test_user, monkeypatch):
        from app import self_check

        await base.reminder("Позвонить в клинику")

        async def findings(db):
            return [self_check.Finding(
                kind="ход_не_состоялся", dialog_id="d1", dialog_title="Telegram",
                text="Ассистент 2 раза за неделю ответил «не получилось».",
            )]

        monkeypatch.setattr(self_check, "collect_findings", findings)

        text, _ = await daily_digest.build_digest(db_session, test_user)

        assert "Самопроверка" in text
        assert "не получилось" in text
        assert "Telegram" in text

    async def test_без_замечаний_ни_слова(self, base, db_session, test_user, monkeypatch):
        """«Всё хорошо» каждое утро учит смахивать не глядя — ровно та же
        причина, по которой не шлём пустую сводку."""
        from app import self_check

        await base.reminder("Позвонить в клинику")
        monkeypatch.setattr(self_check, "collect_findings", lambda db: _none())

        text, _ = await daily_digest.build_digest(db_session, test_user)

        assert "Самопроверка" not in text

    async def test_поломка_самопроверки_не_отнимает_сводку(self, base, db_session, test_user, monkeypatch):
        """Дела человека важнее нашей диагностики."""
        from app import self_check

        await base.reminder("Позвонить в клинику")

        async def boom(db):
            raise RuntimeError("упало")

        monkeypatch.setattr(self_check, "collect_findings", boom)

        text, _ = await daily_digest.build_digest(db_session, test_user)

        assert "Позвонить в клинику" in text

    async def test_длинный_список_обрезается(self, base, db_session, test_user, monkeypatch):
        from app import self_check

        await base.reminder("Дело")

        async def many(db):
            return [
                self_check.Finding(kind="k", dialog_id=str(i), dialog_title=f"Д{i}", text=f"замечание {i}")
                for i in range(7)
            ]

        monkeypatch.setattr(self_check, "collect_findings", many)

        text, _ = await daily_digest.build_digest(db_session, test_user)

        assert "и ещё 4" in text


async def _none():
    return []


class TestСтрокаСобытия:
    """Жалоба 06.12.2026: сводка читалась как бессмыслица с повторами. К
    каждому событию после тире шло название заметки-источника: у двух
    событий из одной новости — одинаковый хвост, у списка дат на год —
    заголовок про давно прошедший месяц."""

    async def test_названия_заметки_в_строке_нет(self, base, db_session, test_user):
        item = await base.event_note("Ярмарка мастеров")
        item.title = "3 марта — первая ярмарка в этом году"
        item.properties = {"detected_events": [
            *item.properties["detected_events"],
            {"at": base.today_local.replace(hour=16).isoformat(), "title": "Концерт на площади"},
        ]}
        await db_session.commit()

        text, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert "март" not in text and " — " not in text
        assert "Ярмарка мастеров" in text and "16:00 Концерт на площади" in text
        # Источник — за кнопкой «Открыть» в строке каждого события.
        assert all(any(b.get("url") for b in row) for row in keyboard) and len(keyboard) == 2


class TestСобытиеБезВремени:
    """Случай 29.11.2026: событие «29 ноября» в сводку 29-го не попало.

    В анонсе была только дата. Такое событие лежит в базе полуночью по
    месту, а хранится в UTC — то есть ВЧЕРАШНИМИ 23:00. Сводка сверяла
    «сегодня» с началом этой строки и относила событие ко вчера; а дойди
    оно до сегодняшней — спрятала бы как «прошедшее в 00:00». Старые
    тесты этого не видели: клали время с местным смещением, каким его в
    базе не бывает.
    """

    @staticmethod
    def _midnight_utc(base, days=0) -> str:
        local = base.now_local.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=days)
        return local.astimezone(timezone.utc).isoformat()

    async def test_сегодняшнее_попадает_и_без_нулей(self, base, db_session, test_user):
        at = self._midnight_utc(base)
        assert not at.startswith(base.now_local.date().isoformat()), "в UTC это ещё вчера — в этом и был случай"
        await base.event_note("День открытых дверей", datetime.fromisoformat(at))

        text, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert "📌 День открытых дверей" in text
        assert "00:00" not in text
        assert len(keyboard) == 1

    async def test_завтрашнее_ждёт_завтрашней_сводки(self, base, db_session, test_user):
        """В UTC оно «сегодня в 23:00» — но это завтрашний день целиком, и
        в «завтра рано утром» ему тоже не место: завтрашняя сводка успеет."""
        await base.event_note("Ярмарка", datetime.fromisoformat(self._midnight_utc(base, days=1)))

        assert await daily_digest.build_digest(db_session, test_user) is None

    async def test_кнопка_не_актуально_убирает_его(self, base, db_session, test_user):
        item = await base.event_note("День открытых дверей", datetime.fromisoformat(self._midnight_utc(base)))

        _, keyboard = await daily_digest.build_digest(db_session, test_user)
        data = next(b["callback_data"] for b in keyboard[0] if "callback_data" in b)
        await daily_digest.handle_callback(db_session, test_user.id, data)

        await db_session.refresh(item)
        assert "detected_events" not in item.properties


class TestВидыЗаписей:
    """Случай 29.11.2026: сводка не приходила месяц.

    Развилка в оформлении была «напоминание / всё остальное», а «всё
    остальное» считалось распознанным событием с item_id. Появились
    приёмы рутин и сроки документов — уведомления без item_id, — и
    KeyError ронял сводку целиком, каждое утро, у всех, у кого есть
    рутина на сегодня.
    """

    async def _dose(self, db_session, user, base, title="Капли коту", hour=20):
        n = Notification(
            user_id=user.id, type="routine_dose", title=title, body="",
            payload={"dose_id": "d1", "item_id": str(uuid.uuid4())},
            trigger_at=base.now_local.replace(hour=hour).astimezone(timezone.utc),
        )
        db_session.add(n)
        await db_session.commit()
        return n

    async def test_приём_рутины_не_роняет_сводку_и_в_неё_не_попадает(self, base, db_session, test_user):
        """Рутины — отдельно, сводка — отдельно: у приёма свой пинг в свой
        час и свои кнопки."""
        await base.reminder("Позвонить в клинику")
        dose = await self._dose(db_session, test_user, base)

        text, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert "Позвонить в клинику" in text
        assert "Капли коту" not in text
        assert str(dose.id) not in str(keyboard)
        assert len(keyboard) == 1

    async def test_одни_приёмы_сводку_не_вызывают(self, base, db_session, test_user):
        await self._dose(db_session, test_user, base)

        assert await daily_digest.build_digest(db_session, test_user) is None

    async def test_ранний_завтрашний_приём_тоже_не_в_сводке(self, base, db_session, test_user):
        test_user.digest_time = "09:00"
        n = Notification(
            user_id=test_user.id, type="routine_dose", title="Утренние капли", body="",
            payload={"dose_id": "d2", "item_id": str(uuid.uuid4())},
            trigger_at=(base.now_local + timedelta(days=1)).replace(hour=8).astimezone(timezone.utc),
        )
        db_session.add(n)
        await db_session.commit()

        assert await daily_digest.build_digest(db_session, test_user) is None

    async def test_срок_документа_закрывается_как_напоминание(self, base, db_session, test_user):
        n = Notification(
            user_id=test_user.id, type="document_expiry", title="Срок истекает 10.12.2026: Сервисная книжка",
            body="", payload={"expires_on": "2026-12-10"},
            trigger_at=base.today_local.astimezone(timezone.utc),
        )
        db_session.add(n)
        await db_session.commit()

        text, keyboard = await daily_digest.build_digest(db_session, test_user)

        assert "Сервисная книжка" in text
        assert keyboard[0][0]["callback_data"] == f"dg:r:{n.id}"

    async def test_непонятная_запись_не_отнимает_остальное(self, base):
        """Вид записи, которого сводка не знает, — не повод не прислать
        ничего. Но и молча пропасть он не должен."""
        today = base.now_local.date().isoformat()
        at = base.today_local.astimezone(timezone.utc).isoformat()
        agenda = {"today": today, "entries": [
            {"at": at, "день": today, "kind": "что-то новое", "title": "Без опознавательных знаков"},
            {"at": at, "день": today, "kind": "напоминание", "title": "Обычное", "reminder_id": str(uuid.uuid4())},
        ]}

        text, keyboard = daily_digest._format(agenda, "Europe/Warsaw", now=base.now_local.astimezone(timezone.utc))

        assert "Обычное" in text
        assert "не показано из-за ошибки" in text
        assert len(keyboard) == 1


class TestСводкаНеСобралась:
    async def test_человеку_говорят_что_это_ошибка_а_не_пустой_день(self, base, db_session, test_user, monkeypatch):
        """Тишина у сводки значит «на сегодня ничего». Упавшая сводка
        выглядела так же — месяц подряд, и заметили её по пропущенному
        событию, а не по ошибке в логе."""
        import contextlib

        from app import telegram_bot
        from app.models import TelegramLink

        db_session.add(TelegramLink(user_id=test_user.id, chat_id=424242, space_id=base.space.id))
        test_user.digest_time = base.now_local.strftime("%H:%M")
        test_user.digest_sent_on = None
        await db_session.commit()

        async def broken(db, user):
            raise KeyError("item_id")

        sent: list = []

        async def fake_send(chat_id, text, reply_markup=None, **kw):
            sent.append((chat_id, text))
            return 1

        @contextlib.asynccontextmanager
        async def same_session():
            yield db_session

        monkeypatch.setattr(daily_digest, "build_digest", broken)
        monkeypatch.setattr(telegram_bot, "send_message", fake_send)
        monkeypatch.setattr(daily_digest, "async_session", same_session)

        await daily_digest._tick()
        await daily_digest._tick()  # и не каждую минуту

        assert len(sent) == 1
        assert sent[0][0] == 424242
        assert "не собралась" in sent[0][1]
