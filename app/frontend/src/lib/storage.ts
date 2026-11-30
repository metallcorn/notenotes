// Мелкое состояние UI (что свёрнуто, что открыто последним) — не часть
// данных на бэкенде, живёт только в браузере. localStorage, а не react-query
// cache: должно переживать перезагрузку страницы.

import { BEAT_LOOKS, normalizeBeatCorner, normalizeBeatScale, type BeatLook } from "./metronome";

const PREFIX = "notenotes:";

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw !== null ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // приватный режим / квота исчерпана — не критично, просто не запомнили
  }
}

/** Место плавающей плашки: доли свободного места экрана, 0…1. */
export interface FloatPos {
  x: number;
  y: number;
}

function readFloatPos(key: string): FloatPos | null {
  const v = read<Partial<FloatPos> | null>(key, null);
  const ok = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
  return v && ok(v.x) && ok(v.y) ? { x: v.x, y: v.y } : null;
}

export interface ActiveSelection {
  spaceId: string;
  folderId: string | null;
}

export const uiStorage = {
  getLastItemId: (spaceId: string): string | null => read<string | null>(`lastItem:${spaceId}`, null),
  setLastItemId: (spaceId: string, itemId: string | null): void => write(`lastItem:${spaceId}`, itemId),

  getCollapsedSpaces: (): string[] => read<string[]>("collapsedSpaces", []),
  setCollapsedSpaces: (ids: string[]): void => write("collapsedSpaces", ids),

  getSidebarCollapsed: (): boolean => read<boolean>("sidebarCollapsed", false),
  setSidebarCollapsed: (v: boolean): void => write("sidebarCollapsed", v),

  getListCollapsed: (): boolean => read<boolean>("listCollapsed", false),
  setListCollapsed: (v: boolean): void => write("listCollapsed", v),

  // Ширина панели спейсов/списка заметок на десктопе (px, перетаскиванием
  // за границу панели) — реальная жалоба: раньше была фиксированной
  // (256/320px), тот же принцип, что и у getNotePanelWidth.
  getSidebarWidth: (): number => read<number>("sidebarWidth", 256),
  setSidebarWidth: (v: number): void => write("sidebarWidth", v),

  getListPanelWidth: (): number => read<number>("listPanelWidth", 320),
  setListPanelWidth: (v: number): void => write("listPanelWidth", v),

  getActiveSelection: (): ActiveSelection | null => read<ActiveSelection | null>("activeSelection", null),
  setActiveSelection: (v: ActiveSelection | null): void => write("activeSelection", v),

  // Отдельно от activeSelection: тот пишется только из выбора папки в
  // Заметках (selectFolder) — если последним пользователь сидел в
  // Ассистенте, activeSelection.spaceId мог быть про другой (старый)
  // спейс. При рестарте это резолвило дефолтный спейс не туда, и список
  // диалогов ассистента выглядел пустым — "куда-то пропали чаты"
  // (реальная жалоба). lastSpaceId пишется при КАЖДОЙ смене активного
  // спейса, независимо от экрана (заметки/ассистент/корзина).
  getLastSpaceId: (): string | null => read<string | null>("lastSpaceId", null),
  setLastSpaceId: (v: string | null): void => write("lastSpaceId", v),

  // Ширина текста в редакторе — как в Confluence: узкий/широкий/во весь
  // экран. Глобальная настройка чтения, не свойство конкретной заметки.
  getContentWidth: (): ContentWidth => read<ContentWidth>("contentWidth", "narrow"),
  setContentWidth: (v: ContentWidth): void => write("contentWidth", v),

  // Масштаб содержимого (1 = 100%) — тоже настройка устройства: на планшете
  // крупнее, на телефоне как есть. Читать через lib/contentScale.ts, не
  // напрямую: там шаги шкалы и подписка для всех, кто рисует содержимое.
  getContentScale: (): number => read<number>("contentScale", 1),
  setContentScale: (v: number): void => write("contentScale", v),

  // Полный экран (components/ReaderMode.tsx): подсказка «тап — показать
  // кнопки» нужна, пока человек сам ни разу их не вызвал.
  getReaderHintSeen: (): boolean => read<boolean>("readerHintSeen", false),
  setReaderHintSeen: (v: boolean): void => write("readerHintSeen", v),

  // Куда человек перетащил отсчёт вступления — чтобы тот не закрывал ему
  // текст. Доли свободного места экрана (0…1), а не пиксели: место то же и
  // после поворота телефона. Пусто — отсчёт стоит внизу по центру.
  getReaderCountdownPos: (): FloatPos | null => readFloatPos("readerCountdownPos"),
  setReaderCountdownPos: (v: FloatPos): void => write("readerCountdownPos", v),

  // Метроном плеера (lib/metronome.ts). Темп — настройка песни и лежит в
  // заметке, а показывать ли его и как — дело устройства: гитаристу нужны
  // мигающие края, вокалисту с тем же текстом они мешают.
  getReaderBeatLook: (): BeatLook => {
    const v = read<unknown>("readerBeatLook", "off");
    return BEAT_LOOKS.find((look) => look === v) ?? "off";
  },
  setReaderBeatLook: (v: BeatLook): void => write("readerBeatLook", v),
  // Куда перетащили точку метронома. Пусто — правый верхний угол.
  getReaderBeatPos: (): FloatPos | null => readFloatPos("readerBeatPos"),
  setReaderBeatPos: (v: FloatPos): void => write("readerBeatPos", v),
  // Размер точки (доля обычного) и скругление рамки «Края экрана» под углы
  // экрана, px. Тоже дело устройства; пустое скругление — «не выбирали».
  getReaderBeatScale: (): number => normalizeBeatScale(read<unknown>("readerBeatScale", 1)),
  setReaderBeatScale: (v: number): void => write("readerBeatScale", v),
  getReaderBeatCorner: (): number | null => normalizeBeatCorner(read<unknown>("readerBeatCorner", null)),
  setReaderBeatCorner: (v: number): void => write("readerBeatCorner", v),

  // Тот же переключатель ширины, что у заметок, но отдельная настройка —
  // ширина чата с ассистентом не обязана совпадать с шириной заметок.
  getChatContentWidth: (): ContentWidth => read<ContentWidth>("chatContentWidth", "narrow"),
  setChatContentWidth: (v: ContentWidth): void => write("chatContentWidth", v),

  // Ширина боковой панели "Спросить ассистента" на десктопе (px,
  // перетаскиванием) — реальная жалоба: фиксированные 420px не подходят
  // всем, хочется двигать самому, как и остальные ширины в приложении.
  getNotePanelWidth: (): number => read<number>("notePanelWidth", 420),
  setNotePanelWidth: (v: number): void => write("notePanelWidth", v),

  // Какой из трёх верхнеуровневых экранов был открыт — иначе обновление
  // страницы всегда откатывало на «Заметки», даже если человек сидел в
  // Ассистенте или Корзине (жалоба из отзыва).
  getViewMode: (): ViewMode => read<ViewMode>("viewMode", "notes"),
  setViewMode: (v: ViewMode): void => write("viewMode", v),

  // Один глобальный ключ, не по спейсам — диалоги ассистента больше не
  // привязаны к спейсу с точки зрения пользователя (список общий на все
  // спейсы сразу), так что и "последний открытый диалог" тоже один на всё,
  // а не разный для каждого спейса.
  // Недавно ОТКРЫТЫЕ записи (замечание 22.10: «Недавние» на Главной — только
  // по дате правки, а только что прочитанная заметка туда не попадала).
  // Сервер просмотры не считает, поэтому список локальный: последние 8 id.
  getRecentlyOpened: (): string[] => read<string[]>("recentlyOpened", []),
  pushRecentlyOpened: (id: string): void =>
    write("recentlyOpened", [id, ...read<string[]>("recentlyOpened", []).filter((x) => x !== id)].slice(0, 8)),
  getLastDialogId: (): string | null => read<string | null>("lastDialog", null),
  setLastDialogId: (dialogId: string | null): void => write("lastDialog", dialogId),

  // Автоозвучивание новых ответов ассистента (TTS) — глобальный переключатель,
  // отдельный от ручной кнопки "озвучить" на каждой реплике.
  getAutoSpeak: (): boolean => read<boolean>("autoSpeak", false),
  setAutoSpeak: (v: boolean): void => write("autoSpeak", v),

  // Реальная жалоба: технические чипы вызовов инструментов (ToolCallRow —
  // "🔧 search_base" и т.п.) занимают место и выглядят некрасиво в обычном
  // использовании, но крайне полезны для отладки — не убираем совсем, а
  // прячем по умолчанию за переключателем в шапке чата.
  getShowToolDebug: (): boolean => read<boolean>("showToolDebug", false),
  setShowToolDebug: (v: boolean): void => write("showToolDebug", v),

  // Три режима заметки — Просмотр (только читать)/WYSIWYG/Markdown.
  // Реальная просьба: последний выбранный режим должен переживать переход
  // между заметками и перезагрузку — иначе каждая заметка открывается в
  // WYSIWYG заново, даже если человек специально держит "Просмотр", чтобы
  // листать заметки без риска что-то случайно поменять или вызвать
  // клавиатуру на мобильном.
  getNoteEditorMode: (): NoteEditorMode => read<NoteEditorMode>("noteEditorMode", "wysiwyg"),
  setNoteEditorMode: (v: NoteEditorMode): void => write("noteEditorMode", v),

  // Тёмная тема (KDE Breeze Dark) — "system" дефолтом: пользователь,
  // просивший эту фичу, сидит в тёмном KDE, "системная" сразу даёт ему
  // то, что нужно, без лишнего клика; кто угодно другой на светлой ОС
  // как видел светлую тему, так и продолжит её видеть. Читается СИНХРОННО
  // инлайн-скриптом в index.html до монтирования React (см. lib/theme.ts)
  // — без этого при загрузке страница на долю секунды мигала бы светлым.
  getTheme: (): Theme => read<Theme>("theme", "system"),
  setTheme: (v: Theme): void => write("theme", v),
};

export type ContentWidth = "narrow" | "wide" | "full";
export type ViewMode = "notes" | "assistant" | "trash" | "activity" | "documents";
export type NoteEditorMode = "view" | "wysiwyg" | "raw";
export type Theme = "light" | "dark" | "system";
