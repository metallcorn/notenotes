"""Тело запроса, пока его принимают: куда оно ложится и когда его не
принимать вовсе.

Два найденных на живом случае свойства загрузки файлов, оба — следствие
того, что FastAPI разбирает multipart целиком ДО вызова обработчика:

1. Файл складывался во временный каталог процесса, то есть на системный
   диск контейнера. Он не зашифрован, в отличие от тома с загрузками:
   расшифрованное содержимое вложения на время приёма лежало там, где ему
   лежать не положено (CLAUDE.md: данные — на LUKS-томе).
2. Отказ «файл больше лимита» приходил после того, как файл принят до
   последнего байта: человек минуту-две ждал загрузку, которая была
   обречена с первой секунды.

Позже сюда же легли два свойства того же рода:

3. Тело читалось до проверки входа: незнакомец мог заставить сервер
   принять и записать на диск сотни мегабайт, прежде чем услышать «не
   авторизован».
4. Каталог загрузок был открыт на чтение любому пользователю внутри
   контейнера — в том числе тому, от имени которого исполняется код
   ассистента (tools/python_sandbox.py).
"""
import logging
import shutil
import tempfile
import time
from pathlib import Path

from starlette.requests import HTTPConnection
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import get_settings
from app.security import decode_session_token

logger = logging.getLogger(__name__)

_INCOMING_DIRNAME = ".incoming"

# Самый большой разрешённый файл — видео/аудио, 300 МБ. Число повторено
# из routers/uploads.py::MAX_UPLOAD_BYTES нарочно, а не импортировано:
# этот модуль подключается раньше роутеров, а те тянут полприложения.
# Равенство двух чисел держит тест (tests/test_incoming.py).
MAX_BODY_BYTES = 300 * 1024 * 1024
# Обёртка multipart вокруг файла: границы, заголовки части, имя файла.
_ENVELOPE_SLACK_BYTES = 1024 * 1024

# Без сессии — столько. Вход, регистрация, OAuth, разблокировка публичной
# ссылки — это килобайты; всё, что крупнее, обработчик всё равно отверг бы,
# но уже приняв тело целиком.
ANONYMOUS_BODY_BYTES = 1024 * 1024
# Кому без сессии положено больше. Новый адрес, принимающий тело без
# входа, сюда сам не попадёт — за этим следит тест
# (tests/test_incoming.py::test_every_sessionless_endpoint_is_accounted_for).
_ANONYMOUS_LIMITS = {
    # Отзыв можно отправить с экрана входа, снимок экрана — до 15 МБ
    # (routers/feedback.py).
    "/api/feedback": 16 * 1024 * 1024,
    # Письмо с вложениями: подпись отправителя лежит в самом теле, и
    # проверить её, не прочитав тело, нельзя. Почтовый сервис больше
    # 25 МБ не принимает; запас — на текст письма в нескольких видах.
    "/api/mail/webhook": 40 * 1024 * 1024,
}
# Эти сами проверяют пропуск по заголовкам до того, как читать тело
# (routers/mcp.py, routers/telegram.py) — сессии у них нет по устройству.
_SELF_CHECKING_PATHS = frozenset({"/api/mcp", "/api/telegram/webhook"})


def incoming_dir() -> Path:
    return Path(get_settings().upload_dir) / _INCOMING_DIRNAME


def close_upload_dir() -> None:
    """Каталог загрузок — только процессу приложения.

    Код из run_python исполняется от отдельного непривилегированного
    пользователя, но в том же контейнере. При правах 755 на каталоге он
    мог перечислить и прочитать файлы любого спейса: ассистенту достаточно
    было бы прочитать заметку или письмо с подброшенной инструкцией.
    Закрытого каталога хватает — без права входа в него права на сами
    файлы уже ничего не значат, и перебирать их при каждом старте незачем.
    """
    path = Path(get_settings().upload_dir)
    try:
        path.mkdir(parents=True, exist_ok=True)
        path.chmod(0o700)
    except OSError:
        logger.exception("Не удалось закрыть %s от посторонних пользователей контейнера", path)


def use_encrypted_tempdir() -> None:
    """Временные файлы процесса — на том же томе, что и загрузки.

    Подменяется каталог по умолчанию для всего tempfile, а не только для
    multipart: Starlette не даёт указать, куда складывать тело, а
    извлечённая из видео звуковая дорожка (transcription.py) — такое же
    содержимое пользователя, как и сам файл.
    """
    path = incoming_dir()
    try:
        path.mkdir(parents=True, exist_ok=True)
        path.chmod(0o700)
    except OSError:
        # Каталога загрузок нет или он не наш — остаёмся на прежнем
        # поведении, но не молча.
        logger.exception("Не удалось завести %s — временные файлы останутся в системном каталоге", path)
        return
    tempfile.tempdir = str(path)


# Старше этого — точно не чья-то идущая работа: самая долгая (звуковая
# дорожка из 300-мегабайтного видео) укладывается в минуты.
_STALE_AFTER_SECONDS = 6 * 3600


def clear_stale() -> None:
    """Остатки убитого процесса: именованные временные каталоги, которые
    он не успел убрать за собой. Мусор, а не утечка — том тот же.

    По возрасту, а не «всё, что есть»: в этом же каталоге может идти
    работа соседнего процесса (разовый запуск из docker exec, прогон
    тестов), и сносить её из-под него нельзя.
    """
    path = incoming_dir()
    if not path.is_dir():
        return
    cutoff = time.time() - _STALE_AFTER_SECONDS
    for entry in path.iterdir():
        try:
            if entry.lstat().st_mtime > cutoff:
                continue
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()
        except OSError:
            logger.warning("Не удалось убрать %s", entry)


class _BodyTooLarge(Exception):
    pass


class BodySizeGate:
    """Отказывает в теле запроса до того, как оно принято.

    Два предела. Общий — самый большой разрешённый файл: крупнее не
    принимается ни от кого (413). И предел для запроса без сессии: тело
    FastAPI разбирает до вызова обработчика, то есть до проверки входа, и
    без этого предела незнакомец мог бы заставить сервер записать на диск
    сотни мегабайт, чтобы в конце услышать «не авторизован». Теперь он
    слышит это сразу (401) — тот же ответ, что дал бы обработчик.

    Сессия здесь проверяется только по подписи куки, без похода в базу:
    этого достаточно, чтобы отсечь незнакомцев, а окончательное решение
    по-прежнему за обработчиком.

    По заголовку Content-Length — сразу, не прочитав ни байта тела: это
    путь браузера. Тело без объявленной длины (chunked) считается по
    ходу приёма и обрывается на пределе.

    Точный предел для конкретного файла (300 МБ видео, 20 МБ остальное)
    по-прежнему проверяет обработчик: тип файла записан внутри тела, и
    до его чтения сервер его не знает. Заранее об этом пределе говорит
    интерфейс (lib/uploadLimits.ts).
    """

    def __init__(self, app: ASGIApp, max_bytes: int | None = None) -> None:
        self.app = app
        self.max_bytes = max_bytes if max_bytes is not None else MAX_BODY_BYTES + _ENVELOPE_SLACK_BYTES

    def _allowance(self, scope: Scope) -> int:
        """Сколько тела принять от этого запроса, не спрашивая обработчик."""
        path = scope["path"]
        if path in _SELF_CHECKING_PATHS or _has_session(scope):
            return self.max_bytes
        return min(_ANONYMOUS_LIMITS.get(path, ANONYMOUS_BODY_BYTES), self.max_bytes)

    def _refusal(self, size: int, allowance: int) -> JSONResponse | None:
        if size > self.max_bytes:
            megabytes = MAX_BODY_BYTES // (1024 * 1024)
            return JSONResponse({"detail": f"Файл больше {megabytes} МБ"}, status_code=413)
        if size > allowance:
            return JSONResponse({"detail": "Не авторизован"}, status_code=401)
        return None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["method"] not in ("POST", "PUT", "PATCH")
            or not scope["path"].startswith("/api/")
        ):
            await self.app(scope, receive, send)
            return

        allowance = self._allowance(scope)
        declared = _content_length(scope)
        refusal = self._refusal(declared, allowance) if declared is not None else None
        if refusal is not None:
            await refusal(scope, receive, send)
            return

        received = 0
        response_started = False

        async def counting_receive() -> Message:
            nonlocal received, refusal
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                refusal = self._refusal(received, allowance)
                if refusal is not None:
                    raise _BodyTooLarge
            return message

        async def guarded_send(message: Message) -> None:
            nonlocal response_started
            if refusal is not None:
                # FastAPI превращает сбой чтения тела в свой 400 «ошибка
                # разбора» — человеку нужен настоящий повод, его шлём ниже.
                return
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, counting_receive, guarded_send)
        except _BodyTooLarge:
            pass
        if refusal is not None and not response_started:
            await refusal(scope, receive, send)


def _has_session(scope: Scope) -> bool:
    token = HTTPConnection(scope).cookies.get(get_settings().session_cookie_name)
    return bool(token) and decode_session_token(token) is not None


def _content_length(scope: Scope) -> int | None:
    for name, value in scope["headers"]:
        if name == b"content-length":
            try:
                return int(value)
            except ValueError:
                return None
    return None
