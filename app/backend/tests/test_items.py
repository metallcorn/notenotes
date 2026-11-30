async def _make_space(auth_client, **kwargs):
    r = await auth_client.post("/api/spaces", json={"name": "Space", **kwargs})
    assert r.status_code == 201
    return r.json()["id"]


async def test_item_crud_and_versions(auth_client):
    space_id = await _make_space(auth_client)

    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T1", "content": "hello"})
    assert r.status_code == 201
    item_id = r.json()["id"]

    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.status_code == 200 and r.json()["content"] == "hello"

    r = await auth_client.patch(f"/api/items/{item_id}", json={"content": "updated"})
    assert r.status_code == 200 and r.json()["content"] == "updated"

    r = await auth_client.get(f"/api/items/{item_id}/versions")
    assert r.status_code == 200 and len(r.json()) == 1
    assert r.json()[0]["content"] == "hello"  # снэпшот — состояние ДО правки


async def test_item_soft_delete_and_restore(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    item_id = r.json()["id"]

    r = await auth_client.delete(f"/api/items/{item_id}")
    assert r.status_code == 204

    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.status_code == 404  # мягко удалена — недоступна обычным путём

    r = await auth_client.get("/api/items/trash/list", params={"space_id": space_id})
    assert r.status_code == 200 and any(i["id"] == item_id for i in r.json())

    r = await auth_client.post(f"/api/items/{item_id}/restore")
    assert r.status_code == 200

    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.status_code == 200


async def test_permanent_delete_cleans_up_notifications(auth_client):
    from datetime import datetime, timezone

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    item_id = r.json()["id"]

    trigger_at = datetime.now(timezone.utc).isoformat()
    r = await auth_client.post(
        "/api/notifications", json={"title": "T", "body": "", "trigger_at": trigger_at, "item_id": item_id}
    )
    assert r.status_code == 201
    notif_id = r.json()["id"]

    await auth_client.delete(f"/api/items/{item_id}")  # в корзину
    r = await auth_client.delete(f"/api/items/{item_id}/permanent")
    assert r.status_code == 204

    r = await auth_client.get("/api/notifications?scope=all")
    assert not any(n["id"] == notif_id for n in r.json())  # висящее уведомление на удалённый item — реальная жалоба


async def test_move_item_between_spaces(auth_client):
    space_a = await _make_space(auth_client, name="A")
    space_b = await _make_space(auth_client, name="B")
    r = await auth_client.post("/api/items", json={"space_id": space_a, "title": "T", "content": "x"})
    item_id = r.json()["id"]

    r = await auth_client.post(f"/api/items/{item_id}/move", json={"space_id": space_b})
    assert r.status_code == 200
    assert r.json()["space_id"] == space_b


async def test_move_item_into_folder_of_target_space_in_one_step(auth_client):
    # Реальная жалоба: раньше move всегда сбрасывал в корень целевого
    # спейса, раскладывать по папке приходилось отдельным шагом ПОСЛЕ
    # переноса — теперь можно одним действием (см. MoveItemModal).
    space_a = await _make_space(auth_client, name="A")
    space_b = await _make_space(auth_client, name="B")
    folder_id = (await auth_client.post("/api/folders", json={"space_id": space_b, "name": "Концерты"})).json()["id"]
    item_id = (
        await auth_client.post("/api/items", json={"space_id": space_a, "title": "T", "content": "x"})
    ).json()["id"]

    r = await auth_client.post(f"/api/items/{item_id}/move", json={"space_id": space_b, "folder_id": folder_id})
    assert r.status_code == 200
    assert r.json()["space_id"] == space_b
    assert r.json()["folder_id"] == folder_id


async def test_move_item_into_folder_of_same_space(auth_client):
    # Реальный найденный баг: ранний return на "space_id == item.space_id"
    # молча игнорировал folder_id — клик по вложенной папке ТЕКУЩЕГО спейса
    # в MoveItemModal ничего не делал ("visually correct, but doesn't work").
    space_a = await _make_space(auth_client, name="A")
    folder_id = (await auth_client.post("/api/folders", json={"space_id": space_a, "name": "Концерты"})).json()["id"]
    item_id = (
        await auth_client.post("/api/items", json={"space_id": space_a, "title": "T", "content": "x"})
    ).json()["id"]

    r = await auth_client.post(f"/api/items/{item_id}/move", json={"space_id": space_a, "folder_id": folder_id})
    assert r.status_code == 200
    assert r.json()["space_id"] == space_a
    assert r.json()["folder_id"] == folder_id


async def test_move_item_rejects_folder_from_wrong_space(auth_client):
    space_a = await _make_space(auth_client, name="A")
    space_b = await _make_space(auth_client, name="B")
    foreign_folder_id = (await auth_client.post("/api/folders", json={"space_id": space_a, "name": "Чужая"})).json()["id"]
    item_id = (
        await auth_client.post("/api/items", json={"space_id": space_a, "title": "T", "content": "x"})
    ).json()["id"]

    r = await auth_client.post(
        f"/api/items/{item_id}/move", json={"space_id": space_b, "folder_id": foreign_folder_id}
    )
    assert r.status_code == 400


async def test_share_requires_note_in_public_pages_space(auth_client):
    normal_space = await _make_space(auth_client, name="Normal")
    pub_space = await _make_space(auth_client, name="Pub", is_public_pages=True)

    r = await auth_client.post("/api/items", json={"space_id": normal_space, "title": "T", "content": "x"})
    item_id = r.json()["id"]

    r = await auth_client.post(f"/api/items/{item_id}/share", json={})
    assert r.status_code == 400

    r = await auth_client.post(f"/api/items/{item_id}/move", json={"space_id": pub_space})
    assert r.status_code == 200

    r = await auth_client.post(f"/api/items/{item_id}/share", json={"single_use": False})
    assert r.status_code == 200
    assert r.json()["is_public"] is True
    assert r.json()["share_token"]

    r = await auth_client.post(f"/api/items/{item_id}/unshare")
    assert r.status_code == 200
    assert r.json()["is_public"] is False
    assert r.json()["share_token"] is None


async def test_share_rejects_non_note_material_type(auth_client):
    pub_space = await _make_space(auth_client, is_public_pages=True)
    r = await auth_client.post("/api/lists", json={"space_id": pub_space, "title": "L"})
    list_id = r.json()["id"]
    r = await auth_client.post(f"/api/items/{list_id}/share", json={})
    assert r.status_code == 400


async def test_list_items_by_space_and_folder(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/folders", json={"space_id": space_id, "name": "F"})
    folder_id = r.json()["id"]

    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Root item", "content": "x"})
    root_item = r.json()["id"]
    r = await auth_client.post(
        "/api/items", json={"space_id": space_id, "folder_id": folder_id, "title": "In folder", "content": "x"}
    )
    foldered_item = r.json()["id"]

    r = await auth_client.get(f"/api/items?space_id={space_id}")
    assert r.status_code == 200
    ids = {i["id"] for i in r.json()}
    assert {root_item, foldered_item} <= ids

    r = await auth_client.get(f"/api/items?space_id={space_id}&folder_id=root")
    ids = {i["id"] for i in r.json()}
    assert root_item in ids and foldered_item not in ids

    r = await auth_client.get(f"/api/items?space_id={space_id}&folder_id={folder_id}")
    ids = {i["id"] for i in r.json()}
    assert foldered_item in ids and root_item not in ids


async def test_list_items_requires_space_or_tag(auth_client):
    r = await auth_client.get("/api/items")
    assert r.status_code == 400


async def test_list_items_by_tag_is_cross_space(auth_client):
    space_a = await _make_space(auth_client, name="A")
    space_b = await _make_space(auth_client, name="B")
    r = await auth_client.post("/api/tags", json={"name": "shared-tag"})
    tag_id = r.json()["id"]

    r = await auth_client.post("/api/items", json={"space_id": space_a, "title": "In A", "content": "x"})
    item_a = r.json()["id"]
    r = await auth_client.post("/api/items", json={"space_id": space_b, "title": "In B", "content": "x"})
    item_b = r.json()["id"]
    await auth_client.post(f"/api/items/{item_a}/tags/{tag_id}")
    await auth_client.post(f"/api/items/{item_b}/tags/{tag_id}")

    r = await auth_client.get(f"/api/items?tag_id={tag_id}")
    ids = {i["id"] for i in r.json()}
    assert {item_a, item_b} <= ids


async def test_recent_items(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Recent", "content": "x"})
    item_id = r.json()["id"]

    r = await auth_client.get("/api/items/recent")
    assert r.status_code == 200
    assert any(i["id"] == item_id for i in r.json())


async def test_add_and_remove_tag_on_item(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    item_id = r.json()["id"]
    r = await auth_client.post("/api/tags", json={"name": "important"})
    tag_id = r.json()["id"]

    r = await auth_client.post(f"/api/items/{item_id}/tags/{tag_id}")
    assert r.status_code == 200
    assert any(t["id"] == tag_id for t in r.json()["tags"])

    r = await auth_client.delete(f"/api/items/{item_id}/tags/{tag_id}")
    assert r.status_code == 200
    assert not any(t["id"] == tag_id for t in r.json()["tags"])


async def test_revert_version_restores_old_content(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "original"})
    item_id = r.json()["id"]
    await auth_client.patch(f"/api/items/{item_id}", json={"content": "changed"})

    r = await auth_client.get(f"/api/items/{item_id}/versions")
    version_id = r.json()[0]["id"]  # снэпшот "original" (состояние до правки)

    r = await auth_client.post(f"/api/items/{item_id}/versions/{version_id}/revert")
    assert r.status_code == 200
    assert r.json()["content"] == "original"

    # сам revert тоже создал новую версию (снэпшот "changed" до отката)
    r = await auth_client.get(f"/api/items/{item_id}/versions")
    assert len(r.json()) == 2


async def test_detected_events_list_and_dismiss(auth_client, db_session):
    import uuid
    from datetime import datetime, timedelta, timezone

    from app.models import Item

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Note", "content": "x"})
    item_id = r.json()["id"]

    future = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    item = await db_session.get(Item, uuid.UUID(item_id))
    item.properties = {**item.properties, "detected_events": [{"at": future, "title": "Встреча"}]}
    await db_session.commit()

    r = await auth_client.get("/api/items/detected-events")
    assert r.status_code == 200
    assert any(e["item_id"] == item_id and e["event_title"] == "Встреча" for e in r.json())

    r = await auth_client.post(f"/api/items/{item_id}/detected-events/dismiss", json={"event_at": future, "event_title": "Встреча"})
    assert r.status_code == 204

    r = await auth_client.get("/api/items/detected-events")
    assert not any(e["item_id"] == item_id for e in r.json())


# --- /archive: папка «Архив» вместо удаления ---------------------------------

async def test_archive_item_creates_archive_folder_and_moves_item(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    item_id = r.json()["id"]

    r = await auth_client.post(f"/api/items/{item_id}/archive")
    assert r.status_code == 200
    folder_id = r.json()["folder_id"]
    assert folder_id is not None

    r = await auth_client.get("/api/folders", params={"space_id": space_id})
    folders = r.json()
    assert len(folders) == 1
    assert folders[0]["name"] == "Архив"
    assert folders[0]["id"] == folder_id

    # Заметка осталась обычной, видимой — это не удаление, это папка
    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.status_code == 200 and r.json()["deleted_at"] is None


async def test_archive_item_reuses_existing_archive_folder(auth_client):
    space_id = await _make_space(auth_client)
    r1 = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T1", "content": "x"})
    r2 = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T2", "content": "x"})

    r1_archived = await auth_client.post(f"/api/items/{r1.json()['id']}/archive")
    r2_archived = await auth_client.post(f"/api/items/{r2.json()['id']}/archive")
    assert r1_archived.json()["folder_id"] == r2_archived.json()["folder_id"]

    r = await auth_client.get("/api/folders", params={"space_id": space_id})
    assert len(r.json()) == 1  # не создалась вторая папка «Архив»


async def test_archive_rejects_unsupported_material_type(auth_client, db_session, test_user):
    import uuid as uuid_mod

    from app.models import Item

    space_id = await _make_space(auth_client)
    item = Item(space_id=uuid_mod.UUID(space_id), author_id=test_user.id, material_type="folder_marker", title="x")
    db_session.add(item)
    await db_session.flush()

    r = await auth_client.post(f"/api/items/{item.id}/archive")
    assert r.status_code == 400


# --- /trash/empty: очистить корзину разом ------------------------------------

async def test_empty_trash_removes_everything(auth_client):
    space_id = await _make_space(auth_client)
    ids = []
    for i in range(3):
        r = await auth_client.post("/api/items", json={"space_id": space_id, "title": f"T{i}", "content": "x"})
        ids.append(r.json()["id"])
        await auth_client.delete(f"/api/items/{ids[-1]}")  # в корзину

    r = await auth_client.delete("/api/items/trash/empty", params={"space_id": space_id})
    assert r.status_code == 204

    r = await auth_client.get("/api/items/trash/list", params={"space_id": space_id})
    assert r.json() == []


async def test_empty_trash_requires_space_access(auth_client, _client_factory, db_session, test_user):
    from app.models import User
    from app.security import create_session_token, hash_password

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    await auth_client.delete(f"/api/items/{r.json()['id']}")

    outsider = User(username="trash_outsider", password_hash=hash_password("x"), name="Outsider")
    db_session.add(outsider)
    await db_session.flush()
    client = _client_factory()
    client.cookies.set("notenotes_session", create_session_token(outsider.id))

    r = await client.delete("/api/items/trash/empty", params={"space_id": space_id})
    assert r.status_code in (403, 404)


# --- /search-titles: автокомплит вставки ссылки на другую заметку -----------

async def test_search_item_titles_matches_substring_case_insensitive(auth_client):
    space_id = await _make_space(auth_client)
    await auth_client.post("/api/items", json={"space_id": space_id, "title": "Рецепт борща", "content": ""})
    await auth_client.post("/api/items", json={"space_id": space_id, "title": "Список покупок", "content": ""})

    r = await auth_client.get("/api/items/search-titles", params={"q": "БОРЩ"})
    assert r.status_code == 200
    titles = [i["title"] for i in r.json()]
    assert titles == ["Рецепт борща"]


async def test_search_item_titles_empty_query_returns_nothing(auth_client):
    await _make_space(auth_client)
    r = await auth_client.get("/api/items/search-titles", params={"q": "  "})
    assert r.status_code == 200 and r.json() == []


async def test_search_item_titles_excludes_vault_space(auth_client):
    # Шифрование клиентское — с точки зрения этого теста ничто не мешает
    # POST'нуть в сейф-спейс обычный текст напрямую (без реального
    # шифрования); реальный вопрос — фильтрует ли запрос по Space.is_vault,
    # а не то, что заголовок сейфовой заметки всегда будет заглушкой.
    vault_r = await auth_client.post(
        "/api/spaces", json={"name": "Сейф", "is_vault": True, "vault_salt": "s", "vault_verifier": "v"}
    )
    assert vault_r.status_code == 201
    vault_space_id = vault_r.json()["id"]
    await auth_client.post("/api/items", json={"space_id": vault_space_id, "title": "Тайный рецепт", "content": ""})

    r = await auth_client.get("/api/items/search-titles", params={"q": "Тайный рецепт"})
    assert r.status_code == 200 and r.json() == []


async def test_search_item_titles_scoped_to_space_when_given(auth_client):
    space_a = await _make_space(auth_client, name="A")
    space_b = await _make_space(auth_client, name="B")
    await auth_client.post("/api/items", json={"space_id": space_a, "title": "Общее имя", "content": ""})
    await auth_client.post("/api/items", json={"space_id": space_b, "title": "Общее имя", "content": ""})

    r = await auth_client.get("/api/items/search-titles", params={"q": "Общее", "space_id": space_a})
    assert len(r.json()) == 1
    assert r.json()[0]["space_id"] == space_a


# --- /{item_id}/backlinks: заметки, ссылающиеся на эту -----------------------

async def test_item_backlinks_finds_referencing_notes(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Целевая", "content": "x"})
    target_id = r.json()["id"]

    link_html = f'<a data-note-link data-item-id="{target_id}">Целевая</a>'
    r = await auth_client.post(
        "/api/items", json={"space_id": space_id, "title": "Ссылающаяся", "content": f"Текст {link_html}"}
    )
    referencing_id = r.json()["id"]
    await auth_client.post(
        "/api/items", json={"space_id": space_id, "title": "Не ссылающаяся", "content": "просто текст"}
    )

    r = await auth_client.get(f"/api/items/{target_id}/backlinks")
    assert r.status_code == 200
    ids = [i["id"] for i in r.json()]
    assert ids == [referencing_id]


async def test_item_backlinks_excludes_self_reference(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    item_id = r.json()["id"]
    # Ссылка заметки саму на себя не должна попасть в её же бэклинки
    await auth_client.patch(f"/api/items/{item_id}", json={"content": f'<a data-note-link data-item-id="{item_id}"></a>'})

    r = await auth_client.get(f"/api/items/{item_id}/backlinks")
    assert r.json() == []


async def test_item_backlinks_requires_access_to_target_item(auth_client, _client_factory, db_session):
    from app.models import User
    from app.security import create_session_token, hash_password

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "T", "content": "x"})
    item_id = r.json()["id"]

    outsider = User(username="backlinks_outsider", password_hash=hash_password("x"), name="Outsider")
    db_session.add(outsider)
    await db_session.flush()
    client = _client_factory()
    client.cookies.set("notenotes_session", create_session_token(outsider.id))

    r = await client.get(f"/api/items/{item_id}/backlinks")
    assert r.status_code == 404


# --- плеер: автопрокрутка в полноэкранном режиме ---------------------------


async def test_player_settings_roundtrip_and_reset(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]
    assert r.json()["player"] is None

    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 15, "duration": 220}})
    assert r.status_code == 200
    assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": None, "by_tempo": False}

    # Настройка — не правка текста: версий не добавляет, остальное не трогает.
    r = await auth_client.get(f"/api/items/{item_id}/versions")
    assert r.json() == []
    r = await auth_client.patch(f"/api/items/{item_id}", json={"pinned": True})
    assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": None, "by_tempo": False}

    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": None})
    assert r.status_code == 200 and r.json()["player"] is None


async def test_player_tempo_roundtrip_and_removal(auth_client, db_session):
    """Темп для метронома живёт в той же настройке. Клиент шлёт её целиком:
    пришла без темпа — темп убран, а не «оставлен как был»."""
    import uuid

    from app.models import Item

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]

    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 15, "duration": 220, "bpm": 96}})
    assert r.status_code == 200
    assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": 96, "by_tempo": False}
    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": 96, "by_tempo": False}
    # Темп — тоже настройка, а не правка текста.
    r = await auth_client.get(f"/api/items/{item_id}/versions")
    assert r.json() == []

    for without in ({"intro": 15, "duration": 220}, {"intro": 15, "duration": 220, "bpm": None}):
        await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 15, "duration": 220, "bpm": 96}})
        r = await auth_client.patch(f"/api/items/{item_id}", json={"player": without})
        assert r.status_code == 200
        assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": None, "by_tempo": False}
        # В базе незаданного темпа нет вовсе — та же пара чисел, что до метронома.
        item = await db_session.get(Item, uuid.UUID(item_id), populate_existing=True)
        assert item.properties["player"] == {"intro": 15, "duration": 220}


async def test_player_tempo_validation(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]

    for bad in (29, 301, 0, -120, 96.5, "быстро"):
        r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 0, "duration": 200, "bpm": bad}})
        assert r.status_code == 422, bad
    for ok in (30, 300):
        r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 0, "duration": 200, "bpm": ok}})
        assert r.status_code == 200 and r.json()["player"]["bpm"] == ok, ok


async def test_player_by_tempo_roundtrip(auth_client, db_session):
    """«Скорость по темпу» — выбор для песни: хранится рядом с темпом, времена
    бэкенд сам не пересчитывает. Выключенный в базу не пишется вовсе."""
    import uuid

    from app.models import Item

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]

    on = {"intro": 15, "duration": 220, "bpm": 96, "by_tempo": True}
    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": on})
    assert r.status_code == 200 and r.json()["player"] == on
    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.json()["player"] == on
    item = await db_session.get(Item, uuid.UUID(item_id), populate_existing=True)
    assert item.properties["player"] == on
    # Это тоже настройка, а не правка текста.
    r = await auth_client.get(f"/api/items/{item_id}/versions")
    assert r.json() == []

    # Темп сменили — времена остались теми, что прислал клиент.
    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {**on, "bpm": 48}})
    assert r.json()["player"] == {**on, "bpm": 48}

    # Без темпа выбор хранится, но ни на что не влияет — это не ошибка.
    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 15, "duration": 220, "by_tempo": True}})
    assert r.status_code == 200
    assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": None, "by_tempo": True}

    for off in ({"intro": 15, "duration": 220, "bpm": 96}, {"intro": 15, "duration": 220, "bpm": 96, "by_tempo": False}):
        await auth_client.patch(f"/api/items/{item_id}", json={"player": on})
        r = await auth_client.patch(f"/api/items/{item_id}", json={"player": off})
        assert r.status_code == 200
        assert r.json()["player"] == {"intro": 15, "duration": 220, "bpm": 96, "by_tempo": False}
        item = await db_session.get(Item, uuid.UUID(item_id), populate_existing=True)
        assert item.properties["player"] == {"intro": 15, "duration": 220, "bpm": 96}

    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 15, "duration": 220, "by_tempo": "иногда"}})
    assert r.status_code == 422


async def test_broken_tempo_in_properties_reads_as_unset(auth_client, db_session):
    """Битый темп в базе не должен ронять выдачу заметки."""
    import uuid

    from sqlalchemy import update

    from app.models import Item

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]
    await db_session.execute(
        update(Item)
        .where(Item.id == uuid.UUID(item_id))
        .values(properties={"player": {"intro": 15, "duration": 220, "bpm": 9000}})
    )
    await db_session.commit()

    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.status_code == 200 and r.json()["player"] is None


async def test_player_settings_validation(auth_client):
    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]

    for bad in (
        {"intro": -1, "duration": 200},
        {"intro": 0, "duration": 5},
        {"intro": 100, "duration": 105},  # на сам текст меньше 10 секунд
        {"intro": 0, "duration": 99999},
        {"intro": 0},
    ):
        r = await auth_client.patch(f"/api/items/{item_id}", json={"player": bad})
        assert r.status_code == 422, bad

    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.json()["player"] is None


async def test_player_only_patch_keeps_updated_at(auth_client, db_session):
    """Скорость подкручивают во время песни — заметка не должна от этого
    всплывать как «изменённая только что»."""
    import uuid
    from datetime import datetime, timezone

    from sqlalchemy import update

    from app.models import Item

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]
    long_ago = datetime(2020, 1, 1, tzinfo=timezone.utc)
    await db_session.execute(update(Item).where(Item.id == uuid.UUID(item_id)).values(updated_at=long_ago))
    await db_session.commit()

    r = await auth_client.patch(f"/api/items/{item_id}", json={"player": {"intro": 0, "duration": 180}})
    assert r.status_code == 200
    assert datetime.fromisoformat(r.json()["updated_at"]) == long_ago

    # Контроль: любая другая правка время обновляет.
    r = await auth_client.patch(f"/api/items/{item_id}", json={"pinned": True})
    assert datetime.fromisoformat(r.json()["updated_at"]) > long_ago


async def test_broken_player_in_properties_reads_as_unset(auth_client, db_session):
    import uuid

    from sqlalchemy import update

    from app.models import Item

    space_id = await _make_space(auth_client)
    r = await auth_client.post("/api/items", json={"space_id": space_id, "title": "Песня", "content": "куплет"})
    item_id = r.json()["id"]
    await db_session.execute(update(Item).where(Item.id == uuid.UUID(item_id)).values(properties={"player": {"intro": "x"}}))
    await db_session.commit()

    r = await auth_client.get(f"/api/items/{item_id}")
    assert r.status_code == 200 and r.json()["player"] is None
