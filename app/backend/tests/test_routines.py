"""Рутины: приёмы с подтверждением (app/routines.py, routers/routines.py).

Все данные вымышленные: Jan Kowalski и кот Burek.
"""

import contextlib
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from sqlalchemy import select

from app import routines, telegram_bot
from app.models import Item, Notification, TelegramLink, User
from app.routine_schedule import STATUS_DONE, STATUS_MISSED, STATUS_PENDING
from app.security import hash_password

TIMES = {"mode": "times", "times": ["08:00", "20:00"], "min_gap_minutes": 600}


async def _space(auth_client, **kwargs):
    r = await auth_client.post("/api/spaces", json={"name": "Rodzina", **kwargs})
    return r.json()["id"]


async def _member(db_session, auth_client, space_id, username="anna_k"):
    other = User(username=username, password_hash=hash_password("x"), name="Anna")
    db_session.add(other)
    await db_session.commit()
    r = await auth_client.post(f"/api/spaces/{space_id}/members", json={"username": username})
    assert r.status_code == 201, r.text
    return other


async def _routine(auth_client, space_id, **overrides):
    payload = {
        "space_id": space_id,
        "title": "Tabletka dla Burka",
        "subject": "Burek",
        "dose": "pół tabletki",
        "schedule": TIMES,
        **overrides,
    }
    r = await auth_client.post("/api/routines", json=payload)
    assert r.status_code == 201, r.text
    return r.json()


async def _notifications(db_session, routine_id):
    rows = await db_session.execute(
        select(Notification).where(Notification.payload["item_id"].astext == routine_id).order_by(Notification.created_at)
    )
    return list(rows.scalars().all())


def _session_factory(session):
    @contextlib.asynccontextmanager
    async def factory():
        yield session

    return factory


async def _rewind(db_session, routine_id, *, minutes):
    """Сдвинуть открытый приём и его пинги в прошлое на minutes."""
    item = await db_session.get(Item, routine_id)
    props = routines.props_of(item)
    dose = routines.pending_dose(props)
    planned = datetime.now(timezone.utc) - timedelta(minutes=minutes)
    dose["planned_at"] = planned.isoformat()
    routines.set_props(item, props)
    for n in await _notifications(db_session, str(routine_id)):
        if n.resolved_at is None:
            n.trigger_at = planned
    await db_session.commit()
    return dose


async def test_create_opens_first_dose_and_pings_every_member(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)

    routine = await _routine(auth_client, space_id)

    assert routine["status"] == "active"
    assert routine["schedule_text"] == "в 08:00 и 20:00"
    assert len(routine["doses"]) == 1 and routine["doses"][0]["status"] == STATUS_PENDING
    assert routine["next_at"] == routine["doses"][0]["planned_at"]
    notifications = await _notifications(db_session, routine["id"])
    assert {n.user_id for n in notifications} == {test_user.id, other.id}
    assert all(n.type == "routine_dose" for n in notifications)
    assert all(n.payload["dose_id"] == routine["doses"][0]["id"] for n in notifications)
    assert all(n.trigger_at == datetime.fromisoformat(routine["next_at"]) for n in notifications)

    # Рутина — обычная запись в папке, ищется и перемещается как заметка.
    r = await auth_client.get(f"/api/items?space_id={space_id}")
    assert any(i["id"] == routine["id"] and i["material_type"] == "routine" for i in r.json())
    assert "Расписание: в 08:00 и 20:00" in (await auth_client.get(f"/api/items/{routine['id']}")).json()["content"]


async def test_only_author_when_notify_self(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id, notify="self")
    notifications = await _notifications(db_session, routine["id"])
    assert [n.user_id for n in notifications] == [test_user.id]


async def test_done_closes_everyone_and_opens_next(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id)
    dose_id = routine["doses"][0]["id"]

    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{dose_id}/done", json={})
    assert r.status_code == 200, r.text
    body = r.json()
    done = next(d for d in body["doses"] if d["id"] == dose_id)
    assert done["status"] == STATUS_DONE
    assert done["done_by"] == str(test_user.id)
    assert done["done_by_name"] == test_user.name
    pending = [d for d in body["doses"] if d["status"] == STATUS_PENDING]
    assert len(pending) == 1 and pending[0]["planned_at"] > done["planned_at"]
    assert body["stats"]["done"] == 1

    notifications = await _notifications(db_session, routine["id"])
    first = [n for n in notifications if n.payload["dose_id"] == dose_id]
    assert len(first) == 2 and all(n.resolved_at is not None for n in first)
    following = [n for n in notifications if n.payload["dose_id"] == pending[0]["id"]]
    assert {n.user_id for n in following} == {test_user.id, other.id}

    # Повторно закрыть нельзя.
    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{dose_id}/done", json={})
    assert r.status_code == 409

    # История версий: снимок до отметки.
    r = await auth_client.get(f"/api/items/{routine['id']}/versions")
    assert r.status_code == 200 and len(r.json()) >= 1


async def test_done_for_someone_else_and_late_flag(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id)
    dose = await _rewind(db_session, routine["id"], minutes=40)

    r = await auth_client.post(
        f"/api/routines/{routine['id']}/doses/{dose['id']}/done", json={"by": str(other.id)}
    )
    assert r.status_code == 200, r.text
    done = next(d for d in r.json()["doses"] if d["id"] == dose["id"])
    assert done["done_by"] == str(other.id) and done["done_by_name"] == "Anna"
    assert done["late"] is True
    assert r.json()["stats"]["late"] == 1

    # За чужого — нельзя.
    stranger = User(username="stranger_x", password_hash=hash_password("x"), name="S")
    db_session.add(stranger)
    await db_session.commit()
    routine2 = await _routine(auth_client, space_id)
    r = await auth_client.post(
        f"/api/routines/{routine2['id']}/doses/{routine2['doses'][0]['id']}/done", json={"by": str(stranger.id)}
    )
    assert r.status_code == 400


async def test_defer_silences_only_me(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id)
    dose_id = routine["doses"][0]["id"]

    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{dose_id}/defer")
    assert r.status_code == 200, r.text
    dose = next(d for d in r.json()["doses"] if d["id"] == dose_id)
    assert dose["status"] == STATUS_PENDING
    assert [d["id"] for d in dose["deferred_by"]] == [str(test_user.id)]

    by_user = {n.user_id: n for n in await _notifications(db_session, routine["id"])}
    assert by_user[test_user.id].resolved_at is not None
    assert by_user[test_user.id].payload["deferred"] is True
    assert by_user[other.id].resolved_at is None


async def test_snooze_is_shared(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id)
    dose_id = routine["doses"][0]["id"]

    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{dose_id}/snooze", json={"minutes": 30})
    assert r.status_code == 200, r.text
    expected = datetime.now(timezone.utc) + timedelta(minutes=30)
    for n in await _notifications(db_session, routine["id"]):
        assert n.user_id in (test_user.id, other.id)
        assert abs((n.trigger_at - expected).total_seconds()) < 5
        assert n.dispatched_at is None


async def test_dispatch_rearms_nag_until_window_ends(auth_client, db_session, test_user, monkeypatch):
    import app.notification_dispatch as nd

    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id, nag_minutes=30)
    await _rewind(db_session, routine["id"], minutes=3)
    monkeypatch.setattr(nd, "async_session", _session_factory(db_session))
    monkeypatch.setattr(routines, "in_quiet_hours", lambda *_: False)  # тест может идти ночью

    await nd._dispatch_due()

    (n,) = await _notifications(db_session, routine["id"])
    assert n.payload["nag_count"] == 1
    assert n.dispatched_at is None, "строка взведена заново"
    assert abs((n.trigger_at - (datetime.now(timezone.utc) + timedelta(minutes=30))).total_seconds()) < 5

    # Окно приёма истекло — больше не взводится.
    n.payload = {**n.payload, "nag_until": (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat()}
    n.trigger_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    await db_session.commit()
    await nd._dispatch_due()
    (n,) = await _notifications(db_session, routine["id"])
    assert n.payload["nag_count"] == 2
    assert n.dispatched_at is not None


async def test_telegram_ping_replaces_previous_message(auth_client, db_session, test_user, monkeypatch):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    db_session.add(TelegramLink(user_id=test_user.id, chat_id=4242, space_id=space_id))
    await db_session.commit()
    sent, summaries, deleted = [], [], []

    async def fake_send(chat_id, text, reply_markup=None, silent=False):
        (summaries if silent else sent).append((chat_id, text, reply_markup))
        return 100 + len(sent) + len(summaries)

    async def fake_delete(chat_id, message_id):
        deleted.append(message_id)

    monkeypatch.setattr(telegram_bot, "send_message", fake_send)
    monkeypatch.setattr(telegram_bot, "delete_message", fake_delete)
    await _rewind(db_session, routine["id"], minutes=3)
    (n,) = await _notifications(db_session, routine["id"])
    now = datetime.now(timezone.utc)

    await routines.deliver(db_session, n, 4242, now + timedelta(minutes=1))
    assert "Ждёт 4 мин" in sent[0][1]
    # Первый пинг дня заводит дневную сводку (тихо), повторный — нет.
    assert len(summaries) == 1 and summaries[0][1].startswith("💊 Приёмы") and "⏳" in summaries[0][1]
    await routines.deliver(db_session, n, 4242, now + timedelta(minutes=31))

    assert deleted == [101], "второй пинг удаляет первое сообщение"
    assert len(summaries) == 1
    assert n.payload["telegram_message_id"] == 103
    assert "Tabletka dla Burka" in sent[0][1] and "Burek · pół tabletki" in sent[0][1]
    assert "напоминаю 2-й раз" in sent[1][1]
    buttons = [b["text"] for row in sent[1][2]["inline_keyboard"] for b in row]
    assert buttons == ["✓ Сделано", "✓ Вовремя", "✓ В другое время…", "⏰ +30 мин", "⏰ +1 ч", "Делает не я", "Не нужно сегодня", "✗ Пропустили", "Открыть"]


async def test_telegram_callback_done_deletes_pings_and_redraws_day_summary(auth_client, db_session, test_user, monkeypatch):
    """Жалоба 30.10: чат с ботом забит закрытыми пингами. Теперь «дал»
    удаляет пинг у всех участников, а итог живёт в одной сводке за день,
    которая переотправляется тихо и хранит свой message_id в TelegramLink."""
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id)
    db_session.add(TelegramLink(user_id=other.id, chat_id=7, space_id=space_id))
    db_session.add(TelegramLink(user_id=test_user.id, chat_id=8, space_id=space_id, routine_summary={"date": "2000-01-01", "message_id": 1}))
    await db_session.commit()
    edited, deleted, sent = [], [], []

    async def fake_edit(chat_id, message_id, text, reply_markup=None):
        edited.append((chat_id, message_id, text))

    async def fake_delete(chat_id, message_id):
        deleted.append((chat_id, message_id))

    async def fake_send(chat_id, text, reply_markup=None, silent=False):
        sent.append((chat_id, text, silent))
        return 900 + len(sent)

    monkeypatch.setattr(telegram_bot, "edit_message", fake_edit)
    monkeypatch.setattr(telegram_bot, "delete_message", fake_delete)
    monkeypatch.setattr(telegram_bot, "send_message", fake_send)
    notifications = await _notifications(db_session, routine["id"])
    mine = next(n for n in notifications if n.user_id == test_user.id)
    theirs = next(n for n in notifications if n.user_id == other.id)
    theirs.payload = {**theirs.payload, "telegram_message_id": 555}
    mine.payload = {**mine.payload, "telegram_message_id": 444}
    await db_session.commit()
    await _rewind(db_session, routine["id"], minutes=2)

    result = await routines.handle_callback(db_session, test_user.id, f"rt:d:{mine.id}")

    assert result is None, "перерисовывать нечего — пинг удалён"
    assert not edited
    assert set(deleted) == {(8, 444), (7, 555)}, "пинги удалены у обоих"
    # Сводка — по одной у каждого, тихо; у test_user вчерашняя запись не удалялась (другой день).
    assert sorted((c, silent) for c, _, silent in sent) == [(7, True), (8, True)]
    text = next(t for c, t, _ in sent if c == 8)
    assert text.startswith("💊 Приёмы") and "1 из" in text and "✓" in text and "Test User" in text
    link = (await db_session.execute(select(TelegramLink).where(TelegramLink.user_id == test_user.id))).scalar_one()
    assert link.routine_summary["message_id"] in (901, 902) and link.routine_summary["date"] == datetime.now(timezone.utc).astimezone(ZoneInfo("Europe/Warsaw")).date().isoformat()
    item = await db_session.get(Item, routine["id"])
    statuses = [d["status"] for d in item.properties["doses"]]
    assert statuses == [STATUS_DONE, STATUS_PENDING]

    # Вторая отметка за день — старая сводка удаляется, новая внизу чата.
    deleted.clear(); sent.clear()
    previous_summary = link.routine_summary["message_id"]
    await _rewind(db_session, routine["id"], minutes=1)
    pending = next(d for d in (await db_session.get(Item, routine["id"])).properties["doses"] if d["status"] == STATUS_PENDING)
    await routines.skip(db_session, await routines.lock_item(db_session, item.id), pending["id"], user=test_user)
    assert (8, previous_summary) in deleted, "старая сводка удалена"
    text = next(t for c, t, _ in sent if c == 8)
    assert "⏭" in text and "пропущен" in text

    # Чужое уведомление кнопкой не закрыть.
    assert await routines.handle_callback(db_session, test_user.id, f"rt:d:{theirs.id}") == ("Приём не найден", [])


def test_day_summary_text_orders_and_counts():
    tz = ZoneInfo("Europe/Warsaw")
    now = datetime(2026, 10, 30, 19, 0, tzinfo=tz)
    day = now.date()

    def dose(hhmm, status, done_at=None, who=None):
        planned = datetime.combine(day, datetime.strptime(hhmm, "%H:%M").time(), tzinfo=tz)
        return {
            "id": hhmm, "planned_at": planned.astimezone(timezone.utc).isoformat(), "status": status,
            "done_at": datetime.combine(day, datetime.strptime(done_at, "%H:%M").time(), tzinfo=tz).astimezone(timezone.utc).isoformat() if done_at else None,
            "done_by_name": who,
        }

    yesterday = datetime.combine(day - timedelta(days=1), datetime.min.time(), tzinfo=tz)
    items = [
        SimpleNamespace(title="Amodip", properties={"doses": [dose("22:00", "pending")]}),
        SimpleNamespace(title="Krople", properties={"doses": [
            {"id": "y", "planned_at": yesterday.astimezone(timezone.utc).isoformat(), "status": "done", "done_at": None, "done_by_name": None},
            dose("09:00", "done", "09:40", "Anna"), dose("16:30", "skipped"), dose("18:00", "pending"),
        ]}),
    ]
    text = routines.day_summary_text(items, day=day, tz=tz, now=now.astimezone(timezone.utc))
    lines = text.split("\n")
    assert lines[0] == "💊 Приёмы 30.10 · 1 из 4"
    assert lines[1] == "✓ 09:00 Krople · 09:40 Anna, с опозданием"
    assert lines[2] == "⏭ 16:30 Krople · пропущен"
    assert lines[3] == "⏳ 18:00 Krople · ждёт 1 ч"
    assert lines[4] == "· 22:00 Amodip"
    assert routines.day_summary_text(items, day=day + timedelta(days=5), tz=tz, now=now) is None


async def test_telegram_callback_not_me_and_snooze(auth_client, db_session, test_user, monkeypatch):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    (mine,) = await _notifications(db_session, routine["id"])

    text, keyboard = await routines.handle_callback(db_session, test_user.id, f"rt:n:{mine.id}")
    assert "Ждём отметку" in text
    assert [b["text"] for row in keyboard for b in row] == ["✓ Всё-таки я", "Открыть"]

    text, keyboard = await routines.handle_callback(db_session, test_user.id, f"rt:s:30:{mine.id}")
    assert "Отложено до" in text
    assert await routines.handle_callback(db_session, test_user.id, f"rt:s:45:{mine.id}") is None

    # «Не дали» прямо с пинга — исход «не дали», с именем; повторное нажатие
    # по закрытому приёму показывает итог.
    assert await routines.handle_callback(db_session, test_user.id, f"rt:m:{mine.id}") is None
    item = await db_session.get(Item, routine["id"])
    closed = next(d for d in item.properties["doses"] if d["id"] == mine.payload["dose_id"])
    assert closed["status"] == STATUS_MISSED and closed["reported_by_name"] == "Test User"
    text, _ = await routines.handle_callback(db_session, test_user.id, f"rt:m:{mine.id}")
    assert text.endswith("✗ Пропустили — Test User")


async def test_tick_marks_missed_and_opens_next(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    item = await db_session.get(Item, routine["id"])
    props = routines.props_of(item)
    dose = routines.pending_dose(props)
    dose["nag_until"] = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    routines.set_props(item, props)
    await db_session.commit()

    await routines.tick(db_session)
    await db_session.commit()

    item = await db_session.get(Item, routine["id"])
    statuses = [d["status"] for d in item.properties["doses"]]
    assert statuses == [STATUS_MISSED, STATUS_PENDING]
    notifications = await _notifications(db_session, routine["id"])
    old = [n for n in notifications if n.payload["dose_id"] == dose["id"]]
    assert all(n.resolved_at is not None for n in old)
    assert any(n.resolved_at is None for n in notifications)
    assert "никто не отметил" in item.content


async def test_course_end_finishes_routine(auth_client, db_session, test_user):
    from zoneinfo import ZoneInfo

    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id, schedule={"mode": "times", "times": ["23:59"]})
    dose = routine["doses"][0]
    # Курс кончается в день первого приёма — после него следующего нет.
    last_day = datetime.fromisoformat(dose["planned_at"]).astimezone(ZoneInfo(routine["timezone"])).date()
    r = await auth_client.patch(f"/api/routines/{routine['id']}", json={"ends_on": last_day.isoformat()})
    assert r.status_code == 200, r.text
    dose = r.json()["doses"][0]
    assert r.json()["status"] == "active" and dose["status"] == STATUS_PENDING

    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{dose['id']}/done", json={})
    assert r.status_code == 200, r.text
    assert r.json()["next_at"] is None
    assert r.json()["status"] == "finished"


async def test_patch_schedule_recomputes_open_dose(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    old_dose = routine["doses"][0]["id"]

    r = await auth_client.patch(
        f"/api/routines/{routine['id']}", json={"schedule": {"mode": "interval", "every_minutes": 1440, "first_at": "12:00"}}
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["schedule_text"] == "каждый день"
    assert [d["status"] for d in body["doses"]] == [STATUS_PENDING]
    assert body["doses"][0]["id"] != old_dose
    old = [n for n in await _notifications(db_session, routine["id"]) if n.payload["dose_id"] == old_dose]
    assert all(n.resolved_at is not None for n in old)

    r = await auth_client.patch(f"/api/routines/{routine['id']}", json={"paused": True})
    assert r.status_code == 200 and r.json()["next_at"] is None and r.json()["paused"] is True
    r = await auth_client.patch(f"/api/routines/{routine['id']}", json={"paused": False})
    assert r.json()["next_at"] is not None


async def test_delete_closes_open_pings(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    r = await auth_client.delete(f"/api/items/{routine['id']}")
    assert r.status_code == 204
    assert all(n.resolved_at is not None for n in await _notifications(db_session, routine["id"]))
    r = await auth_client.get(f"/api/routines/{routine['id']}")
    assert r.status_code == 404


async def _orphan(db_session, routine_id) -> None:
    """Рутина исчезла в обход close_open: приём в ней остался открытым."""
    item = await db_session.get(Item, routine_id)
    item.deleted_at = datetime.now(timezone.utc)
    await db_session.commit()


async def test_tick_closes_pings_of_routine_deleted_without_closing(auth_client, db_session, test_user, monkeypatch):
    space_id = await _space(auth_client)
    await _member(db_session, auth_client, space_id)
    gone = await _routine(auth_client, space_id)
    alive = await _routine(auth_client, space_id, title="Krople")
    db_session.add(TelegramLink(user_id=test_user.id, chat_id=8, space_id=space_id))
    mine = next(n for n in await _notifications(db_session, gone["id"]) if n.user_id == test_user.id)
    mine.payload = {**mine.payload, "telegram_message_id": 444}
    await db_session.commit()
    deleted = []

    async def fake_delete(chat_id, message_id):
        deleted.append((chat_id, message_id))

    monkeypatch.setattr(telegram_bot, "delete_message", fake_delete)

    # Пока рутина жива, проход ничего не закрывает.
    await routines.tick(db_session)
    await db_session.commit()
    assert all(n.resolved_at is None for n in await _notifications(db_session, gone["id"]))

    await _orphan(db_session, gone["id"])
    await routines.tick(db_session)
    await db_session.commit()

    closed = await _notifications(db_session, gone["id"])
    assert len(closed) == 2 and all(n.resolved_at is not None for n in closed)
    assert deleted == [(8, 444)], "сообщение с кнопками убрано из чата"
    assert all("telegram_message_id" not in n.payload for n in closed)
    # Соседняя рутина с открытым приёмом не задета.
    assert all(n.resolved_at is None for n in await _notifications(db_session, alive["id"]))
    # Второй проход закрывать уже нечего.
    assert await routines.close_orphan_pings(db_session) == 0


async def test_ping_without_dose_can_be_closed_by_hand(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    await _orphan(db_session, routine["id"])
    (mine,) = await _notifications(db_session, routine["id"])

    r = await auth_client.post(f"/api/notifications/{mine.id}/resolve")

    assert r.status_code == 200, r.text
    assert r.json()["resolved_at"] is not None


async def test_generic_resolve_and_snooze_route_to_routine(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    other = await _member(db_session, auth_client, space_id)
    routine = await _routine(auth_client, space_id)
    mine = next(n for n in await _notifications(db_session, routine["id"]) if n.user_id == test_user.id)

    r = await auth_client.post(f"/api/notifications/{mine.id}/snooze", json={"preset": "30m"})
    assert r.status_code == 200, r.text
    r = await auth_client.post(f"/api/notifications/{mine.id}/resolve")
    assert r.status_code == 200, r.text
    assert r.json()["resolved_at"] is not None
    item = await db_session.get(Item, routine["id"])
    assert item.properties["doses"][0]["status"] == STATUS_DONE
    theirs = next(n for n in await _notifications(db_session, routine["id"]) if n.user_id == other.id and n.payload["dose_id"] == item.properties["doses"][0]["id"])
    assert theirs.resolved_at is not None


async def test_validation(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    r = await auth_client.post("/api/routines", json={"space_id": space_id, "title": "x", "schedule": {"mode": "times", "times": []}})
    assert r.status_code == 422
    r = await auth_client.post("/api/routines", json={"space_id": space_id, "title": "x", "schedule": {"mode": "times", "times": ["25:00"]}})
    assert r.status_code == 422
    r = await auth_client.post(
        "/api/routines",
        json={"space_id": space_id, "title": "x", "schedule": TIMES, "starts_on": "2026-11-10", "ends_on": "2026-11-01"},
    )
    assert r.status_code == 422


# --- ночь, окно напоминаний и «не дали» (жалоба 01.11) ---------------------
#
# Вечерний приём с одним слотом в день пинговал всю ночь (21 раз до утра),
# вчерашняя сводка навсегда зависла с «⏳ ждёт», а признать «забыли дать»
# руками было нечем — только «пропустить», как будто намеренно.


def test_nag_window_is_capped_at_half_a_day():
    from app.routine_schedule import MAX_NAG_WINDOW, nag_until

    tz = ZoneInfo("Europe/Warsaw")
    planned = datetime(2026, 10, 31, 22, 0, tzinfo=tz)
    assert nag_until({"mode": "times", "times": ["22:00"]}, planned, tz=tz) == planned + MAX_NAG_WINDOW
    assert MAX_NAG_WINDOW == timedelta(hours=12)
    # Два слота подряд — по-прежнему до следующего минус пять минут.
    assert nag_until({"mode": "times", "times": ["22:00", "23:00"]}, planned, tz=tz) == planned + timedelta(minutes=55)


def test_after_dispatch_moves_night_repeats_to_morning():
    tz = ZoneInfo("Europe/Warsaw")
    now = datetime(2026, 10, 31, 22, 40, tzinfo=tz).astimezone(timezone.utc)
    payload = {"nag_minutes": 30, "nag_until": (now + timedelta(hours=12)).isoformat(), "tz": "Europe/Warsaw"}
    n = Notification(user_id=None, type="routine_dose", title="x", payload=payload, trigger_at=now, dispatched_at=now)
    routines.after_dispatch(n, now)
    assert n.dispatched_at is None
    assert n.trigger_at == datetime(2026, 11, 1, 8, 0, tzinfo=tz).astimezone(timezone.utc), "23:10 — ночь, повтор утром"

    # Окно короче ночи — повтора нет вовсе.
    n = Notification(user_id=None, type="routine_dose", title="x", payload={**payload, "nag_until": (now + timedelta(hours=2)).isoformat()}, trigger_at=now, dispatched_at=now)
    routines.after_dispatch(n, now)
    assert n.dispatched_at is not None

    day = datetime(2026, 10, 31, 12, 0, tzinfo=tz).astimezone(timezone.utc)
    n = Notification(user_id=None, type="routine_dose", title="x", payload={**payload, "nag_until": (day + timedelta(hours=2)).isoformat()}, trigger_at=day, dispatched_at=day)
    routines.after_dispatch(n, day)
    assert n.dispatched_at is None and n.trigger_at == day + timedelta(minutes=30)


def test_dose_day_keeps_late_dose_on_planned_day_and_moves_early_one():
    tz = ZoneInfo("Europe/Warsaw")
    planned = datetime(2026, 10, 31, 22, 0, tzinfo=tz).astimezone(timezone.utc)
    late = {"planned_at": planned.isoformat(), "status": "done", "done_at": (planned + timedelta(hours=10)).isoformat()}
    early = {"planned_at": planned.isoformat(), "status": "done", "done_at": (planned - timedelta(hours=23)).isoformat()}
    pending = {"planned_at": planned.isoformat(), "status": "pending", "done_at": None}
    assert routines.dose_day(late, tz) == datetime(2026, 10, 31).date()
    assert routines.dose_day(early, tz) == datetime(2026, 10, 30).date()
    assert routines.dose_day(pending, tz) == datetime(2026, 10, 31).date()
    text = routines.day_summary_text(
        [SimpleNamespace(title="Amodip", properties={"doses": [late, {**pending, "status": "missed", "reported_by_name": "Anna"}]})],
        day=datetime(2026, 10, 31).date(), tz=tz, now=planned + timedelta(hours=11),
    )
    assert text.split("\n") == ["💊 Приёмы 31.10 · 1 из 2", "✓ 22:00 Amodip · 08:00 , с опозданием", "✗ 22:00 Amodip · пропустили · Anna"]


async def test_skip_missed_records_who_admitted_it(auth_client, db_session, test_user):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    dose_id = next(d["id"] for d in routine["doses"] if d["status"] == "pending")
    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{dose_id}/skip", json={"missed": True})
    assert r.status_code == 200, r.text
    closed = next(d for d in r.json()["doses"] if d["id"] == dose_id)
    assert closed["status"] == STATUS_MISSED and closed["reported_by_name"] == "Test User"
    assert r.json()["stats"]["missed"] == 1

    # Без пометки — «не нужно сегодня», как раньше.
    pending = next(d["id"] for d in r.json()["doses"] if d["status"] == "pending")
    r = await auth_client.post(f"/api/routines/{routine['id']}/doses/{pending}/skip")
    assert r.status_code == 200 and next(d for d in r.json()["doses"] if d["id"] == pending)["status"] == "skipped"


async def test_closing_yesterdays_dose_edits_yesterdays_summary_in_place(auth_client, db_session, test_user, monkeypatch):
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    tz = ZoneInfo("Europe/Warsaw")
    today = datetime.now(timezone.utc).astimezone(tz).date()
    yesterday = (today - timedelta(days=1)).isoformat()
    db_session.add(TelegramLink(
        user_id=test_user.id, chat_id=8, space_id=space_id,
        routine_summary={"date": yesterday, "message_id": 640, "days": {yesterday: 640}},
    ))
    await db_session.commit()
    # Открытый приём — вчера вечером (22:00 по Варшаве), его так и не отметили.
    await _rewind(db_session, routine["id"], minutes=0)
    item = await db_session.get(Item, routine["id"])
    props = routines.props_of(item)
    dose = routines.pending_dose(props)
    dose["planned_at"] = datetime.combine(today - timedelta(days=1), datetime.min.time().replace(hour=22), tzinfo=tz).astimezone(timezone.utc).isoformat()
    routines.set_props(item, props)
    await db_session.commit()
    edited, deleted, sent = [], [], []

    async def fake_edit(chat_id, message_id, text, reply_markup=None):
        edited.append((chat_id, message_id, text))

    async def fake_delete(chat_id, message_id):
        deleted.append((chat_id, message_id))

    async def fake_send(chat_id, text, reply_markup=None, silent=False):
        sent.append((chat_id, text, silent))
        return 700 + len(sent)

    monkeypatch.setattr(telegram_bot, "edit_message", fake_edit)
    monkeypatch.setattr(telegram_bot, "delete_message", fake_delete)
    monkeypatch.setattr(telegram_bot, "send_message", fake_send)

    await routines.skip(db_session, await routines.lock_item(db_session, item.id), dose["id"], user=test_user, missed=True)
    await db_session.commit()

    assert [(c, m) for c, m, _ in edited] == [(8, 640)], "вчерашняя сводка поправлена на месте"
    assert "✗ 22:00 Tabletka dla Burka · пропустили · Test User" in edited[0][2]
    assert (8, 640) not in deleted, "вчерашнее сообщение не удаляется и не переотправляется"
    # Сегодня пока нечего показывать (следующий приём заводится уже после
    # закрытия пингов, сводку на день заведёт его первый пинг) — ничего не шлём.
    assert sent == []
    link = (await db_session.execute(select(TelegramLink).where(TelegramLink.user_id == test_user.id))).scalar_one()
    assert link.routine_summary["days"] == {yesterday: 640}


async def _noop_send(*args, **kwargs):
    return None


def test_parse_clock():
    assert routines.parse_clock("16:15") == (16, 15)
    assert routines.parse_clock(" в 9.05 ") == (9, 5)
    assert routines.parse_clock("16 15") == (16, 15)
    assert routines.parse_clock("25:00") is None
    assert routines.parse_clock("дал в 16:15") is None, "это ассистенту, не ответ на вопрос"
    assert routines.parse_clock("") is None


async def test_callback_on_time_and_clock_reply(auth_client, db_session, test_user, monkeypatch):
    """«✓ Вовремя» пишет запланированное время, а не момент нажатия; «16:15»
    ответом на вопрос бота — сегодня в 16:15, утренний ответ про вчерашний
    вечерний приём — вчера."""
    monkeypatch.setattr(telegram_bot, "send_message", _noop_send)
    monkeypatch.setattr(telegram_bot, "delete_message", _noop_send)
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    await _rewind(db_session, routine["id"], minutes=90)
    (n,) = await _notifications(db_session, routine["id"])
    item = await db_session.get(Item, routine["id"])
    planned = routines._dt(next(d for d in item.properties["doses"] if d["status"] == STATUS_PENDING)["planned_at"])

    assert await routines.handle_callback(db_session, test_user.id, f"rt:d:p:{n.id}") is None
    await db_session.refresh(item)
    done = next(d for d in item.properties["doses"] if d["status"] == STATUS_DONE)
    assert routines._dt(done["done_at"]) == planned, "вовремя — ровно в план"
    assert not routines.is_late(done)

    # Следующий приём: ответ временем.
    await _rewind(db_session, routine["id"], minutes=30)
    pending_n = next(x for x in await _notifications(db_session, routine["id"]) if x.id != n.id)
    tz = routines.tz_of(item)
    local_now = datetime.now(timezone.utc).astimezone(tz)
    ahead = (local_now + timedelta(hours=2)).replace(second=0, microsecond=0)
    reply = await routines.done_at_clock(db_session, test_user.id, pending_n.id, ahead.hour, ahead.minute)
    assert reply.startswith("✓ Tabletka dla Burka — записал: в ")
    await db_session.refresh(item)
    done2 = [d for d in item.properties["doses"] if d["status"] == STATUS_DONE][-1]
    # Названное время ещё впереди — значит, речь про вчера. Если «+2 часа»
    # перевалило за полночь, это время сегодня уже прошло — тогда сегодня.
    expected = (local_now - timedelta(days=1)).date() if ahead.date() == local_now.date() else local_now.date()
    assert routines._dt(done2["done_at"]).astimezone(tz).date() == expected
    assert routines._dt(done2["done_at"]).astimezone(tz).strftime("%H:%M") == ahead.strftime("%H:%M")

    # Повторный ответ на тот же пинг — приём уже закрыт.
    assert "уже закрыт" in await routines.done_at_clock(db_session, test_user.id, pending_n.id, 10, 0)


async def test_bot_asks_clock_and_takes_reply(auth_client, db_session, test_user, monkeypatch):
    """Кнопка «✓ В другое время…» → вопрос с force_reply; «16:15» в ответ
    закрывает приём; любое другое сообщение снимает вопрос и идёт ассистенту."""
    space_id = await _space(auth_client)
    routine = await _routine(auth_client, space_id)
    db_session.add(TelegramLink(user_id=test_user.id, chat_id=9, space_id=space_id))
    await db_session.commit()
    sent, assistant = [], []

    async def fake_send(chat_id, text, reply_markup=None, silent=False, markdown=False):
        sent.append((text, reply_markup))
        return 1

    async def fake_assistant(db, link, text):
        assistant.append(text)

    async def noop(*args, **kwargs):
        return None

    monkeypatch.setattr(telegram_bot, "send_message", fake_send)
    monkeypatch.setattr(telegram_bot, "delete_message", noop)
    monkeypatch.setattr(telegram_bot, "answer_callback_query", noop)
    monkeypatch.setattr(telegram_bot, "_handle_assistant_message", fake_assistant)
    monkeypatch.setattr(telegram_bot, "async_session", _session_factory(db_session))
    await _rewind(db_session, routine["id"], minutes=40)
    (n,) = await _notifications(db_session, routine["id"])

    callback = {"id": "cb1", "data": f"rt:t:{n.id}", "message": {"chat": {"id": 9}, "message_id": 77}}
    await telegram_bot._process({"callback_query": callback})
    assert sent[-1][0].startswith("Во сколько?") and sent[-1][1] == {"force_reply": True, "input_field_placeholder": "16:15"}

    # Не время — вопрос снимается, текст уходит ассистенту.
    await telegram_bot._process({"message": {"chat": {"id": 9}, "text": "а что по погоде"}})
    assert assistant == ["а что по погоде"]
    assert 9 not in telegram_bot._CLOCK_PROMPTS

    # Снова кнопка и ответ временем — приём закрыт в названное время.
    await telegram_bot._process({"callback_query": callback})
    await telegram_bot._process({"message": {"chat": {"id": 9}, "text": "16:15"}})
    assert sent[-1][0].startswith("✓ Tabletka dla Burka — записал: в 16:15")
    item = await db_session.get(Item, routine["id"])
    done = next(d for d in item.properties["doses"] if d["status"] == STATUS_DONE)
    assert routines._dt(done["done_at"]).astimezone(routines.tz_of(item)).strftime("%H:%M") == "16:15"
    assert assistant == ["а что по погоде"], "время ассистенту не ушло"
