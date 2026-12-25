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


async def test_oversized_upload_refused_before_body_is_read(auth_client):
    """Отказ приходит по заголовку длины — тело при этом не читается."""
    client = auth_client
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


async def test_stranger_is_refused_before_body_is_read(client):
    """Без сессии тело крупнее пары килобайт формы входа не читается:
    раньше «не авторизован» приходило после того, как файл принят целиком."""
    chunks_sent = 0

    async def body():
        nonlocal chunks_sent
        for _ in range(8):
            chunks_sent += 1
            yield b"x" * 1024

    r = await client.post(
        "/api/uploads?space_id=00000000-0000-0000-0000-000000000000",
        content=body(),
        headers={"Content-Type": "multipart/form-data; boundary=x", "Content-Length": str(50 * 1024 * 1024)},
    )
    assert r.status_code == 401
    assert chunks_sent == 0


async def test_forged_session_counts_as_no_session(client):
    client.cookies.set("notenotes_session", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.podpis-zmyslony")
    r = await client.post(
        "/api/uploads?space_id=00000000-0000-0000-0000-000000000000",
        content=b"",
        headers={"Content-Type": "multipart/form-data; boundary=x", "Content-Length": str(50 * 1024 * 1024)},
    )
    assert r.status_code == 401


async def test_signed_in_upload_passes_the_gate(auth_client):
    # Тот же размер, что у незнакомца выше, — с сессией ворота пропускают,
    # и отвечает уже обработчик (спейса с таким id нет).
    r = await auth_client.post(
        "/api/uploads?space_id=00000000-0000-0000-0000-000000000000",
        files={"file": ("film.mp4", b"x" * (2 * 1024 * 1024), "video/mp4")},
    )
    assert r.status_code == 404


async def test_sessionless_endpoints_keep_their_own_allowance():
    """Отзыв с экрана входа и письмо приходят без сессии и крупнее
    обычного предела; MCP и Telegram проверяют пропуск сами."""
    two_mb = b"x" * (2 * 1024 * 1024)
    async with AsyncClient(transport=ASGITransport(app=_echo_app(incoming.MAX_BODY_BYTES)), base_url="https://test") as c:
        for path in ("/api/feedback", "/api/mail/webhook", "/api/mcp", "/api/telegram/webhook"):
            r = await c.post(path, content=two_mb)
            assert (r.status_code, r.text) == (200, str(len(two_mb))), path

        r = await c.post("/api/echo", content=two_mb)
        assert r.status_code == 401

        # И у исключений предел свой, а не общий.
        r = await c.post("/api/feedback", content=b"x", headers={"Content-Length": str(17 * 1024 * 1024)})
        assert r.status_code == 401
        r = await c.post("/api/mail/webhook", content=b"x", headers={"Content-Length": str(41 * 1024 * 1024)})
        assert r.status_code == 401


def _walk_routes(routes):
    for route in routes:
        included = getattr(route, "original_router", None)
        if included is not None:
            yield from _walk_routes(included.routes)
        else:
            yield route


def _requires_session(dependant) -> bool:
    from app.deps import get_current_user

    return dependant.call is get_current_user or any(_requires_session(d) for d in dependant.dependencies)


def test_every_sessionless_endpoint_is_accounted_for():
    """Новый адрес, принимающий запись без входа, должен попасть сюда
    осознанно: либо ему хватает общего предела для незнакомцев, либо у
    него свой предел в incoming.py. Иначе он молча получит 1 МБ — и, если
    ему нужно больше, сломается только на живом письме или файле."""
    from app.main import app

    small_is_enough = {
        "/api/auth/register",
        "/api/auth/login",
        "/api/auth/logout",
        "/api/auth/telegram-miniapp",
        "/api/public/{token}/unlock",
        "/api/debug-log",
        "/api/oauth/register",
        "/api/oauth/authorize",
        "/api/oauth/token",
    }
    sessionless = {
        route.path
        for route in _walk_routes(app.routes)
        if getattr(route, "dependant", None) is not None
        and (getattr(route, "methods", None) or set()) & {"POST", "PUT", "PATCH"}
        and not _requires_session(route.dependant)
    }
    assert sessionless == small_is_enough | set(incoming._ANONYMOUS_LIMITS) | incoming._SELF_CHECKING_PATHS


def _echo_app(max_bytes: int) -> Starlette:
    async def swallow(request: Request) -> PlainTextResponse:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
        return PlainTextResponse(str(total))

    paths = ["/api/echo", "/other", "/api/feedback", "/api/mail/webhook", "/api/mcp", "/api/telegram/webhook"]
    inner = Starlette(routes=[Route(path, swallow, methods=["POST"]) for path in paths])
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


def test_upload_dir_is_closed_to_other_users():
    upload_dir = Path(get_settings().upload_dir)
    upload_dir.chmod(0o755)
    incoming.close_upload_dir()
    assert upload_dir.stat().st_mode & 0o777 == 0o700
