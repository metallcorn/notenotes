import { useEditor, EditorContent, BubbleMenu } from "@tiptap/react";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import LinkExtension from "@tiptap/extension-link";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import { createLowlight, common } from "lowlight";
import { Markdown } from "tiptap-markdown";
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, CSSProperties, RefObject } from "react";
import { createPortal } from "react-dom";
import { AlarmClock, Archive, ArrowRight, ChevronDown, ChevronLeft, Code2, Download, Eye, FileText, Globe, History, Lock, Maximize, MoreVertical, Palette, Pencil, Pin, PinOff, Smile, Sparkles, Tag as TagIcon, Trash2, Users, WifiOff } from "lucide-react";
import { ApiError } from "../api/client";
import type { Item, UploadResult } from "../api/types";
import { dateLocale, t } from "../i18n";
import { formatRelativeDay } from "../lib/format";
import { NOTE_COLORS } from "../lib/noteColors";
import { tagColor } from "../lib/tagColor";
import { PHONE_QUERY, useMediaQuery } from "../lib/useMediaQuery";
import { takePendingNoteAction } from "../lib/pendingNoteAction";
import { uiStorage, type ContentWidth } from "../lib/storage";
import { useContentScale, useScaleScrollAnchor, useZoomGestures } from "../lib/contentScale";
import { useNoteAutosave } from "../lib/useNoteAutosave";
import { splitByUploadLimit, type RejectedUpload } from "../lib/uploadLimits";
import { newUploadId, uploadQueue, useHasActiveUploads, type DeliveryResult, type UploadTask } from "../lib/uploadQueue";
import TableOfContentsPanel from "./TableOfContentsPanel";
import { useVersionCheck } from "../lib/useVersionCheck";
import { getVaultKey } from "../lib/vaultSession";
import { downloadFile, inlineImages, sanitizeFilename, wrapHtmlDocument } from "../lib/export";
import {
  useAddItemTag,
  useAiTransform,
  useArchiveItem,
  useCreateReminder,
  useCreateTag,
  useDeleteItem,
  useFolders,
  useItem,
  useItemBacklinks,
  useMe,
  useMigrateItemToVault,
  useMoveItemSpace,
  useRemoveItemTag,
  useSpaces,
  useSuggestTags,
  useTags,
  useUpdateItem,
} from "../api/hooks";
import VersionHistoryPanel from "./VersionHistoryPanel";
import EditorToolbar from "./EditorToolbar";
import MobileEditorToolbar from "./MobileEditorToolbar";
import ContentScaleButton, { ContentScaleBadge } from "./ContentScaleControl";
import ReaderMode, { ReaderEnterButton, exitNativeFullscreen, requestNativeFullscreen } from "./ReaderMode";
import NoteLookSheet from "./NoteLookSheet";
import AiMenu, { type AiAction } from "./AiMenu";
import ImageToolbar from "./ImageToolbar";
import VideoToolbar from "./VideoToolbar";
import CodeBlockToolbar from "./CodeBlockToolbar";
import TableToolbar from "./TableToolbar";
import Spinner from "./Spinner";
import ConfirmDialog from "./ConfirmDialog";
import UploadTooBigDialog from "./UploadTooBigDialog";
import MoveItemModal from "./MoveItemModal";
import ReminderModal from "./ReminderModal";
import { scrollToText } from "../lib/findInDoc";
import NoteAssistantModal from "./NoteAssistantModal";
import ShareNoteModal from "./ShareNoteModal";
import RecordingPanel from "./RecordingPanel";
import ExportMenu from "./ExportMenu";
import { ResizableImage } from "../extensions/ResizableImage";
import { Video } from "../extensions/Video";
import { Audio } from "../extensions/Audio";
import { LinkPreview } from "../extensions/LinkPreview";
import { DocumentAttachment, serializeDocumentAttachment } from "../extensions/DocumentAttachment";
import { UrlCheckAttachment } from "../extensions/UrlCheckAttachment";
import { DeliveryAttachment } from "../extensions/DeliveryAttachment";
import { TicketAttachment } from "../extensions/TicketAttachment";
import { Spacer } from "../extensions/Spacer";
import { HideImageProcessingPlaceholder } from "../extensions/HideImageProcessingPlaceholder";
import { ProcessingPlaceholder } from "../extensions/ProcessingPlaceholder";
import { UploadPlaceholder } from "../extensions/UploadPlaceholder";
import { TrailingParagraph } from "../extensions/TrailingParagraph";
import { Callout } from "../extensions/Callout";
import { NoteLink } from "../extensions/NoteLink";
import { NoteLinkSuggestion } from "../extensions/NoteLinkSuggestion";
import { InlineLinkFavicon } from "../extensions/InlineLinkFavicon";
import { DataRecognition } from "../extensions/DataRecognition";
import { DetectedAddressLinks } from "../extensions/DetectedAddressLinks";
import { ReminderAnchor } from "../extensions/ReminderAnchor";
import { ImageOcrResult } from "../extensions/ImageOcrResult";
import { recognitionMarkdown, recognitionNode } from "../lib/recognitionBlock";
import { SlashCommand } from "../extensions/SlashCommand";
import { TableEmbed } from "../extensions/TableEmbed";
import { ChartEmbed, type ChartEmbedAttrs } from "../extensions/ChartEmbed";
import InsertChartModal from "./InsertChartModal";
import InsertTableModal from "./InsertTableModal";
import { CollabProvider, type CollabStatus } from "../lib/collabProvider";
import { attachCollab, detachCollab } from "../lib/collabState";
import { clickIntoText, settleOnText } from "../lib/editorSelection";
import { enqueueEdit } from "../lib/offlineQueue";

// Детерминированный цвет курсора участника из его id — тот же человек
// всегда одного цвета у всех остальных, без координации между клиентами.
const CURSOR_COLORS = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#3b82f6", "#a855f7", "#ec4899"];
function cursorColorForUser(userId: string | undefined): string {
  if (!userId) return CURSOR_COLORS[0];
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  return CURSOR_COLORS[hash % CURSOR_COLORS.length];
}

// Только когда вставленный текст ЦЕЛИКОМ — голая ссылка (случай "вставил
// ссылку на сайт, чтобы сохранить на потом" — реальный сценарий из
// отзыва). Ссылки внутри обычного текста остаются обычными подчёркнутыми
// ссылками — превращать их в карточки было бы избыточно и ломало бы поток
// чтения.
const BARE_URL_RE = /^https?:\/\/\S+$/;

// Реальный запрос: вставил ссылку на заметку, скопированную из адресной
// строки браузера (?item=<uuid>) — должна распознаться как ссылка на СВОЮ
// заметку (NoteLink.ts), а не превратиться в generic-превью с попыткой
// затянуть og:title с собственного домена. Только СВОЙ origin — ссылка на
// другой self-hosted инстанс Notenotes не должна считаться внутренней.
export function parseInternalNoteLink(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.origin !== window.location.origin) return null;
    const itemId = url.searchParams.get("item");
    if (!itemId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId)) return null;
    return itemId;
  } catch {
    return null;
  }
}

const EmojiPickerPopover = lazy(() => import("./EmojiPickerPopover"));
const lowlight = createLowlight(common);

// "view" — Просмотр (только читать, не редактируется, клавиатура не
// вызывается на мобильном), "wysiwyg" — обычное визуальное редактирование,
// "raw" — редактор Markdown-текста напрямую. Реальная просьба: три режима,
// не два — иногда нужно просто пролистать открытую заметку без риска
// случайно что-то изменить.
type Mode = "view" | "wysiwyg" | "raw";

const MODE_LABEL: Record<Mode, string> = { view: "Просмотр", wysiwyg: "WYSIWYG", raw: "Markdown" };
// Подписи режимов в шторке телефона — короче и по-русски (макет «Заметка: меню»).
const MODE_LABEL_SHEET: Record<Mode, string> = { view: t("note.menu.read"), wysiwyg: t("note.menu.edit"), raw: t("note.menu.markdown") };
const MODE_ICON: Record<Mode, typeof Eye> = { view: Eye, wysiwyg: Pencil, raw: Code2 };

const COLORS = NOTE_COLORS;

// Реальная жалоба: на мобильном вся строка действий (режим/цвет/закрепить/
// поделиться/история/экспорт/архив/удалить) не схлопывалась — заголовку
// заметки не оставалось места тапнуть и переименовать. Портал-в-body — тот
// же приём, что у FolderMenu (FolderTree.tsx)/NoteTemplateMenu
// (NoteList.tsx): позиционируется от кнопки-триггера через
// getBoundingClientRect, не зависит от overflow предков.
function MobileNoteActionsMenu({
  triggerRef,
  item,
  mode,
  switchMode,
  updateItem,
  currentSpaceIsPublicPages,
  setShowShareModal,
  setShowHistory,
  handleExport,
  archiveItem,
  setConfirmingDelete,
  deleteItem,
  openLook,
  openMove,
  openReminder,
  vaultTargetId,
  onToVault,
  suggestTags,
  onReader,
  onClose,
}: {
  triggerRef: RefObject<HTMLButtonElement>;
  item: Item;
  mode: Mode;
  switchMode: (m: Mode) => void;
  updateItem: { mutate: (payload: { id: string; pinned?: boolean; color?: string | null }) => void };
  currentSpaceIsPublicPages: boolean;
  setShowShareModal: (v: boolean) => void;
  setShowHistory: (v: boolean | ((prev: boolean) => boolean)) => void;
  handleExport: (format: "md" | "html") => Promise<void> | void;
  archiveItem: { mutate: (id: string) => void; isPending: boolean };
  setConfirmingDelete: (v: boolean) => void;
  deleteItem: { isPending: boolean };
  openLook: () => void;
  openMove: () => void;
  openReminder: () => void;
  // Разблокированный сейф, куда можно перенести заметку; null — плитки нет.
  vaultTargetId: string | null;
  onToVault: (spaceId: string) => void;
  suggestTags: { mutate: () => void; isPending: boolean };
  onReader: () => void;
  onClose: () => void;
}) {
  // triggerRef больше не нужен для позиционирования: меню — шторка снизу
  // (макет «Заметка: меню ⋯», 21.10), а не выпадающий список у кнопки.
  void triggerRef;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const tile = (label: string, Icon: typeof Pin, onClick: () => void, opts?: { disabled?: boolean; dark?: boolean; active?: boolean }) => (
    <button
      type="button"
      onClick={onClick}
      disabled={opts?.disabled}
      className={`flex h-[78px] flex-col items-center justify-center gap-1.5 rounded-2xl text-xs font-bold transition-colors disabled:opacity-50 ${
        opts?.dark
          ? "bg-nav text-lime"
          : opts?.active
            ? "bg-brand-soft text-brand-text"
            : "bg-muted text-primary hover:bg-muted-hover"
      }`}
    >
      <Icon size={20} strokeWidth={2.2} />
      {label}
    </button>
  );
  const row = (label: string, Icon: typeof Pin, onClick: () => void, opts?: { disabled?: boolean; danger?: boolean }) => (
    <button
      type="button"
      onClick={onClick}
      disabled={opts?.disabled}
      className={`flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] font-bold hover:bg-muted-hover disabled:opacity-50 ${
        opts?.danger ? "text-danger" : "text-primary"
      }`}
    >
      <Icon size={20} strokeWidth={2.2} /> {label}
    </button>
  );

  return createPortal(
    <div
      className="modal-in fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Действия с заметкой"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="sheet-in max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-surface px-4 pb-[max(20px,var(--safe-bottom))] pt-2.5 shadow-xl sm:rounded-3xl sm:pb-5"
      >
        <div className="mx-auto mb-3 h-[5px] w-10 rounded-full bg-muted-active sm:hidden" aria-hidden="true" />
        <div role="radiogroup" aria-label="Режим" className="grid grid-cols-3 gap-1 rounded-2xl bg-muted p-1">
          {(["view", "wysiwyg", "raw"] as const).map((m) => (
            <button
              key={m}
              role="radio"
              aria-checked={mode === m}
              onClick={() => {
                switchMode(m);
                onClose();
              }}
              className={`h-10 rounded-xl text-sm font-bold transition-colors ${
                mode === m ? "bg-surface text-primary shadow-card" : "text-secondary"
              }`}
            >
              {MODE_LABEL_SHEET[m]}
            </button>
          ))}
        </div>

        {/* Восемь плиток, как в макете: закрепить, вид, перенести,
            напомнить, ссылка/markdown, история, скачать, в сейф. */}
        <div className="mt-3.5 grid grid-cols-4 gap-2">
          {tile(item.pinned ? t("note.menu.unpin") : t("note.menu.pin"), item.pinned ? PinOff : Pin, () => {
            updateItem.mutate({ id: item.id, pinned: !item.pinned });
            onClose();
          }, { active: item.pinned })}
          {tile(t("note.menu.look"), Smile, () => {
            openLook();
            onClose();
          })}
          {tile(t("note.menu.move"), ArrowRight, () => {
            openMove();
            onClose();
          })}
          {tile(t("note.menu.remind"), AlarmClock, () => {
            openReminder();
            onClose();
          })}
          {currentSpaceIsPublicPages
            ? tile(t("note.menu.link"), Globe, () => {
                setShowShareModal(true);
                onClose();
              })
            : tile(t("note.menu.markdown"), FileText, () => {
                void handleExport("md");
                onClose();
              })}
          {tile(t("note.menu.history"), History, () => {
            setShowHistory((v) => !v);
            onClose();
          })}
          {tile(t("note.menu.download"), Download, () => {
            void handleExport("html");
            onClose();
          })}
          {vaultTargetId
            ? tile(t("note.menu.toVault"), Lock, () => {
                onToVault(vaultTargetId);
                onClose();
              }, { dark: true })
            : currentSpaceIsPublicPages
              ? tile(t("note.menu.markdown"), FileText, () => {
                  void handleExport("md");
                  onClose();
                })
              : tile("HTML", FileText, () => {
                  void handleExport("html");
                  onClose();
                })}
        </div>

        <div className="mt-3.5 rounded-2xl bg-muted p-1">
          {row(t("reader.enter"), Maximize, () => {
            onReader();
            onClose();
          })}
          {row(t("note.menu.suggestTags"), Sparkles, () => {
            suggestTags.mutate();
            onClose();
          }, { disabled: suggestTags.isPending })}
          {row(t("note.menu.archive"), Archive, () => {
            archiveItem.mutate(item.id);
            onClose();
          }, { disabled: archiveItem.isPending })}
          {row(t("note.menu.delete"), Trash2, () => {
            setConfirmingDelete(true);
            onClose();
          }, { disabled: deleteItem.isPending, danger: true })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function NoteEditor({
  itemId,
  onDeleted,
  onBack,
  highlightAnchorId,
  findText,
  onOpenItem,
}: {
  itemId: string;
  onDeleted: () => void;
  onBack: () => void;
  // Клик по ссылке на другую заметку (NoteLink.ts) — переход в приложении,
  // не по href (заметка живёт по /?item=<id>, а не по отдельному URL,
  // который открылся бы новой вкладкой/страницей).
  onOpenItem?: (id: string) => void;
  // Переход из напоминания, поставленного якорем на конкретную строку
  // (см. ReminderAnchor.ts) — прокрутить и подсветить, тот же приём, что
  // highlightEntryId у ListEditor.tsx.
  highlightAnchorId?: string | null;
  /** Текст, к которому надо прокрутить и подсветить (lib/findInDoc.ts). */
  findText?: string | null;
}) {
  const { data: item, isError, refetch: refetchItem } = useItem(itemId);
  const updateItem = useUpdateItem();
  const deleteItem = useDeleteItem(item?.space_id);
  const archiveItem = useArchiveItem(item?.space_id);
  // OCR/расшифровка видео никогда не запускаются для сейфа (бэкенд не
  // видит plaintext) — плейсхолдер "обрабатывается…" никогда не заменился
  // бы, застряв в заметке навсегда. insertImage/insertUploadedFile ниже
  // используют этот флаг, чтобы его не вставлять.
  const isVaultNote = !!(item && getVaultKey(item.space_id));
  const { data: allTags } = useTags();
  const addTag = useAddItemTag(itemId);
  const removeTag = useRemoveItemTag(itemId);
  const suggestTags = useSuggestTags(itemId);
  const { data: backlinks } = useItemBacklinks(itemId);
  const createTag = useCreateTag();
  const { data: folders } = useFolders(item?.space_id);
  const { data: spaces } = useSpaces();
  const { data: me } = useMe();
  const moveItemSpace = useMoveItemSpace();
  const migrateItemToVault = useMigrateItemToVault();
  const aiTransform = useAiTransform();
  const createReminder = useCreateReminder();

  const [mode, setMode] = useState<Mode>(() => uiStorage.getNoteEditorMode());
  const [showToc, setShowToc] = useState(false);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [showHistory, setShowHistory] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showTagPicker, setShowTagPicker] = useState(false);
  const [tagQuery, setTagQuery] = useState("");
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [pendingSpaceId, setPendingSpaceId] = useState<string | null>(null);
  const [showMoveModal, setShowMoveModal] = useState(false);
  const [showColorPicker, setShowColorPicker] = useState(false);
  // Реальная жалоба: на мобильном вся строка действий (режим/цвет/закрепить/
  // поделиться/история/экспорт/архив/удалить) не схлопывалась — заголовку
  // заметки не оставалось места тапнуть и переименовать. На узких экранах
  // (< md) вся эта группа прячется под одну кнопку "⋮", на md и шире —
  // как раньше, без изменений.
  const [showMobileActions, setShowMobileActions] = useState(false);
  const mobileActionsButtonRef = useRef<HTMLButtonElement>(null);
  // Заголовочный блок телефона внутри скролла — клик по нему не должен
  // уводить фокус в конец документа (см. onMouseDown контейнера).
  const phoneHeadRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Шапка «сжалась»: заголовочный блок уехал вверх, и в тонкой строке
  // вместо пути показывается название; тап по нему — обратно наверх.
  const [headCollapsed, setHeadCollapsed] = useState(false);
  // Шторка «Вид заметки» (эмодзи + цвет) — телефон, макет 21.10.
  const [showLook, setShowLook] = useState(false);
  // Телефон и десктоп — разные деревья шапки (см. useMediaQuery.ts).
  const isPhone = useMediaQuery(PHONE_QUERY);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [reminderModalOpen, setReminderModalOpen] = useState(false);
  const [reminderAnchorPos, setReminderAnchorPos] = useState<number | null>(null);
  const [insertTableModalOpen, setInsertTableModalOpen] = useState(false);
  const [insertTablePos, setInsertTablePos] = useState<number | null>(null);
  const [insertChartPos, setInsertChartPos] = useState<number | null>(null);
  const [assistantModalOpen, setAssistantModalOpen] = useState(false);
  const [assistantRange, setAssistantRange] = useState<{ from: number; to: number } | null>(null);
  const [assistantSelectionText, setAssistantSelectionText] = useState<string | null>(null);
  const [contentWidth, setContentWidth] = useState<ContentWidth>(() => uiStorage.getContentWidth());
  // Масштаб содержимого (lib/contentScale.ts): крупнее или мельче становится
  // только тело заметки, шапка и панели остаются как были.
  const contentScale = useContentScale();
  const zoomGestureActive = useZoomGestures(scrollRef, !!item);
  useScaleScrollAnchor(scrollRef, contentScale);
  // Полный экран (components/ReaderMode.tsx): на экране только заголовок и
  // текст. Режим на это время — «Просмотр»; прежний возвращается на выходе.
  const [reader, setReader] = useState(false);
  // Для BubbleMenu: он берёт shouldShow один раз при монтировании и свежего
  // состояния не видит.
  const readerRef = useRef(false);
  readerRef.current = reader;
  const modeBeforeReader = useRef<Mode | null>(null);
  const readerItemId = useRef<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  // Загрузку файлов ведёт общая очередь (lib/uploadQueue.ts), а не редактор:
  // он один на все заметки, и после перехода к другой заметке вести её
  // было бы некому. Здесь — только то, что касается открытой заметки.
  const hasActiveUploads = useHasActiveUploads(itemId);
  const [rejectedUploads, setRejectedUploads] = useState<{ rejected: RejectedUpload[]; someAccepted: boolean } | null>(null);
  const [recordingPanelOpen, setRecordingPanelOpen] = useState(false);
  const [recordingInsertPos, setRecordingInsertPos] = useState<number | null>(null);

  const savedRef = useRef({ title: "", content: "" });
  const loadedItemIdRef = useRef<string | null>(null);
  // Заметка, для которой загрузка ПОЛНОСТЬЮ завершилась: контент в
  // редакторе, базовая точка savedRef согласована, коллаборация (если она
  // нужна) подключена. До этого момента содержимое редактора — не
  // пользовательские данные, а переходное состояние, и сохранять его нельзя.
  //
  // Реальная потеря данных (2026-09-08, две заметки, второй раз за двое
  // суток): пользователь быстро переключался между заметками. Открыл
  // заметку, через 567 мс ушёл на другую — и «досохранение при
  // переключении» (эффект по [itemId] ниже) немедленно записало на сервер
  // ПУСТОЕ содержимое, потому что документ ещё догружался: GET /collab
  // пришёл уже ПОСЛЕ этого PATCH. Заметка на 2228 символов обнулилась.
  // Дебаунс в 1200 мс тут не спасал — досохранение работает сразу, в этом
  // его смысл.
  const initializedItemIdRef = useRef<string | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // editorExtensions ниже собирается один раз (useMemo с []) — тот же
  // приём, что updateAvailableRef: NoteLink.configure({onOpen}) захватил бы
  // ссылку на onOpenItem, актуальную только на момент ПЕРВОГО монтирования
  // (AppShell.tsx передаёт новую функцию-замыкание на каждый свой рендер),
  // и дальше вызывал бы устаревшую версию с устаревшими setViewMode/
  // setSelectedItemId внутри. Обёртка читает ref в момент клика — сама
  // ссылка на функцию стабильна, но всегда достаёт актуальный колбэк.
  const onOpenItemRef = useRef(onOpenItem);
  useEffect(() => {
    onOpenItemRef.current = onOpenItem;
  }, [onOpenItem]);

  // editorProps (handlePaste/handleDrop) ниже собирается через тот же
  // useMemo([]) приём — файлы из буфера обмена (Ctrl+V) и из
  // перетаскивания снаружи (файловый менеджер ОС) — обе реальные жалобы,
  // ни то ни другое раньше вообще ничего не делало — грузятся через
  // pasteFiles, которая замыкает item/editor/mode — все они меняются между
  // рендерами, поэтому доступ только через ref, обновляемый каждый рендер
  // (в отличие от onOpenItemRef, зависимость тут — сразу много изменчивых
  // значений, проще обновлять без списка deps, чем перечислять их все).
  const pasteFilesRef = useRef((_files: File[], _atPos?: number) => {});
  useEffect(() => {
    pasteFilesRef.current = pasteFiles;
  });

  // Совместное редактирование (Yjs) — провайдер живёт, только пока текущая
  // заметка коллаборативна и открыта; collabItemIdRef — id заметки, к
  // которой он реально привязан (сверяется перед фоновым ресинком ниже).
  // switchTokenRef — защита от гонки при быстром переключении между
  // заметками: асинхронный переход, чей номер не совпадает с актуальным
  // на момент завершения шага, бросается, не применяя результат.
  const collabProviderRef = useRef<CollabProvider | null>(null);
  const collabItemIdRef = useRef<string | null>(null);
  const switchTokenRef = useRef(0);
  // Номер перехода, который ДОШЁЛ до конца (документ заметки в редакторе,
  // а для совместной — ещё и комната подключена). Не равен switchTokenRef —
  // редактор сейчас посреди загрузки или переподключения, и вставленное в
  // него будет затёрто пришедшим содержимым (см. receiveUpload ниже).
  const initDoneTokenRef = useRef(-1);
  const [collabStatus, setCollabStatus] = useState<CollabStatus | null>(null);

  // Реальный найденный баг (пойман через отчёт ErrorBoundary — "can't
  // access property destroy, o is null" внутри ReactNodeViewRenderer):
  // инлайновый литерал массива создавал НОВУЮ ссылку при каждом рендере
  // NoteEditor, а useEditor (без deps) на каждый такой рендер вызывает
  // editor.setOptions(...) заново (сравнение по ссылке в @tiptap/react,
  // не по содержимому) — при частых внешних ре-рендерах (например,
  // разблокировка сейфа в другом месте дерева, которая триггерит
  // ре-рендер всего AppShell) это иногда попадало в момент, когда
  // React-NodeView (TicketAttachment/DocumentAttachment/...) ещё не
  // домонтировался или уже размонтировался — и .destroy() дёргался на
  // null. useMemo с пустыми deps даёт стабильную ссылку: все замыкания
  // внутри (imageInputRef, setReminderAnchorPos, setReminderModalOpen)
  // сами по себе стабильны между рендерами (ref и сеттеры useState),
  // так что пустой deps-массив тут безопасен.
  const editorExtensions = useMemo(
    () => [
      StarterKit.configure({ codeBlock: false }),
      // Чек-листы «- [ ] пункт». Живой случай: внешний ассистент через
      // MCP создал заметку с 14 пунктами в стандартном Markdown, а
      // редактор показал их обычным списком с «[ ]» в тексте. Сериализатор
      // tiptap-markdown task list умел с самого начала — не хватало
      // только самих узлов. nested: вложенные подпункты тоже чекбоксами.
      TaskList,
      TaskItem.configure({ nested: true }),
      CodeBlockLowlight.configure({ lowlight }),
      ResizableImage,
      Video,
      Audio,
      LinkPreview,
      DocumentAttachment,
      UrlCheckAttachment,
      DeliveryAttachment,
      TicketAttachment,
      Spacer,
      ProcessingPlaceholder,
      HideImageProcessingPlaceholder,
      UploadPlaceholder,
      TrailingParagraph,
      Callout,
      NoteLink.configure({ onOpen: (id: string) => onOpenItemRef.current?.(id) }),
      NoteLinkSuggestion,
      InlineLinkFavicon,
      DataRecognition,
      DetectedAddressLinks,
      ReminderAnchor,
      ImageOcrResult,
      TableEmbed,
      ChartEmbed,
      LinkExtension.configure({ HTMLAttributes: { target: "_blank", rel: "noopener noreferrer" } }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Markdown.configure({ html: true, transformPastedText: true }),
      SlashCommand.configure({
        onInsertImage: () => imageInputRef.current?.click(),
        onCreateReminder: (pos: number) => {
          setReminderAnchorPos(pos);
          setReminderModalOpen(true);
        },
        onInsertTable: (pos: number) => {
          setInsertTablePos(pos);
          setInsertTableModalOpen(true);
        },
        onInsertChart: (pos: number) => setInsertChartPos(pos),
      }),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Тот же приём и та же причина, что у editorExtensions выше: editorProps,
  // в отличие от extensions, не разбирается в @tiptap/react особым
  // образом при сравнении — сравнивается по ссылке (compareOptions), а
  // инлайновый объект каждый рендер новый.
  const editorProps = useMemo(
    () => ({
      // «Курсор в конец строки — не печатает» — см. lib/editorSelection.ts.
      handleClick: (view: EditorView, pos: number, event: MouseEvent) => clickIntoText(view, pos, event),
      // Прямой editorProps.handlePaste, а не addPasteRules() у самого узла:
      // у tiptap-markdown включён transformPastedText, который перехватывает
      // вставку текста своим собственным handlePaste ДО обычного механизма
      // paste rules — если положиться на paste rules, превращение ссылки в
      // карточку могло бы вообще не сработать в зависимости от порядка
      // плагинов. editorProps на самом EditorView вызывается раньше любых
      // плагинных handlePaste, так что порядок гарантирован.
      handlePaste: (view: EditorView, event: ClipboardEvent) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length) {
          event.preventDefault();
          void pasteFilesRef.current(files);
          return true;
        }
        const text = event.clipboardData?.getData("text/plain")?.trim();
        if (!text || !BARE_URL_RE.test(text)) return false;
        const { state } = view;
        const internalItemId = parseInternalNoteLink(text);
        // title пустой — NoteLinkCard.tsx сам подтянет название по itemId
        // (см. useItemBrief там) и допишет его в атрибут узла при вставке
        // такой ссылки: в момент вставки мы знаем только id из URL.
        const node = internalItemId
          ? state.schema.nodes.noteLink.create({ itemId: internalItemId, title: "" })
          : state.schema.nodes.linkPreview.create({ url: text });
        view.dispatch(state.tr.replaceSelectionWith(node));
        return true;
      },
      // Реальная жалоба: перетащить файл из файлового менеджера ОС в
      // заметку не работало вообще — как и с handlePaste выше, никакого
      // обработчика drop на файлы не было в принципе (перетаскивание
      // самих узлов editor'а — картинок/блоков внутри заметки — отдельный
      // механизм TipTap, drag-handle, он не затронут). ProseMirror по
      // умолчанию ничего не делает с File-объектами из dataTransfer, если
      // им явно не заняться. posAtCoords — вставка ровно там, куда
      // перетащили, а не в текущее выделение (иначе файл мог бы улететь в
      // совсем другое место заметки, если курсор до этого стоял не там).
      handleDrop: (view: EditorView, event: DragEvent) => {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (!files.length) return false;
        event.preventDefault();
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
        void pasteFilesRef.current(files, coords?.pos);
        return true;
      },
      // Реальная жалоба: "печатаю, жму Enter несколько раз для отступа —
      // визуально вижу пустые строки, но при сохранении/перезагрузке всё
      // пропадает". Причина — лишний ПУСТОЙ абзац в конце документа не
      // меняет сериализованный markdown-текст ни на символ, поэтому
      // onUpdate честно срабатывает, но getMarkdown() возвращает ту же
      // строку — React даже не видит изменения state. Перехват через
      // addKeyboardShortcuts() у расширений (пробовал дважды, разными
      // способами) ненадёжен из-за приоритета keymap-плагинов между
      // расширениями в @tiptap/core — реально не срабатывал на практике.
      // handleKeyDown прямо на EditorView, тот же приём, что уже
      // используется для handlePaste выше — единственный, который
      // подтверждённо сработал при живой проверке (жёсткий перенос
      // реально сохранился в содержимом заметки).
      //
      // Жёсткий перенос строки (hardBreak) вместо разбиения на новый
      // абзац — это НАСТОЯЩИЙ символ в markdown (сериализуется как "\" +
      // перенос строки, tiptap-markdown), не пустая декорация, поэтому не
      // пропадает и не схлопывается, сколько раз подряд Enter ни жми.
      //
      // Реальный найденный регресс первой версии этого фикса: перехват
      // Enter здесь происходит РАНЬШЕ, чем его успевает увидеть плагин
      // Suggestion у SlashCommand.ts (/-меню) — Enter, которым
      // пользователь подтверждает выбор пункта меню ("/отступ" → Enter),
      // вместо этого превращался в перенос строки, а меню просто
      // переставало на Enter/клик реагировать. Проверка textBefore ниже
      // — тот же триггер-паттерн, что у Suggestion (char: "/", без
      // пробела после) — пропускаем перехват, пока слэш-команда набирается.
      //
      // Второй найденный регресс (реальная жалоба): предыдущая версия
      // перехватывала АБСОЛЮТНО КАЖДЫЙ Enter в обычном абзаце — из-за
      // этого нормальное "напечатал текст → Enter → новый абзац" вообще
      // перестало работать, всё превращалось в один абзац с переносами
      // внутри. Перехватывать нужно только ВТОРОЙ Enter подряд (когда
      // абзац, в котором стоит курсор, уже пустой — то есть предыдущий
      // Enter только что создал его штатным способом) — только тогда есть
      // риск потери пустой строки при сохранении; самый первый Enter,
      // разбивающий реальный текст, должен создавать обычный новый абзац.
      handleKeyDown: (view: EditorView, event: KeyboardEvent) => {
        if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
          return false;
        }
        const { state } = view;
        const { $from, empty } = state.selection;
        if (!empty || $from.depth !== 1 || $from.parent.type.name !== "paragraph") {
          return false;
        }
        if ($from.parent.textContent.length > 0) return false;
        const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
        if (/\/\S*$/.test(textBefore)) return false;
        const hardBreak = state.schema.nodes.hardBreak;
        if (!hardBreak) return false;
        view.dispatch(state.tr.replaceSelectionWith(hardBreak.create(), false).scrollIntoView());
        return true;
      },
    }),
    [],
  );

  const editor = useEditor({
    extensions: editorExtensions,
    content: "",
    editorProps,
    onUpdate: ({ editor }) => setContent(editor.storage.markdown.getMarkdown()),
  });

  // Заметки больше нет (удалили в другой вкладке, или это протухшая ссылка
  // «последняя открытая заметка» из localStorage) — не зависаем на вечной
  // загрузке, а просто сбрасываем выбор. Именно !item, а не только isError:
  // офлайн (ТЗ §18) фоновый рефетч тоже падает в isError, но кэшированный
  // item при этом на месте — раньше это забрасывало обратно в "выберите
  // заметку" при каждой открытой офлайн заметке (тот же паттерн бага, что
  // был в App.tsx:RequireAuth, только там про сессию, тут про саму заметку).
  useEffect(() => {
    if (isError && !item) onDeleted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isError]);

  // Заметку сменили — подгружаем её состояние в редактор заново. Для
  // заметок в шареном (не vault) спейсе дополнительно поднимаем живое
  // совместное редактирование (Yjs, см. lib/collabState.ts) — один
  // стабильный editor переиспользуется для всех заметок, поэтому сначала
  // ПОЛНОСТЬЮ отключаемся от предыдущей коллаборативной заметки (если
  // была), и только потом подключаемся к новой — строго по очереди,
  // никогда одновременно (см. обсуждение гонки при быстром переключении).
  // Реальный найденный баг: раньше эффект зависел от ВСЕГО массива spaces —
  // react-query переспрашивает его при возврате фокуса на вкладку (в т.ч.
  // ровно после закрытия нативного диалога выбора файла, как при вставке
  // картинки), и даже при абсолютно тех же данных возвращает НОВУЮ ссылку
  // на массив, из-за чего эффект перезапускался целиком — отключал и
  // заново подключал коллаборацию у уже открытой заметки, сбрасывая
  // курсор ровно в момент, когда пользователь только что вставил файл и
  // собирался печатать дальше. Эффект должен реагировать только на
  // изменение ОДНОГО конкретного примитива (та самая заметка стала/
  // перестала быть vault), а не на переспрос всего списка спейсов.
  const currentSpaceIsVault = spaces?.find((s) => s.id === item?.space_id)?.is_vault ?? null;
  // Кнопка «Поделиться» видна только для заметок в спейсе «Публичные
  // страницы» (routers/items.py::share_item отклонит попытку для любого
  // другого спейса всё равно, но незачем показывать кнопку там, где она
  // гарантированно откажет).
  const currentSpaceIsPublicPages = spaces?.find((s) => s.id === item?.space_id)?.is_public_pages ?? false;

  useEffect(() => {
    if (!item || !editor) return;
    const token = ++switchTokenRef.current;
    const isStale = () => switchTokenRef.current !== token;
    // 2026-08-19: живое совместное редактирование ненадолго отключалось —
    // заметку "Подарок на день рождения" правили одновременно в двух браузерах И
    // через Telegram-ассистента, и она несколько раз опустела. Найденная и
    // закрытая причина: ассистентские тулы update_note/append_to_note
    // (tools/notes.py), и два фоновых воркера (note_recording.py,
    // transcription.py — доделывают расшифровку поверх плейсхолдера) писали
    // в item.content НАПРЯМУЮ, в обход Yjs, и не звали
    // collab.invalidate_room — точно тот же класс бага, что раньше уже был
    // найден и исправлен для vision.py/pdf_processing.py/tickets.py, просто
    // пропущенный в 4 остальных местах. Без invalidate_room открытая с живой
    // коллаборацией заметка не узнавала о чужой правке, и следующий же
    // автосейв из УСТАРЕВШЕГО Yjs-состояния молча затирал её обратно —
    // отсюда и метания content между версиями. Второй, отдельный источник
    // риска — гонка при переключении между заметками (см. isFirstLoadOfThisItem
    // ниже) — тоже сужена. См. [[project_realtime_collab_data_loss]] в
    // памяти сессий.
    const collabEligible = currentSpaceIsVault === false;

    (async () => {
      if (collabProviderRef.current) {
        detachCollab(editor, collabProviderRef.current);
        collabProviderRef.current = null;
        collabItemIdRef.current = null;
      }
      if (isStale()) return;

      // Реальный найденный баг: "вставляю ссылку — заметка её не
      // сохраняет и ссылка тупо пропадает". Между тем, как заметка
      // создаётся (POST) и тем, как этот эффект реально получает её
      // содержимое (GET, а для совместных заметок — ещё и подключение к
      // Yjs-комнате, attachCollab ниже) есть настоящий сетевой зазор.
      // Если пользователь успел вставить/напечатать что-то в редакторе
      // ДО того, как этот эффект досюда добежал, код ниже слепо
      // перезаписывал И React state (setContent), И сам документ
      // редактора (editor.commands.setContent / editor.view.updateState
      // внутри attachCollab) содержимым с сервера, которое ещё ничего не
      // знает об этой правке — вставленное визуально исчезало из
      // редактора и никогда не попадало в автосохранение (действительно
      // "не вводится"/"пропадает", а не проблема сети или деплоя). Раз
      // это ПЕРВАЯ загрузка именно этого id (loadedItemIdRef ещё не
      // совпадает) — текущее содержимое редактора может быть тем, что
      // пользователь уже успел ввести, а не мусором от предыдущей
      // заметки: берём его за основу вместо ответа сервера.
      // Реальный найденный баг (2026-08-19): этот же код срабатывал и при
      // ПЕРЕКЛЮЧЕНИИ между двумя разными существующими заметками, не только
      // при создании новой — редактор один на все заметки, и между тем, как
      // сменился itemId, и тем, как этот эффект реально дошёл до этой
      // строки, DOM редактора ещё показывает содержимое ПРЕДЫДУЩЕЙ заметки.
      // Если оно было непустым, код ниже принимал его за "непойманную
      // правку" уже НОВОЙ заметки и сохранял его поверх неё — чужой текст
      // (или пустота, если предыдущая заметка была пуста) затирал реальное
      // содержимое. Это и есть один из механизмов, приведших к потере
      // контента в живой заметке (см. [[project_realtime_collab_data_loss]]
      // в памяти сессий). Ограничиваем защиту её изначальным смыслом:
      // "пользователь напечатал в СОВСЕМ НОВУЮ заметку до ответа сервера" —
      // сервер для такой заметки ещё гарантированно ничего не знает, то есть
      // item.content с сервера пуст. Если сервер уже прислал непустой
      // content — значит редактор точно показывает не эту заметку, и его
      // содержимое надо просто отбросить, не сохранять.
      const isFirstLoadOfThisItem = loadedItemIdRef.current !== item.id;
      const liveMarkdown = isFirstLoadOfThisItem && !item.content.trim() ? editor.storage.markdown.getMarkdown() : "";
      const hasUnseenLocalEdit = liveMarkdown.trim() !== "";
      const effectiveContent = hasUnseenLocalEdit ? liveMarkdown : item.content;

      setTitle(item.title);
      setContent(effectiveContent);
      // content: "" (не effectiveContent) — если есть незамеченная правка,
      // это специально делает её "ещё не сохранённой" для дебаунс-эффекта
      // ниже (сравнение content !== savedRef.current.content), чтобы он
      // реально досохранил её на сервер, а не посчитал состояние уже
      // синхронизированным.
      savedRef.current = { title: item.title, content: hasUnseenLocalEdit ? "" : item.content };
      loadedItemIdRef.current = item.id;

      if (!collabEligible) {
        if (!hasUnseenLocalEdit) {
          editor.commands.setContent(item.content || "");
          settleOnText(editor);
          // Реальный найденный баг: просто ОТКРЫЛ заметку, ничего не менял —
          // она подскакивала в топ списка, создавалась лишняя версия.
          // TrailingParagraph (extensions/TrailingParagraph.ts) молча
          // дописывает пустой абзац, если заметка заканчивается атом-узлом
          // (карточка ссылки/вложения/билет) — полезно, чтобы можно было
          // кликнуть и печатать после него, но onUpdate после этого видит
          // "новый" markdown, который не совпадает с savedRef.current.content
          // (тем сырым, что пришло с сервера ДО нормализации) — автосейв
          // считает это настоящей правкой пользователя. Синхронизируем
          // базовую точку с тем, что РЕАЛЬНО оказалось в редакторе после
          // setContent (уже с учётом любой такой нормализации), а не с
          // сырым серверным значением — тогда нечего "досохранять".
          restoreUploadCards(item.id);
          const normalized = editor.storage.markdown.getMarkdown();
          setContent(normalized);
          savedRef.current = { ...savedRef.current, content: normalized };
        }
        initializedItemIdRef.current = item.id;
        initDoneTokenRef.current = token;
        setStatus(hasUnseenLocalEdit ? "saving" : "idle");
        setCollabStatus(null);
        return;
      }

      // Реальный найденный риск: item здесь может быть УСТАРЕВШИМ снимком
      // из персистентного react-query кэша (IndexedDB, main.tsx —
      // офлайн-режим, maxAge 30 дней) — компонент мог смонтироваться с
      // ним ДО того, как фоновый рефетч (staleTime по умолчанию 0) успел
      // прийти, а этот эффект зависит только от item?.id, не от
      // item.content — свежий item потом придёт, но эффект из-за этого
      // НЕ перезапустится и не пересеет уже подключённую Yjs-комнату.
      // Если этот клиент окажется сеятелем пустой/новой комнаты
      // (app/collab.py), устаревшее содержимое буквально становится
      // "правдой" для комнаты — следующий же автосейв уезжает на сервер
      // поверх настоящего свежего content. Тот же класс бага, что уже
      // чинили для переподключения ниже, просто для первого
      // подключения — гарантированно свежий сид тем же приёмом
      // "повторяем рефетч, пока не получим настоящие данные".
      let seedContent = effectiveContent;
      if (!hasUnseenLocalEdit) {
        let fresh = await refetchItem();
        while (!isStale() && fresh.data === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          if (isStale()) return;
          fresh = await refetchItem();
        }
        if (isStale()) return;
        if (fresh.data) seedContent = fresh.data.content;
      }

      setCollabStatus("connecting");
      const provider = new CollabProvider(item.id, (s) => {
        if (!isStale()) setCollabStatus(s);
      });
      try {
        await attachCollab(editor, editorExtensions, provider, seedContent || "", {
          name: me?.name ?? "?",
          color: cursorColorForUser(me?.id),
        });
      } catch {
        // Не удалось подключиться — блокируем редактирование этой заметки
        // явно (setEditable ниже реагирует на collabStatus), а не тихо
        // откатываемся на локальное редактирование без синхронизации —
        // осознанный выбор простоты и предсказуемости.
        provider.disconnect();
        if (!isStale()) setCollabStatus("disconnected");
        return;
      }
      if (isStale()) {
        // Успели уйти с этой заметки, пока шло подключение — не оставляем
        // висящее соединение и не трогаем редактор, которым уже владеет
        // следующий переход.
        provider.disconnect();
        return;
      }
      collabProviderRef.current = provider;
      collabItemIdRef.current = item.id;
      // Та же причина, что в некомлаб-ветке выше: attachCollab (см.
      // lib/collabState.ts) намеренно дёргает пустой dispatch сразу после
      // подключения, чтобы TrailingParagraph успел дописать абзац после
      // хвостового атом-узла — это меняет editor.storage.markdown.
      // getMarkdown() относительно сырого item.content, на которое уже
      // указывает savedRef.current (строка выше, до attachCollab).
      // Досогласовываем базовую точку — иначе автосейв через пару секунд
      // молча "досохранит" эту нормализацию как правку пользователя (баг:
      // просто открыл заметку, ничего не трогал — она подскочила в топ
      // списка и обзавелась лишней версией).
      restoreUploadCards(item.id);
      const normalized = editor.storage.markdown.getMarkdown();
      setContent(normalized);
      savedRef.current = { ...savedRef.current, content: normalized };
      initializedItemIdRef.current = item.id;
      initDoneTokenRef.current = token;
      setStatus("idle");
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, editor, currentSpaceIsVault]);

  // Заблокировать редактирование, пока совместная заметка подключается
  // или если связь оборвалась — осознанное решение (см. обсуждение):
  // проще и безопаснее, чем тихо давать печатать локально без синка.
  //
  // Один эффект на обе причины «нельзя печатать» (связь и режим «Просмотр»).
  // Раньше их было два, и каждый выставлял editable по своей причине, не
  // глядя на чужую: переподключение коллаборации делало редактируемой
  // заметку, открытую в «Просмотре».
  // editable — здесь, а не пропом в useEditor(...): та же причина, что у
  // комментария про editorExtensions/editorProps выше — надёжнее явно
  // дёрнуть editor.setEditable, чем полагаться на то, что @tiptap/react
  // подхватит новое значение внутри options-объекта на очередной рендер.
  useEffect(() => {
    if (!editor) return;
    const online = collabStatus !== "connecting" && collabStatus !== "disconnected" && collabStatus !== "stale";
    editor.setEditable(online && mode !== "view");
  }, [editor, collabStatus, mode]);

  // Переподключение к живой коллаборации. Два повода:
  //  - "stale" — сервер сам разорвал комнату (app/collab.py::invalidate_room,
  //    фоновый воркер/ассистент поменял content в обход Yjs) — переподключаемся
  //    сразу, без задержки.
  //  - "disconnected" — обычный обрыв WS (реальный случай: мобильная сеть
  //    рвёт соединение при сворачивании браузера в фон, без явного закрытия)
  //    — раньше на этот случай реконнекта не было вообще: заметка молча
  //      становилась read-only и не восстанавливалась сама, пока пользователь
  //      не откроет её заново. Теперь пробуем сами, с небольшой задержкой
  //      (не долбим сервер, если сеть правда легла надолго).
  // В обоих случаях содержимое запрашивается ЗАНОВО с сервера, а не берётся
  // из состояния на момент предыдущего подключения — иначе следующий же
  // автосейв из устаревшего Yjs-состояния молча затёр бы то, что реально
  // изменилось, пока связи не было.
  useEffect(() => {
    if ((collabStatus !== "stale" && collabStatus !== "disconnected") || !editor || !item) return;
    const token = ++switchTokenRef.current;
    const isStaleAttempt = () => switchTokenRef.current !== token;
    const reconnectDelayMs = collabStatus === "disconnected" ? 2000 : 0;

    const timer = setTimeout(() => {
      if (isStaleAttempt()) return;
      void (async () => {
      if (collabProviderRef.current) {
        detachCollab(editor, collabProviderRef.current);
        collabProviderRef.current = null;
        collabItemIdRef.current = null;
      }
      let fresh = await refetchItem();
      // Реальный найденный случай потери данных: заметка открылась пустой,
      // хотя в истории версий есть настоящее содержимое. Раньше здесь стояло
      // `fresh.data?.content ?? ""` — неудачный рефетч (сеть ещё не
      // восстановилась, ровно тот момент, из-за которого this-эффект вообще
      // существует) тихо подставлял "" и код ЕХАЛ ДАЛЬШЕ с этим пустым
      // значением как настоящим содержимым заметки — attachCollab сеет им
      // Yjs-комнату, если та тоже нуждалась в сидировании, а следующий же
      // автосейв закрепляет пустоту уже и на сервере. Вместо угадывания —
      // честно повторяем рефетч, пока не получим настоящие данные (или пока
      // попытка не устареет — сменили заметку/ушли со страницы).
      while (!isStaleAttempt() && fresh.data === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (isStaleAttempt()) return;
        fresh = await refetchItem();
      }
      if (isStaleAttempt() || !fresh.data) return;
      const freshContent = fresh.data.content;

      setCollabStatus("connecting");
      const provider = new CollabProvider(item.id, (s) => {
        if (!isStaleAttempt()) setCollabStatus(s);
      });
      try {
        await attachCollab(editor, editorExtensions, provider, freshContent, {
          name: me?.name ?? "?",
          color: cursorColorForUser(me?.id),
        });
      } catch {
        provider.disconnect();
        if (!isStaleAttempt()) setCollabStatus("disconnected");
        return;
      }
      if (isStaleAttempt()) {
        provider.disconnect();
        return;
      }
      collabProviderRef.current = provider;
      collabItemIdRef.current = item.id;
      // Та же причина, что в основном эффекте загрузки выше: attachCollab
      // может дописать TrailingParagraph-абзац — берём то, что РЕАЛЬНО
      // оказалось в редакторе, не голый freshContent с сервера, иначе
      // переподключение само по себе создаёт лишнюю версию/автосейв.
      // Комнату пересеяли содержимым с сервера — карточек идущих загрузок
      // в нём нет (в Markdown они не пишутся), возвращаем их на экран.
      restoreUploadCards(item.id);
      const normalized = editor.storage.markdown.getMarkdown();
      setContent(normalized);
      savedRef.current = { ...savedRef.current, content: normalized };
      initDoneTokenRef.current = token;
      })();
    }, reconnectDelayMs);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collabStatus]);

  // Компонент размонтировался (переключились на другой viewMode —
  // Активность/Корзина/Ассистент — сам NoteEditor размонтируется) — не
  // оставляем открытое WS-соединение висеть.
  useEffect(() => {
    return () => {
      if (collabProviderRef.current && editor) {
        detachCollab(editor, collabProviderRef.current);
        collabProviderRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // TicketAttachmentCard.tsx читает это при клике "Напомнить" — см.
  // комментарий в TicketAttachment.ts про то, почему storage, а не проп.
  useEffect(() => {
    if (!editor) return;
    editor.storage.ticketAttachment.itemId = item?.id ?? null;
    editor.storage.ticketAttachment.spaceId = item?.space_id ?? null;
  }, [editor, item?.id, item?.space_id]);

  // Найденные LLM адреса (app/autotag.py) — тот же storage-приём, что у
  // ticketAttachment выше. В отличие от него, decorations() читает это
  // значение на каждый рендер вью, а не по клику — простого обновления
  // storage недостаточно, ProseMirror не знает, что нужно пересчитать
  // декорации, пока не увидит транзакцию; пустая tr — стандартный приём
  // "перерисовать вью по внешнему изменению состояния".
  useEffect(() => {
    if (!editor) return;
    editor.storage.detectedAddressLinks.addresses = item?.detected_addresses ?? [];
    editor.view.dispatch(editor.state.tr);
  }, [editor, item?.detected_addresses]);

  // Переход из напоминания, поставленного якорем (ReminderAnchor.ts) —
  // прокрутить и подсветить, тот же приём, что highlightEntryId у
  // ListEditor.tsx (highlightedRef, а не просто зависимость от id — иначе
  // каждый фоновый refetch заметки переигрывал бы подсветку заново, пока
  // пользователь сидит на странице).
  const highlightedAnchorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!editor || !highlightAnchorId || !item) return;
    if (highlightedAnchorRef.current === highlightAnchorId) return;
    const el = editor.view.dom.querySelector<HTMLElement>(`[data-reminder-id="${highlightAnchorId}"]`);
    if (!el) return;
    highlightedAnchorRef.current = highlightAnchorId;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("reminder-anchor-highlight");
    setTimeout(() => el.classList.remove("reminder-anchor-highlight"), 2500);
  }, [editor, highlightAnchorId, item]);

  // Прокрутка к месту, где стоит найденная дата (напоминание о сроке
  // документа). Тот же приём с ref, что у подсветки якоря выше: иначе
  // каждый фоновый refetch заметки прокручивал бы экран заново, пока
  // человек её читает.
  const scrolledToRef = useRef<string | null>(null);
  useEffect(() => {
    if (!editor || !findText || !item) return;
    const marker = `${item.id}:${findText}`;
    if (scrolledToRef.current === marker) return;
    // Документ мог ещё не отрисоваться к моменту первого прохода —
    // пробуем сразу и один раз чуть позже, без бесконечных попыток.
    if (scrollToText(editor, findText)) {
      scrolledToRef.current = marker;
      return;
    }
    const retry = setTimeout(() => {
      if (scrollToText(editor, findText)) scrolledToRef.current = marker;
    }, 400);
    return () => clearTimeout(retry);
  }, [editor, findText, item]);

  // Ту же заметку могли обновить в фоне, пока она открыта — например,
  // распознавание PDF/картинки/видео закончилось и плейсхолдер
  // "обрабатывается…" заменился на готовый результат (useSpaceSync
  // инвалидирует запрос конкретной заметки на WS-сигнал). Подхватываем
  // это, только если у пользователя нет своих несохранённых правок —
  // иначе следующий автосейв тут же затёр бы фоновый результат обратно
  // устаревшим текстом (реально пойманный баг: карточка так и оставалась
  // плейсхолдером навсегда).
  //
  // Реальный найденный баг (мобильная загрузка нескольких фото подряд):
  // hasPendingLocalEdit защищает только от затирания уже НАБРАННОГО текста
  // — но готовые файлы вставляются командами редактора, и между вставкой
  // в ProseMirror и обновлением content-state есть окно. Если в него
  // прилетало распознавание предыдущей картинки, setContent(item.content)
  // с сервера подменял весь документ и стирал только что вставленную, ещё
  // не сохранённую. hasActiveUploads — явный флаг «у этой заметки идут
  // загрузки», не зависящий от таймингов рендера: подхват откладывается
  // до их конца (эффект перезапустится сам — флаг в зависимостях).
  useEffect(() => {
    if (!item || item.id !== loadedItemIdRef.current) return;
    // Пока у этой заметки живо совместное редактирование, за синхронизацию
    // содержимого отвечает Yjs (см. эффект выше) — грубая перезапись всего
    // документа отсюда поверх него не читает, а ЛОМАЕТ привязку sync-плагина
    // к содержимому редактора.
    if (collabItemIdRef.current === item.id) return;
    if (hasActiveUploads) return;
    if (item.content === savedRef.current.content) return;
    const hasPendingLocalEdit = content !== savedRef.current.content || title !== savedRef.current.title;
    if (hasPendingLocalEdit) return;
    setContent(item.content);
    savedRef.current = { ...savedRef.current, content: item.content };
    editor?.commands.setContent(item.content || "");
    if (editor) settleOnText(editor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.content, hasActiveUploads]);

  // Автосохранение с дебаунсом. Каждое изменение title/content создаёт
  // на бэкенде запись в item_versions — поэтому не сохраняем на каждый
  // символ, а ждём паузы в наборе.
  //
  // Реальный найденный инцидент (2026-08-19): устаревшая открытая вкладка
  // (старый JS-бандл, загруженный до сегодняшних деплоев) молча продолжала
  // слать автосейв СВОИМ давно не обновлявшимся локальным состоянием —
  // трижды за день затирала то, что только что восстановили в свежей
  // вкладке. updateAvailableRef — тот же сигнал, что показывает баннер в
  // AppShell.tsx, здесь используется как физический стоп-кран: устаревший
  // клиент попросту перестаёт писать на сервер, даже если баннер никто не
  // заметил.
  const updateAvailable = useVersionCheck();
  const updateAvailableRef = useRef(updateAvailable);
  useEffect(() => {
    updateAvailableRef.current = updateAvailable;
  }, [updateAvailable]);

  // Открытая заметка сама принимает свои готовые файлы от очереди загрузок
  // (receiveUpload ниже). Через ref — по той же причине, что pasteFilesRef:
  // функция замыкает полкомпонента и меняется каждый рендер, а подписка
  // должна жить, пока открыта заметка.
  const receiveUploadRef = useRef<(task: UploadTask) => DeliveryResult>(() => "later");
  // Ставил ли человек курсор в ЭТУ заметку: у только что открытого
  // редактора выделение тоже есть — в самом начале, — но это не место,
  // которое кто-то выбрал (см. addFiles).
  const cursorPlacedRef = useRef(false);
  useEffect(() => {
    cursorPlacedRef.current = false;
  }, [itemId]);
  useEffect(() => {
    if (!editor) return;
    const mark = () => {
      cursorPlacedRef.current = true;
    };
    editor.on("focus", mark);
    return () => {
      editor.off("focus", mark);
    };
  }, [editor]);
  useEffect(() => {
    receiveUploadRef.current = receiveUpload;
  });
  useEffect(() => uploadQueue.registerNote(itemId, (task) => receiveUploadRef.current(task)), [itemId]);

  // Автосохранение и досохранение при уходе — в отдельном хуке
  // (lib/useNoteAutosave.ts). Вынесено после реальной потери данных
  // 2026-09-08: это единственное место, где решается судьба содержимого
  // заметки, а здесь, внутри компонента с полусотней зависимостей, его
  // нельзя было проверить тестом.
  useNoteAutosave({
    itemId,
    item,
    title,
    content,
    initializedItemId: initializedItemIdRef.current,
    updateAvailable,
    savedRef,
    save: (payload) =>
      updateItem.mutate(payload, {
        // Сеть пропала — правка не теряется, а ложится в очередь и уйдёт,
        // когда связь вернётся (lib/offlineQueue.ts). Без этого офлайн
        // PATCH падал, retry: false показывал ошибку, и текст жил только
        // в памяти вкладки — до её закрытия.
        onError: () => {
          void enqueueEdit({
            itemId: payload.id,
            title: payload.title,
            content: payload.content,
            editedAt: Date.now(),
            // updated_at, какой заметка была, когда её открыли: по нему
            // при отправке поймём, менял ли её кто-то ещё, пока мы были
            // офлайн.
            baseUpdatedAt: item?.updated_at ?? null,
          });
        },
      }),
    onStatus: setStatus,
  });

  function switchMode(next: Mode, persist = true) {
    if (next === mode || !editor) return;
    if (next === "raw") {
      setContent(editor.storage.markdown.getMarkdown());
    } else if (mode === "raw") {
      // Из raw в любой из двух режимов рендера — синхронизируем редактор с
      // тем, что напечатано в Markdown. Между "view" и "wysiwyg" редактор
      // трогать не нужно — это один и тот же смонтированный документ,
      // разница только в editable (см. эффект ниже).
      editor.commands.setContent(content || "");
      settleOnText(editor);
    }
    setMode(next);
    // На телефоне режим не запоминается: каждая заметка открывается в
    // чтении (см. эффект ниже), «Править» — осознанный шаг для этой одной.
    if (persist && !isPhone) uiStorage.setNoteEditorMode(next);
  }

  // Вход — из обработчика клика: настоящий полный экран браузер даёт только
  // по жесту человека. Режим на это время не запоминается (persist=false):
  // человек, который держит «Правку», после выхода снова в ней.
  function enterReader() {
    if (reader || !editor) return;
    modeBeforeReader.current = mode;
    readerItemId.current = itemId;
    switchMode("view", false);
    setShowToc(false);
    setShowHistory(false);
    setReader(true);
    requestNativeFullscreen();
  }

  function exitReader() {
    if (!reader) return;
    setReader(false);
    exitNativeFullscreen();
    const back = modeBeforeReader.current;
    modeBeforeReader.current = null;
    if (back) switchMode(back, false);
  }

  // Открыли другую заметку (ссылка в тексте) — полный экран закрывается,
  // а режим возвращается к тому, что был до входа.
  useEffect(() => {
    if (reader && readerItemId.current !== itemId) exitReader();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemId]);

  // Телефон (замечание 22.10): заметки открываются в режиме чтения, чтобы
  // случайный тап не правил текст и инструменты не торчали. Исключение —
  // пустая, только что созданная заметка: в ней сразу печатают.
  useEffect(() => {
    if (!isPhone || !item) return;
    const empty = !item.title.trim() && !item.content.trim();
    setMode(empty ? "wysiwyg" : "view");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, isPhone]);

  // Без выделения — вся заметка целиком (заменяем весь документ). С
  // выделением — только выбранный фрагмент.
  //
  // ВАЖНО: textBetween() (то, что было тут раньше) вытаскивает ЧИСТЫЙ
  // текст без marks — ссылки, жирный и т.д. терялись ещё до отправки в
  // модель, до всякого промпта (реальная жалоба: пропадали ссылки при
  // переформатировании выделенного текста). editor.storage.markdown
  // .serializer.serialize() принимает произвольный Fragment, не только
  // весь документ — им можно сериализовать именно slice выделения С
  // marks. Симметрично при вставке: insertContentAt в этой библиотеке
  // патчится так, что парсит markdown (включая [text](url) обратно в
  // настоящую ссылку), а не вставляет как голый текст — plain insertContent
  // так не умеет.
  async function applyAiAction(action: AiAction, instruction?: string) {
    if (!editor || aiLoading) return;
    const { from, to, empty } = editor.state.selection;
    const text = empty
      ? editor.storage.markdown.getMarkdown()
      : editor.storage.markdown.serializer.serialize(editor.state.doc.slice(from, to).content);
    if (!text.trim()) return;

    setAiError(null);
    setAiLoading(true);
    editor.setEditable(false);
    try {
      const { result } = await aiTransform.mutateAsync({ action, text, instruction });
      if (empty) {
        editor.commands.setContent(result);
        setContent(result);
      } else {
        editor.chain().focus().insertContentAt({ from, to }, result).run();
      }
    } catch (err) {
      // Реальная жалоба: на слишком длинный текст (>лимита в ai_text.py)
      // сервер отдаёт 422 без объяснения, а тут был один и тот же
      // неинформативный текст на ЛЮБУЮ ошибку — пользователь не понимал,
      // почему "попробовать ещё раз" не помогает.
      const message =
        err instanceof ApiError && err.status === 422
          ? "Текст слишком длинный для этого действия — попробуй сократить выделение"
          : "Не получилось выполнить действие ИИ — попробуй ещё раз";
      setAiError(message);
      setTimeout(() => setAiError(null), 4000);
    } finally {
      editor.setEditable(true);
      setAiLoading(false);
    }
  }

  // Реальный запрос: "выделил название заведения — хочу, чтобы ассистент
  // нашёл его в интернете и предложил обновить/обогатить заметку". В
  // отличие от applyAiAction выше (текстовое преобразование без тулов) —
  // открывает полноценный мини-чат (NoteAssistantModal.tsx, тулы web_search/
  // search_base/read_website), а не одноразовый запрос. Диапазон выделения
  // запоминаем на момент открытия, не читаем заново на момент "применить" —
  // пока идёт чат, курсор/выделение в редакторе давно могли уйти куда
  // угодно (пользователь мог продолжать читать заметку).
  function openAssistant() {
    if (!editor) return;
    const { from, to } = editor.state.selection;
    if (from === to) {
      setAssistantRange(null);
      setAssistantSelectionText(null);
    } else {
      setAssistantRange({ from, to });
      setAssistantSelectionText(editor.state.doc.textBetween(from, to, " "));
    }
    setAssistantModalOpen(true);
  }

  function applyFromAssistant(text: string) {
    if (!editor) return;
    if (assistantRange) {
      editor.chain().focus().insertContentAt(assistantRange, text).run();
    } else {
      // Не было выделения — не заменяем всю заметку целиком (в отличие от
      // applyAiAction'а: там это осознанный выбор для summarize/reformat,
      // здесь результат — НОВАЯ информация, потеря существующего текста
      // была бы реальной потерей данных), дописываем в конец.
      const end = editor.state.doc.content.size;
      editor.chain().focus().insertContentAt(end, "\n\n" + text).run();
    }
  }

  // Реальный запрос: "хочу записать встречу/длинную заметку прямо в
  // редакторе, с диаризацией" — RecordingPanel.tsx открывается отдельной
  // подпанелью (не блокирует саму заметку, можно продолжать печатать/
  // вставлять картинки, пока идёт запись). Позицию курсора фиксируем в
  // момент клика по кнопке-микрофону, не в момент реального начала
  // записи — пока пользователь смотрит на панель и решает, начинать ли,
  // курсор мог уйти куда угодно.
  function openRecorder() {
    if (!editor) return;
    setRecordingInsertPos(editor.state.selection.from);
    setRecordingPanelOpen(true);
  }

  // Заметка создана из шторки «Создать» плитками «Голосом» / «Скан / фото» /
  // «Файл» (CreateSheet, lib/pendingNoteAction.ts): как только редактор
  // загрузил её — сразу открыть запись или системный выбор файла. Эффект
  // смотрит на status/collabStatus только потому, что их выставляет конец
  // загрузки (initializedItemIdRef — ref, сам по себе ре-рендер не даёт).
  useEffect(() => {
    if (!item || !editor || initializedItemIdRef.current !== item.id) return;
    const action = takePendingNoteAction(item.id);
    if (!action) return;
    if (action === "record") openRecorder();
    else if (action === "photo") imageInputRef.current?.click();
    else fileInputRef.current?.click();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, editor, status, collabStatus]);

  function onRecordingStarted(uploadId: string) {
    if (!editor || recordingInsertPos === null) return;
    // Плейсхолдер — точная строка, которую backend ищет и заменяет на
    // готовый плеер + сворачиваемую расшифровку (app/note_recording.py,
    // placeholder_text()); должна совпадать 1:1. Обычный текст, не новый
    // абзац — вставляется прямо в позицию курсора, а не после неё как у
    // insertImage, курсор мог стоять посреди уже существующего текста.
    const placeholder = `⏳ Запись ${uploadId} расшифровывается…`;
    editor.chain().insertContentAt(recordingInsertPos, placeholder).run();
  }

  // Сейф: сразу после загрузки content ещё указывает прямо на
  // /api/uploads/{id} — те же байты, что только что зашифровал
  // useUploadFile. Расшифровка URL в blob: (decryptUploadUrlsInContent,
  // api/hooks.ts) срабатывает только при СЛЕДУЮЩЕЙ загрузке заметки с
  // сервера, а не для узла, только что вставленного в текущий, ещё не
  // сохранённый документ — без этого патча пользователь увидел бы
  // сломанную картинку/видео сразу после аплоада вместо своего файла.
  // Патчим напрямую DOM только что вставленного узла — сам атрибут src в
  // документе ProseMirror (и то, что попадёт в сохранённый markdown)
  // остаётся неизменным (/api/uploads/{id}), меняется только то, что
  // физически показывает браузер прямо сейчас.
  function patchLocalPreview(tag: "img" | "video" | "audio", uploadUrl: string, file: File) {
    if (!editor) return;
    const previewUrl = URL.createObjectURL(file);
    requestAnimationFrame(() => {
      const el = editor.view.dom.querySelector(`${tag}[src="${uploadUrl}"]`);
      if (el) el.setAttribute("src", previewUrl);
    });
  }

  // Одна загруженная картинка — общий путь для обеих кнопок («Картинка» И
  // «Файл»): реальная жалоба — картинка, выбранная через «Файл» (обычный
  // системный пикер на телефоне не отличает кнопки), раньше попадала в
  // generic documentAttachment-карточку вместо изображения. Бэкенд всё
  // равно ставил vision-OCR в очередь (content_type определяется по
  // самому файлу, не по кнопке) — а плейсхолдер, на который воркер должен
  // заменить готовый результат, никогда не вставлялся, поэтому результат
  // молча терялся (_replace_in_referencing_items не находил, куда
  // вписать). Единая функция закрывает оба входа сразу.
  // Реальный найденный баг (несколько фото подряд с телефона): вставка
  // через editor.chain().focus().setImage(...).insertContent(...).run()
  // опиралась на ТЕКУЩЕЕ выделение — а между фото в пачке есть await
  // сетевой загрузки, и на телефоне за это время меняется фокус страницы
  // (нативный пикер файла поверх вкладки). Живой случай подтверждён по
  // истории версий заметки: первое же автосохранение уже не содержало
  // картинки — только текст плейсхолдера, то есть setImage() внутри
  // чейна тихо не сработал (проглочен, insertContent с плейсхолдером
  // после него — уже нет). Фикс — явная позиция вставки, не зависящая от
  // live-выделения: insertContentAt(pos, [...]) одним вызовом, картинка
  // и плейсхолдер как единый content-массив (не два раздельных чейн-шага,
  // где один может выполниться без другого).
  function insertImageAt(
    pos: number | { from: number; to: number },
    uploaded: { id: string; url: string; recognition: UploadResult["recognition"] },
    sourceFile?: File,
  ) {
    // Плейсхолдер — точная строка, которую backend ищет и заменяет на
    // готовое описание/OCR (app/vision.py, placeholder_text()); должна
    // совпадать 1:1, тот же приём, что и у видео-расшифровки. Ставить ли
    // его — решает lib/recognitionBlock.ts.
    const placeholder = `⏳ Описание изображения ${uploaded.id} обрабатывается…`;
    if (mode !== "raw" && editor) {
      const content: Record<string, unknown>[] = [{ type: "image", attrs: { src: uploaded.url } }];
      const tail = recognitionNode(uploaded, placeholder, isVaultNote);
      if (tail) content.push(tail);
      editor.chain().insertContentAt(pos, content, { updateSelection: false }).run();
    } else {
      setContent((c) => `${c}\n\n![](${uploaded.url})\n\n${recognitionMarkdown(uploaded, placeholder, isVaultNote)}`);
    }
    if (isVaultNote && sourceFile) patchLocalPreview("img", uploaded.url, sourceFile);
  }

  function insertUploadedFileAt(
    pos: number | { from: number; to: number },
    uploaded: {
      id: string;
      url: string;
      filename: string;
      content_type: string;
      pdf_text: string | null;
      pdf_ocr_queued: boolean;
      preview_text: string | null;
      size_bytes: number;
      recognition: UploadResult["recognition"];
    },
    sourceFile?: File,
  ) {
    if (uploaded.content_type.startsWith("image/")) {
      insertImageAt(pos, uploaded, sourceFile);
      return;
    }
    const isVideo = uploaded.content_type.startsWith("video/");
    const isAudio = uploaded.content_type.startsWith("audio/");
    // Плейсхолдер — точная строка, которую backend ищет и заменяет на
    // готовый результат (app/transcription.py, placeholder_text()) —
    // держать в одном месте на фронте не получится, но текст должен
    // совпадать 1:1, иначе замена не найдёт, куда вписать результат.
    // Ставить ли его вообще — решает lib/recognitionBlock.ts, как и у картинки.
    //
    // PDF — по-другому: реальная жалоба, что на время распознавания
    // карточка файла целиком подменялась текстовым плейсхолдером,
    // пользователь терял доступ к самому файлу (открыть/скачать) до конца
    // обработки. Теперь карточка (documentAttachment) вставляется сразу
    // с processing=true — backend меняет только этот флаг на готовый
    // текст (pdf_processing.py::_replace_document_card), url/filename
    // остаются тем же узлом всё время.
    const placeholder = `⏳ Расшифровка ${uploaded.id} обрабатывается…`;
    // Аудио — сразу готовый плеер, без плейсхолдера: расшифровка для
    // отдельно загруженных аудиофайлов не подключена (только для видео),
    // плеер сам по себе и есть превью, ждать нечего.
    // Текст файла (pdf_text/preview_text) в узел больше не кладём: бэкенд
    // сохранил его в загрузку, карточка возьмёт оттуда (lib/attachmentText.ts).
    // Не "wysiwyg", а «не raw»: в «Просмотре» (на телефоне заметка
    // открывается в нём) документ тот же самый, меняется только editable.
    // Без .focus() и без переноса курсора: файл мог грузиться минуты, и
    // человек давно печатает в другом месте заметки — выдёргивать его
    // оттуда (а на телефоне ещё и поднимать клавиатуру) нельзя.
    if (mode !== "raw" && editor) {
      if (isVideo) {
        const content: Record<string, unknown>[] = [
          { type: "video", attrs: { src: uploaded.url, filename: uploaded.filename, size: uploaded.size_bytes || null } },
        ];
        const tail = recognitionNode(uploaded, placeholder, isVaultNote);
        if (tail) content.push(tail);
        editor.chain().insertContentAt(pos, content, { updateSelection: false }).run();
        if (isVaultNote && sourceFile) patchLocalPreview("video", uploaded.url, sourceFile);
      } else if (isAudio) {
        editor
          .chain()
          .insertContentAt(
            pos,
            { type: "audio", attrs: { src: uploaded.url, filename: uploaded.filename } },
            { updateSelection: false },
          )
          .run();
        if (isVaultNote && sourceFile) patchLocalPreview("audio", uploaded.url, sourceFile);
      } else {
        editor
          .chain()
          .insertContentAt(
            pos,
            {
              type: "documentAttachment",
              attrs: {
                url: uploaded.url,
                filename: uploaded.filename,
                processing: uploaded.pdf_ocr_queued,
              },
            },
            { updateSelection: false },
          )
          .run();
      }
    } else if (isVideo) {
      const sizeAttr = uploaded.size_bytes ? ` data-size="${uploaded.size_bytes}"` : "";
      setContent(
        (c) =>
          `${c}\n\n<video src="${uploaded.url}" controls preload="metadata" style="max-width: 100%; max-height: 70vh;"${sizeAttr}></video>\n\n${recognitionMarkdown(uploaded, placeholder, isVaultNote)}`,
      );
    } else if (isAudio) {
      setContent(
        (c) => `${c}\n\n<audio src="${uploaded.url}" controls preload="metadata" style="max-width: 100%;"></audio>\n`,
      );
    } else {
      setContent(
        (c) =>
          `${c}\n\n${serializeDocumentAttachment(uploaded.url, uploaded.filename, "", uploaded.pdf_ocr_queued)}\n`,
      );
    }
  }

  // Находит по tempId ещё живой узел-плейсхолдер в АКТУАЛЬНОМ документе —
  // не по запомненной позиции: за время await сетевой загрузки пользователь
  // мог напечатать что-то ещё в другом месте заметки, позиции сместились
  // бы. Если плейсхолдер не найден (например, кто-то вручную его удалил,
  // пока файл грузился) — null, вызывающий код падает обратно на текущую
  // позицию курсора.
  function findPlaceholderRange(tempId: string): { from: number; to: number } | null {
    if (!editor) return null;
    let range: { from: number; to: number } | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (range) return false;
      if (node.type.name === "uploadPlaceholder" && node.attrs.tempId === tempId) {
        range = { from: pos, to: pos + node.nodeSize };
        return false;
      }
    });
    return range;
  }

  // Конец документа для вставки «в хвост»: перед завершающим пустым
  // абзацем, который держит TrailingParagraph, — иначе после каждого
  // дописанного файла оставалась бы пустая строка над ним.
  function docEndPos(): number {
    if (!editor) return 0;
    const { doc } = editor.state;
    const last = doc.lastChild;
    if (last && last.type.name === "paragraph" && last.childCount === 0) return doc.content.size - last.nodeSize;
    return doc.content.size;
  }

  // Куда ставить карточку по курсору. В начале и в конце абзаца — рядом с
  // ним, а не внутрь: вставка блока внутрь текста режет абзац надвое и
  // оставляет пустую строку.
  function cursorInsertPos(): number {
    if (!editor) return 0;
    const { $to, empty, to } = editor.state.selection;
    if (empty && $to.depth === 1 && $to.parent.isTextblock && $to.parent.content.size > 0) {
      if ($to.parentOffset === 0) return $to.before();
      if ($to.parentOffset === $to.parent.content.size) return $to.after();
    }
    return to;
  }

  // грузятся: карточки в Markdown не пишутся, в пришедшем содержимом их
  // нет. Возвращаем — иначе «переключился и вернулся» выглядело бы как
  // «загрузка пропала», ровно та жалоба, с которой всё началось.
  function restoreUploadCards(noteId: string) {
    if (!editor) return;
    for (const task of uploadQueue.tasksForItem(noteId)) {
      if (task.status === "done" || findPlaceholderRange(task.id)) continue;
      editor
        .chain()
        .insertContentAt(
          docEndPos(),
          { type: "uploadPlaceholder", attrs: { tempId: task.id, filename: task.file.name } },
          { updateSelection: false },
        )
        .run();
    }
  }

  // Файл выбран/вставлен/перетащен: сразу отказываем слишком большим,
  // остальные отдаём очереди загрузок и ставим на их место карточку с
  // прогрессом. Ничего не ждём: загрузка идёт в фоне, заметку можно
  // закрыть — готовый файл найдёт её сам (receiveUpload ниже либо сервер).
  //
  // Общая точка для всех трёх входов (кнопка «Картинка», кнопка «Файл»,
  // вставка из буфера/drag-and-drop) — что это за файл, разбирает
  // insertUploadedFileAt по content_type уже после загрузки.
  function addFiles(files: File[], atPos?: number) {
    if (!files.length || !item) return;
    const { accepted, rejected } = splitByUploadLimit(files);
    if (rejected.length) setRejectedUploads({ rejected, someAccepted: accepted.length > 0 });
    // Курсора в заметке нет (режим чтения, или в текст ни разу не
    // щёлкали) — файл идёт в конец, а не в начало первой строки, где
    // «стоит» выделение нетронутого редактора.
    const atCursor = atPos !== undefined || (mode !== "view" && cursorPlacedRef.current);
    let pos: number = atPos ?? cursorInsertPos();
    for (const file of accepted) {
      const id = newUploadId();
      // Сначала очередь, потом карточка: карточка без задачи рисуется как
      // «чужая загрузка».
      uploadQueue.add({
        id,
        file,
        itemId: item.id,
        spaceId: item.space_id,
        itemTitle: title.trim() || item.title,
        // Любой из признаков сейфа — файл уйдёт только зашифрованным
        // (нет ключа — очередь откажет, а не отправит открытым).
        vault: isVaultNote || currentSpaceIsVault === true || !!item.vault,
      });
      if (mode !== "raw" && editor) {
        const card = { type: "uploadPlaceholder", attrs: { tempId: id, filename: file.name } };
        if (atCursor) {
          const chain = mode === "view" ? editor.chain() : editor.chain().focus();
          chain.insertContentAt(pos, card).run();
          pos = editor.state.selection.to;
        } else {
          editor.chain().insertContentAt(docEndPos(), card, { updateSelection: false }).run();
        }
      }
    }
  }

  // Очередь принесла готовый файл этой заметки. Ответ:
  //  - "inserted" — вставили в документ, дальше его сохранит автосейв/Yjs;
  //  - "later" — редактор сейчас не в том состоянии, спросите ещё раз
  //    (очередь подождёт несколько секунд и отдаст файл серверу);
  //  - "server" — эта вкладка сама ничего не сохранит, пусть допишет сервер.
  // Каждая проверка здесь — про то, чтобы вставленное не пропало молча.
  function receiveUpload(task: UploadTask): DeliveryResult {
    if (!editor || !item || !task.uploaded) return "later";
    // itemId уже сменился, а item ещё от прошлой заметки (или наоборот).
    if (item.id !== itemId || task.itemId !== item.id) return "later";
    // Документ этой заметки ещё не в редакторе, или редактор посреди
    // переподключения: пришедшее содержимое затрёт вставку.
    if (initializedItemIdRef.current !== item.id || initDoneTokenRef.current !== switchTokenRef.current) return "later";
    // Устаревшая вкладка не сохраняет (см. updateAvailableRef выше).
    if (updateAvailableRef.current) return "server";
    // Обычная заметка сохраняется через совместное редактирование — без
    // живой комнаты вставка осталась бы только на экране.
    if (!task.vault && (collabItemIdRef.current !== item.id || collabStatus !== "connected")) return "later";
    const range = mode === "raw" ? null : findPlaceholderRange(task.id);
    insertUploadedFileAt(range ?? docEndPos(), task.uploaded, task.file);
    return "inserted";
  }

  function onPickImage(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    addFiles(files);
  }

  function pasteFiles(files: File[], atPos?: number) {
    addFiles(files, atPos);
  }

  function onPickFile(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    addFiles(files);
  }

  if (!item) {
    return <div className="flex h-full items-center justify-center text-subtle">Загрузка…</div>;
  }

  const availableTags = (allTags ?? []).filter((t) => !item.tags.some((it) => it.id === t.id));
  const filteredAvailableTags = availableTags.filter((t) =>
    t.name.toLowerCase().includes(tagQuery.trim().toLowerCase()),
  );
  const tagExactMatch = (allTags ?? []).some((t) => t.name.toLowerCase() === tagQuery.trim().toLowerCase());
  const showImageToolbar = mode === "wysiwyg" && !!editor?.isActive("image");
  const showVideoToolbar = mode === "wysiwyg" && !!editor?.isActive("video");
  const showCodeBlockToolbar = mode === "wysiwyg" && !!editor?.isActive("codeBlock");
  const showTableToolbar = mode === "wysiwyg" && !!editor?.isActive("table");

  const widthClass =
    contentWidth === "narrow" ? "mx-auto max-w-3xl" : contentWidth === "wide" ? "mx-auto max-w-5xl" : "max-w-none";

  function changeContentWidth(width: ContentWidth) {
    setContentWidth(width);
    uiStorage.setContentWidth(width);
  }

  async function handleExport(format: "md" | "html") {
    if (!item) return;
    const filename = sanitizeFilename(item.title);
    if (format === "md") {
      const markdown = editor?.storage.markdown.getMarkdown() ?? content;
      downloadFile(`${filename}.md`, await inlineImages(markdown), "text/markdown");
    } else {
      const html = editor?.getHTML() ?? "";
      const inlined = await inlineImages(html);
      downloadFile(`${filename}.html`, wrapHtmlDocument(item.title || "Без названия", inlined), "text/html");
    }
  }

  async function createAndAttachTag() {
    const name = tagQuery.trim();
    if (!name) return;
    const tag = await createTag.mutateAsync(name);
    addTag.mutate(tag.id);
    setTagQuery("");
    setShowTagPicker(false);
  }

  // Выпадашка тегов — одна на оба варианта шапки (телефон/десктоп).
  const tagPickerDropdown = (
    <div className="absolute left-0 z-10 mt-1 w-56 rounded-2xl border bg-surface p-1.5 shadow-lg">
      {!isPhone && item.tags.length > 0 && (
        <div className="mb-1 flex flex-wrap gap-1 border-b p-1 pb-2">
          {item.tags.map((tag) => (
            <span
              key={tag.id}
              title={tag.auto ? "Автоматически предложенный тег" : undefined}
              className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold ${tagColor(tag.name).chip} ${
                tag.auto ? "border border-dashed border-current/40" : ""
              }`}
            >
              {tag.auto && <Sparkles size={10} />}
              #{tag.name}
              <button onClick={() => removeTag.mutate(tag.id)} className="text-subtle hover:text-danger">
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        autoFocus
        value={tagQuery}
        onChange={(e) => setTagQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !tagExactMatch && tagQuery.trim()) createAndAttachTag();
        }}
        placeholder="Найти или создать тег"
        className="mb-1 h-9 w-full rounded-xl border px-2.5 text-sm outline-none"
      />
      <div className="max-h-40 overflow-y-auto">
        {filteredAvailableTags.map((tag) => (
          <button
            key={tag.id}
            onClick={() => {
              addTag.mutate(tag.id);
              setShowTagPicker(false);
            }}
            className="flex min-h-9 w-full items-center gap-2 rounded-xl px-2.5 text-left text-sm font-semibold hover:bg-muted-hover"
          >
            <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 rounded-full ${tagColor(tag.name).dot}`} />
            #{tag.name}
          </button>
        ))}
        {tagQuery.trim() && !tagExactMatch && (
          <button
            onClick={createAndAttachTag}
            disabled={createTag.isPending}
            className="flex min-h-9 w-full items-center gap-1.5 rounded-xl px-2.5 text-left text-sm font-semibold text-secondary hover:bg-muted-hover disabled:opacity-50"
          >
            {createTag.isPending && <Spinner size={12} />}
            Создать «{tagQuery.trim()}»
          </button>
        )}
        {filteredAvailableTags.length === 0 && !tagQuery.trim() && (
          <div className="px-2 py-1 text-xs text-subtle">Нет доступных тегов</div>
        )}
      </div>
    </div>
  );
  // Сейф, куда «В сейф» из меню телефона может перенести заметку: первый
  // уже разблокированный (пароль посреди переноса не спрашиваем — тот же
  // принцип, что у MoveItemModal/onSelectVaultSpace).
  const vaultTargetId =
    !isVaultNote ? ((spaces ?? []).find((sp) => sp.is_vault && getVaultKey(sp.id))?.id ?? null) : null;
  const currentSpace = (spaces ?? []).find((sp) => sp.id === item.space_id);
  const currentFolder = (folders ?? []).find((f) => f.id === item.folder_id);

  return (
    // В полном экране тот же редактор ложится поверх всего приложения —
    // не второй экземпляр: совместная правка и несохранённый текст
    // остаются при нём.
    <div className={reader ? "fixed inset-0 z-[60] flex flex-col bg-app" : "flex h-full flex-col"}>
      <div className={reader ? "hidden" : "flex flex-col"}>
        {/* Ряд 1: заголовок — намеренно НЕ flex-wrap и без переменной по
            длине компании (теги раньше стояли прямо тут и при их количестве
            заголовок сжимался/переносился — жалоба в отзыве). Только
            фиксированные по ширине элементы делят с ним строку. */}
        <div className="flex flex-wrap items-center gap-2 p-3 pb-2">
          <button
            onClick={onBack}
            aria-label="Назад"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-surface text-primary shadow-card lg:hidden"
          >
            <ChevronLeft size={20} strokeWidth={2.4} />
          </button>
          {isPhone ? (
            <>
              {/* Телефон (макеты «Заметка: чтение»/«Новая заметка», 21.10):
                  путь «спейс › папка» вместо выпадашки папки — тап открывает
                  «Куда положить»; справа статус сохранения (в правке) или
                  закрепление (в чтении) и «⋯». */}
              {headCollapsed ? (
                <button
                  type="button"
                  onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
                  className="flex h-11 min-w-0 flex-1 items-center gap-1.5 px-1 text-left"
                >
                  {item.icon && <span className="shrink-0 text-base leading-none">{item.icon}</span>}
                  <span className="truncate text-[15px] font-extrabold text-primary" style={item.color ? { color: item.color } : undefined}>
                    {title || "Без названия"}
                  </span>
                </button>
              ) : (
              <button
                type="button"
                onClick={() => !isVaultNote && setShowMoveModal(true)}
                disabled={isVaultNote}
                className="flex h-11 min-w-0 flex-1 items-center gap-1 px-1 text-left text-[13px] font-bold text-subtle"
              >
                <span className="truncate">
                  {currentSpace?.name ?? ""}
                  {currentFolder ? ` › ${currentFolder.name}` : ""}
                </span>
                {!isVaultNote && <ChevronDown size={14} strokeWidth={2.4} className="shrink-0" />}
              </button>
              )}
              {mode !== "view" && (
                <span className="flex shrink-0 items-center gap-1 text-xs font-bold text-subtle">
                  {updateAvailable ? (
                    <span className="text-warning">Не сохраняется</span>
                  ) : collabStatus === "disconnected" ? (
                    <span className="flex items-center gap-1 text-warning">
                      <WifiOff size={12} /> Нет связи
                    </span>
                  ) : collabStatus === "connecting" || collabStatus === "stale" || status === "saving" ? (
                    <>
                      <Spinner size={12} /> {t("note.saving")}
                    </>
                  ) : (
                    <span className="text-success">● {t("note.saved")}</span>
                  )}
                </span>
              )}
              {/* Незакреплённой заметке кнопка закрепления в шапке не нужна
                  (она есть в «⋯») — её место занял полный экран, иначе пути
                  «спейс › папка» не осталось бы ширины. */}
              {mode === "view" && item.pinned && (
                <button
                  onClick={() => updateItem.mutate({ id: item.id, pinned: !item.pinned })}
                  aria-label={item.pinned ? t("note.menu.unpin") : t("note.menu.pin")}
                  className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${
                    item.pinned ? "bg-lime text-on-lime" : "bg-surface text-primary shadow-card"
                  }`}
                >
                  {item.pinned ? <Pin size={18} fill="currentColor" /> : <Pin size={18} />}
                </button>
              )}
              {mode === "view" && <ReaderEnterButton onClick={enterReader} />}
            </>
          ) : (
            <>
              {/* Десктоп в том же языке, что телефон (замечание 23.10 — «на
                  компе осталось по-старому»): путь «спейс › папка» пилюлей
                  (тап — «Куда положить»), статус, режим сегментом, действия
                  иконками в одной плашке. Крупный заголовок — блоком ниже. */}
              <button
                type="button"
                onClick={() => !isVaultNote && setShowMoveModal(true)}
                disabled={isVaultNote}
                title="Переместить в другой спейс или папку"
                className="flex h-9 min-w-0 max-w-[45%] shrink items-center gap-1.5 rounded-full bg-surface px-3.5 text-[13px] font-bold text-secondary shadow-card hover:bg-muted disabled:cursor-default"
              >
                <span className="truncate">
                  {currentSpace?.name ?? ""}
                  {currentFolder ? ` › ${currentFolder.name}` : ` › ${t("folders.root")}`}
                </span>
                {!isVaultNote && <ChevronDown size={14} strokeWidth={2.4} className="shrink-0" />}
              </button>
              <span className="min-w-0 flex-1" />
            </>
          )}
          <div className="hidden shrink-0 items-center gap-1.5 md:flex">
            <span className="mr-1 flex items-center gap-1 whitespace-nowrap text-xs font-bold text-subtle">
              {(collabStatus === "connecting" || collabStatus === "stale") && (
                <>
                  <Spinner size={12} /> {collabStatus === "stale" ? "Обновляем…" : "Подключение…"}
                </>
              )}
              {collabStatus === "disconnected" && (
                <span className="flex items-center gap-1 text-warning" title="Нет связи — редактирование заблокировано">
                  <WifiOff size={12} /> Нет связи
                </span>
              )}
              {collabStatus === "connected" && (
                <span title="Совместное редактирование" className="flex items-center text-success">
                  <Users size={12} />
                </span>
              )}
              {updateAvailable ? (
                <span className="text-warning" title="Правки не сохраняются — обновите страницу (баннер сверху)">
                  Не сохраняется — обновите вкладку
                </span>
              ) : (
                <>
                  {!collabStatus && status === "saving" && <Spinner size={12} />}
                  {!collabStatus && (status === "saving" ? "Сохраняем…" : status === "saved" ? "Сохранено" : "")}
                </>
              )}
            </span>
            <div role="radiogroup" aria-label="Режим" className="flex gap-0.5 rounded-xl bg-muted p-0.5">
              {(["view", "wysiwyg", "raw"] as const).map((m) => {
                const ModeIcon = MODE_ICON[m];
                return (
                  <button
                    key={m}
                    role="radio"
                    aria-checked={mode === m}
                    onClick={() => switchMode(m)}
                    title={MODE_LABEL[m]}
                    className={`flex h-8 items-center gap-1.5 rounded-[10px] px-2.5 text-xs font-bold transition-colors ${
                      mode === m ? "bg-surface text-primary shadow-card" : "text-subtle hover:text-secondary"
                    }`}
                  >
                    <ModeIcon size={14} />
                    <span className="hidden xl:inline">{MODE_LABEL_SHEET[m]}</span>
                  </button>
                );
              })}
            </div>
            <div className="ml-1 flex items-center gap-0.5 rounded-xl bg-surface p-0.5 shadow-card">
            <ContentScaleButton variant="pill" />
            <ReaderEnterButton variant="pill" onClick={enterReader} />
            <div className="relative">
              <button
                onClick={() => setShowColorPicker((v) => !v)}
                title="Цвет заголовка"
                className="flex h-8 w-8 items-center justify-center rounded-[10px] text-secondary hover:bg-muted"
              >
                <Palette size={16} />
              </button>
              {showColorPicker && (
                <div className="absolute right-0 z-20 mt-1 flex w-40 flex-wrap gap-1 rounded-2xl border bg-surface p-2 shadow-lg">
                  <button
                    onClick={() => {
                      updateItem.mutate({ id: item.id, color: null });
                      setShowColorPicker(false);
                    }}
                    title="Без цвета"
                    className="h-6 w-6 rounded-full border text-xs text-subtle"
                  >
                    ×
                  </button>
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      onClick={() => {
                        updateItem.mutate({ id: item.id, color: c });
                        setShowColorPicker(false);
                      }}
                      style={{ backgroundColor: c }}
                      className="h-6 w-6 rounded-full border"
                    />
                  ))}
                </div>
              )}
            </div>
            <button
              onClick={() => updateItem.mutate({ id: item.id, pinned: !item.pinned })}
              title={item.pinned ? "Открепить" : "Закрепить как важное"}
              className={`flex h-8 w-8 items-center justify-center rounded-[10px] ${item.pinned ? "bg-lime text-on-lime" : "text-secondary hover:bg-muted"}`}
            >
              {item.pinned ? <PinOff size={16} /> : <Pin size={16} />}
            </button>
            {currentSpaceIsPublicPages && (
              <button
                onClick={() => setShowShareModal(true)}
                title="Публичная ссылка"
                className="flex h-8 w-8 items-center justify-center rounded-[10px] text-secondary hover:bg-muted"
              >
                <Globe size={16} />
              </button>
            )}
            <button
              onClick={() => setShowHistory((v) => !v)}
              title="История версий"
              className="flex h-8 w-8 items-center justify-center rounded-[10px] text-secondary hover:bg-muted"
            >
              <History size={16} />
            </button>
            <ExportMenu onExport={handleExport} />
            <button
              onClick={() => archiveItem.mutate(item.id)}
              disabled={archiveItem.isPending}
              title="В архив — убрать с глаз, не удаляя"
              className="flex h-8 w-8 items-center justify-center rounded-[10px] text-secondary hover:bg-muted disabled:opacity-50"
            >
              {archiveItem.isPending ? <Spinner size={16} /> : <Archive size={16} />}
            </button>
            <button
              onClick={() => setConfirmingDelete(true)}
              disabled={deleteItem.isPending}
              title="Удалить заметку"
              className="flex h-8 w-8 items-center justify-center rounded-[10px] text-danger hover:bg-danger-soft disabled:opacity-50"
            >
              {deleteItem.isPending ? <Spinner size={16} /> : <Trash2 size={16} />}
            </button>
            </div>
          </div>
          {/* Телефон: «Aa» рядом с «⋯» — размер содержимого без отдельной
              строки на экране. На планшете и компе та же кнопка стоит
              первой в плашке действий выше. */}
          {isPhone && <ContentScaleButton />}
          <button
            ref={mobileActionsButtonRef}
            onClick={() => setShowMobileActions((v) => !v)}
            title="Действия с заметкой"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-surface text-primary shadow-card md:hidden"
          >
            <MoreVertical size={20} />
          </button>
        </div>

        {showMobileActions && (
          <MobileNoteActionsMenu
            triggerRef={mobileActionsButtonRef}
            item={item}
            mode={mode}
            switchMode={switchMode}
            updateItem={updateItem}
            currentSpaceIsPublicPages={currentSpaceIsPublicPages}
            setShowShareModal={setShowShareModal}
            setShowHistory={setShowHistory}
            handleExport={handleExport}
            archiveItem={archiveItem}
            setConfirmingDelete={setConfirmingDelete}
            deleteItem={deleteItem}
            openLook={() => setShowLook(true)}
            openMove={() => setShowMoveModal(true)}
            openReminder={() => {
              setReminderAnchorPos(null);
              setReminderModalOpen(true);
            }}
            vaultTargetId={vaultTargetId}
            onToVault={setPendingSpaceId}
            suggestTags={suggestTags}
            onReader={enterReader}
            onClose={() => setShowMobileActions(false)}
          />
        )}

        {/* Ряд 2: папка + теги — здесь можно и перенестись на новую строку,
            заголовок сверху уже не задет. Теги свёрнуты в выпадающий список
            (как папка — <select>), а не показаны все чипами сразу — та же
            причина. */}
        {!isPhone && (
          <div className="flex items-start gap-3.5 px-5 pb-4 pt-1">
            <div className="relative shrink-0">
              <button
                onClick={() => setShowEmojiPicker((v) => !v)}
                title="Иконка заметки"
                className="flex h-14 w-14 items-center justify-center rounded-2xl bg-muted text-[32px] leading-none hover:bg-muted-hover"
              >
                {item.icon || "🙂"}
              </button>
              {showEmojiPicker && (
                <Suspense
                  fallback={
                    <div className="absolute z-20 mt-1 flex h-24 w-24 items-center justify-center rounded-2xl border bg-surface shadow-lg">
                      <Spinner size={20} />
                    </div>
                  }
                >
                  <EmojiPickerPopover
                    onSelect={(emoji) => updateItem.mutate({ id: item.id, icon: emoji })}
                    onClose={() => setShowEmojiPicker(false)}
                  />
                </Suspense>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Без названия"
                style={item.color ? { color: item.color } : undefined}
                className="w-full bg-transparent text-[30px] font-extrabold leading-[1.1] tracking-tight outline-none placeholder:text-subtle"
              />
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-[13px] font-semibold text-subtle">
                  {t("note.changed", { when: formatRelativeDay(item.updated_at, dateLocale) })}
                </span>
                {item.tags.map((tag) => (
                  <span
                    key={tag.id}
                    title={tag.auto ? "Автоматически предложенный тег" : undefined}
                    className={`flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-bold ${tagColor(tag.name).chip} ${
                      tag.auto ? "border border-dashed border-current/40" : ""
                    }`}
                  >
                    {tag.auto && <Sparkles size={10} />}
                    #{tag.name}
                    <button onClick={() => removeTag.mutate(tag.id)} aria-label={`Убрать тег ${tag.name}`} className="ml-0.5 opacity-60 hover:opacity-100">
                      ×
                    </button>
                  </span>
                ))}
                <div className="relative">
                  <button
                    onClick={() => {
                      setShowTagPicker((v) => !v);
                      setTagQuery("");
                    }}
                    className="flex h-7 items-center gap-1 rounded-full border-[1.5px] border-dashed border-strong px-2.5 text-xs font-bold text-subtle hover:text-secondary"
                  >
                    <TagIcon size={11} /> {t("note.addTag")}
                  </button>
                  {showTagPicker && tagPickerDropdown}
                </div>
                <button
                  onClick={() => suggestTags.mutate()}
                  disabled={suggestTags.isPending}
                  title="Предложить теги по содержимому заметки"
                  className="flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-bold text-brand-text hover:bg-brand-soft disabled:opacity-50"
                >
                  {suggestTags.isPending ? <Spinner size={12} /> : <Sparkles size={12} />}
                  Предложить теги
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Бэклинки (ТЗ §7) — заметки, ссылающиеся НА эту через [[название.
            Показываем только когда есть что показывать — пустая строка
            "упоминается в 0 заметках" никому не нужна. */}
        {(backlinks ?? []).length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t px-3 py-2 text-xs text-subtle">
            <span className="shrink-0">Упоминается в {backlinks!.length} {backlinks!.length === 1 ? "заметке" : "заметках"}:</span>
            {backlinks!.map((b) => (
              <button
                key={b.id}
                onClick={() => onOpenItemRef.current?.(b.id)}
                className="flex items-center gap-1 rounded bg-muted-hover px-1.5 py-0.5 text-secondary hover:bg-muted-active"
              >
                <FileText size={11} className="shrink-0 text-subtle" />
                {b.title || "Без названия"}
              </button>
            ))}
          </div>
        )}
      </div>

      <input ref={imageInputRef} type="file" accept="image/*" multiple hidden onChange={onPickImage} />
      <input ref={fileInputRef} type="file" multiple hidden onChange={onPickFile} />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {mode !== "raw" && !isPhone && !reader && (
          <EditorToolbar
            editor={editor}
            onInsertImage={() => imageInputRef.current?.click()}
            onInsertFile={() => fileInputRef.current?.click()}
            onOpenRecorder={isVaultNote ? undefined : openRecorder}
            onInsertTable={
              isVaultNote
                ? undefined
                : () => {
                    if (!editor) return;
                    setInsertTablePos(editor.state.selection.from);
                    setInsertTableModalOpen(true);
                  }
            }
            contentWidth={contentWidth}
            onContentWidthChange={changeContentWidth}
            onAiAction={applyAiAction}
            onOpenAssistant={openAssistant}
            aiLoading={aiLoading}
            readOnly={mode === "view"}
            showToc={showToc}
            onToggleToc={() => setShowToc((v) => !v)}
          />
        )}
        {aiError && (
          <div className="border-b bg-danger/10 px-3 py-1.5 text-xs text-danger">{aiError}</div>
        )}
        {showImageToolbar && editor && <ImageToolbar editor={editor} />}
        {showVideoToolbar && editor && <VideoToolbar editor={editor} />}
        {showCodeBlockToolbar && editor && <CodeBlockToolbar editor={editor} />}
        {showTableToolbar && editor && <TableToolbar editor={editor} />}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <div
            // pb-[50vh] (не только в raw — там своя textarea с обычным
            // поведением) — реальная просьба: хочется докрутить скролл ниже
            // конца документа, чтобы при желании держать последнюю строку
            // по центру экрана, а не прилипшей к низу окна.
            ref={scrollRef}
            onScroll={(e) => {
              if (!isPhone) return;
              const limit = (phoneHeadRef.current?.offsetHeight ?? 0) - 24;
              const next = e.currentTarget.scrollTop > Math.max(limit, 40);
              if (next !== headCollapsed) setHeadCollapsed(next);
            }}
            className={`relative min-h-0 flex-1 touch-pan-x touch-pan-y overflow-y-auto p-4 ${mode !== "raw" ? "pb-[50vh]" : ""} ${
              // Сверху — место под панель с кнопкой выхода: показавшись, она
              // не должна закрывать заголовок.
              // На тач-экране в полном экране текст не выделяется: тап там
              // показывает и прячет кнопки, а два быстрых тапа выделяли
              // строку и вызывали меню «ИИ» посреди песни (поймано e2e).
              reader ? "overscroll-contain pt-[calc(84px+var(--safe-top))] [@media(pointer:coarse)]:select-none" : ""
            }`}
            // --content-scale читают карточки внутри заметки (index.css, блок
            // «Масштаб содержимого»). touch-pan-*: прокрутка пальцем остаётся,
            // а щипок браузер отдаёт нам — useZoomGestures меняет им размер
            // содержимого, а не всей страницы.
            style={{ "--content-scale": contentScale } as CSSProperties}
            onMouseDown={(e) => {
              // Реальный найденный баг: EditorContent рендерит собственную
              // обёртку с классом .tiptap, а ВНУТРИ неё — настоящий
              // редактируемый узел ProseMirror (тоже .tiptap, плюс
              // .ProseMirror). min-height:100% из index.css применяется к
              // обоим, но у вложенного узла процентная высота не резолвится
              // в реальную высоту флекс-контейнера (нет явно заданного
              // height у родителя — только flex-grow) — вложенный
              // ProseMirror-узел оказывается высотой ровно с контент (для
              // пустой заметки — одна строка), а не на всю видимую область.
              // Клик куда угодно НИЖЕ этой полоски попадает на пустую
              // обёртку и никогда не доходит до самого редактора — "ничего
              // не печатается", хотя визуально место выглядит как часть
              // заметки. Не чиним саму геометрию (пришлось бы перекраивать
              // всю цепочку flex/скролла), а как в любом блочном редакторе
              // (Notion, Linear и т.п.) — клик мимо текста ставит курсор в
              // конец документа.
              //
              // Реальный найденный регресс от этого же фикса: BubbleMenu
              // (кнопка «ИИ» / «Спросить ассистента» при выделении текста)
              // через tippy.js по умолчанию (appendTo: 'parent') вставляется
              // ребёнком именно этого контейнера, а не внутрь editor.view.dom.
              // Без этой проверки клик по кнопке ИИ схлопывал выделение
              // ДО того, как успевал сработать сам клик — BubbleMenu
              // реагирует на пустое выделение и тут же прячется. Пока
              // выделение не пустое, ничего не трогаем — такой клик почти
              // наверняка по всплывающей панели, а не мимо текста.
              if (mode !== "wysiwyg" || !editor) return;
              if (!editor.state.selection.empty) return;
              if (editor.view.dom.contains(e.target as Node)) return;
              if (phoneHeadRef.current?.contains(e.target as Node)) return;
              e.preventDefault();
              editor.commands.focus("end");
            }}
          >
            {/* EditorContent/BubbleMenu держат собственный DOM в обход React
                (ProseMirror-вью и tippy.js-попап у BubbleMenu) — полное
                размонтирование этой ветки при переключении режима (было:
                тернарник) роняло React с "Failed to execute 'removeChild'"
                и белым экраном без ErrorBoundary. Теперь ветка всегда
                смонтирована, режим переключается через CSS, а не через
                unmount. */}
            {/* Телефон: заголовочный блок прокручивается вместе с текстом,
                а не висит шапкой на полэкрана (жалоба 22.10: «когда листаю
                заметку, шапка закрывает половину, а с клавиатурой — всю»). */}
            {/* Заголовок полного экрана. Обёртка смонтирована ВСЕГДА, и
                шапка телефона ниже на время полного экрана прячется через
                CSS, а не размонтируется — по той же причине, что и ветка
                выше: следующий сосед здесь BubbleMenu, а его узел tippy.js
                уносит из этого контейнера. Вставить что-то «перед ним» React
                не может: "Failed to execute 'insertBefore'" и упавший экран
                — поймано e2e при первом же входе в полный экран. */}
            <div className={reader ? widthClass : "hidden"} style={{ fontSize: `${contentScale}em` }}>
              {reader && (
                <h1
                  data-testid="reader-title"
                  className="pb-[0.5em] text-[1.9em] font-extrabold leading-[1.1] tracking-tight text-primary"
                  style={item.color ? { color: item.color } : undefined}
                >
                  {title || "Без названия"}
                </h1>
              )}
            </div>
            {/* Шапка телефона — тоже в постоянной обёртке: без неё поворот
                телефона набок и обратно (ширина пересекает границу «телефон»)
                вставлял бы шапку перед тем же BubbleMenu — с тем же падением. */}
            <div className={isPhone && !reader ? "" : "hidden"}>
            {isPhone && !reader && (
          <div ref={phoneHeadRef} className="-mt-1 px-1 pb-4">
            <button
              type="button"
              onClick={() => setShowLook(true)}
              aria-label={t("look.title")}
              className="text-[44px] leading-none"
            >
              {item.icon || "🙂"}
            </button>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Без названия"
              style={item.color ? { color: item.color } : undefined}
              className="mt-2 w-full bg-transparent text-[30px] font-extrabold leading-[1.1] tracking-tight outline-none placeholder:text-subtle"
            />
            <div className="mt-2 text-[13px] font-semibold text-subtle">
              {t("note.changed", { when: formatRelativeDay(item.updated_at, dateLocale) })}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {item.tags.map((tag) => (
                <span
                  key={tag.id}
                  title={tag.auto ? "Автоматически предложенный тег" : undefined}
                  className={`flex h-8 items-center gap-1 rounded-full px-3 text-xs font-bold ${tagColor(tag.name).chip} ${
                    tag.auto ? "border border-dashed border-current/40" : ""
                  }`}
                >
                  {tag.auto && <Sparkles size={10} />}
                  #{tag.name}
                  <button onClick={() => removeTag.mutate(tag.id)} aria-label={`Убрать тег ${tag.name}`} className="ml-0.5 opacity-60">
                    ×
                  </button>
                </span>
              ))}
              <div className="relative">
                <button
                  onClick={() => {
                    setShowTagPicker((v) => !v);
                    setTagQuery("");
                  }}
                  className="flex h-8 items-center gap-1 rounded-full border-[1.5px] border-dashed border-strong px-3 text-xs font-bold text-subtle"
                >
                  <TagIcon size={12} /> {t("note.addTag")}
                </button>
                {showTagPicker && tagPickerDropdown}
              </div>
            </div>
          </div>
        )}
            </div>
            {editor && (
              <BubbleMenu editor={editor} shouldShow={({ state }) => !readerRef.current && mode === "wysiwyg" && !state.selection.empty}>
                <div className="rounded border bg-surface shadow-lg">
                  <AiMenu onAction={applyAiAction} onOpenAssistant={openAssistant} loading={aiLoading} />
                </div>
              </BubbleMenu>
            )}
            {(collabStatus === "connecting" || collabStatus === "stale") && (
              // Реальная жалоба: рестарт backend'а (деплой) рвёт живую
              // коллаборацию у всех открытых заметок разом — пока клиент
              // переподключается, редактор показывал ЧТО ЕСТЬ ПРЯМО СЕЙЧАС
              // (иногда пусто на переходный момент), без разницы "ещё
              // грузится" vs "и правда пусто" — выглядело как потеря
              // контента. Непрозрачная плашка поверх (не просто спиннер в
              // углу статуса, как раньше) однозначно говорит "подожди",
              // пока идёт reconnect+refetch (см. эффект выше на collabStatus
              // === "stale"/"disconnected").
              <div className="absolute inset-0 z-10 space-y-3 bg-surface p-4">
                <div className="h-4 w-4/5 animate-pulse rounded bg-muted-active" />
                <div className="h-4 w-full animate-pulse rounded bg-muted-active" />
                <div className="h-4 w-11/12 animate-pulse rounded bg-muted-active" />
                <div className="h-4 w-3/5 animate-pulse rounded bg-muted-active" />
              </div>
            )}
            {/* Размер шрифта — на обёртке, не в CSS-правиле .tiptap: тот же
                класс TipTap вешает и на вложенный узел ProseMirror, и
                относительный размер перемножился бы сам на себя. */}
            <EditorContent
              editor={editor}
              className={`tiptap ${widthClass} ${mode === "raw" ? "hidden" : ""}`}
              style={contentScale === 1 ? undefined : { fontSize: `${contentScale}em` }}
            />
            {mode === "raw" && (
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="h-full w-full resize-none font-mono text-sm outline-none"
                style={contentScale === 1 ? undefined : { fontSize: `${0.875 * contentScale}rem` }}
                placeholder="Текст в Markdown…"
              />
            )}
          </div>
          <ContentScaleBadge visible={zoomGestureActive} />
          {/* Режим чтения на телефоне (макет «Заметка: чтение», 21.10):
              панель форматирования спрятана, править — плавающей кнопкой,
              рядом — фиолетовая «спросить ассистента про эту заметку». */}
          {mode === "view" && !reader && (
            <div className="absolute inset-x-0 bottom-5 z-10 flex justify-center gap-2.5 md:hidden">
              <button
                type="button"
                onClick={() => switchMode("wysiwyg")}
                className="flex h-[52px] items-center gap-2 rounded-full bg-accent px-6 text-[15px] font-extrabold text-on-accent shadow-nav"
              >
                <Pencil size={18} strokeWidth={2.4} /> {t("note.edit")}
              </button>
              <button
                type="button"
                onClick={openAssistant}
                aria-label={t("note.ask")}
                className="flex h-[52px] w-[52px] items-center justify-center rounded-full bg-brand text-white shadow-nav"
              >
                <Sparkles size={20} strokeWidth={2.4} />
              </button>
            </div>
          )}
          {/* Правка на телефоне: тёмная панель над клавиатурой (макет
              «Новая заметка»), а не полоса кнопок сверху. */}
          {isPhone && mode === "wysiwyg" && (
            <MobileEditorToolbar
              editor={editor}
              onInsertImage={() => imageInputRef.current?.click()}
              onInsertFile={() => fileInputRef.current?.click()}
              onOpenRecorder={isVaultNote ? undefined : openRecorder}
              onInsertTable={
                isVaultNote
                  ? undefined
                  : () => {
                      if (!editor) return;
                      setInsertTablePos(editor.state.selection.from);
                      setInsertTableModalOpen(true);
                    }
              }
              contentWidth={contentWidth}
              onContentWidthChange={changeContentWidth}
              onAiAction={applyAiAction}
              onOpenAssistant={openAssistant}
              aiLoading={aiLoading}
              readOnly={false}
              showToc={showToc}
              onToggleToc={() => setShowToc((v) => !v)}
            />
          )}
          {reader && (
            <ReaderMode
              scrollRef={scrollRef}
              title={title || "Без названия"}
              settings={item.player}
              shared
              onSave={(player) => updateItem.mutate({ id: item.id, player })}
              onExit={exitReader}
            />
          )}
          {showToc && mode !== "raw" && <TableOfContentsPanel editor={editor} onClose={() => setShowToc(false)} />}
          {showHistory && <VersionHistoryPanel itemId={item.id} onClose={() => setShowHistory(false)} />}
          {showShareModal && <ShareNoteModal itemId={item.id} onClose={() => setShowShareModal(false)} />}
        </div>
      </div>

      {showLook && <NoteLookSheet item={item} onClose={() => setShowLook(false)} />}

      {rejectedUploads && (
        <UploadTooBigDialog
          rejected={rejectedUploads.rejected}
          someAccepted={rejectedUploads.someAccepted}
          onClose={() => setRejectedUploads(null)}
        />
      )}

      {confirmingDelete && (
        <ConfirmDialog
          title="Удалить заметку?"
          danger
          onConfirm={async () => {
            setConfirmingDelete(false);
            await deleteItem.mutateAsync(item.id);
            onDeleted();
          }}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}

      {pendingSpaceId &&
        (() => {
          // Единственный оставшийся producer pendingSpaceId — выбор
          // сейф-спейса в MoveItemModal (onSelectVaultSpace ниже): обычный
          // перенос в другой спейс/папку теперь идёт напрямую через
          // moveItemSpace, без промежуточного confirm-диалога.
          const targetSpace = (spaces ?? []).find((s) => s.id === pendingSpaceId);
          return (
            <ConfirmDialog
              title={`Перенести заметку в сейф «${targetSpace?.name ?? ""}»? Текст и вложенные файлы будут зашифрованы, папка сбросится.`}
              confirmLabel="Перенести"
              onConfirm={async () => {
                const spaceId = pendingSpaceId;
                setPendingSpaceId(null);
                // Миграция шифрует item.content с сервера, не live-состояние
                // редактора — несохранённые правки потерялись бы, а
                // следующий автосейв мог бы затереть уже зашифрованную
                // заметку обратно plaintext'ом. Сначала досохраняем.
                if (title !== savedRef.current.title || content !== savedRef.current.content) {
                  await updateItem.mutateAsync({ id: item.id, title, content });
                  savedRef.current = { title, content };
                }
                await migrateItemToVault.mutateAsync({ item: { ...item, title, content }, targetSpaceId: spaceId });
              }}
              onCancel={() => setPendingSpaceId(null)}
            />
          );
        })()}

      {showMoveModal && (
        <MoveItemModal
          spaces={(spaces ?? []).filter(
            (s) => !s.is_vault || (item.material_type === "note" && getVaultKey(s.id))
          )}
          currentSpaceId={item.space_id}
          currentFolderId={item.folder_id}
          itemTitle={title}
          onSelectVaultSpace={(spaceId) => {
            setShowMoveModal(false);
            setPendingSpaceId(spaceId);
          }}
          onMove={(spaceId, folderId) => {
            setShowMoveModal(false);
            moveItemSpace.mutate({ id: item.id, space_id: spaceId, folder_id: folderId });
          }}
          onClose={() => setShowMoveModal(false)}
        />
      )}

      {reminderModalOpen && (
        <ReminderModal
          defaultTitle={item.title}
          onCreate={({ title: t, body, triggerAt, repeat }) => {
            setReminderModalOpen(false);
            const anchorPos = reminderAnchorPos;
            createReminder.mutate(
              {
                title: t,
                body,
                trigger_at: triggerAt.toISOString(),
                item_id: item.id,
                ...(repeat ? { repeat } : {}),
              },
              {
                onSuccess: (notification) => {
                  // Якорь вставляется ПОСЛЕ успешного создания, не сразу
                  // при открытии формы — если пользователь отменит или
                  // запрос упадёт, лишней иконки в заметке остаться не
                  // должно (реальная жалоба была ровно про обратное:
                  // "не сохранилось" — но раз уж чиним, сразу без риска
                  // рассинхрона с тем, что реально создалось на бэкенде).
                  if (editor && anchorPos !== null) {
                    editor
                      .chain()
                      .insertContentAt(anchorPos, {
                        type: "reminderAnchor",
                        attrs: { notificationId: notification.id, title: t },
                      })
                      .run();
                  }
                },
              },
            );
          }}
          onCancel={() => setReminderModalOpen(false)}
        />
      )}

      {insertTableModalOpen && (
        <InsertTableModal
          spaceId={item.space_id}
          folderId={item.folder_id}
          onInsert={(tableId) => {
            setInsertTableModalOpen(false);
            const pos = insertTablePos;
            if (editor && pos !== null) {
              editor
                .chain()
                .insertContentAt(pos, [{ type: "tableEmbed", attrs: { tableId } }, { type: "paragraph" }])
                .run();
            }
          }}
          onCancel={() => setInsertTableModalOpen(false)}
        />
      )}

      {insertChartPos !== null && (
        <InsertChartModal
          spaceId={item.space_id}
          onInsert={(attrs: ChartEmbedAttrs) => {
            const pos = insertChartPos;
            setInsertChartPos(null);
            if (editor && pos !== null) {
              editor
                .chain()
                .insertContentAt(pos, [{ type: "chartEmbed", attrs }, { type: "paragraph" }])
                .run();
            }
          }}
          onCancel={() => setInsertChartPos(null)}
        />
      )}

      {assistantModalOpen && (
        <NoteAssistantModal
          itemId={item.id}
          selectionText={assistantSelectionText}
          onApply={applyFromAssistant}
          onClose={() => setAssistantModalOpen(false)}
        />
      )}

      {recordingPanelOpen && (
        <RecordingPanel
          spaceId={item.space_id}
          onStarted={onRecordingStarted}
          onClose={() => setRecordingPanelOpen(false)}
        />
      )}
    </div>
  );
}
