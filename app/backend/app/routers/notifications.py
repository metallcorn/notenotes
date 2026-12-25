import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Header, HTTPException, WebSocket, WebSocketDisconnect, status
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import realtime, reminder_actions, routines
from app.core.config import get_settings
from app.db import get_db
from app.deps import ensure_space_access, get_current_user, space_member_ids
from app.recurrence import RULES
from app.models import Item, Notification, User
from app.schemas.notification import NotificationCreateIn, NotificationOut, NotificationSnoozeIn
from app.security import decode_session_token
from app.user_timezone import assume_default_timezone

router = APIRouter(prefix="/api/notifications", tags=["notifications"])


@router.get("", response_model=list[NotificationOut])
async def list_notifications(
    scope: str = "due", user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
) -> list[Notification]:
    """scope="due" (по умолчанию) — как раньше, для колокольчика: только уже
    наступившие/немедленные И ещё не выполненные — выполненное не должно
    висеть в колокольчике (жалоба: "чтобы оно исчезло отсюда и из
    колокольчика"). scope="all" — для полноэкранного центра активности
    (ActivityView): и предстоящие, и выполненные тоже, экран сам делит их
    на активные/выполненные по resolved_at, а не по времени."""
    query = select(Notification).where(Notification.user_id == user.id)
    if scope != "all":
        query = query.where(
            or_(Notification.trigger_at.is_(None), Notification.trigger_at <= datetime.now(timezone.utc)),
            Notification.resolved_at.is_(None),
        )
    query = query.order_by(Notification.created_at.desc()).limit(300 if scope == "all" else 100)
    result = await db.execute(query)
    return list(result.scalars().all())


@router.post("", response_model=NotificationOut, status_code=status.HTTP_201_CREATED)
async def create_notification(
    payload: NotificationCreateIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    client_timezone: str | None = Header(default=None, alias="X-Client-Timezone"),
) -> Notification:
    """Прямое REST-создание напоминания — то же самое, что делает
    tools/reminders.py's create_reminder для ассистента, но без прохождения
    через диалог/tool-calling: нужно кнопке "Напомнить" на карточке билета
    (TicketAttachmentCard.tsx), где спрашивать пользователя уже не нужно —
    сама кнопка это подтверждение выбранного времени."""
    trigger_at = payload.trigger_at
    # Фронт (TicketAttachmentCard.tsx/NoteEditor.tsx) шлёт trigger_at через
    # Date.toISOString() — тот всегда с явным "Z" (UTC), так что на практике
    # tzinfo здесь уже есть. Защитный фолбэк на случай наивной даты из
    # другого места — тот же живой пояс браузера, что и у
    # tools/reminders.py.create_reminder (не молчаливый UTC), для
    # согласованности между двумя путями создания одного и того же
    # напоминания.
    trigger_at = assume_default_timezone(trigger_at, client_timezone)

    notification_payload: dict = {}
    recipient_ids = [user.id]
    if payload.item_id:
        try:
            item_id = uuid.UUID(payload.item_id)
        except ValueError:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Некорректный id заметки") from None
        item = await db.get(Item, item_id)
        if item is None or item.deleted_at is not None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Заметка не найдена")
        await ensure_space_access(db, item.space_id, user.id)
        notification_payload = {
            "item_id": str(item.id), "space_id": str(item.space_id), "material_type": item.material_type
        }
        # Права на спейс общие для всех участников — напоминание в общей
        # заметке должно сработать у каждого из них, не только у автора
        # (тот же fan-out, что tools/reminders.py::create_reminder).
        recipient_ids = await space_member_ids(db, item.space_id)
        if user.id not in recipient_ids:
            recipient_ids.append(user.id)

    repeat = (payload.repeat or "").strip().lower() or None
    if repeat is not None and repeat not in RULES:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Неизвестное правило повтора: {repeat}. Допустимы: {', '.join(RULES)}",
        )

    own_notification: Notification | None = None
    for recipient_id in recipient_ids:
        notification = Notification(
            user_id=recipient_id,
            type="reminder",
            repeat_rule=repeat,
            title=payload.title,
            body=payload.body,
            payload=notification_payload,
            trigger_at=trigger_at,
        )
        db.add(notification)
        if recipient_id == user.id:
            own_notification = notification
    await db.commit()
    await db.refresh(own_notification)
    return own_notification


@router.delete("/{notification_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_notification(
    notification_id: uuid.UUID, user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
) -> None:
    """Отмена/скрытие — и для ещё не наступившего напоминания (жалоба в
    отзыве: "как его отменить"), и для старого прочитанного, которое просто
    больше не нужно в истории. Диспетчер (notification_dispatch.py) ищет по
    id из выборки — раз строки не будет, отправка сама собой не случится,
    отдельно "отменять" в диспетчере нечего."""
    notification = await db.get(Notification, notification_id)
    if notification is None or notification.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Уведомление не найдено")
    await db.delete(notification)
    await db.commit()


@router.post("/{notification_id}/resolve", response_model=NotificationOut)
async def resolve_notification(
    notification_id: uuid.UUID, user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
) -> Notification:
    """"Выполнено" — независимая ось от trigger_at (реальная жалоба: время
    напоминания прошло не значит, что дело сделано). Тот же путь, которым
    пользуется и инструмент ассистента resolve_reminder
    (tools/reminders.py) — один REST-эндпоинт на оба входа."""
    notification = await db.get(Notification, notification_id)
    if notification is None or notification.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Уведомление не найдено")
    if (
        notification.type == routines.NOTIFICATION_TYPE
        # Приёма уже нет (рутина удалена, приём закрыт иначе) — отмечать
        # нечего, но карточку человек закрыть должен: ниже, как обычную.
        and await routines.dose_for_notification(db, user.id, notification.id) is not None
    ):
        # Пинг приёма: «сделано» — это «дал», и закрывается приём целиком,
        # у всех участников (app/routines.py), а не одна эта строка.
        await _routine_action(db, notification, user, lambda item, dose_id: routines.mark_done(db, item, dose_id, user=user))
        await db.refresh(notification)
        return notification
    if notification.resolved_at is None:
        notification.resolved_at = datetime.now(timezone.utc)
        await db.commit()
        await db.refresh(notification)
    return notification


async def _routine_action(db: AsyncSession, notification: Notification, user: User, action) -> None:
    payload = notification.payload or {}
    try:
        item = await routines.lock_item(db, uuid.UUID(str(payload.get("item_id"))))
    except ValueError:
        item = None
    if item is None or item.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Рутина не найдена")
    await ensure_space_access(db, item.space_id, user.id)
    try:
        await action(item, str(payload.get("dose_id")))
    except routines.RoutineError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from None
    await db.commit()


@router.post("/{notification_id}/snooze", response_model=NotificationOut)
async def snooze_notification(
    notification_id: uuid.UUID,
    body: NotificationSnoozeIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Notification:
    """«Отложить» — сработать заново позже (reminder_actions.py). Тот же
    код, что у кнопок в Telegram: «завтра утром» должно значить одно и то
    же в обоих местах."""
    notification = await db.get(Notification, notification_id)
    if notification is None or notification.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Уведомление не найдено")
    if body.preset not in reminder_actions.PRESETS:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Неизвестный вариант: {body.preset}. Допустимы: {', '.join(reminder_actions.PRESETS)}",
        )
    until = reminder_actions.snooze_until(body.preset, user)
    if notification.type == routines.NOTIFICATION_TYPE:
        # Отложить приём — общее действие: замолкает у всех участников.
        await _routine_action(db, notification, user, lambda item, dose_id: routines.snooze(db, item, dose_id, user=user, until=until))
        await db.refresh(notification)
        return notification
    reminder_actions.snooze(db, notification, until)
    await db.commit()
    await db.refresh(notification)
    return notification


@router.post("/{notification_id}/unresolve", response_model=NotificationOut)
async def unresolve_notification(
    notification_id: uuid.UUID, user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
) -> Notification:
    """Отменить пометку "выполнено" — вернуть в активные (передумал/отметил
    по ошибке)."""
    notification = await db.get(Notification, notification_id)
    if notification is None or notification.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Уведомление не найдено")
    if notification.resolved_at is not None:
        notification.resolved_at = None
        await db.commit()
        await db.refresh(notification)
    return notification


@router.post("/{notification_id}/read", response_model=NotificationOut)
async def mark_read(
    notification_id: uuid.UUID, user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
) -> Notification:
    notification = await db.get(Notification, notification_id)
    if notification is None or notification.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Уведомление не найдено")
    if notification.read_at is None:
        notification.read_at = datetime.now(timezone.utc)
        await db.commit()
        await db.refresh(notification)
    return notification


@router.post("/read-all", status_code=status.HTTP_204_NO_CONTENT)
async def mark_all_read(user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)) -> None:
    result = await db.execute(
        select(Notification).where(Notification.user_id == user.id, Notification.read_at.is_(None))
    )
    now = datetime.now(timezone.utc)
    for notification in result.scalars().all():
        notification.read_at = now
    await db.commit()


@router.websocket("/ws")
async def notifications_ws(websocket: WebSocket) -> None:
    """Тот же паттерн, что space_ws (routers/spaces.py) — клиент ничего не
    шлёт, только получает {"kind": "notifications"} при новом/наступившем
    уведомлении, чтобы перезапросить react-query кэш вместо ожидания
    очередного опроса (useNotifications, раньше раз в минуту)."""
    await websocket.accept()

    settings = get_settings()
    session_token = websocket.cookies.get(settings.session_cookie_name)
    user_id = decode_session_token(session_token) if session_token else None
    if user_id is None:
        await websocket.close(code=4401)
        return

    realtime.register_user(user_id, websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        realtime.unregister_user(user_id, websocket)
