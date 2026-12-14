"""Несколько билетов в одном файле (app/tickets.py).

Случай 13.12: маршрутная квитанция на четыре рейса (туда и обратно, оба
раза с пересадкой) стала одним «билетом» с началом в день вылета и концом
в день возвращения — об обратном рейсе не напомнил бы никто. PDF с двумя
посадочными не стал билетом вовсе: модель ответила двумя JSON-объектами
подряд, разбор ждал один.

Данные вымышленные: Jan Kowalski, рейсы ZZ, маршрут условный.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from PIL import Image
from sqlalchemy import select

from app import pdf_processing, telegram_followup, tickets
from app.models import Item, Notification, Upload
from tests.test_tickets_pdf import _cleanup, _make_real_pdf_note

# Туда: Poznań → Monachium → Lizbona, обратно тем же путём. Лиссабон зимой
# на час западнее Варшавы — обратный вылет в чужом поясе.
FLIGHTS = [
    {"ticket_type": "flight", "datetime_start": "2026-12-08T17:05:00", "datetime_end": "2026-12-08T18:10:00",
     "timezone_from": "Europe/Warsaw", "timezone_to": "Europe/Berlin", "location_from": "Poznań", "location_to": "Monachium",
     "flight_number": "ZZ 101", "airport_from": "POZ", "airport_to": "MUC", "title": "Poznań — Monachium, 08.12"},
    {"ticket_type": "flight", "datetime_start": "2026-12-08T21:30:00", "datetime_end": "2026-12-08T23:55:00",
     "timezone_from": "Europe/Berlin", "timezone_to": "Europe/Lisbon", "location_from": "Monachium", "location_to": "Lizbona",
     "flight_number": "ZZ 202", "airport_from": "MUC", "airport_to": "LIS", "title": "Monachium — Lizbona, 08.12"},
    {"ticket_type": "flight", "datetime_start": "2026-12-12T07:10:00", "datetime_end": "2026-12-12T11:20:00",
     "timezone_from": "Europe/Lisbon", "timezone_to": "Europe/Berlin", "location_from": "Lizbona", "location_to": "Monachium",
     "flight_number": "ZZ 203", "airport_from": "LIS", "airport_to": "MUC", "title": "Lizbona — Monachium, 12.12"},
    {"ticket_type": "flight", "datetime_start": "2026-12-12T13:40:00", "datetime_end": "2026-12-12T15:05:00",
     "timezone_from": "Europe/Berlin", "timezone_to": "Europe/Warsaw", "location_from": "Monachium", "location_to": "Poznań",
     "flight_number": "ZZ 102", "airport_from": "MUC", "airport_to": "POZ", "title": "Monachium — Poznań, 12.12"},
]
ITINERARY = {"is_ticket": True, "title": "Перелёт Poznań — Lizbona — Poznań, 08–12.12", "tickets": FLIGHTS}


def _bcbp(flight: str, origin: str, destination: str) -> str:
    """Посадочный в штрихкоде: обязательная часть IATA BCBP."""
    carrier, number = flight[:2], flight[2:].strip()
    return f"M1{'KOWALSKI/JAN':<20}E{'ABC123':<7}{origin}{destination}{carrier:<3}{number:>04} 347Y012B0031 100"


class TestРазборОтвета:
    def test_несколько_объектов_подряд_это_несколько_билетов(self):
        raw = '{"ticket_type": "flight", "title": "A"}\n{"ticket_type": "flight", "title": "B"}'
        assert [t["title"] for t in tickets._parse_json_response(raw)["tickets"]] == ["A", "B"]

    def test_массив_без_обёртки(self):
        assert len(tickets._parse_json_response('[{"title": "A"}, {"title": "B"}]')["tickets"]) == 2

    def test_один_объект_как_раньше(self):
        assert tickets._parse_json_response('```json\n{"title": "A"}\n```') == {"title": "A"}

    def test_мусор_не_ответ(self):
        assert tickets._parse_json_response("не знаю") is None
        assert tickets._parse_json_response('{"title": "A"} и ещё слова') is None

    def test_старый_ответ_одним_объектом_это_один_билет(self):
        found = tickets._tickets_of({"ticket_type": "train", "datetime_start": "2026-12-01T09:36:00", "title": "Билет"})
        assert len(found) == 1 and found[0]["title"] == "Билет"

    def test_обрывок_без_времени_среди_нескольких_отбрасывается(self):
        found = tickets._tickets_of({"tickets": [FLIGHTS[0], {"ticket_type": "flight", "flight_number": "ZZ 9"}]})
        assert [t["flight_number"] for t in found] == ["ZZ 101"]

    def test_потолок_на_число_билетов(self):
        many = [{**FLIGHTS[0], "datetime_start": f"2026-12-{d:02d}T10:00:00"} for d in range(1, 21)]
        assert len(tickets._tickets_of({"tickets": many})) == tickets._MAX_TICKETS

    def test_все_элементы_не_билеты_значит_не_билет(self):
        assert tickets._not_a_ticket({"tickets": [{"is_ticket": False}, {"is_ticket": "false"}]}) is True
        assert tickets._not_a_ticket({"is_ticket": True, "tickets": [{"is_ticket": False}]}) is False


class TestМестноеВремя:
    def test_пояс_места_отправления_а_не_владельца(self):
        t = tickets._with_local_times(FLIGHTS[2])
        assert t["datetime_start"] == "2026-12-12T07:10:00+00:00"
        assert t["datetime_end"] == "2026-12-12T11:20:00+01:00"

    def test_летнее_время_считаем_сами(self):
        t = tickets._with_local_times({"datetime_start": "2026-07-01T10:00:00", "timezone_from": "Europe/Warsaw"})
        assert t["datetime_start"] == "2026-07-01T10:00:00+02:00"

    def test_часы_всегда_как_на_билете(self):
        """Модель приписала смещение сама — показания часов остаются, пояс
        берём по названию."""
        t = tickets._with_local_times({"datetime_start": "2026-12-12T07:10:00+01:00", "timezone_from": "Europe/Lisbon"})
        assert t["datetime_start"] == "2026-12-12T07:10:00+00:00"

    def test_без_пояса_или_с_выдуманным_значение_не_трогаем(self):
        for zone in (None, "", "Atlantis/Nowhere"):
            t = tickets._with_local_times({"datetime_start": "2026-12-12T07:10:00", "timezone_from": zone})
            assert t["datetime_start"] == "2026-12-12T07:10:00"

    def test_дата_без_времени_остаётся_датой(self):
        t = tickets._with_local_times({"datetime_start": "2026-12-18", "timezone_from": "Europe/Lisbon"})
        assert t["datetime_start"] == "2026-12-18"


class TestПропущенныйПояс:
    """Ваучер на две поездки по одному городу: пояс назван у одной."""

    TRANSFERS = [
        {"ticket_type": "other", "datetime_start": "2026-12-09T01:15:00", "location_from": "Lotnisko Lizbona",
         "location_to": "Hotel Przykładowy"},
        {"ticket_type": "other", "datetime_start": "2026-12-12T03:30:00", "datetime_end": "2026-12-12T04:00:00",
         "location_from": "Hotel Przykładowy", "location_to": "Lotnisko Lizbona", "timezone_from": "Europe/Lisbon"},
    ]

    def test_пояс_того_же_места_из_соседнего_билета_и_другого_конца_поездки(self):
        first, second = tickets._tickets_of({"tickets": self.TRANSFERS})
        assert first["datetime_start"] == "2026-12-09T01:15:00+00:00"
        assert second["datetime_end"] == "2026-12-12T04:00:00+00:00"

    def test_рейсу_пояс_другого_конца_не_приписываем(self):
        flight = {**FLIGHTS[2], "timezone_to": None}
        (t,) = tickets._tickets_of(flight)
        assert t["datetime_start"] == "2026-12-12T07:10:00+00:00" and t["datetime_end"] == "2026-12-12T11:20:00"

    def test_нигде_не_назван_остаётся_пояс_владельца(self):
        (t,) = tickets._tickets_of({"ticket_type": "bus", "datetime_start": "2026-12-09T01:15:00", "location_from": "A"})
        assert t["datetime_start"] == "2026-12-09T01:15:00"


class TestШтрихкоды:
    def test_маршрут_из_посадочного(self):
        codes = [_bcbp("ZZ101", "POZ", "MUC"), _bcbp("ZZ7", "MUC", "LIS"), "просто QR"]
        assert tickets._boarding_legs(codes) == {"ZZ101": ("POZ", "MUC"), "ZZ7": ("MUC", "LIS")}

    def test_перевёрнутый_в_тексте_рейс_разворачивается_по_коду(self):
        """Подписи FROM/TO в текстовом слое стоят отдельно от значений —
        модель прочла рейс задом наперёд и отнесла вылет к чужому поясу."""
        read = {**FLIGHTS[1], "location_from": "Lizbona", "location_to": "Monachium", "airport_from": "LIS",
                "airport_to": "MUC", "timezone_from": "Europe/Lisbon", "timezone_to": "Europe/Berlin",
                "title": "Lizbona — Monachium, 08.12"}
        (fixed,) = tickets._tickets_of(read, [_bcbp("ZZ202", "MUC", "LIS")])
        assert (fixed["location_from"], fixed["location_to"]) == ("Monachium", "Lizbona")
        assert fixed["datetime_start"] == "2026-12-08T21:30:00+01:00", "время вылета — по поясу настоящего места вылета"
        assert fixed["title"] == "Monachium — Lizbona, 08.12", "название по перевёрнутому маршруту заменено"

    def test_верно_прочитанный_рейс_не_трогаем(self):
        (same,) = tickets._tickets_of(FLIGHTS[1], [_bcbp("ZZ202", "MUC", "LIS")])
        assert same["location_from"] == "Monachium" and same["title"] == "Monachium — Lizbona, 08.12"

    def test_код_достаётся_своему_рейсу(self):
        first, second = _bcbp("ZZ101", "POZ", "MUC"), _bcbp("ZZ202", "MUC", "LIS")
        assert tickets._assign_codes(FLIGHTS[:2], [second, first]) == [first, second]

    def test_без_номера_рейса_по_порядку_страниц(self):
        trains = [{"ticket_type": "train"}, {"ticket_type": "train"}]
        assert tickets._assign_codes(trains, ["QR-1", "QR-2"]) == ["QR-1", "QR-2"]

    def test_один_код_на_файл_общий(self):
        assert tickets._assign_codes(FLIGHTS[:2], ["QR"]) == ["QR", "QR"]

    def test_кодов_нет(self):
        assert tickets._assign_codes(FLIGHTS[:2], []) == [None, None]


class TestКарточкиВЗаметке:
    def test_карточка_документа_становится_карточками_билетов(self):
        upload_id = uuid.uuid4()
        doc = pdf_processing.serialize_document_attachment(f"/api/uploads/{upload_id}", "tickets.pdf")
        text, n = tickets._swap_cards(f"Летим!\n\n{doc}\n\nНе забыть зарядку", upload_id, ["<A>", "<B>"])
        assert n == 1 and text == "Летим!\n\n<A>\n\n<B>\n\nНе забыть зарядку"

    def test_повторное_распознавание_заменяет_прежние_карточки_этого_файла(self):
        upload_id, other_id = uuid.uuid4(), uuid.uuid4()
        old = [tickets._serialize_ticket_card(f"/api/uploads/{upload_id}", "tickets.pdf", t, None) for t in FLIGHTS[:2]]
        other = tickets._serialize_ticket_card(f"/api/uploads/{other_id}", "bus.pdf", {"ticket_type": "bus"}, None)
        text, n = tickets._swap_cards(f"{old[0]}\n\n{old[1]}\n\n{other}\n", upload_id, ["<A>", "<B>", "<C>"])
        assert n == 2 and text == f"<A>\n\n<B>\n\n<C>\n\n{other}\n", "чужой билет в той же заметке на месте"

    def test_плейсхолдер_картинки(self):
        upload_id = uuid.uuid4()
        placeholder = tickets.image_placeholder_text(upload_id)
        text, n = tickets._swap_cards(f"![](/api/uploads/{upload_id})\n\n{placeholder}\n", upload_id, ["<A>"])
        assert n == 1 and text == f"![](/api/uploads/{upload_id})\n\n<A>\n"

    def test_файла_в_заметке_нет(self):
        assert tickets._swap_cards("просто текст", uuid.uuid4(), ["<A>"]) == ("просто текст", 0)


class TestПоляЗаметки:
    def test_билеты_другого_файла_остаются(self):
        """Раньше поля последнего файла затирали предыдущий."""
        first_upload, second_upload = uuid.uuid4(), uuid.uuid4()
        legacy = {"ticket_type": "bus", "datetime_start": "2026-12-20T08:00:00", "location_from": "Lizbona",
                  "upload_id": str(first_upload), "search_keywords": "автобус", "detected_events": [{"title": "x"}]}
        new = [tickets._build_properties(second_upload, tickets._with_local_times(t), None) for t in FLIGHTS[:2]]
        merged = tickets._merge_properties(legacy, second_upload, new, "Europe/Warsaw")
        assert [t["upload_id"] for t in merged["tickets"]] == [str(second_upload)] * 2 + [str(first_upload)]
        assert merged["upload_id"] == str(second_upload) and merged["flight_number"] == "ZZ 101", "наверху — самый ранний"
        assert "авиабилет" in merged["search_keywords"] and "автобус" in merged["search_keywords"]
        assert merged["detected_events"] == [{"title": "x"}], "чужие поля заметки не тронуты"

    def test_повторное_распознавание_не_плодит_билеты(self):
        upload_id = uuid.uuid4()
        new = [tickets._build_properties(upload_id, t, None) for t in FLIGHTS]
        once = tickets._merge_properties({}, upload_id, new, "Europe/Warsaw")
        twice = tickets._merge_properties(once, upload_id, new, "Europe/Warsaw")
        assert len(twice["tickets"]) == 4


async def _reminders(user_id: uuid.UUID) -> list[Notification]:
    from app.db import async_session as real_async_session

    async with real_async_session() as db:
        rows = (await db.execute(select(Notification).where(Notification.user_id == user_id))).scalars().all()
    return sorted(rows, key=lambda n: n.trigger_at)


def _patch(monkeypatch, answer, codes=()):
    async def fake_extract(text):
        return answer

    monkeypatch.setattr(tickets, "_extract", fake_extract)
    monkeypatch.setattr(tickets, "_decode_codes", lambda upload_id, *, pdf=False: list(codes))
    monkeypatch.setattr(tickets, "_now", lambda: datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc))


async def test_квитанция_на_четыре_рейса_четыре_карточки_и_четыре_напоминания(monkeypatch):
    item_id, upload_id, user_id = await _make_real_pdf_note()
    _patch(monkeypatch, ITINERARY)
    try:
        await tickets._process(upload_id)
        from app.db import async_session as real_async_session

        async with real_async_session() as db:
            item = await db.get(Item, item_id)
            assert item.material_type == "ticket" and item.content.count("<div data-ticket-attachment ") == 4
            assert "data-doc-attachment" not in item.content
            assert item.title == "Перелёт Poznań — Lizbona — Poznań, 08–12.12"
            assert [t["flight_number"] for t in item.properties["tickets"]] == ["ZZ 101", "ZZ 202", "ZZ 203", "ZZ 102"]
            assert item.properties["flight_number"] == "ZZ 101" and item.properties["upload_id"] == str(upload_id)
            assert 'data-datetime-start="2026-12-12T07:10:00+00:00"' in item.content

        reminders = await _reminders(user_id)
        assert [n.title for n in reminders] == [f"Авиабилет: {t['title']}" for t in FLIGHTS]
        # Обратный вылет в 07:10 по Лиссабону — напоминание в 04:10 там же,
        # а не в 04:10 по Варшаве (это было бы за два часа, а не за три).
        back = reminders[2]
        assert back.trigger_at.astimezone(ZoneInfo("Europe/Lisbon")).strftime("%d.%m %H:%M") == "12.12 04:10"
        assert "Lizbona → Monachium" in back.body and "Через 3 ч" in back.body and "/zz203" in back.body
        # Пересадка 2 ч 20 мин короче трёх часов опережения: напоминаем по
        # прилёте, а не посреди первого рейса.
        last = reminders[3]
        assert last.trigger_at.astimezone(ZoneInfo("Europe/Berlin")).strftime("%H:%M") == "11:20"
        assert "Пересадка: отправление в 13:40, через 2 ч 20 мин" in last.body

        # «Распознать снова» — те же четыре карточки и те же четыре напоминания.
        await tickets._process(upload_id)
        async with real_async_session() as db:
            item = await db.get(Item, item_id)
            assert item.content.count("<div data-ticket-attachment ") == 4 and len(item.properties["tickets"]) == 4
        assert len(await _reminders(user_id)) == 4
    finally:
        await _cleanup(item_id, upload_id, user_id)


async def test_трансфер_до_аэропорта_не_сдвигает_напоминание_о_рейсе(monkeypatch):
    """Концом поездки на машине модель ставит время вылета. Напоминание о
    рейсе — по-прежнему за три часа, а не в минуту вылета. После прилёта,
    наоборот: машина через десять минут — напоминаем по прилёте."""
    item_id, upload_id, user_id = await _make_real_pdf_note()
    rides = [
        FLIGHTS[1],
        {"ticket_type": "other", "datetime_start": "2026-12-09T00:05:00", "timezone_from": "Europe/Lisbon",
         "location_from": "Lotnisko Lizbona", "location_to": "Hotel Przykładowy", "title": "Трансфер в отель"},
        {"ticket_type": "other", "datetime_start": "2026-12-12T03:30:00", "datetime_end": "2026-12-12T07:10:00",
         "timezone_from": "Europe/Lisbon", "location_from": "Hotel Przykładowy", "location_to": "Lotnisko Lizbona",
         "title": "Трансфер в аэропорт"},
        FLIGHTS[2],
    ]
    _patch(monkeypatch, {"is_ticket": True, "title": "Поездка", "tickets": rides})
    try:
        await tickets._process(upload_id)
        lisbon = ZoneInfo("Europe/Lisbon")
        when = {n.title.split(": ", 1)[1]: (n.trigger_at.astimezone(lisbon).strftime("%d.%m %H:%M"), n.body) for n in await _reminders(user_id)}
        assert when["Трансфер в отель"][0] == "08.12 23:55" and "Пересадка: отправление в 00:05, через 10 мин" in when["Трансфер в отель"][1]
        assert when["Трансфер в аэропорт"][0] == "12.12 02:30"
        assert when[FLIGHTS[2]["title"]][0] == "12.12 04:10" and "Пересадка" not in when[FLIGHTS[2]["title"]][1]
    finally:
        await _cleanup(item_id, upload_id, user_id)


async def test_два_посадочных_ответ_двумя_объектами(monkeypatch):
    """Именно этот ответ 13.12 отбрасывался целиком."""
    item_id, upload_id, user_id = await _make_real_pdf_note()
    import json

    raw = "\n".join(json.dumps(t) for t in FLIGHTS[:2])
    codes = [_bcbp("ZZ202", "MUC", "LIS"), _bcbp("ZZ101", "POZ", "MUC")]
    _patch(monkeypatch, tickets._parse_json_response(raw), codes)
    try:
        await tickets._process(upload_id)
        from app.db import async_session as real_async_session

        async with real_async_session() as db:
            item = await db.get(Item, item_id)
            assert item.material_type == "ticket" and item.content.count("<div data-ticket-attachment ") == 2
            assert [t["code"] for t in item.properties["tickets"]] == [codes[1], codes[0]], "код — своему рейсу"
            assert item.title == "Poznań — Monachium, 08.12", "общего названия нет — берём название первого билета"
        assert len(await _reminders(user_id)) == 2
    finally:
        await _cleanup(item_id, upload_id, user_id)


async def test_один_файл_в_двух_заметках_напоминает_один_раз(monkeypatch):
    """Пересланный повторно файл не дублируется в спейсе — обе заметки
    ссылаются на одну загрузку, и обе становятся билетом."""
    item_id, upload_id, user_id = await _make_real_pdf_note()
    from app.db import async_session as real_async_session

    async with real_async_session() as db:
        first = await db.get(Item, item_id)
        twin = Item(space_id=first.space_id, author_id=user_id, material_type="note", title="Пересланное", content=first.content)
        db.add(twin)
        await db.commit()
        twin_id = twin.id
    _patch(monkeypatch, ITINERARY)
    try:
        await tickets._process(upload_id)
        async with real_async_session() as db:
            for pk in (item_id, twin_id):
                assert (await db.get(Item, pk)).content.count("<div data-ticket-attachment ") == 4
        assert len(await _reminders(user_id)) == 4
    finally:
        async with real_async_session() as db:
            await db.delete(await db.get(Item, twin_id))
            await db.commit()
        await _cleanup(item_id, upload_id, user_id)


async def test_та_же_поездка_из_другого_файла_в_другой_заметке_напоминает_один_раз(monkeypatch):
    """Квитанция прислана при покупке, посадочные — перед вылетом, в
    другую заметку. Рейсы те же — напоминаний по одному. Концерт в ту же
    минуту — не тот же рейс, о нём напомним отдельно."""
    item_id, upload_id, user_id = await _make_real_pdf_note()
    from app.db import async_session as real_async_session

    async with real_async_session() as db:
        first = await db.get(Item, item_id)
        passes = Upload(space_id=first.space_id, author_id=user_id, filename="boarding.pdf", content_type="application/pdf",
                        transcription_status="done", transcript="BOARDING PASS KOWALSKI/JAN")
        db.add(passes)
        await db.flush()
        card = pdf_processing.serialize_document_attachment(f"/api/uploads/{passes.id}", "boarding.pdf")
        second = Item(space_id=first.space_id, author_id=user_id, material_type="note", title="boarding.pdf", content=f"{card}\n")
        db.add(second)
        await db.commit()
        passes_id, second_id = passes.id, second.id
    try:
        _patch(monkeypatch, ITINERARY)
        await tickets._process(upload_id)
        concert = {"ticket_type": "event", "datetime_start": FLIGHTS[1]["datetime_start"], "timezone_from": "Europe/Berlin",
                   "location_from": "Sala Przykładowa", "title": "Концерт"}
        _patch(monkeypatch, {"tickets": [*FLIGHTS[:2], concert]})
        await tickets._process(passes_id)
        async with real_async_session() as db:
            assert (await db.get(Item, second_id)).content.count("<div data-ticket-attachment ") == 3
        titles = sorted(n.title for n in await _reminders(user_id))
        assert titles == sorted([f"Авиабилет: {t['title']}" for t in FLIGHTS] + ["Билет на мероприятие: Концерт"])
    finally:
        async with real_async_session() as db:
            await db.delete(await db.get(Item, second_id))
            await db.delete(await db.get(Upload, passes_id))
            await db.commit()
        await _cleanup(item_id, upload_id, user_id)


async def test_напоминание_старого_образца_не_дублируется(monkeypatch):
    """До 13.12 у заметки было одно напоминание — на начало «общего»
    билета, без времени события в payload. После перераспознавания первый
    рейс его не повторяет, остальные три получают свои."""
    item_id, upload_id, user_id = await _make_real_pdf_note()
    from app.db import async_session as real_async_session

    async with real_async_session() as db:
        item = await db.get(Item, item_id)
        start = datetime(2026, 12, 8, 17, 5, tzinfo=ZoneInfo("Europe/Warsaw"))
        db.add(Notification(user_id=user_id, type="ticket_event", title="Авиабилет: Перелёт", body="",
                            payload={"item_id": str(item.id), "space_id": str(item.space_id), "material_type": "ticket"},
                            trigger_at=start - timedelta(hours=3)))
        await db.commit()
    _patch(monkeypatch, ITINERARY)
    try:
        await tickets._process(upload_id)
        reminders = await _reminders(user_id)
        assert [n.title for n in reminders] == ["Авиабилет: Перелёт"] + [f"Авиабилет: {t['title']}" for t in FLIGHTS[1:]]
    finally:
        await _cleanup(item_id, upload_id, user_id)


async def test_из_двух_текстов_берётся_тот_где_билетов_больше(monkeypatch):
    """Переформатированный текст потерял рейс — текстовый слой PDF полон."""
    answers = {"переформатированный": {"tickets": [FLIGHTS[0], FLIGHTS[3]]}, "слой": {"tickets": FLIGHTS}}

    async def fake_extract(text):
        return answers[text]

    monkeypatch.setattr(tickets, "_extract", fake_extract)
    data, found, declined = await tickets._best_reading(["переформатированный", "слой"], [])
    assert len(found) == 4 and data is answers["слой"] and declined is False

    answers["слой"] = {"tickets": [FLIGHTS[0], {**FLIGHTS[1], "location_to": None}]}
    _, found, _ = await tickets._best_reading(["переформатированный", "слой"], [])
    assert [t["flight_number"] for t in found] == ["ZZ 101", "ZZ 102"], "поровну полных — верим первому тексту"


async def test_один_текст_не_билет_другой_упал(monkeypatch):
    async def fake_extract(text):
        if text == "слой":
            raise RuntimeError("LLM недоступна")
        return {"is_ticket": False}

    monkeypatch.setattr(tickets, "_extract", fake_extract)
    assert await tickets._best_reading(["текст", "слой"], []) == ({"is_ticket": False}, [], True)


class TestГодКоторогоНетНаБилете:
    """На посадочном печатают «08DEC», год модель выдумывает."""

    TODAY = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    PASS = "BOARDING PASS KOWALSKI/JAN FLIGHT ZZ101 DATE: 08DEC BOARDING TIME: 16:35 GATE 23"

    def _settle(self, monkeypatch, start, text, end=None):
        monkeypatch.setattr(tickets, "_now", lambda: self.TODAY)
        fixed = tickets._settle_year({"datetime_start": start, "datetime_end": end, "title": "Poznań — Monachium"}, text)
        return fixed["datetime_start"], fixed["datetime_end"]

    def test_выдуманный_год_заменяется_ближайшим(self, monkeypatch):
        assert self._settle(monkeypatch, "2023-12-08T17:05:00", self.PASS, "2023-12-08T18:10:00") == (
            "2026-12-08T17:05:00", "2026-12-08T18:10:00")

    def test_январский_рейс_в_декабре_это_следующий_год(self, monkeypatch):
        assert self._settle(monkeypatch, "2024-01-05", "DATE: 05JAN")[0] == "2027-01-05"

    def test_вчерашний_талон_остаётся_вчерашним(self, monkeypatch):
        assert self._settle(monkeypatch, "2023-11-30T10:00:00", "DATE: 30NOV")[0] == "2026-11-30T10:00:00"

    def test_напечатанный_год_не_трогаем(self, monkeypatch):
        for text in ("Data: 08.12.2023", "DATE: 08DEC23", "8 Dec '23", "Wylot 08-12-23 17:05", "8 grudnia 23", "8 декабря 23 г."):
            assert self._settle(monkeypatch, "2023-12-08T17:05:00", text)[0] == "2023-12-08T17:05:00", text

    def test_час_вылета_и_номер_выхода_годом_не_считаются(self, monkeypatch):
        assert self._settle(monkeypatch, "2023-12-08T23:00:00", "DATE: 08DEC 23:00 GATE 23 SEAT 23A")[0] == "2026-12-08T23:00:00"

    def test_дату_в_пределах_года_оставляем_модели(self, monkeypatch):
        """Билет на фестиваль следующим летом: года на нём нет, но и
        ближайшее 10 июля — прошедшее."""
        assert self._settle(monkeypatch, "2027-07-10T19:00:00", "10 lipca, 19:00")[0] == "2027-07-10T19:00:00"

    def test_29_февраля_не_роняет_разбор(self, monkeypatch):
        assert self._settle(monkeypatch, "2024-02-29T08:00:00", "DATE: 29FEB")[0] == "2024-02-29T08:00:00"

    async def test_модель_получает_сегодняшнюю_дату(self, monkeypatch):
        seen = []

        class FakeClient:
            async def chat(self, messages, tools):
                seen.extend(messages)
                return type("R", (), {"message": type("M", (), {"content": "{}"})()})()

        monkeypatch.setattr(tickets, "_now", lambda: self.TODAY)
        monkeypatch.setattr(tickets, "get_llm_client", lambda: FakeClient())
        await tickets._extract(self.PASS)
        assert seen[-1].content.startswith("Сегодня: 2026-12-01\n\nBOARDING PASS")

    async def test_год_правится_по_тексту_который_читала_модель(self, monkeypatch):
        async def fake_extract(text):
            return {"tickets": [{**FLIGHTS[0], "datetime_start": "2023-12-08T17:05:00", "datetime_end": "2023-12-08T18:10:00"}]}

        monkeypatch.setattr(tickets, "_extract", fake_extract)
        monkeypatch.setattr(tickets, "_now", lambda: self.TODAY)
        _, found, _ = await tickets._best_reading([self.PASS], [])
        assert found[0]["datetime_start"] == "2026-12-08T17:05:00+01:00"


class TestКодСФотографии:
    """Снимок бумажного посадочного из мессенджера: код мелкий, как есть
    не читается."""

    def _reader(self, monkeypatch, min_width):
        sizes = []

        def fake_read(img, **kwargs):
            sizes.append(img.size)
            return [type("R", (), {"text": "M1KOWALSKI/JAN"})()] if img.width >= min_width else []

        monkeypatch.setattr(tickets.zxingcpp, "read_barcodes", fake_read)
        return sizes

    def test_читается_с_первого_раза_без_увеличения(self, monkeypatch):
        sizes = self._reader(monkeypatch, 100)
        assert tickets._read_codes(Image.new("RGB", (1280, 720), "white")) == ["M1KOWALSKI/JAN"]
        assert sizes == [(1280, 720)]

    def test_не_прочитался_пробуем_увеличенный(self, monkeypatch):
        sizes = self._reader(monkeypatch, 2000)
        assert tickets._read_codes(Image.new("RGB", (1280, 720), "white")) == ["M1KOWALSKI/JAN"]
        assert sizes == [(1280, 720), (2560, 1440)]

    def test_большой_снимок_не_раздуваем(self, monkeypatch):
        sizes = self._reader(monkeypatch, 10**6)
        assert tickets._read_codes(Image.new("L", (4000, 3000))) == []
        assert sizes == [(4000, 3000)]


def test_досылка_в_telegram_говорит_о_считанном_коде():
    upload_id = uuid.uuid4()
    upload = Upload(id=upload_id, filename="pass.jpg", content_type="image/jpeg", transcription_status="done")

    def text(codes):
        listed = [tickets._build_properties(upload_id, tickets._with_local_times(t), c) for t, c in zip(FLIGHTS, codes)]
        item = Item(title="Перелёт", material_type="ticket", content="",
                    properties=tickets._merge_properties({}, upload_id, listed, "Europe/Warsaw"))
        return telegram_followup.compose(upload, item)

    hint = "Код считан — откройте и нажмите «Предъявить билет»."
    assert text(["M1KOWALSKI/JAN"]).endswith(f"Poznań → Monachium\n{hint}")
    assert text([None, "M1KOWALSKI/JAN"]).endswith(f"Monachium → Lizbona\n{hint}")
    assert "Код" not in text([None])


def test_досылка_в_telegram_называет_каждый_рейс():
    upload_id = uuid.uuid4()
    listed = [tickets._build_properties(upload_id, tickets._with_local_times(t), None) for t in FLIGHTS[:2]]
    item = Item(title="Перелёт Poznań — Lizbona", material_type="ticket", content="",
                properties=tickets._merge_properties({}, upload_id, listed, "Europe/Warsaw"))
    upload = Upload(id=upload_id, filename="tickets.pdf", content_type="application/pdf", transcription_status="done")
    assert telegram_followup.compose(upload, item) == (
        "🎫 Билеты (2): «Перелёт Poznań — Lizbona»\n"
        "• 08.12.2026, 17:05 · Poznań → Monachium\n"
        "• 08.12.2026, 21:30 · Monachium → Lizbona"
    )


def test_досылка_в_telegram_подписывает_чужой_пояс():
    """Время в досылке — как на билете, по месту отправления. Рейс из
    другого пояса без подписи читается как домашнее время; домашний рейс
    подписи не получает — она была бы шумом в каждой досылке."""
    upload_id = uuid.uuid4()
    listed = [tickets._build_properties(upload_id, tickets._with_local_times(t), None) for t in FLIGHTS[1:3]]
    item = Item(title="Перелёт", material_type="ticket", content="",
                properties=tickets._merge_properties({}, upload_id, listed, "Europe/Warsaw"))
    upload = Upload(id=upload_id, filename="tickets.pdf", content_type="application/pdf", transcription_status="done")
    assert telegram_followup.compose(upload, item, tz_name="Europe/Warsaw") == (
        "🎫 Билеты (2): «Перелёт»\n"
        "• 08.12.2026, 21:30 · Monachium → Lizbona\n"
        "• 12.12.2026, 07:10 (UTC) · Lizbona → Monachium"
    )
    # Тот же файл у человека, живущего в поясе Лиссабона: подпись нужна
    # уже другому рейсу.
    assert telegram_followup.compose(upload, item, tz_name="Europe/Lisbon") == (
        "🎫 Билеты (2): «Перелёт»\n"
        "• 08.12.2026, 21:30 (UTC+1) · Monachium → Lizbona\n"
        "• 12.12.2026, 07:10 · Lizbona → Monachium"
    )


def test_подпись_пояса_в_досылке():
    from datetime import datetime as dt

    assert telegram_followup._zone_label(dt.fromisoformat("2026-12-08T09:10:00+05:00")) == "UTC+5"
    assert telegram_followup._zone_label(dt.fromisoformat("2026-12-08T09:10:00-03:30")) == "UTC−3:30"
    assert telegram_followup._ticket_when("2026-12-08") == "08.12.2026"
    assert telegram_followup._ticket_when("2026-12-08T09:10:00") == "08.12.2026, 09:10"
