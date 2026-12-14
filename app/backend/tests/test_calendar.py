async def test_event_ics_requires_auth(client):
    r = await client.get("/api/calendar/event.ics", params={"title": "T", "start": "2026-01-01T10:00:00", "end": "2026-01-01T11:00:00"})
    assert r.status_code == 401


async def test_event_ics_generated(auth_client):
    r = await auth_client.get(
        "/api/calendar/event.ics",
        params={
            "title": "Встреча; важная, срочно",
            "start": "2026-01-01T10:00:00",
            "end": "2026-01-01T11:00:00",
            "location": "Офис",
        },
    )
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/calendar")
    body = r.text
    assert "BEGIN:VCALENDAR" in body
    assert "SUMMARY:Встреча\\; важная\\, срочно" in body
    assert "DTSTART:20260101T100000" in body


async def test_event_ics_all_day(auth_client):
    r = await auth_client.get(
        "/api/calendar/event.ics",
        params={"title": "T", "start": "2026-01-01", "end": "2026-01-02", "all_day": "true"},
    )
    assert r.status_code == 200
    assert "DTSTART;VALUE=DATE:20260101" in r.text


async def test_event_ics_время_со_смещением_уходит_настоящим_моментом(auth_client):
    """Билет хранит время местным, со смещением: вылет — по часам города
    вылета, прилёт — по часам города прилёта. В календарь должен попасть
    настоящий момент, а не цифры с билета: иначе телефон читает их как
    своё время, и рейс из другого пояса сдвигается на разницу поясов."""
    r = await auth_client.get(
        "/api/calendar/event.ics",
        params={
            "title": "Lizbona → Poznań",
            "start": "2026-12-08T21:30:00+00:00",
            "end": "2026-12-09T01:55:00+01:00",
        },
    )
    assert r.status_code == 200
    assert "DTSTART:20261208T213000Z" in r.text
    assert "DTEND:20261209T005500Z" in r.text


async def test_event_ics_смещение_вперёд_от_utc(auth_client):
    r = await auth_client.get(
        "/api/calendar/event.ics",
        params={"title": "T", "start": "2026-12-08T09:10:00+05:00", "end": "2026-12-08T08:20:00+01:00"},
    )
    assert "DTSTART:20261208T041000Z" in r.text
    assert "DTEND:20261208T072000Z" in r.text
