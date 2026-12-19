from __future__ import annotations

from typing import Any

import asyncio
import logging
import re
import unicodedata

import httpx

from app.core.config import get_settings
from app.llm.base import ToolDefinition
from app.tools.notes import item_url
from app.tools.registry import ToolContext

logger = logging.getLogger(__name__)

TAVILY_API_URL = "https://api.tavily.com/search"

# Имя поля с подсказкой — константой, потому что по нему же самопроверка
# (self_check.py) ищет случаи, когда модель подсказку получила и
# проигнорировала.
OWN_BASE_KEY = "есть_в_базе_пользователя"

# Поле с проверкой, есть ли на найденных страницах названия из запроса
# (_check_names). Константой — по нему же его находят тесты.
NAMES_KEY = "названия_из_запроса"

DEFINITION = ToolDefinition(
    name="web_search",
    description=(
        "Поиск в открытом интернете через Tavily. Используй только когда "
        "ответа точно нет в базе заметок пользователя (search_base) — "
        "вызовов на один ход диалога мало, они дороги. По умолчанию depth="
        "basic — быстрый и дешёвый, но иногда даёт только общие "
        "listicle-страницы ('топ-10 баров') без конкретики. Если результаты "
        "basic слишком общие, а вопрос требует точного/свежего факта "
        "(конкретное заведение, событие, время работы сегодня) — повтори "
        "тот же запрос с depth=advanced: он медленнее и дороже (не проси "
        "его сразу для каждого вопроса), но копает глубже и релевантнее.\n\n"
        "include_images=true — вернуть ещё и картинки по теме запроса "
        "(та же Tavily, без похода к другому провайдеру). Реальный запрос: "
        "как у гугл-ассистента — если ответ проще ПОКАЗАТЬ, чем "
        "пересказать словами (упражнение, схема, как выглядит "
        "устройство/место/растение), запроси картинки и вставь 1-2 самые "
        "релевантные через markdown ![]() в ответ. Для чисто текстовых "
        "фактов (адрес, время работы, цена) картинки не нужны — не проси "
        "их по умолчанию на каждый запрос."
    ),
    parameters={
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "Поисковый запрос"},
            "query_local": {
                "type": "string",
                "description": (
                    "Тот же запрос на языке страны, к которой относится вопрос, — ищется вместе "
                    "с query, результаты приходят одним списком. Названия мест, событий, "
                    "исполнителей, учреждений, документов — в оригинальном написании, как на "
                    "вывеске, афише или сайте, не в переводе («tłumacz przysięgły», а не "
                    "«нотариальный перевод»: перевод часто описывает то, чего в этой стране нет). "
                    "По умолчанию — язык страны, где живёт пользователь. Пустая строка — только "
                    "если предмет от страны не зависит или query уже на этом языке."
                ),
            },
            "depth": {
                "type": "string",
                "enum": ["basic", "advanced"],
                "description": "basic (по умолчанию) — быстро и дёшево; advanced — глубже и точнее, для повторного запроса, если basic не хватило",
            },
            "include_images": {
                "type": "boolean",
                "description": "true — вернуть подходящие по теме картинки (с описаниями), когда ответ лучше показать, а не только рассказать",
            },
        },
        "required": ["query", "query_local"],
    },
)


# Сколько результатов отдаём модели. Столько же просили у Tavily и раньше;
# при двух запросах это потолок на оба вместе, а не на каждый.
_MAX_RESULTS = 20


def planned_queries(args: dict[str, Any]) -> list[str]:
    """Запросы, которые реально уйдут в Tavily: основной и, если он задан и
    отличается, на языке страны. Отдельной функцией — по ней же ход диалога
    считает расход лимита (routers/dialogs.py), и считать он должен то же,
    что будет выполнено."""
    query = str(args.get("query", "") or "").strip()
    local = str(args.get("query_local", "") or "").strip()
    queries = [query] if query else []
    if local and local.lower() != query.lower():
        queries.append(local)
    return queries


async def _ask_tavily(
    client: httpx.AsyncClient, api_key: str, query: str, depth: str, include_images: bool
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "api_key": api_key, "query": query, "max_results": _MAX_RESULTS, "search_depth": depth,
    }
    if include_images:
        payload["include_images"] = True
        payload["include_image_descriptions"] = True
    resp = await client.post(TAVILY_API_URL, json=payload)
    resp.raise_for_status()
    return resp.json()


def _merge_results(responses: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Выдачи нескольких запросов — одним списком, через одного.

    Не по оценке Tavily (score): она меряет близость страницы к СВОЕМУ
    запросу, и мусорная выдача неудачного запроса получает оценки не ниже,
    чем дельная у удачного (замер 19.12: 0.40 против 0.45). Через одного —
    лучшие страницы каждого запроса гарантированно наверху. Страница,
    найденная обоими запросами, остаётся один раз.
    """
    lists = [list(data.get("results", []) or []) for data in responses]
    seen: set[str] = set()
    merged: list[dict[str, str]] = []
    for rank in range(max((len(rows) for rows in lists), default=0)):
        for rows in lists:
            if rank >= len(rows):
                continue
            r = rows[rank]
            url = r.get("url", "")
            if url in seen:
                continue
            seen.add(url)
            merged.append({"title": r.get("title", ""), "url": url, "content": r.get("content", "")})
            if len(merged) >= _MAX_RESULTS:
                return merged
    return merged


_WORD_RE = re.compile(r"[^\W_]+")
# NFKD не раскладывает буквы с перечёркиванием — они отдельные символы.
_FOLD_EXTRA = str.maketrans({"ł": "l", "ø": "o", "đ": "d", "ß": "ss", "ё": "е"})


def _words(text: str) -> list[str]:
    """Слова текста без регистра и диакритики: «Gdańsk» и «Gdansk» — одно."""
    decomposed = unicodedata.normalize("NFKD", text.lower().translate(_FOLD_EXTRA))
    return _WORD_RE.findall("".join(ch for ch in decomposed if not unicodedata.combining(ch)))


def shared_names(query: str, local: str) -> list[str]:
    """Названия в запросе: то, что в обоих запросах написано одинаково.

    Модель задаёт один вопрос на двух языках. Обычные слова при этом
    переводятся («концерт» — «koncert»), а имена собственные остаются как
    есть. Значит, общие слова двух запросов и есть названия — без словарей
    и угадывания. Идущие подряд склеиваются в одно название; числа (даты,
    годы) названиями не считаются.
    """
    local_words = _words(local)
    local_text = f" {' '.join(local_words)} "
    originals = _WORD_RE.findall(query)
    folded = [(_words(w) or [""])[0] for w in originals]

    names: list[str] = []
    run: list[int] = []

    def flush() -> None:
        if not run:
            return
        phrase = " ".join(folded[i] for i in run)
        # Подряд в одном запросе — ещё не подряд в другом.
        groups = [run] if f" {phrase} " in local_text else [[i] for i in run]
        for group in groups:
            name = " ".join(originals[i] for i in group)
            if sum(len(folded[i]) for i in group) >= 4 and name.lower() not in (n.lower() for n in names):
                names.append(name)
        run.clear()

    for i, word in enumerate(folded):
        if word and not word.isdigit() and word in local_words:
            run.append(i)
        else:
            flush()
    flush()
    return names


def _check_names(results: list[dict[str, str]], names: list[str]) -> tuple[list[dict[str, str]], dict[str, str] | None]:
    """Есть ли названия из запроса на найденных страницах.

    Поиск возвращает страницы, ПОХОЖИЕ на запрос, а не страницы про то, что
    искали: на вопрос о концерте с конкретным названием приходит афиша
    города на ту же дату. Замер 19.12: в трёх прогонах из двенадцати модель
    описала по такой выдаче чужое событие — другой зал, другие артисты — и
    поставила на него ссылку. Оценка Tavily тут не помогает (у мусора она
    не ниже), а буквальное присутствие названия — проверяемый факт.

    Страницы с названием поднимаются наверх. Если главного названия нет ни
    на одной — текст страниц модели не отдаётся вовсе, только заголовки.
    Предупреждение рядом с полной выдачей проверено и не работает: в трёх
    прогонах из четырёх модель прочла «выдача про другое» и всё равно
    пересказала чужой концерт. Нечего пересказывать — нечего и перепутать.
    """
    if not names or not results:
        return results, None
    patterns = {name: _name_pattern(name) for name in names}

    def page_text(r: dict[str, str]) -> str:
        return " ".join(_words(" ".join((r.get("title", ""), r.get("content", ""), r.get("url", "")))))

    texts = [page_text(r) for r in results]
    hits = {name: [bool(pattern.search(text)) for text in texts] for name, pattern in patterns.items()}
    # Главное название — самое длинное: название события важнее названия города.
    main = max(names, key=lambda name: (len(name.split()), len(name)))
    if not any(hits[main]):
        return [{"title": r.get("title", ""), "url": r.get("url", "")} for r in results], {main: _NAME_ABSENT}

    order = sorted(range(len(results)), key=lambda i: -sum(len(name) for name in names if hits[name][i]))
    report: dict[str, str] = {}
    for name in names:
        found = sum(hits[name])
        if 0 < found * 2 < len(results):
            report[name] = f"есть на {found} из {len(results)} страниц — они в начале списка; остальные могут быть про другое"
    return [results[i] for i in order], report or None


def _name_pattern(name: str) -> re.Pattern[str]:
    """Название как оно может стоять в тексте.

    Мягко намеренно — ложное «на страницах этого нет» обходится дороже
    пропущенного. Окончания свободны («Gdansk» — «w Gdańsku», «Kowalski» —
    «Kowalskiego»). Из длинной цепочки достаточно любых двух соседних слов:
    общие слова двух запросов, идущие подряд, — не обязательно одно
    название, это могут быть три исполнителя через пробел.
    """
    stems = [
        re.escape(word if len(word) <= 4 else word[: max(4, len(word) - 2)]) + r"\w*"
        for word in _words(name)
    ]
    pairs = [" ".join(stems[i : i + 2]) for i in range(len(stems) - 1)] or stems
    return re.compile(r"(?<!\w)(?:" + "|".join(pairs) + ")")


_NAME_ABSENT = (
    "нет ни на одной найденной странице — выдача про другое, совпали только общие слова "
    "(город, дата, тип события), поэтому текст страниц не показан. Это не ответ, а неудачный "
    "запрос: сначала поищи иначе — по другим известным деталям (имена, адрес, организатор). "
    "Только если и так не найдётся — скажи прямо, что в интернете этого не нашлось"
)


async def handle(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    settings = get_settings()
    if not settings.tavily_api_key:
        return {"error": "Веб-поиск не настроен"}

    query = str(args.get("query", "")).strip()
    if not query:
        return {"results": []}

    depth = str(args.get("depth", "basic")).strip().lower()
    if depth not in ("basic", "advanced"):
        depth = "basic"
    include_images = bool(args.get("include_images"))

    queries = planned_queries(args)
    async with httpx.AsyncClient(timeout=30) as client:
        responses = await asyncio.gather(
            *(_ask_tavily(client, settings.tavily_api_key, q, depth, include_images) for q in queries)
        )

    merged = _merge_results(responses)
    names_report = None
    if len(queries) > 1:
        merged, names_report = _check_names(merged, shared_names(queries[0], queries[1]))
    result: dict[str, Any] = {}
    # Перед results намеренно: это первое, что модель должна прочесть.
    if names_report:
        result[NAMES_KEY] = names_report
    result["results"] = merged
    if include_images:
        # С include_image_descriptions=true Tavily отдаёт объекты
        # {url, description}; на случай расхождения версий API — если
        # вдруг придёт просто строка URL, не падаем, просто без описания.
        result["images"] = [
            {"url": img["url"], "description": img.get("description", "")} if isinstance(img, dict) else {"url": img, "description": ""}
            for data in responses
            for img in data.get("images", []) or []
            if (isinstance(img, dict) and img.get("url")) or isinstance(img, str)
        ]

    own = await _also_in_user_base(ctx, query)
    if own:
        result[OWN_BASE_KEY] = own
    return result


# Сколько своих записей показывать. Три — это подсказка «посмотри сюда», а
# не выдача: полноценный поиск по базе у модели уже есть (search_base).
_OWN_HITS = 3


async def _also_in_user_base(ctx: ToolContext, query: str) -> dict[str, Any] | None:
    """Есть ли спрошенное в собственных записях человека.

    ЖИВОЙ СЛУЧАЙ 10.10, и он показательный. Утренняя сводка сообщила про
    «Marsz Kejterka в Познани» — распознано в двух его же заметках. Через
    пару часов человек спросил бота: «А что такое Кейтерка?» Ассистент
    пошёл в веб с запросом «Кейтерка что это», получил страницы про
    КЕЙТЕРИНГ и выдал лекцию про «ресторан на выезд» — при том что ответ
    (собачий марш в Познани, kejter — «пёс» на познанском) лежал в двух
    заметках, о которых ему же утром и написали.

    ПОЧЕМУ НЕ ПРАВИЛОМ В ПРОМПТЕ. Правило «сначала ищи в базе» там уже
    есть — в описании самого web_search, первой строкой. Оно не сработало,
    и это ожидаемо: промпт — самый слабый рычаг, а здесь модель вообще не
    подозревала, что слово ей знакомо. Добавлять ещё абзац значило бы
    повторять то, что уже не помогло.

    ПОЭТОМУ — ФАКТОМ В РЕЗУЛЬТАТЕ. Мы точно знаем, есть ли эти слова в
    его записях: один дешёвый полнотекстовый запрос. Если есть — кладём
    рядом с веб-выдачей, и модель видит не правило, а данные. Решение
    остаётся за ней: про погоду в базе ничего не найдётся, и поле просто
    не появится.

    Сейф исключён, потому что исключён в search_items (routers/search.py).
    """
    from app.routers.search import search_items

    try:
        items = await search_items(
            ctx.db, ctx.user_id, query, material_types=("note", "list", "ticket", "table", "routine"), limit=_OWN_HITS
        )
    except Exception:
        # Подсказка не стоит того, чтобы ронять из-за неё веб-поиск.
        logger.warning("Не удалось проверить базу пользователя по запросу веб-поиска", exc_info=True)
        return None
    if not items:
        return None
    return {
        "подсказка": (
            "Эти слова есть в собственных записях пользователя — возможно, вопрос про них, "
            "а не про общее понятие из интернета. Прочитай через get_note, прежде чем "
            "отвечать из общих знаний."
        ),
        "записи": [
            {"id": str(i.id), "title": i.title, "url": item_url(i.id), "excerpt": (i.content or "")[:200]}
            for i in items
        ],
    }
