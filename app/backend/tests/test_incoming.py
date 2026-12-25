"""Приём тела запроса: куда ложится и когда в нём отказывают (app/incoming.py)."""
import tempfile
import time
from pathlib import Path

from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from app import incoming
from app.core.config import get_settings
from app.routers.uploads import MAX_UPLOAD_BYTES


def test_gate_limit_matches_upload_limit():
    # Число в incoming.py повторено, а не импортировано — разойтись им нельзя.
    assert incoming.MAX_BODY_BYTES == MAX_UPLOAD_BYTES


def test_temp_files_live_next_to_uploads():
    """Тело multipart-запроса Starlette складывает во временный файл —
    он должен оказаться на томе с загрузками, а не на системном диске."""
    expected = Path(get_settings().upload_dir) / ".incoming"
    assert Path(tempfile.gettempdir()) == expected
    with tempfile.SpooledTemporaryFile(max_size=16) as spooled:
        spooled.write(b"x" * 64)  # перевалило за порог — ушло на диск
        assert spooled._rolled
    with tempfile.NamedTemporaryFile() as named:
        assert Path(named.name).parent == expected


def test_clear_stale_removes_only_old_leftovers():
    base = incoming.incoming_dir()
    old_dir = base / "transcribe-leftover"
    old_dir.mkdir()
    (old_dir / "audio.mp3").write_bytes(b"x")
    fresh = base / "transcribe-running"
    fresh.mkdir()
    long_ago = time.time() - 24 * 3600
    import os

    os.utime(old_dir, (long_ago, long_ago))
    try:
        incoming.clear_stale()
        assert not old_dir.exists()
        assert fresh.exists()
    finally:
        fresh.rmdir()


async def test_oversized_upload_refused_before_body_is_read(client):
    """Отказ приходит по заголовку длины — тело при этом не читается."""
    chunks_sent = 0

    async def body():
        nonlocal chunks_sent
        for _ in range(8):
            chunks_sent += 1
            yield b"x" * 1024

    r = await client.post(
        "/api/uploads?space_id=00000000-0000-0000-0000-000000000000",
        content=body(),
        headers={
            "Content-Type": "multipart/form-data; boundary=x",
            "Content-Length": str(MAX_UPLOAD_BYTES + 5 * 1024 * 1024),
        },
    )
    assert r.status_code == 413
    assert "300" in r.json()["detail"]
    assert chunks_sent == 0


async def test_request_just_under_limit_passes_the_gate(client):
    # Объявленная длина в пределах — ворота пропускают, дальше обычный
    # отказ в доступе (сессии нет), а не 413.
    r = await client.post(
        "/api/uploads?space_id=00000000-0000-0000-0000-000000000000",
        files={"file": ("small.bin", b"x" * 1024, "application/octet-stream")},
    )
    assert r.status_code == 401


def _echo_app(max_bytes: int) -> Starlette:
    async def swallow(request: Request) -> PlainTextResponse:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
        return PlainTextResponse(str(total))

    inner = Starlette(routes=[Route("/api/echo", swallow, methods=["POST"]), Route("/other", swallow, methods=["POST"])])
    return incoming.BodySizeGate(inner, max_bytes=max_bytes)


async def test_body_without_declared_length_is_cut_at_the_limit():
    """Chunked-запрос длину не объявляет — считается по ходу приёма."""
    sent = 0

    async def body():
        nonlocal sent
        for _ in range(100):
            sent += 1
            yield b"x" * 1024

    async with AsyncClient(transport=ASGITransport(app=_echo_app(10 * 1024)), base_url="https://test") as c:
        r = await c.post("/api/echo", content=body())
        assert r.status_code == 413
        assert sent < 100

        r = await c.post("/api/echo", content=b"x" * 2048)
        assert r.status_code == 200
        assert r.text == "2048"

        # Не API — ворота не вмешиваются.
        r = await c.post("/other", content=b"x" * 20 * 1024)
        assert r.status_code == 200
