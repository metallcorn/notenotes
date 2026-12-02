from __future__ import annotations

import asyncio
import logging
import re
import uuid
from pathlib import Path

import pymupdf
from sqlalchemy import select

from app import collab, realtime, recognition_done
from app.attachment_text import set_transcript
from app.embeddings import reindex_items_with_upload
from app.core.config import get_settings
from app.db import async_session
from app.document_reflow import reflow_document_text
from app.models import Item, Upload
from app.vision import _analyze as _vision_analyze
from app.vision import _split_ticket_marker
from app.processing_status import STATUS_EMPTY

logger = logging.getLogger(__name__)

# Распознавание PDF — асинхронная очередь для ОБОИХ случаев: и текстовый
# слой (extract_text() сама по себе бесплатна и локальна через PyMuPDF, но
# результат теперь ещё причёсывается отдельным LLM-вызовом,
# document_reflow.py — реальная жалоба на "кашу" в вёрстке при прямом
# извлечении, особенно на многоколоночных/табличных документах), и скан
# без текстового слоя (постраничный vision-OCR + тот же reflow на каждую
# страницу — дороже и медленнее для многостраничных документов, поэтому
# именно этот случай ограничен размером файла, см. AUTO_OCR_MAX_PDF_BYTES
# ниже — для больших сканов нужен явный клик «Распознать»). Один воркер —
# тот же принцип, что у vision.py/transcription.py/autotag.py.
_queue: "asyncio.Queue[uuid.UUID]" = asyncio.Queue()

# Меньше этого на весь документ — считаем, что текстового слоя нет (скан),
# не то что разумно ожидать даже от одной читаемой страницы.
_MIN_TEXT_LEN = 40
_MAX_TEXT_CHARS = 20000
_MAX_OCR_PAGES = 20  # защита от сканов на многие сотни страниц

# Выше этого — скан-PDF без текстового слоя не распознаётся автоматически
# при загрузке, только по кнопке: постраничная vision-OCR многостраничного
# скана может быть долгой и не бесплатной, не то, что нужно без явного
# запроса пользователя на каждой загрузке.
AUTO_OCR_MAX_PDF_BYTES = 5 * 1024 * 1024


def _upload_path(upload_id: uuid.UUID) -> Path:
    return Path(get_settings().upload_dir) / str(upload_id)


def serialize_document_attachment(url: str, filename: str, processing: bool = False) -> str:
    """Тот же формат (один самодостаточный тег на одной строке), что
    сериализует фронтенд-нода DocumentAttachment.ts.

    Распознанного текста в теге больше нет — он живёт в uploads.transcript,
    карточка берёт его оттуда (см. app/attachment_text.py, почему).

    processing — реальная жалоба: раньше на время распознавания карточка
    файла целиком заменялась отдельным текстовым плейсхолдером
    "⏳ ... обрабатывается…" — пользователь терял доступ к самому файлу
    (открыть/скачать) до конца обработки. Теперь карточка — ОДИН и тот же
    узел (url/filename стабильны) во всех состояниях, меняется только этот
    флаг; см. _replace_document_card ниже, который заменяет тег ЦЕЛИКОМ по
    совпадению data-url, а не ищет отдельный плейсхолдер рядом."""

    def esc(s: str) -> str:
        return s.replace("&", "&amp;").replace("\n", "&#10;").replace('"', "&quot;")

    parts = [f'data-url="{esc(url)}"']
    if filename:
        parts.append(f'data-filename="{esc(filename)}"')
    if processing:
        parts.append('data-processing=""')
    return f"<div data-doc-attachment {' '.join(parts)}></div>"


_REPLACE_RETRY_ATTEMPTS = 5
_REPLACE_RETRY_DELAY_SECONDS = 2.0


async def _replace_document_card(upload_id: uuid.UUID, new_card_html: str) -> None:
    """Находит ТЕКУЩУЮ карточку файла (в любом её состоянии — processing
    или уже с текстом, см. serialize_document_attachment) по data-url и
    заменяет тег целиком — не отдельный текст-плейсхолдер рядом, как было
    раньше (vision._replace_in_referencing_items): карточка с первой же
    вставки больше не пропадает на время обработки. Тот же retry, что и у
    того хелпера — плейсхолдер/карточка может ещё не долететь до бэкенда
    дебаунсом автосохранения."""
    url = f"/api/uploads/{upload_id}"
    pattern = re.compile(rf'<div data-doc-attachment[^>]*data-url="{re.escape(url)}"[^>]*></div>')
    for attempt in range(_REPLACE_RETRY_ATTEMPTS):
        async with async_session() as db:
            result = await db.execute(select(Item).where(Item.content.like(f"%{upload_id}%")))
            items = result.scalars().all()
            touched_spaces = set()
            touched_item_ids = []
            for item in items:
                # Замена ФУНКЦИЕЙ, а не строкой. re.subn трактует строку
                # замены как шаблон, где обратный слэш имеет особый смысл, —
                # и падает на распознанном тексте, где он встречается как
                # обычный символ. Поймано живьём: PDF со страховым полисом
                # содержал последовательность \Z, обработчик рухнул с
                # "re.error: bad escape \Z", а карточка в заметке навсегда
                # осталась в состоянии «распознаётся». Выглядело как
                # «распознавание идёт очень долго», хотя на деле не шло
                # вовсе. Функция возвращает замену как есть, без разбора.
                new_content, n = pattern.subn(lambda _match: new_card_html, item.content)
                if n:
                    item.content = new_content
                    touched_spaces.add(item.space_id)
                    touched_item_ids.append(item.id)
            if touched_spaces:
                await db.commit()
                for space_id in touched_spaces:
                    await realtime.notify_space(space_id, "items")
                # Заметка могла быть открыта с живой коллаборацией — её
                # Y.Doc ничего не знает про эту прямую правку в БД, см.
                # collab.invalidate_room.
                for item_id in touched_item_ids:
                    await collab.invalidate_room(item_id)
                return
        if attempt < _REPLACE_RETRY_ATTEMPTS - 1:
            await asyncio.sleep(_REPLACE_RETRY_DELAY_SECONDS)


def _extract_page_text_with_tables(page: "pymupdf.Page") -> str:
    """Реальная жалоба: обычный page.get_text() читает таблицу построчно
    слева направо как плоский текст — колонки разъезжаются, реальная
    табличная структура (расценки, характеристики) теряется полностью.
    PyMuPDF умеет находить таблицы отдельно (find_tables(), по линиям
    разметки/выравниванию колонок) и отдавать их уже готовым Markdown —
    локально, без единого обращения к LLM. Не полагаемся на угадывание:
    достаём таблицы отдельно, вырезаем их текст из обычного потока (иначе
    продублировался бы дважды — один раз как таблица, второй раз как
    плоский текст блоков, из которых она состоит), и вставляем markdown
    таблицы туда же по вертикали, где они были на странице."""
    try:
        tables = list(page.find_tables().tables)
    except Exception:
        tables = []
    if not tables:
        return page.get_text()

    table_rects = [pymupdf.Rect(t.bbox) for t in tables]
    pieces: list[tuple[float, str]] = []

    for block in page.get_text("blocks"):
        rect = pymupdf.Rect(block[:4])
        text = block[4].strip()
        if not text or any(rect.intersects(tr) for tr in table_rects):
            continue
        pieces.append((rect.y0, text))

    for table, rect in zip(tables, table_rects):
        try:
            md = table.to_markdown()
        except Exception:
            continue
        if md.strip():
            pieces.append((rect.y0, md.strip()))

    pieces.sort(key=lambda p: p[0])
    return "\n\n".join(p[1] for p in pieces)


# Гласные всех языков, на которых пишут в этой базе (русский, польский,
# английский) плюс латиница с диакритикой.
_VOWELS = set("aeiouyаеёиоуыэюяąęóàáâäèéêëìíîïòóôöùúûüỳý")

# Символы, которых внутри настоящего слова не бывает никогда. При смещении
# кодировки часть букв уезжает в диапазон пунктуации, и они оказываются
# посреди «слов»: «F\ZLOQD», «2GSRZLHG]LDOQR».
_IMPOSSIBLE_IN_WORD = r"\\\]\[\^`|{}~<>"
_BROKEN_TOKEN_RE = re.compile(
    rf"[^\W\d_][{_IMPOSSIBLE_IN_WORD}]|[{_IMPOSSIBLE_IN_WORD}][^\W\d_]"
)


def looks_like_broken_encoding(text: str) -> bool:
    """Текстовый слой извлёкся, но это мусор — у PDF сломана кодировка шрифта.

    Реальный случай (2026-09-09): страховой полис отдавал
    «2GSRZLHG]LDOQR» вместо «Odpowiedzialność» — встроенный шрифт со
    смещением, PyMuPDF честно возвращает то, что записано. Пользователь
    получал в заметке нечитаемую кашу; до починки подстановки в этой каше
    ещё и попался обратный слэш, из-за которого обработчик падал и карточка
    навсегда оставалась в состоянии «распознаётся».

    ДВА признака сразу, потому что каждого по отдельности мало (измерено на
    реальных образцах):

      - буквы вперемешку с «]», «\», «^» и подобным — то, чего в словах не
        бывает. Даёт 57% на полисе против 0% на нормальном тексте и на
        markdown-таблицах, но 21% на фрагменте кода: скобки и слэши там
        законны;
      - слова БЕЗ ГЛАСНЫХ. При смещении гласные уезжают в согласные. Сам по
        себе признак слабый (38% на полисе против 12% на обычном русском —
        часть смещённых букв случайно попадает в гласные), но код им не
        задевается вовсе.

    Вместе разделяют чисто. Порог сознательно консервативный: цена ложного
    срабатывания — лишний прогон через vision, то есть деньги и минуты;
    цена пропуска — нечитаемая каша в заметке у пользователя.
    """
    tokens = re.findall(r"\S+", text)
    words = re.findall(r"[^\W\d_]{3,}", text, flags=re.UNICODE)
    # Мало текста — не судим: короткий документ из артикулов и номеров даёт
    # любые доли, а ошибиться тут дорого.
    if len(tokens) < 20 or len(words) < 20:
        return False
    impossible = sum(1 for t in tokens if _BROKEN_TOKEN_RE.search(t)) / len(tokens)
    vowelless = sum(1 for w in words if not (set(w.lower()) & _VOWELS)) / len(words)
    return impossible > 0.15 and vowelless > 0.25


def extract_text(pdf_bytes: bytes) -> str:
    """Синхронно и локально (PyMuPDF, без внешнего API) — вытаскивает
    текстовый слой, если он есть. Пустая строка — в PDF нет текста (скан),
    вызывающий код сам решает, что делать (не пытаемся угадывать OCR)."""
    try:
        with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
            text = "\n\n".join(_extract_page_text_with_tables(page) for page in doc)
    except Exception:
        logger.exception("Не удалось прочитать PDF")
        return ""
    text = text.strip()
    if len(text) < _MIN_TEXT_LEN:
        return ""
    return text[:_MAX_TEXT_CHARS]


def enqueue_ocr(upload_id: uuid.UUID) -> None:
    _queue.put_nowait(upload_id)


async def _process(upload_id: uuid.UUID) -> None:
    settings = get_settings()
    url = f"/api/uploads/{upload_id}"

    async def _fail(filename: str = "") -> None:
        # Сбрасываем карточку обратно в "не обработано" (processing=false,
        # без текста) — иначе она застряла бы в состоянии "Распознаём…"
        # навсегда без всякого способа повторить попытку из интерфейса.
        async with async_session() as db:
            u = await db.get(Upload, upload_id)
            if u is not None:
                u.transcription_status = "failed"
                fname = filename or u.filename
                await db.commit()
            else:
                fname = filename
        if fname:
            await _replace_document_card(upload_id, serialize_document_attachment(url, fname))

    if not settings.llm_api_key:
        logger.error("LLM_API_KEY не задан — OCR PDF %s невозможен", upload_id)
        await _fail()
        return

    pdf_path = _upload_path(upload_id)
    if not pdf_path.is_file():
        logger.error("Файл PDF для %s не найден на диске", upload_id)
        await _fail()
        return

    async with async_session() as db:
        upload = await db.get(Upload, upload_id)
        if upload is None:
            return
        filename = upload.filename
        upload.transcription_status = "processing"
        await db.commit()

    try:
        pdf_bytes = pdf_path.read_bytes()
        text_layer = extract_text(pdf_bytes)
        if text_layer and looks_like_broken_encoding(text_layer):
            # Слой есть, но нечитаемый — идём тем же путём, что для скана.
            # Отрисованная страница выглядит правильно даже при сломанной
            # кодировке шрифта: битая только таблица соответствия кодов
            # символам, сами глифы на месте.
            logger.warning(
                "PDF %s: текстовый слой похож на сломанную кодировку, распознаю как скан", upload_id
            )
            text_layer = ""
        if text_layer:
            # Реальный текстовый слой (не скан) — один reflow-вызов на весь
            # документ (extract_text уже склеивает страницы), не постранично:
            # дёшево независимо от числа страниц, в отличие от vision ниже.
            result = await reflow_document_text(text_layer)
        else:
            page_texts: list[str] = []
            with pymupdf.open(pdf_path) as doc:
                for i, page in enumerate(doc):
                    if i >= _MAX_OCR_PAGES:
                        break
                    png_bytes = page.get_pixmap(dpi=150).tobytes("png")
                    description = await _vision_analyze(png_bytes, "image/png", settings.llm_api_key)
                    # Реальная жалоба: маркер классификации ("БИЛЕТ: да/нет" —
                    # первая строка ответа vision.py, нужна только чтобы решить,
                    # звать ли tickets.py; PDF-страницы туда не идут вовсе, см.
                    # ниже) утекал в видимый пользователю текст. vision.py._process
                    # для отдельных картинок его уже вырезает — здесь тот же приём.
                    _, description = _split_ticket_marker(description)
                    description = await reflow_document_text(description)
                    if description.strip():
                        page_texts.append(f"**Страница {i + 1}:**\n\n{description.strip()}")
            result = "\n\n---\n\n".join(page_texts)
    except Exception:
        logger.exception("Ошибка распознавания PDF %s", upload_id)
        await _fail(filename)
        return

    async with async_session() as db:
        upload = await db.get(Upload, upload_id)
        if upload is None:
            return
        if result.strip():
            set_transcript(db, upload, result)
        upload.transcription_status = "done" if result.strip() else STATUS_EMPTY
        await db.commit()

    if not result.strip():
        logger.warning("OCR PDF %s не дал результата", upload_id)
        await _fail(filename)
        return

    formatted = serialize_document_attachment(url, filename)
    await _replace_document_card(upload_id, formatted)
    await reindex_items_with_upload(upload_id)
    await _hand_over_if_ticket(upload_id, result)


async def _hand_over_if_ticket(upload_id: uuid.UUID, transcript: str) -> None:
    """Билет в PDF — тот же конвейер, что у фото билета (tickets.py):
    карточка, дата, напоминание о поездке. Реальный случай 16.11: два
    жд-билета PDF из Telegram остались документами, напоминание не
    пришло — у картинок классификация шла первой строкой OCR, у PDF её не
    было вовсе. Документ к этому моменту уже на месте, так что ошибка
    здесь ничего не ломает — только лишает карточки."""
    from app import tickets  # отложенный импорт: tickets → vision ← pdf_processing

    try:
        if await tickets.looks_like_ticket(transcript):
            tickets.enqueue_ticket_extraction(upload_id)
    except Exception:
        logger.exception("Не удалось проверить PDF %s на билет", upload_id)


async def run_worker() -> None:
    while True:
        upload_id = await _queue.get()
        try:
            await _process(upload_id)
        except Exception:
            logger.exception("Необработанная ошибка при OCR PDF %s", upload_id)
            await recognition_done.finished(upload_id, crashed=True)
        else:
            await recognition_done.finished(upload_id)
        finally:
            _queue.task_done()


async def resume_pending() -> None:
    """Реальный найденный гап: в отличие от vision.py/transcription.py, этот
    модуль не имел resume-на-старте — enqueue_ocr() кладёт id в
    ПРОЦЕССНУЮ (не персистентную) очередь, поэтому любой рестарт backend'а
    между enqueue и завершением OCR оставлял upload.transcription_status
    навсегда в "pending" без единого способа доиграть автоматически."""
    async with async_session() as db:
        result = await db.execute(
            select(Upload.id).where(
                Upload.content_type == "application/pdf",
                Upload.transcription_status.in_(["pending", "processing"]),
            )
        )
        for row in result.all():
            enqueue_ocr(row[0])
