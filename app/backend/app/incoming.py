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
"""
import logging
import shutil
import tempfile
import time
from pathlib import Path

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_INCOMING_DIRNAME = ".incoming"

# Самый большой разрешённый файл — видео/аудио, 300 МБ. Число повторено
# из routers/uploads.py::MAX_UPLOAD_BYTES нарочно, а не импортировано:
# этот модуль подключается раньше роутеров, а те тянут полприложения.
# Равенство двух чисел держит тест (tests/test_incoming.py).
MAX_BODY_BYTES = 300 * 1024 * 1024
# Обёртка multipart вокруг файла: границы, заголовки части, имя файла.
_ENVELOPE_SLACK_BYTES = 1024 * 1024


def incoming_dir() -> Path:
    return Path(get_settings().upload_dir) / _INCOMING_DIRNAME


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
    """Отказывает в запросе крупнее самого большого разрешённого файла.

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

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["method"] not in ("POST", "PUT", "PATCH")
            or not scope["path"].startswith("/api/")
        ):
            await self.app(scope, receive, send)
            return

        declared = _content_length(scope)
        if declared is not None and declared > self.max_bytes:
            await self._refuse(scope, receive, send)
            return

        received = 0
        rejected = False
        response_started = False

        async def counting_receive() -> Message:
            nonlocal received, rejected
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    rejected = True
                    raise _BodyTooLarge
            return message

        async def guarded_send(message: Message) -> None:
            nonlocal response_started
            if rejected:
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
        if rejected and not response_started:
            await self._refuse(scope, receive, send)

    async def _refuse(self, scope: Scope, receive: Receive, send: Send) -> None:
        megabytes = MAX_BODY_BYTES // (1024 * 1024)
        response = JSONResponse({"detail": f"Файл больше {megabytes} МБ"}, status_code=413)
        await response(scope, receive, send)


def _content_length(scope: Scope) -> int | None:
    for name, value in scope["headers"]:
        if name == b"content-length":
            try:
                return int(value)
            except ValueError:
                return None
    return None
