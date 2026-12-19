"""Веб-поиск: запрос на языке страны и проверка, что нашлось то, что искали.

Жалоба 19.12: в чате из заметки-афиши человек попросил «посмотри в
интернете, что это за мероприятие» и дважды получил пересказ самой
заметки. Замер на двенадцати сухих прогонах показал три причины, две из
них — здесь:

1. Один запрос, собранный из русского названия карточки, приносил афиши
   других городов. Правило «ищи на языке страны» в промпте стояло и не
   выполнялось. Обязательный параметр query_local выполняется: 9 из 9.
2. По выдаче «про другое» модель в трёх прогонах из двенадцати описала
   ЧУЖОЕ событие — другой зал, другие артисты, со ссылкой. Предупреждение
   рядом с полной выдачей не помогло (3 из 4 — всё равно пересказала),
   поэтому текст страниц в таком случае не отдаётся вовсе.

Третья причина (чат не видел текста вложения) — tests/test_attachment_text.py.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx

from app.tools import web_search
from app.tools.web_search import (
    NAMES_KEY,
    _check_names,
    _merge_results,
    planned_queries,
    shared_names,
)


def _tavily(monkeypatch, by_query):
    """Tavily, отвечающий по тексту запроса; возвращает список принятых тел."""
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen.append(body)
        return httpx.Response(200, json={"results": by_query.get(body["query"], [])})

    original = httpx.AsyncClient

    def factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return original(*args, **kwargs)

    monkeypatch.setattr(web_search.httpx, "AsyncClient", factory)
    monkeypatch.setattr(web_search, "get_settings", lambda: SimpleNamespace(tavily_api_key="test-key"))

    async def no_own_base(ctx, query):
        return None

    monkeypatch.setattr(web_search, "_also_in_user_base", no_own_base)
    return seen


def _page(n, title="Афиша города", content="концерты на декабрь"):
    return {"title": title, "url": f"https://example.org/{n}", "content": content}


def test_query_local_is_required_by_schema():
    """Не пожелание в описании, а обязательное поле: только так модель его
    заполняет. Убрать из required — вернуть поиск по одному переводу."""
    params = web_search.DEFINITION.parameters
    assert "query_local" in params["properties"]
    assert params["required"] == ["query", "query_local"]


def test_planned_queries():
    assert planned_queries({"query": "концерт Zielony Ptak", "query_local": "koncert Zielony Ptak"}) == [
        "концерт Zielony Ptak", "koncert Zielony Ptak",
    ]
    # Пусто или то же самое — второй запрос был бы оплаченным повтором.
    assert planned_queries({"query": "python asyncio", "query_local": ""}) == ["python asyncio"]
    assert planned_queries({"query": "Python asyncio", "query_local": " python ASYNCIO "}) == ["Python asyncio"]
    # Старые вызовы без параметра работают как раньше.
    assert planned_queries({"query": "что угодно"}) == ["что угодно"]
    assert planned_queries({}) == []


def test_merge_interleaves_and_drops_duplicates():
    first = {"results": [_page("a1"), _page("both"), _page("a3")]}
    second = {"results": [_page("b1"), _page("both"), _page("b3")]}
    merged = _merge_results([first, second])
    # Через одного: лучшая страница каждого запроса наверху, общая — один раз.
    assert [r["url"].rsplit("/", 1)[1] for r in merged] == ["a1", "b1", "both", "a3", "b3"]


def test_merge_keeps_the_page_limit():
    many = {"results": [_page(f"a{i}") for i in range(20)]}
    more = {"results": [_page(f"b{i}") for i in range(20)]}
    assert len(_merge_results([many, more])) == 20


def test_shared_names_are_what_both_queries_spell_alike():
    # Обычные слова переводятся, название остаётся; дата — не название.
    assert shared_names(
        "Zielony Ptak концерт Гдыня 18 декабря 2026",
        "Zielony Ptak koncert Gdynia 18 grudnia 2026",
    ) == ["Zielony Ptak"]
    # Диакритика и регистр не мешают; город — отдельное название.
    assert shared_names("zielony ptak concert Gdansk", "koncert Zielony Ptak Gdańsk") == ["zielony ptak", "Gdansk"]
    # Переведено всё — названий нет, проверять нечего.
    assert shared_names("нотариальный перевод документа", "tłumacz przysięgły dokumentu") == []
    assert shared_names("что угодно", "") == []


def test_shared_words_in_different_order_are_not_one_name():
    # Подряд в одном запросе, но не в другом — это не одно название, а
    # короткие слова по отдельности названиями не считаются.
    assert shared_names("USB C hub обзор", "hub USB C recenzja") == []


def test_pages_with_the_name_go_first():
    results = [
        _page(1, "Koncerty w Gdyni"),
        _page(2, "Zielony Ptak w Gdyni", "wieczór muzyki na żywo"),
        _page(3, "Zielona sala", "ptaki i koncerty"),
    ]
    ordered, report = _check_names(results, ["Zielony Ptak"])
    assert [r["url"] for r in ordered][0] == "https://example.org/2"
    assert [r["content"] for r in ordered if r["url"].endswith("/1")] == ["концерты на декабрь"]
    assert "есть на 1 из 3" in report["Zielony Ptak"]


def test_name_matches_in_inflected_form_and_in_url():
    # «Jan Kowalski» в запросе — «Jana Kowalskiego» на странице.
    _, report = _check_names([_page(1, "Recital", "koncert Jana Kowalskiego")], ["Jan Kowalski"])
    assert report is None
    _, report = _check_names([_page("zielony-ptak-2026", "Wydarzenie", "bilety")], ["Zielony Ptak"])
    assert report is None


def test_absent_name_withholds_page_text():
    """Главное: названия нет ни на одной странице — пересказывать нечего.

    Город в запросе тоже «название», и он есть везде; решает самое длинное.
    """
    results = [_page(1, "Koncerty w Gdyni", "Inny Zespół gra w klubie Przykład"), _page(2, "Gdynia — grudzień")]
    ordered, report = _check_names(results, ["Zielony Ptak", "Gdynia"])
    assert all("content" not in r for r in ordered)
    # Заголовки и адреса остаются: по ним видно, что нашлось не то.
    assert [r["url"] for r in ordered] == ["https://example.org/1", "https://example.org/2"]
    assert list(report) == ["Zielony Ptak"]
    assert "не показан" in report["Zielony Ptak"] and "поищи иначе" in report["Zielony Ptak"]


def test_several_performers_in_a_row_need_not_all_be_on_the_page():
    # Общие слова подряд — не обязательно одно название: три исполнителя
    # через пробел. Страницы, где стоят двое из них рядом, достаточно.
    _, report = _check_names(
        [_page(1, "Wieczór", "zagrają Anna Nowak Trio oraz goście")], ["Zofia Lis Anna Nowak Trio"]
    )
    assert report is None


async def test_handle_sends_both_queries_and_reports_names(monkeypatch):
    seen = _tavily(monkeypatch, {
        "концерт Zielony Ptak Гдыня": [_page("ru1"), _page("ru2")],
        "koncert Zielony Ptak Gdynia": [_page("pl1", "Zielony Ptak — koncert", "Gdynia, klub Przykład"), _page("ru2")],
    })
    result = await web_search.handle(
        SimpleNamespace(),
        {"query": "концерт Zielony Ptak Гдыня", "query_local": "koncert Zielony Ptak Gdynia", "depth": "advanced"},
    )
    assert [b["query"] for b in seen] == ["концерт Zielony Ptak Гдыня", "koncert Zielony Ptak Gdynia"]
    assert {b["search_depth"] for b in seen} == {"advanced"}
    # Страница с названием — первая; подсказка стоит перед выдачей.
    assert result["results"][0]["url"] == "https://example.org/pl1"
    assert len(result["results"]) == 3
    assert list(result)[0] == NAMES_KEY


async def test_handle_with_single_query_is_unchanged(monkeypatch):
    seen = _tavily(monkeypatch, {"python asyncio": [_page(1), _page(2)]})
    result = await web_search.handle(SimpleNamespace(), {"query": "python asyncio", "query_local": ""})
    assert len(seen) == 1
    assert result == {"results": [_page(1), _page(2)]}
