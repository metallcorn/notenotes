"""Страница за сохранённой ссылкой: прочитать и выписать главное в заметку.

Жалоба владельца (19.12): переслал боту ссылку на анонс концерта — в базе
осталась карточка сайта с заголовком и ничего больше. Ни даты, ни места,
ни условий входа: всё это было на странице, а страницу никто не открывал
(карточка берёт только <head>, app/link_preview.py). Автотеггер при этом
разбирал один заголовок и поставил событию дату, которой в нём не было.

Заметка, в которой кроме ссылки почти ничего нет, встаёт сюда в очередь.
Воркер читает страницу тем же безопасным загрузчиком, что и инструмент
read_website, просит модель выписать сведения (что, когда, где, условия)
и дописывает их в конец заметки цитатой с пометкой «выписано
автоматически»: текст человека не меняется, блок виден, ищется поиском,
его читают автотеггер и чат заметки, и его можно стереть как любой абзац.
Версия до дописывания сохраняется в истории.

Автотеггер такую заметку не трогает, пока страница не прочитана
(is_pending), и запускается отсюда сам — уже по тексту со сведениями.
Боту итог досылается ответом на исходное сообщение, как после
распознавания файла (app/telegram_followup.py).

Очередь в памяти процесса: перезапуск посреди чтения оставит заметку как
раньше — с одной ссылкой.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
import re
import uuid
from dataclasses import dataclass
from urllib.parse import urlsplit

from app import collab, read_website, realtime
from app.attachment_text import referenced_upload_ids
from app.core.config import get_settings
from app.db import async_session
from app.embeddings import enqueue_embedding
from app.llm.base import Message
from app.llm.factory import get_llm_client
from app.models import Item, ItemVersion, User

logger = logging.getLogger(__name__)

# По этой строке блок узнаётся в заметке: второй раз не дописываем.
# Редактор, сохраняя заметку, пишет курсив звёздочками, а не
# подчёркиванием, — узнаём оба вида (то же у шапки пересылки ниже).
BLOCK_MARK = "🔗 _Со страницы"
_BLOCK_RE = re.compile(r"🔗 [_*]Со страницы ")

# Сколько своего текста может быть в заметке, чтобы считать её «просто
# ссылкой»: заголовок и строка-другая подписи. Длинный пост со ссылкой в
# конце сам рассказывает, о чём он.
_MAX_OWN_CHARS = 400
_MAX_PAGE_CHARS = 6000
_MAX_FACTS = 6
_MAX_SUMMARY_CHARS = 320
_MAX_LABEL_CHARS = 30
_MAX_VALUE_CHARS = 220
_DIGEST_TIMEOUT_SECONDS = 60.0
_AUTOTAG_TIMEOUT_SECONDS = 60.0
_FOLLOWUP_FACTS = 4

_FORWARD_HEADER_RE = re.compile(r"^[_*]Переслано из Telegram[^\n]*[_*][ \t]*$", re.MULTILINE)
_PREVIEW_RE = re.compile(r'<a href="([^"]+)" data-linkpreview></a>')
_MD_LINK_RE = re.compile(r"\[([^\]]*)\]\((https?://[^\s)]+)\)")
_URL_RE = re.compile(r"https?://[^\s<>\"')\]]+")
_TAG_RE = re.compile(r"<[^>]+>")
_MARKUP_RE = re.compile(r"[*_#>`~|\\-]+")
_NUMBER_RE = re.compile(r"\d+")
# Ссылки на сам Telegram — подпись канала под постом («подписаться»), а
# не то, ради чего пост сохранили.
_TELEGRAM_HOSTS = ("t.me", "telegram.me", "telegram.org")

_PROMPT = (
    "Пользователь сохранил ссылку. Ниже — текст страницы по ней. Выпиши "
    "то, ради чего страницу стоит открывать, и ответь ТОЛЬКО одним "
    "JSON-объектом, без markdown-ограждений и пояснений:\n"
    '{"summary": "одно-два предложения: о чём страница, по существу", '
    '"facts": [{"label": "Когда", "value": "..."}]}\n\n'
    f"facts — до {_MAX_FACTS} конкретных сведений, которые нужны, чтобы "
    "этим воспользоваться: когда (дата и время), где (место, адрес), "
    "сколько стоит и условия входа, что надо сделать заранее "
    "(регистрация, билеты, срок), кто участвует, контакты. label — одно-два "
    "слова. Порядок — от самого важного.\n"
    "Только то, что прямо написано на странице. Даты, время, цены и адреса "
    "переноси точно как на странице: ничего не досчитывай и не "
    "додумывай; чего на странице нет — того нет и в ответе. Меню сайта, "
    "рекламу, призывы подписаться и списки других материалов пропускай. "
    "Ссылок в ответ не вставляй.\n"
    "Пиши по-русски; названия, имена и адреса оставляй как на странице.\n"
    "Если содержательного текста на странице нет (заглушка, форма входа, "
    'проверка «вы не робот», одно меню) — {"summary": "", "facts": []}.'
)


@dataclass
class Digest:
    summary: str
    facts: list[tuple[str, str]]


@dataclass
class _Job:
    item_id: uuid.UUID
    chat_id: int | None = None
    reply_to: int | None = None


_queue: "asyncio.Queue[uuid.UUID]" = asyncio.Queue()
_jobs: dict[uuid.UUID, _Job] = {}


def available() -> bool:
    return bool(get_settings().llm_api_key)


def is_pending(item_id: uuid.UUID) -> bool:
    """Страницу этой заметки ещё читают — разбирать заметку рано."""
    return item_id in _jobs


def sole_link(content: str) -> str | None:
    """Адрес страницы, если заметка — по сути одна ссылка. None — если
    ссылок нет или несколько, своего текста много, есть вложения (у них
    своё распознавание и своя досылка) или страница уже выписана."""
    if not content or _BLOCK_RE.search(content) or referenced_upload_ids(content):
        return None
    urls: list[str] = []
    for raw in (
        [html.unescape(u) for u in _PREVIEW_RE.findall(content)]
        + [u for _, u in _MD_LINK_RE.findall(content)]
        + _URL_RE.findall(_PREVIEW_RE.sub(" ", _MD_LINK_RE.sub(" ", content)))
    ):
        url = raw.rstrip(".,;:!?")
        host = (urlsplit(url).hostname or "").lower()
        if not host or host in _TELEGRAM_HOSTS or host.endswith(".t.me"):
            continue
        if url not in urls:
            urls.append(url)
    if len(urls) != 1:
        return None
    own = _FORWARD_HEADER_RE.sub(" ", content)
    own = _PREVIEW_RE.sub(" ", own)
    own = _MD_LINK_RE.sub(lambda m: m.group(1), own)
    own = _URL_RE.sub(" ", own)
    own = _MARKUP_RE.sub(" ", _TAG_RE.sub(" ", own))
    if len(" ".join(own.split())) > _MAX_OWN_CHARS:
        return None
    return urls[0]


def enqueue(item_id: uuid.UUID) -> bool:
    """Поставить заметку в очередь. Звать сразу после сохранения, до
    любого await: автотеггер уже стоит в своей очереди и должен увидеть
    is_pending раньше, чем возьмётся за заметку."""
    if not available() or item_id in _jobs:
        return False
    _jobs[item_id] = _Job(item_id=item_id)
    _queue.put_nowait(item_id)
    return True


def attach_chat(item_id: uuid.UUID, chat_id: int, reply_to: int | None = None) -> bool:
    """Бот просит дослать итог в чат. False — ждать нечего (страницу не
    читают или уже прочитали), обещать досылку не надо."""
    job = _jobs.get(item_id)
    if job is None:
        return False
    job.chat_id = chat_id
    job.reply_to = reply_to
    return True


def _clean(value: object, limit: int) -> str:
    """Ответ модели — будущий Markdown заметки. Угловые скобки убираем
    (редактор разбирает HTML в тексте), ссылки тоже: адрес страницы в
    заметке уже есть, а чужая страница не должна дописывать в неё свои."""
    text = _URL_RE.sub("", str(value or ""))
    text = text.replace("<", "").replace(">", "")
    return " ".join(text.split())[:limit].strip()


def _grounded(text: str, page_numbers: set[str]) -> bool:
    """Каждое число в выписке должно стоять на странице. Модель, которой
    не хватило даты, охотно ставит правдоподобную — такую строку лучше
    потерять, чем записать."""
    return all(n in page_numbers for n in _NUMBER_RE.findall(text))


def parse_digest(raw: str, page_text: str) -> Digest | None:
    raw = raw.strip()
    if raw.startswith("```"):
        raw = raw.strip("`")
        if raw.startswith("json"):
            raw = raw[4:]
        raw = raw.strip()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("Не удалось разобрать выписку со страницы: %r", raw[:200])
        return None
    if not isinstance(parsed, dict):
        return None
    page_numbers = set(_NUMBER_RE.findall(page_text))
    summary = _clean(parsed.get("summary"), _MAX_SUMMARY_CHARS)
    if not _grounded(summary, page_numbers):
        summary = ""
    facts: list[tuple[str, str]] = []
    entries = parsed.get("facts")
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue
        label = _clean(entry.get("label"), _MAX_LABEL_CHARS).rstrip(":")
        value = _clean(entry.get("value"), _MAX_VALUE_CHARS)
        if not label or not value or not _grounded(value, page_numbers):
            continue
        facts.append((label, value))
        if len(facts) == _MAX_FACTS:
            break
    if not summary and not facts:
        return None
    return Digest(summary=summary, facts=facts)


async def digest_page(page: dict) -> Digest | None:
    """Выписка со страницы (результат read_website.fetch). None — выписывать
    нечего или модель ответила не по форме."""
    text = str(page.get("text") or "")[:_MAX_PAGE_CHARS]
    if not text.strip() or not available():
        return None
    title = str(page.get("title") or "").strip()
    response = await get_llm_client().chat(
        [
            Message(role="system", content=_PROMPT),
            Message(role="user", content=f"{title}\n\n{text}" if title else text),
        ],
        [],
    )
    return parse_digest(response.message.content or "", f"{title}\n{text}")


def _site(url: str) -> str:
    host = (urlsplit(url).hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def render_block(url: str, digest: Digest) -> str:
    """Блок для заметки: цитата, чтобы выписанное со страницы отличалось
    от написанного человеком."""
    lines = [f"{BLOCK_MARK} {_site(url)} — выписано автоматически_"]
    if digest.summary:
        lines += ["", digest.summary]
    if digest.facts:
        lines.append("")
        lines += [f"- **{label}:** {value}" for label, value in digest.facts]
    return "\n".join(f"> {line}" if line else ">" for line in lines)


def followup_text(digest: Digest | None, events: str = "") -> str:
    """Досылка в Telegram: что выписано — коротко, целиком оно в заметке."""
    if digest is None:
        head = "🔗 Страницу по ссылке прочитать не получилось — в заметке осталась только ссылка."
    else:
        lines = ["🔗 Прочитал страницу — главное выписал в заметку:"]
        if digest.summary:
            lines.append(digest.summary)
        lines += [f"{label}: {value}" for label, value in digest.facts[:_FOLLOWUP_FACTS]]
        head = "\n".join(lines)
    return f"{head}\n\n{events}" if events else head


async def _write_block(item_id: uuid.UUID, url: str, block: str) -> bool:
    async with async_session() as db:
        item = await db.get(Item, item_id)
        # Пока читали страницу, заметку могли удалить, переписать или
        # превратить во что-то другое — тогда выписка уже не к месту.
        if item is None or item.deleted_at is not None or item.material_type != "note":
            return False
        if sole_link(item.content or "") != url:
            return False
        db.add(ItemVersion(item_id=item.id, title=item.title, content=item.content, author_id=item.author_id))
        item.content = f"{item.content.rstrip()}\n\n{block}"
        space_id = item.space_id
        await db.commit()
    await realtime.notify_space(space_id, "items")
    # Открытая в редакторе заметка иначе затрёт дописанное своим
    # следующим автосохранением (см. collab.invalidate_room).
    await collab.invalidate_room(item_id)
    enqueue_embedding(item_id)
    return True


async def read_into_note(item_id: uuid.UUID) -> Digest | None:
    """Прочитать страницу заметки-ссылки и дописать выписку. Возвращает
    выписку, если она легла в заметку."""
    from app.deps import is_vault_space  # отложенно: deps тянет роутеры

    async with async_session() as db:
        item = await db.get(Item, item_id)
        if item is None or item.deleted_at is not None or item.material_type != "note":
            return None
        if await is_vault_space(db, item.space_id):
            return None
        url = sole_link(item.content or "")
    if url is None:
        return None
    page = await read_website.fetch(url)
    if "error" in page:
        logger.info("Страница заметки %s не прочиталась: %s", item_id, page["error"])
        return None
    digest = await asyncio.wait_for(digest_page(page), _DIGEST_TIMEOUT_SECONDS)
    if digest is None:
        return None
    if not await _write_block(item_id, url, render_block(url, digest)):
        return None
    return digest


async def _send_followup(job: _Job, digest: Digest | None) -> None:
    # Отложенные импорты: telegram_bot импортирует этот модуль.
    from app import telegram_followup
    from app.telegram_bot import open_button, send_message

    async with async_session() as db:
        item = await db.get(Item, job.item_id)
        if item is None or item.deleted_at is not None:
            return
        author = await db.get(User, item.author_id)
        events = telegram_followup.events_text(item, author.timezone if author else None)
    base_url = get_settings().public_base_url.rstrip("/")
    markup = {"inline_keyboard": [[open_button("Открыть", f"{base_url}/?item={job.item_id}")]]}
    await send_message(job.chat_id, followup_text(digest, events), markup, reply_to=job.reply_to)


async def _process(item_id: uuid.UUID) -> None:
    from app import autotag  # отложенно: autotag спрашивает is_pending у этого модуля

    digest: Digest | None = None
    try:
        digest = await read_into_note(item_id)
    except Exception:
        logger.exception("Не удалось прочитать страницу для заметки %s", item_id)
    # Снимаем отметку до разбора: автотеггер пропускал заметку, пока она
    # стояла, и теперь его очередь — что бы ни вышло со страницей.
    job = _jobs.pop(item_id, None)
    try:
        await asyncio.wait_for(autotag.suggest_tags_now(item_id), _AUTOTAG_TIMEOUT_SECONDS)
    except Exception:
        logger.exception("Не удалось разобрать заметку %s после чтения страницы", item_id)
    if job is not None and job.chat_id is not None:
        try:
            await _send_followup(job, digest)
        except Exception:
            logger.exception("Не удалось дослать в Telegram выписку со страницы для заметки %s", item_id)


async def run_worker() -> None:
    while True:
        item_id = await _queue.get()
        try:
            await _process(item_id)
        except Exception:
            logger.exception("Необработанная ошибка при чтении страницы для заметки %s", item_id)
        finally:
            _jobs.pop(item_id, None)
            _queue.task_done()
