import { FormEvent, KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlignCenter,
  Archive,
  Armchair,
  Bus,
  Calendar,
  CalendarPlus,
  Check,
  ChevronDown,
  ClipboardPaste,
  ChevronLeft,
  ChevronRight,
  Copy,
  Globe,
  Maximize2,
  Mic,
  MapPin,
  Paperclip,
  Pencil,
  Plane,
  QrCode,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  StretchHorizontal,
  Ticket,
  Train,
  Trash2,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from "lucide-react";
import QRCode from "qrcode";
import ReactMarkdown, { type Components } from "react-markdown";
import ReactDOMServer from "react-dom/server";
import remarkGfm from "remark-gfm";
import {
  useCompactDialog,
  useDeleteDialogMessage,
  useDescribeUploadNow,
  useDialog,
  useLinkPreview,
  useRevertCompaction,
  useSendDialogMessage,
  useSpeak,
  useUpdateItem,
  useUploadFile,
} from "../api/hooks";
import type { DialogMessage, ToolCall } from "../api/types";
import { uiStorage, type ContentWidth } from "../lib/storage";
import { downloadFile, sanitizeFilename, wrapHtmlDocument } from "../lib/export";
import ConfirmDialog from "./ConfirmDialog";
import ExportMenu from "./ExportMenu";
import ImageGallery from "./ImageGallery";
import ImageLightbox from "./ImageLightbox";
import PromptDialog from "./PromptDialog";
import Spinner from "./Spinner";
import DeliveryCard, { type DeliveryData } from "./DeliveryCard";
import { dateLocale } from "../i18n";
import { wallClock, zoneLabel, zonesWorthShowing } from "../lib/ticketTime";

// Живой ASR-стрим (Palabra) поверх WebSocket /api/voice/asr-stream: браузер
// шлёт сырые PCM s16le-фреймы, сервер ретранслирует их в Palabra и гоняет
// её транскрипты обратно — так и задумано в ТЗ §10a («разговор с
// ассистентом», не запись одного клипа с батч-загрузкой после).
// Ссылки от ассистента (веб-поиск и т.п.) всегда во внешней вкладке —
// иначе клик уводит из чата совсем, без возврата назад в разумном месте.
// max-h/w здесь принципиальны: ассистент вставляет ![]() на найденные в
// заметках картинки (см. SYSTEM_PROMPT_BASE в dialogs.py), а исходник может
// быть каким угодно большого разрешения — без ограничения размера картинка
// разъезжалась бы шире пузыря сообщения и ломала вёрстку чата.
//
// Функция, а не модульная константа: клик по картинке должен открывать
// тот же полноэкранный ImageLightbox, что уже есть у картинок в заметках
// (ImageToolbar.tsx) — раньше картинка была обёрнута в <a target="_blank">,
// и клик её либо скачивал, либо открывал голым файлом без UI (жалоба).
// Для этого нужен доступ к стейту компонента, отсюда useMemo ниже.
function buildMarkdownComponents(onImageClick: (src: string, alt: string) => void): Components {
  return {
    // Реальная жалоба: ссылки в чате ассистента выглядели голым синим
    // текстом — не тот же визуальный язык, что уже есть у ссылок в
    // заметках (favicon-бейдж, InlineLinkFavicon.ts). Тот же приём здесь,
    // напрямую в react-markdown (у чата свой рендерер, не ProseMirror
    // заметок — код декорации оттуда сюда не переносится один в один):
    // иконка сайта по хосту перед текстом ссылки, пропускаем ссылки на
    // сам notenotes.* (внутренние deep-link'и — иконка приложения на
    // собственных ссылках смысла не имеет).
    a: ({ node: _node, href, children, ...props }) => {
      let hostname: string | null = null;
      try {
        if (href) {
          const parsed = new URL(href, window.location.href);
          if (parsed.hostname !== window.location.hostname) hostname = parsed.hostname;
        }
      } catch {
        hostname = null;
      }
      return (
        <a {...props} href={href} target="_blank" rel="noopener noreferrer">
          {hostname && (
            <img
              src={`https://${hostname}/favicon.ico`}
              alt=""
              className="inline-link-favicon"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).style.display = "none";
              }}
            />
          )}
          {children}
        </a>
      );
    },
    img: ({ node: _node, alt, src, ...props }) => (
      <img
        {...props}
        src={src}
        alt={alt ?? ""}
        loading="lazy"
        role="button"
        onClick={() => src && onImageClick(src, alt ?? "")}
        className="my-1 max-h-64 max-w-full cursor-zoom-in rounded border border-default object-contain"
      />
    ),
  };
}

const SILENCE_AUTO_SEND_MS = 2000;
const SILENCE_VOLUME_THRESHOLD = 0.02;

function floatTo16BitPCM(input: Float32Array): ArrayBuffer {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    output[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return output.buffer;
}

// Тул-вызовы и их результаты хранятся отдельными записями с role="tool" сразу
// после породившей их реплики ассистента (так пишет routers/dialogs.py) —
// группируем их обратно под эту реплику, чтобы показать разворачиваемым
// индикатором, а не отдельным сообщением в ленте.
//
// Один ход агентного цикла может состоять из нескольких итераций (тул →
// результат → снова текст модели) — каждая пишется отдельной assistant-
// записью в транскрипте. Без склейки это разваливается на несколько
// пузырей подряд: один — только кнопка (от тула, content пустой), другой —
// текст ("ссылка появится под этим сообщением"), а сама кнопка на самом
// деле в предыдущем пузыре. Склеиваем подряд идущие assistant-записи (без
// user между ними) в одну — кнопка и текст, который её описывает, тогда
// оказываются в одном пузыре, как и должны.
// cardToolCalls — НЕ то же самое, что merged tool_calls (используется
// ToolCallRow для полной прозрачности "что вообще происходило в этом
// ходу"). Реальный случай: модель за один ход исследовала 3 разных
// заметки-кандидата (get_note на каждую по очереди, две отбросила своими
// же словами в тексте — "нет прямых ссылок... проверю ещё"), прежде чем
// остановиться на нужной. Все три get_note склеиваются в один пузырь
// (groupMessages ниже уже так делал), и без разделения карточки
// рисовались бы для ВСЕХ трёх, включая две отброшенные — ровно то, на что
// пожаловался пользователь ("5 карточек, из них нужна одна"). cardToolCalls
// хранит tool_calls только ПОСЛЕДНЕГО раунда (той итерации, что
// непосредственно предшествует финальному текстовому ответу без новых
// tool_calls) — именно то, что модель в итоге показывает, а не то, что
// просто успела проверить по пути.
function groupMessages(messages: DialogMessage[]) {
  const groups: { message: DialogMessage & { cardToolCalls: ToolCall[] }; toolResults: DialogMessage[] }[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      groups[groups.length - 1]?.toolResults.push(m);
      continue;
    }
    const ownToolCalls = [...m.tool_calls, ...m.display_tool_calls];
    const prev = groups[groups.length - 1];
    if (m.role === "assistant" && prev?.message.role === "assistant") {
      prev.message = {
        ...m,
        content: [prev.message.content, m.content].filter(Boolean).join("\n\n"),
        tool_calls: [...prev.message.tool_calls, ...m.tool_calls],
        cardToolCalls: ownToolCalls.length > 0 ? ownToolCalls : prev.message.cardToolCalls,
      };
      continue;
    }
    groups.push({ message: { ...m, cardToolCalls: ownToolCalls }, toolResults: [] });
  }
  return groups;
}

// Сводка более ранней части истории (app/dialog_compaction.py) — visually
// отличается от обычной реплики ассистента, чтобы было явно видно: это не
// то, что ассистент "сказал", а компактный пересказ того, что было раньше,
// с явным путём назад ("Отменить сжатие" — возвращает исходные реплики
// один в один, см. useRevertCompaction).
function SummaryMessageCard({
  message,
  onRevert,
  isReverting,
}: {
  message: DialogMessage;
  onRevert: () => void;
  isReverting: boolean;
}) {
  return (
    <div className="message-fade-in flex justify-start">
      <div className="max-w-[85%] rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
        <div className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-warning">
          <Archive size={12} /> Сводка более ранней части разговора
        </div>
        <div className="whitespace-pre-wrap">{message.content}</div>
        <button
          onClick={onRevert}
          disabled={isReverting}
          className="mt-2 flex items-center gap-1 text-xs text-warning underline hover:text-warning disabled:opacity-50"
        >
          {isReverting ? <Spinner size={11} /> : <RotateCcw size={11} />} Отменить сжатие
        </button>
      </div>
    </div>
  );
}

function CreatedItemLinks({
  message,
  results,
  onOpenItem,
}: {
  message: DialogMessage;
  results: DialogMessage[];
  onOpenItem: (id: string, materialType: "note" | "list" | "table") => void;
}) {
  // update_note/append_to_note — не только create_note/create_list: реальная
  // жалоба — после того как ассистент ОБНОВИЛ уже существующую заметку
  // (например, дописал фото в неё по просьбе пользователя), кнопки "Открыть"
  // не было вовсе, только сам текст ответа — единственный способ перейти к
  // заметке. Форма результата тула та же ({id, title}), фильтр просто шире.
  const links = message.tool_calls
    .filter((tc) =>
      [
        "create_note",
        "create_list",
        "update_note",
        "append_to_note",
        "create_table",
        "add_table_row",
        "update_table_row",
        "delete_table_row",
        "add_table_column",
      ].includes(tc.name),
    )
    .map((tc) => {
      const result = results.find((r) => r.tool_call_id === tc.id);
      if (!result) return null;
      try {
        const parsed = JSON.parse(result.content);
        if (!parsed.id || parsed.error) return null;
        const materialType: "note" | "list" | "table" = tc.name === "create_list"
          ? "list"
          : tc.name.startsWith("create_table") || tc.name.endsWith("table_row") || tc.name === "add_table_column"
            ? "table"
            : "note";
        return {
          id: parsed.id as string,
          title: (parsed.title as string) || "без названия",
          materialType,
        };
      } catch {
        return null;
      }
    })
    .filter((x): x is { id: string; title: string; materialType: "note" | "list" | "table" } => x !== null);

  if (links.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {links.map((link) => (
        <button
          key={link.id}
          onClick={() => onOpenItem(link.id, link.materialType)}
          className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
        >
          Открыть «{link.title}» <ChevronRight size={11} />
        </button>
      ))}
    </div>
  );
}

const _MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(([^)]+)\)/g;

interface ImageSourceNote {
  id: string;
  title: string;
  materialType: "note" | "list" | "table";
  text: string;
}

// get_note/search_base не участвуют в CreatedItemLinks (та ищет только
// create_note/create_list) — картинки, которые ассистент показал В СВОЁМ
// ОТВЕТЕ (см. SHOW_NOTE_IMAGES_PROMPT_FRAGMENT в dialogs.py), до сих пор
// никак не сопоставлялись с заметкой-источником, поэтому не было чипа
// «Открыть заметку» под ними (реальная жалоба). Сопоставляем по тому же
// URL: он у ассистента ДОЛЖЕН быть буквально таким же, как в content/
// excerpt найденной заметки — так требует промпт. Общий сбор кандидатов
// для обоих сценариев ниже: одна картинка (дедуп, без номеров) и галерея
// (по кнопке на каждую картинку, без дедупа, в порядке появления).
function collectImageSourceNotes(message: DialogMessage, results: DialogMessage[]): ImageSourceNote[] {
  return message.tool_calls
    .filter((tc) => tc.name === "get_note" || tc.name === "search_base")
    .flatMap((tc) => {
      const result = results.find((r) => r.tool_call_id === tc.id);
      if (!result) return [];
      try {
        const parsed = JSON.parse(result.content);
        const candidates: Array<Record<string, unknown>> =
          tc.name === "get_note" ? [parsed] : Array.isArray(parsed.results) ? parsed.results : [];
        return candidates
          .filter((item) => typeof item.id === "string" && !item.error)
          .map((item) => ({
            id: item.id as string,
            title: (item.title as string) || "без названия",
            materialType: (item.material_type === "list" ? "list" : "note") as "note" | "list" | "table",
            text: (item.content as string) ?? (item.excerpt as string) ?? "",
          }));
      } catch {
        return [];
      }
    });
}

function ImageSourceLinks({
  message,
  results,
  onOpenItem,
}: {
  message: DialogMessage;
  results: DialogMessage[];
  onOpenItem: (id: string, materialType: "note" | "list" | "table") => void;
}) {
  const shownUrls = Array.from(message.content.matchAll(_MARKDOWN_IMAGE_RE)).map((m) => m[1]);
  // Галерея (2+ картинки) рендерится отдельным компонентом ImageGalleryLinks
  // с позиционными кнопками — эта ветка только для ровно одной картинки.
  if (shownUrls.length !== 1) return null;

  const candidates = collectImageSourceNotes(message, results).filter((note) => shownUrls.some((url) => note.text.includes(url)));
  const uniqueNotes = Array.from(new Map(candidates.map((n) => [n.id, n])).values());
  if (uniqueNotes.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {uniqueNotes.map((note) => (
        <button
          key={note.id}
          onClick={() => onOpenItem(note.id, note.materialType)}
          className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
        >
          Открыть «{note.title}» <ChevronRight size={11} />
        </button>
      ))}
    </div>
  );
}

// Кнопка на КАЖДУЮ картинку галереи, в порядке появления, без дедупа —
// чтобы N-я картинка сетки соответствовала N-й кнопке (пользователь
// явно попросил именно позиционное соответствие, а не общий список
// уникальных заметок). Картинка без найденной заметки — не должно
// происходить по правилам промпта, но на всякий случай просто
// пропускается, без заглушки на её месте.
function ImageGalleryLinks({
  message,
  results,
  onOpenItem,
}: {
  message: DialogMessage;
  results: DialogMessage[];
  onOpenItem: (id: string, materialType: "note" | "list" | "table") => void;
}) {
  const urls = Array.from(message.content.matchAll(_MARKDOWN_IMAGE_RE)).map((m) => m[1]);
  // Ровно одна картинка — та ветка у ImageSourceLinks (дедуп, без номеров).
  if (urls.length < 2) return null;

  const candidates = collectImageSourceNotes(message, results);
  const entries = urls
    .map((url, i) => ({ index: i, note: candidates.find((n) => n.text.includes(url)) ?? null }))
    .filter((e): e is { index: number; note: ImageSourceNote } => e.note !== null);

  if (entries.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {entries.map(({ index, note }) => (
        <button
          key={index}
          onClick={() => onOpenItem(note.id, note.materialType)}
          className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
        >
          {index + 1}. Открыть «{note.title}» <ChevronRight size={11} />
        </button>
      ))}
    </div>
  );
}

// Обычные заметки/списки, найденные через get_note/search_base — раньше
// под ними не было НИЧЕГО кликабельного (ImageSourceLinks/ImageGalleryLinks
// срабатывают только когда ассистент показывает картинку ИЗ заметки, а не
// вообще любую найденную заметку): модель, ссылаясь на заметку, честно не
// могла её открыть — прямая ссылка на внутренний объект стрипается
// _strip_unverified_links (dialogs.py), ей неоткуда взяться в verified_urls
// (тот заполняется только из web_search). Реальный случай: пользователь
// восемь реплик подряд просил ссылку на заметку, ассистент восемь раз
// объяснял, что не может её сгенерировать — хотя фронт мог бы просто
// нарисовать кнопку, как уже делает для билетов (TicketResultCards) и
// картинок-источников выше. Билеты сюда не попадают — у них своя, более
// подробная карточка. Дедуп с ImageSourceLinks/ImageGalleryLinks
// сознательно не делается (та же логика, что у остальных *Links-компонентов
// в этом файле — независимые, иногда задваивающиеся чипы предпочтительнее
// более хрупкой межкомпонентной координации).
function NoteResultLinks({
  message,
  results,
  onOpenItem,
}: {
  message: DialogMessage & { cardToolCalls: ToolCall[] };
  results: DialogMessage[];
  onOpenItem: (id: string, materialType: "note" | "list" | "table") => void;
}) {
  const notes = useMemo(() => {
    const byId = new Map<string, { id: string; title: string; materialType: "note" | "list" | "table" }>();
    // Только get_note, не search_base: реальный случай — поиск "Поищи
    // записки про больницы" разошёлся тремя параллельными search_base на
    // разные формулировки, один запрос широким OR-фоллбэком зацепил
    // авиабилет (его OCR-описание случайно упоминает "Польша"), и карточка
    // билета вылезла в чате, хотя сама модель эту заметку в ответе даже не
    // упомянула — она сама корректно её отфильтровала как нерелевантную,
    // просто карточка рисовалась по сырым tool-результатам, а не по тому,
    // что реально решила показать модель. get_note — всегда осознанный
    // выбор "показать вот эту конкретную заметку", search_base — просто
    // список кандидатов для текста модели, не должен рисовать карточки
    // сам по себе. cardToolCalls (не merged tool_calls) — только по этой
    // же причине, но для другого случая: несколько get_note ПОДРЯД в
    // разных раундах одного хода (модель проверяла кандидатов один за
    // другим) — см. cardToolCalls в groupMessages.
    for (const tc of message.cardToolCalls) {
      // get_list — тот же осознанный "показать вот этот конкретный список"
      // выбор, что get_note для заметок (реальная жалоба: пересказ списка
      // покупок в чате не давал открыть сам список одним кликом, только
      // get_note такое умел). get_list не отдаёт material_type в ответе
      // (незачем — он и так всегда список), подставляем сами.
      if (tc.name !== "get_note" && tc.name !== "get_list") continue;
      const result = results.find((r) => r.tool_call_id === tc.id);
      if (!result) continue;
      try {
        const parsed = JSON.parse(result.content);
        const candidates: Array<Record<string, unknown>> =
          tc.name === "get_note" || tc.name === "get_list" ? [parsed] : Array.isArray(parsed.results) ? parsed.results : [];
        for (const item of candidates) {
          if (typeof item.id !== "string" || item.error || item.material_type === "ticket") continue;
          const materialType = tc.name === "get_list" || item.material_type === "list" ? "list" : "note";
          byId.set(item.id, { id: item.id, title: (item.title as string) || "Без названия", materialType });
        }
      } catch {
        // не JSON/не тот формат — пропускаем
      }
    }
    return Array.from(byId.values());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message.cardToolCalls, results]);

  if (notes.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {notes.map((note) => (
        <button
          key={note.id}
          onClick={() => onOpenItem(note.id, note.materialType)}
          className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
        >
          Открыть «{note.title}» <ChevronRight size={11} />
        </button>
      ))}
    </div>
  );
}

// Заметка может содержать сами сайты-ссылки как карточки (LinkPreview.ts —
// <a href="..." data-linkpreview></a>, вставляется при пасте голой ссылки в
// веб-редакторе или ботом при пересылке из Telegram, см. _linkify_bare_urls
// в telegram_bot.py). В заметке они рендерятся как Slack/Telegram-стайл
// карточки (favicon+заголовок) — в чате ассистента раньше не было НИЧЕГО
// подобного: модель просто пересказывала названия текстом, ни одной живой
// ссылки (реальная жалоба — "прислал текст вместо ожидаемых красивых ссылок
// с превью как в Telegram"). Тот же бэкенд-эндпоинт (/api/link-preview),
// что и у LinkPreviewCard.tsx в редакторе, просто без TipTap NodeView
// обвязки (тут обычный React, не узел ProseMirror).
const _HREF_LINKPREVIEW_RE = /<a\s+href="([^"]+)"[^>]*data-linkpreview[^>]*>/g;

function collectLinkPreviewUrls(message: DialogMessage & { cardToolCalls: ToolCall[] }, results: DialogMessage[]): string[] {
  const urls = new Set<string>();
  // Только get_note, только последний раунд — см. комментарии в
  // NoteResultLinks/groupMessages про обе причины.
  for (const tc of message.cardToolCalls) {
    if (tc.name !== "get_note") continue;
    const result = results.find((r) => r.tool_call_id === tc.id);
    if (!result) continue;
    try {
      const parsed = JSON.parse(result.content);
      const candidates: Array<Record<string, unknown>> =
        tc.name === "get_note" ? [parsed] : Array.isArray(parsed.results) ? parsed.results : [];
      for (const item of candidates) {
        const text = ((item.content as string) ?? (item.excerpt as string) ?? "") as string;
        for (const m of text.matchAll(_HREF_LINKPREVIEW_RE)) urls.add(m[1]);
      }
    } catch {
      // не JSON/не тот формат — пропускаем
    }
  }
  return Array.from(urls);
}

function ChatLinkPreviewCard({ url }: { url: string }) {
  const { data, isLoading } = useLinkPreview(url);

  if (isLoading || !data || data.fetch_failed || !data.title) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className="text-sm text-link underline">
        {url}
      </a>
    );
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex max-w-xs items-center gap-2 rounded border bg-muted px-3 py-2 text-sm text-primary no-underline hover:bg-muted-hover"
    >
      {data.favicon_url ? (
        <img
          src={data.favicon_url}
          alt=""
          className="h-4 w-4 shrink-0"
          onError={(e) => {
            (e.currentTarget as HTMLImageElement).style.display = "none";
          }}
        />
      ) : (
        <Globe size={14} className="shrink-0 text-subtle" />
      )}
      <span className="truncate font-medium">{data.title}</span>
    </a>
  );
}

function LinkPreviewResultCards({
  message,
  results,
}: {
  message: DialogMessage & { cardToolCalls: ToolCall[] };
  results: DialogMessage[];
}) {
  const urls = useMemo(
    () => collectLinkPreviewUrls(message, results),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [message.cardToolCalls, results],
  );

  if (urls.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      {urls.map((url) => (
        <ChatLinkPreviewCard key={url} url={url} />
      ))}
    </div>
  );
}

// Карточки доставки из вызовов track_delivery. Берём cardToolCalls (только
// последний раунд), а не все tool_calls — как LinkPreviewResultCards, чтобы
// не рисовать карточки для номеров, которые модель проверила и отбросила по
// пути. Несколько посылок за ход → несколько карточек стопкой.
function collectDeliveries(
  message: DialogMessage & { cardToolCalls: ToolCall[] },
  results: DialogMessage[],
): DeliveryData[] {
  const out: DeliveryData[] = [];
  for (const tc of message.cardToolCalls) {
    if (tc.name !== "track_delivery") continue;
    const result = results.find((r) => r.tool_call_id === tc.id);
    if (!result) continue;
    try {
      const parsed = JSON.parse(result.content) as DeliveryData & { error?: string };
      if (parsed.error) continue;
      out.push(parsed);
    } catch {
      // молча пропускаем — не тот формат результата
    }
  }
  return out;
}

function DeliveryResultCards({
  message,
  results,
}: {
  message: DialogMessage & { cardToolCalls: ToolCall[] };
  results: DialogMessage[];
}) {
  const deliveries = useMemo(
    () => collectDeliveries(message, results),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [message.cardToolCalls, results],
  );

  if (deliveries.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      {deliveries.map((d, i) => (
        <DeliveryCard key={`${d.tracking_number ?? "d"}-${i}`} data={d} />
      ))}
    </div>
  );
}

// Ровно одна картинка — рендерится инлайн в потоке текста, как и раньше
// (markdownComponents.img). Две и больше — картинки убираются из текста и
// показываются отдельно сеткой миниатюр (ImageGallery), иначе получился бы
// длинный вертикальный стек прямо в абзацах ответа (жалоба: "как это будет
// выглядеть с тремя картинками?").
function AssistantMessageContent({
  message,
  markdownComponents,
  onGalleryOpen,
}: {
  message: DialogMessage;
  markdownComponents: Components;
  onGalleryOpen: (images: { src: string; alt: string }[], startIndex: number) => void;
}) {
  const urls = Array.from(message.content.matchAll(_MARKDOWN_IMAGE_RE)).map((m) => m[1]);
  if (urls.length < 2) {
    return (
      <div className="tiptap">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {message.content}
        </ReactMarkdown>
      </div>
    );
  }

  const textOnly = message.content.replace(_MARKDOWN_IMAGE_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  const images = urls.map((src) => ({ src, alt: "" }));

  return (
    <>
      {textOnly && (
        <div className="tiptap">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
            {textOnly}
          </ReactMarkdown>
        </div>
      )}
      <ImageGallery images={images} onOpen={(i) => onGalleryOpen(images, i)} />
    </>
  );
}

function CalendarEventLinks({ message, results }: { message: DialogMessage; results: DialogMessage[] }) {
  const events = message.tool_calls
    .filter((tc) => tc.name === "create_calendar_event")
    .map((tc) => {
      const result = results.find((r) => r.tool_call_id === tc.id);
      if (!result) return null;
      try {
        const parsed = JSON.parse(result.content);
        if (!parsed.title || !parsed.start || parsed.error) return null;
        return parsed as { title: string; start: string; end: string; all_day: boolean; location?: string; description?: string };
      } catch {
        return null;
      }
    })
    .filter((x): x is { title: string; start: string; end: string; all_day: boolean; location?: string; description?: string } => x !== null);

  if (events.length === 0) return null;

  // Google Calendar понимает публичный, документированный URL-шаблон —
  // строим его сами из уже известных данных тула, а не доверяем модели
  // написать такую ссылку текстом (та же причина, что и у create_maps_link).
  // Без "Z" в датах Google трактует время как локальное для календаря
  // открывающего — то же "floating time" поведение, что и у .ics-файла.
  function googleCalendarUrl(event: (typeof events)[number]): string {
    const fmt = (iso: string) => (event.all_day ? iso.replace(/-/g, "") : iso.replace(/[-:]/g, ""));
    const params = new URLSearchParams({
      action: "TEMPLATE",
      text: event.title,
      dates: `${fmt(event.start)}/${fmt(event.end)}`,
    });
    if (event.location) params.set("location", event.location);
    if (event.description) params.set("details", event.description);
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
  }

  // Один пузырь чата может нести несколько событий сразу (агентный цикл
  // теперь склеивает весь ход в один пузырь — см. groupMessages) — плоский
  // ряд одинаково подписанных кнопок было не отличить одно от другого
  // (реальная жалоба). Подписываем каждую пару кнопок названием события и
  // ставим их в свою строку, а не всё вперемешку.
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      {events.map((event, i) => {
        const icsParams = new URLSearchParams({
          title: event.title,
          start: event.start,
          end: event.end,
          all_day: String(event.all_day),
          location: event.location ?? "",
          description: event.description ?? "",
        });
        return (
          <div key={i} className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-subtle">{event.title}:</span>
            <a
              href={googleCalendarUrl(event)}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
            >
              <CalendarPlus size={13} /> Google Календарь
            </a>
            <a
              href={`/api/calendar/event.ics?${icsParams.toString()}`}
              className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
            >
              <CalendarPlus size={13} /> Скачать .ics
            </a>
          </div>
        );
      })}
    </div>
  );
}

const TICKET_ICONS: Record<string, typeof Ticket> = { train: Train, flight: Plane, bus: Bus, event: Ticket, other: Ticket };
const TICKET_LABELS: Record<string, string> = {
  train: "ЖД-билет",
  flight: "Авиабилет",
  bus: "Автобусный билет",
  event: "Билет на мероприятие",
  other: "Билет",
};

function formatTicketDateTime(value: string): string {
  // Время билета — местное для места отправления: показываем часы как на
  // билете, а не в поясе браузера, и подписываем пояс, если он не наш
  // (lib/ticketTime.ts — общее с TicketAttachmentCard.tsx).
  const d = new Date(wallClock(value));
  if (Number.isNaN(d.getTime())) return value;
  const text = d.toLocaleString(dateLocale, { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  return zonesWorthShowing(value, null) ? `${text} (${zoneLabel(value)})` : text;
}

interface TicketResult {
  id: string;
  title: string;
  ticketType: string;
  datetimeStart: string;
  locationFrom: string;
  locationTo: string;
  seat: string;
  code: string;
  uploadId: string;
}

// Оригинал фото билета — то же, на что в заметке открывается клик по
// заголовку карточки (TicketAttachmentCard.tsx's TicketPreviewOverlay), но
// билеты этой карточки приходят только с фото (vision.py), PDF-ветки тут
// нет — упрощённая версия без iframe-случая.
function ChatTicketPreviewOverlay({ uploadId, onClose }: { uploadId: string; onClose: () => void }) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown as unknown as EventListener);
    return () => window.removeEventListener("keydown", onKeyDown as unknown as EventListener);
  }, [onClose]);

  return (
    <div className="modal-in fixed inset-0 z-50 flex flex-col bg-black/80 p-2 sm:p-6">
      <button
        onClick={onClose}
        title="Закрыть (Esc)"
        className="mb-2 flex h-9 w-9 shrink-0 items-center justify-center self-end rounded-full bg-black/50 text-white hover:bg-black/70"
      >
        <X size={18} />
      </button>
      <img src={`/api/uploads/${uploadId}`} alt="" style={{ margin: "auto", maxHeight: "100%", maxWidth: "100%" }} />
    </div>
  );
}

// Отдельный компактный QR-оверлей — не переиспользует TicketAttachmentCard.tsx
// напрямую: тот рассчитан на TipTap NodeView (drag-обёртка, atom-узел), а
// здесь обычный React-компонент в чате, ничего этого не нужно.
function ChatTicketQrOverlay({ code, title, onClose }: { code: string; title: string; onClose: () => void }) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown as unknown as EventListener);
    return () => window.removeEventListener("keydown", onKeyDown as unknown as EventListener);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(code, { width: 800, margin: 1 })
      .then((url) => !cancelled && setDataUrl(url))
      .catch(() => !cancelled && setDataUrl(null));
    return () => {
      cancelled = true;
    };
  }, [code]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-surface p-6">
      <button
        onClick={onClose}
        title="Закрыть (Esc)"
        className="absolute right-4 top-4 flex h-9 w-9 items-center justify-center rounded-full bg-muted-hover text-subtle hover:bg-muted-active"
      >
        <X size={18} />
      </button>
      {title && <div className="text-center text-lg font-medium text-primary">{title}</div>}
      {dataUrl ? (
        <img src={dataUrl} alt="QR-код билета" style={{ width: "100%", maxWidth: "24rem" }} />
      ) : (
        <div className="flex h-64 w-64 items-center justify-center text-sm text-subtle">Генерация QR…</div>
      )}
    </div>
  );
}

// Билеты — единственный тип заметки, у которого search_base/get_note
// возвращают properties вместо/вместе с excerpt (см. TOOL_PROMPT_FRAGMENTS
// в dialogs.py — модели явно велено не переписывать эти поля текстом
// заново, раз карточка рисуется сама). Дедуп по id — get_note и search_base
// могли найти один и тот же билет за один ход.
function TicketResultCards({
  message,
  results,
  onOpenItem,
}: {
  message: DialogMessage & { cardToolCalls: ToolCall[] };
  results: DialogMessage[];
  onOpenItem: (id: string, materialType: "note" | "list" | "table") => void;
}) {
  const [qrTicket, setQrTicket] = useState<TicketResult | null>(null);
  const [previewTicket, setPreviewTicket] = useState<TicketResult | null>(null);

  const tickets = useMemo(() => {
    const byId = new Map<string, TicketResult>();
    // Только get_note, только последний раунд — см. комментарии в
    // NoteResultLinks/groupMessages про обе причины.
    for (const tc of message.cardToolCalls) {
      if (tc.name !== "get_note") continue;
      const result = results.find((r) => r.tool_call_id === tc.id);
      if (!result) continue;
      try {
        const parsed = JSON.parse(result.content);
        const candidates: Array<Record<string, unknown>> =
          tc.name === "get_note" ? [parsed] : Array.isArray(parsed.results) ? parsed.results : [];
        for (const item of candidates) {
          if (item.material_type !== "ticket" || typeof item.id !== "string" || !item.properties) continue;
          const props = item.properties as Record<string, unknown>;
          byId.set(item.id, {
            id: item.id,
            title: (item.title as string) || "Билет",
            ticketType: (props.ticket_type as string) || "other",
            datetimeStart: (props.datetime_start as string) || "",
            locationFrom: (props.location_from as string) || "",
            locationTo: (props.location_to as string) || "",
            seat: (props.seat as string) || "",
            code: (props.code as string) || "",
            uploadId: (props.upload_id as string) || "",
          });
        }
      } catch {
        // не JSON/не тот формат — пропускаем
      }
    }
    return Array.from(byId.values());
  }, [message.cardToolCalls, results]);

  if (tickets.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-col gap-2">
      {tickets.map((ticket) => {
        const Icon = TICKET_ICONS[ticket.ticketType] ?? Ticket;
        const label = TICKET_LABELS[ticket.ticketType] ?? TICKET_LABELS.other;
        return (
          <div key={ticket.id} className="max-w-xs rounded border border-brand/30 bg-surface">
            {ticket.uploadId ? (
              <button
                onClick={() => setPreviewTicket(ticket)}
                className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-brand/10"
              >
                <Icon size={16} className="mt-0.5 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium uppercase tracking-wide text-brand">{label}</div>
                  <div className="truncate text-sm font-medium text-primary">{ticket.title}</div>
                </div>
              </button>
            ) : (
              <div className="flex items-start gap-2 px-3 py-2">
                <Icon size={16} className="mt-0.5 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium uppercase tracking-wide text-brand">{label}</div>
                  <div className="truncate text-sm font-medium text-primary">{ticket.title}</div>
                </div>
              </div>
            )}
            <div className="space-y-1 border-t border-brand/20 px-3 py-2 text-xs text-secondary">
              {ticket.datetimeStart && (
                <div className="flex items-center gap-1.5">
                  <Calendar size={12} className="shrink-0 text-subtle" />
                  {formatTicketDateTime(ticket.datetimeStart)}
                </div>
              )}
              {(ticket.locationFrom || ticket.locationTo) && (
                <div className="flex items-center gap-1.5">
                  <MapPin size={12} className="shrink-0 text-subtle" />
                  <span className="truncate">
                    {ticket.locationFrom}
                    {ticket.locationFrom && ticket.locationTo && " → "}
                    {ticket.locationTo}
                  </span>
                </div>
              )}
              {ticket.seat && (
                <div className="flex items-center gap-1.5">
                  <Armchair size={12} className="shrink-0 text-subtle" />
                  {ticket.seat}
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 border-t border-brand/20 px-2 py-1.5">
              {ticket.code && (
                <button
                  onClick={() => setQrTicket(ticket)}
                  className="flex items-center gap-1 rounded-full bg-brand px-2.5 py-1 text-xs text-white hover:bg-brand/90"
                >
                  <QrCode size={12} /> Предъявить билет
                </button>
              )}
              <button
                onClick={() => onOpenItem(ticket.id, "note")}
                className="flex items-center gap-1 rounded-full border border-default bg-surface px-2.5 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
              >
                Открыть заметку <ChevronRight size={11} />
              </button>
            </div>
          </div>
        );
      })}
      {qrTicket && <ChatTicketQrOverlay code={qrTicket.code} title={qrTicket.title} onClose={() => setQrTicket(null)} />}
      {previewTicket && (
        <ChatTicketPreviewOverlay uploadId={previewTicket.uploadId} onClose={() => setPreviewTicket(null)} />
      )}
    </div>
  );
}

function MapsLinkButtons({ message, results }: { message: DialogMessage; results: DialogMessage[] }) {
  const links = message.tool_calls
    .filter((tc) => tc.name === "create_maps_link")
    .map((tc) => {
      const result = results.find((r) => r.tool_call_id === tc.id);
      if (!result) return null;
      try {
        const parsed = JSON.parse(result.content);
        if (!parsed.url || parsed.error) return null;
        return parsed as { query: string; url: string };
      } catch {
        return null;
      }
    })
    .filter((x): x is { query: string; url: string } => x !== null);

  if (links.length === 0) return null;

  // Apple Maps понимает такой же публичный URL-шаблон, как Google Maps —
  // строим его на фронтенде из уже известного query, не трогая бэкенд
  // (та же логика, что у двух кнопок календаря): пользователь хочет
  // выбирать между экосистемами, а не только Google.
  //
  // Подписываем каждую пару кнопок местом, которое она открывает, и ставим
  // в свою строку — та же причина, что у CalendarEventLinks: несколько
  // мест в одном пузыре иначе неотличимы друг от друга.
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      {links.map((link, i) => (
        <div key={i} className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-subtle">{link.query}:</span>
          <a
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
          >
            <MapPin size={13} /> Google Карты
          </a>
          <a
            href={`https://maps.apple.com/?q=${encodeURIComponent(link.query)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
          >
            <MapPin size={13} /> Apple Карты
          </a>
        </div>
      ))}
    </div>
  );
}

function ToolCallRow({ message, results }: { message: DialogMessage; results: DialogMessage[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="mt-1.5 space-y-1">
      {message.tool_calls.map((tc) => {
        const result = results.find((r) => r.tool_call_id === tc.id);
        return (
          <div key={tc.id} className="rounded border border-default bg-surface text-xs">
            <button
              onClick={() => setExpanded((v) => !v)}
              className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-subtle hover:text-secondary"
            >
              {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <Wrench size={12} />
              <span className="font-mono">{tc.name}</span>
            </button>
            {expanded && (
              <div className="space-y-1 break-all border-t border-default px-2 py-1.5 font-mono text-[11px] text-subtle">
                <div>
                  <span className="text-subtle">аргументы: </span>
                  {JSON.stringify(tc.arguments)}
                </div>
                {result && (
                  <div>
                    <span className="text-subtle">результат: </span>
                    {result.content}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Озвучивание — общее для всех реплик и для автоозвучивания состояние на
// уровне AssistantChat (см. playMessage/toggleSpeak ниже): без этого
// параллельные клики или клик поверх автоозвучивания накладывали два аудио
// друг на друга ("какофония" из отзыва).
function SpeakButton({
  isActive,
  isLoading,
  onClick,
}: {
  isActive: boolean;
  isLoading: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      title={isActive ? "Остановить" : "Озвучить"}
      className="mt-1 flex h-6 w-6 items-center justify-center rounded text-subtle hover:text-secondary"
    >
      {isLoading ? <Spinner size={12} /> : isActive ? <VolumeX size={12} /> : <Volume2 size={12} />}
    </button>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // буфер обмена недоступен (нет разрешения/не https) — молча игнорируем
        }
      }}
      title={copied ? "Скопировано" : "Скопировать"}
      className="mt-1 flex h-6 w-6 items-center justify-center rounded text-subtle hover:text-secondary"
    >
      {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
    </button>
  );
}

const WIDTH_OPTIONS: { value: ContentWidth; title: string; icon: typeof AlignCenter }[] = [
  { value: "narrow", title: "Узко", icon: AlignCenter },
  { value: "wide", title: "Широко", icon: StretchHorizontal },
  { value: "full", title: "Во весь экран", icon: Maximize2 },
];

export default function AssistantChat({
  dialogId,
  onBack,
  onOpenItem,
  onApplyToNote,
  contextNote,
  alwaysShowBack,
}: {
  dialogId: string;
  onBack: () => void;
  onOpenItem: (id: string, materialType: "note" | "list" | "table") => void;
  // Мини-чат "спроси ассистента в заметке" (NoteAssistantModal.tsx) — та же
  // отрисовка сообщений/карточек/suggest_replies, что и у обычного
  // диалога, плюс одна дополнительная кнопка на ответах ассистента. Не
  // делаем отдельный узкий компонент под мини-чат — дублировало бы всю эту
  // разметку карточек ради одной кнопки.
  onApplyToNote?: (text: string) => void;
  // Реальная жалоба: плашка "что выделено" отдельным баннером НАД чатом
  // выглядела инородно ("супер невчеидно"). Рендерится теперь прямо в
  // ленте сообщений, первым элементом — визуально часть разговора, не
  // посторонний UI поверх него.
  contextNote?: string;
  // Обычный (полноэкранный) ассистент прячет "назад" на десктопе (см.
  // lg:hidden ниже — тот же брейкпоинт, что переключает раскладку в
  // AppShell.tsx, а не md, которым был раньше: между 768 и 1024px экран
  // уже одна панель на весь экран, но кнопки назад не было — реальный
  // найденный баг, тот же класс, что и у NoteEditor/ListEditor/TrashView/
  // ActivityView, везде поправлено разом) — там всегда виден сайдбар,
  // альтернативный способ вернуться. В NoteAssistantModal.tsx сайдбара нет
  // и бэкдроп для клика
  // на десктопе намеренно убран (чтобы не перекрывать заметку) — без этой
  // кнопки панель нечем закрыть вообще (реальный найденный баг).
  alwaysShowBack?: boolean;
}) {
  const { data: dialog } = useDialog(dialogId);
  const sendMessage = useSendDialogMessage(dialogId);
  const deleteMessage = useDeleteDialogMessage(dialogId);
  const compactDialog = useCompactDialog(dialogId);
  const revertCompaction = useRevertCompaction(dialogId);
  const updateItem = useUpdateItem();
  const uploadFile = useUploadFile(dialog?.space_id);
  const describeUploadNow = useDescribeUploadNow();
  const qc = useQueryClient();
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  // Реальная жалоба: разросшийся диалог (140+ сообщений) шлёт в LLM ВСЮ
  // историю на каждый ход — ходы становятся минутными. Сжатие — ручное
  // действие (ТЗ §10a, не фоновое), поэтому подтверждение через тот же
  // ConfirmDialog, что и у удаления сообщения, но без danger-стиля — это
  // обратимо (см. SummaryMessageCard/useRevertCompaction).
  const [confirmingCompact, setConfirmingCompact] = useState(false);
  // Сессионный dismiss — намеренно без сохранения между визитами (сбрасывается
  // при смене диалога/перезаходе), решение согласовано с пользователем.
  const [compactBannerDismissed, setCompactBannerDismissed] = useState(false);
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [autoSpeak, setAutoSpeakState] = useState(() => uiStorage.getAutoSpeak());
  const [showToolDebug, setShowToolDebugState] = useState(() => uiStorage.getShowToolDebug());
  const speakMutation = useSpeak();
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  const speechRequestIdRef = useRef(0);
  const [activeSpeechId, setActiveSpeechId] = useState<string | null>(null);
  const autoSpeakBaselineRef = useRef<{ dialogId: string; lastId: string | null } | null>(null);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  // Реальная жалоба: пока ассистент "думает" (агентный цикл с несколькими
  // вызовами инструментов иногда занимает десятки секунд), поле ввода
  // блокировалось целиком — терялся фокус, нельзя было ни допечатать
  // мысль, ни отправить следующий вопрос. Теперь новые сообщения, пока
  // текущий ход не завершился, не блокируются, а копятся здесь — как
  // только ход диалога закончится, вся очередь уходит ОДНИМ следующим
  // сообщением (продолжение той же темы), а не поштучно (иначе они
  // соревновались бы за один и тот же agentic-цикл на бэкенде). Ref —
  // потому что flush в конце sendOneMessage должен видеть самую свежую
  // очередь, а не ту, что была на момент запуска текущего хода.
  const [queuedMessages, setQueuedMessages] = useState<string[]>([]);
  const queuedMessagesRef = useRef<string[]>([]);
  useEffect(() => {
    queuedMessagesRef.current = queuedMessages;
  }, [queuedMessages]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const [input, setInputState] = useState("");
  const [isRecording, setIsRecording] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [silenceProgress, setSilenceProgress] = useState(0);
  const [chatWidth, setChatWidth] = useState<ContentWidth>(() => uiStorage.getChatContentWidth());
  const [lightbox, setLightbox] = useState<{ images: { src: string; alt: string }[]; startIndex: number } | null>(
    null,
  );
  // Реальный запрос: "хочу скинуть ассистенту картинку/файл из телефона,
  // чтобы он распознал содержимое и учёл его в ответе" — раньше такой
  // возможности не было вовсе. Распознаём СРАЗУ при прикреплении, а не
  // после отправки: "он всё равно то же самое будет делать" — незачем
  // заставлять модель отдельным тулом лезть за содержимым файла, которое
  // и так можно отдать текстом в этом же сообщении.
  const [pendingAttachment, setPendingAttachment] = useState<{
    filename: string;
    url: string;
    contentType: string;
    status: "processing" | "ready" | "error";
    text: string;
  } | null>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const markdownComponents = useMemo(
    () => buildMarkdownComponents((src, alt) => setLightbox({ images: [{ src, alt }], startIndex: 0 })),
    [],
  );
  const bottomRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const micPulseRef = useRef<HTMLSpanElement>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const silenceStartRef = useRef<number | null>(null);
  // База (что было в поле до записи) + закоммиченные сегменты + текущий
  // partial — refs, а не state: их читает rAF-цикл и WebSocket-колбэки вне
  // React-рендера, там state был бы протухшим замыканием.
  const baseTextRef = useRef("");
  const committedRef = useRef("");
  const partialRef = useRef("");
  const inputRef = useRef("");

  function setInput(value: string) {
    inputRef.current = value;
    setInputState(value);
  }

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [dialog?.messages.length, sendMessage.isPending, pendingUserText, queuedMessages.length]);

  useEffect(() => stopStreaming, []);

  // Автоувеличение поля ввода — надиктованный длинный текст должен быть
  // виден целиком, а не скроллиться внутри однострочной полоски.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  function changeChatWidth(width: ContentWidth) {
    setChatWidth(width);
    uiStorage.setChatContentWidth(width);
  }

  function toggleAutoSpeak() {
    setAutoSpeakState((v) => {
      const next = !v;
      uiStorage.setAutoSpeak(next);
      return next;
    });
  }

  function toggleShowToolDebug() {
    setShowToolDebugState((v) => {
      const next = !v;
      uiStorage.setShowToolDebug(next);
      return next;
    });
  }

  // Единая точка воспроизведения: обрывает текущее аудио перед стартом
  // нового — раньше второй клик (или клик поверх автоозвучивания) запускал
  // второе аудио поверх первого без остановки исходного ("какофония" из
  // отзыва).
  function stopSpeaking() {
    // Инвалидирует и любой ещё летящий запрос озвучивания (см. playMessage) —
    // без этого остановка во время загрузки аудио (запрос к Palabra занимает
    // секунду-другую) ничего не отменяла: запрос долетал и всё равно
    // запускал проигрывание, выглядело как "перезапуск" вместо остановки.
    speechRequestIdRef.current += 1;
    currentAudioRef.current?.pause();
    currentAudioRef.current = null;
    setActiveSpeechId(null);
  }

  async function playMessage(id: string, text: string) {
    stopSpeaking();
    const requestId = speechRequestIdRef.current;
    setActiveSpeechId(id);
    try {
      const blob = await speakMutation.mutateAsync(text);
      if (speechRequestIdRef.current !== requestId) return; // отменили, пока грузили
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => {
        URL.revokeObjectURL(url);
        setActiveSpeechId((cur) => (cur === id ? null : cur));
      };
      currentAudioRef.current = audio;
      await audio.play();
    } catch {
      if (speechRequestIdRef.current === requestId) {
        setActiveSpeechId((cur) => (cur === id ? null : cur));
      }
    }
  }

  function toggleSpeak(id: string, text: string) {
    if (activeSpeechId === id) {
      stopSpeaking();
    } else {
      playMessage(id, text);
    }
  }

  useEffect(() => stopSpeaking, [dialogId]);

  // Автоозвучивание: при переключении диалога сначала просто запоминаем,
  // какое сообщение последнее (уже прочитанная история не озвучивается),
  // и только следующие за этим новые ответы ассистента проигрываются сами.
  useEffect(() => {
    if (!dialog) return;
    const lastMsg = dialog.messages[dialog.messages.length - 1];
    const currentLastId = lastMsg?.id ?? null;

    if (!autoSpeakBaselineRef.current || autoSpeakBaselineRef.current.dialogId !== dialogId) {
      autoSpeakBaselineRef.current = { dialogId, lastId: currentLastId };
      return;
    }
    if (autoSpeakBaselineRef.current.lastId === currentLastId) return;
    autoSpeakBaselineRef.current.lastId = currentLastId;

    if (autoSpeak && lastMsg && lastMsg.role === "assistant" && lastMsg.content) {
      playMessage(lastMsg.id, lastMsg.content);
    }
  }, [dialog, dialogId, autoSpeak]);

  async function handleAttachFile(file: File) {
    setPendingAttachment({ filename: file.name, url: "", contentType: file.type, status: "processing", text: "" });
    try {
      const uploaded = await uploadFile.mutateAsync({ file });
      let text = uploaded.pdf_text ?? uploaded.preview_text ?? "";
      if (uploaded.content_type.startsWith("image/")) {
        try {
          const result = await describeUploadNow.mutateAsync(uploaded.id);
          text = result.description;
        } catch {
          text = "";
        }
      }
      setPendingAttachment({
        filename: uploaded.filename,
        url: uploaded.url,
        contentType: uploaded.content_type,
        status: text ? "ready" : "error",
        text,
      });
    } catch {
      setPendingAttachment({ filename: file.name, url: "", contentType: file.type, status: "error", text: "" });
    }
  }

  // Прикреплённый файл сворачиваем в текст самого сообщения — тот же
  // текст, что модель и так получила бы, если бы сама распознавала
  // содержимое инструментом; ей не нужен отдельный тул, всё уже здесь.
  function buildContentWithAttachment(text: string): string {
    const attachment = pendingAttachment;
    if (!attachment || attachment.status === "processing") return text;
    const parts = [text];
    if (attachment.contentType.startsWith("image/") && attachment.url) {
      parts.push(`![${attachment.filename}](${attachment.url})`);
    }
    if (attachment.status === "ready" && attachment.text) {
      parts.push(`Распознано в приложенном файле «${attachment.filename}»:\n${attachment.text}`);
    } else if (attachment.status === "error") {
      parts.push(`(не получилось распознать содержимое файла «${attachment.filename}»)`);
    }
    return parts.filter(Boolean).join("\n\n");
  }

  async function submitContent(rawContent: string) {
    if (pendingAttachment?.status === "processing") return;
    const content = buildContentWithAttachment(rawContent);
    if (!content.trim()) return;
    setInput("");
    setPendingAttachment(null);

    // Текущий ход ещё не завершился — не блокируем ввод, просто копим
    // сообщение в очередь (см. комментарий у queuedMessages выше).
    if (sendMessage.isPending) {
      setQueuedMessages((q) => [...q, content]);
      return;
    }

    await sendOneMessage(content);
  }

  async function sendOneMessage(content: string) {
    // Оптимистично показываем реплику сразу — агентный цикл на сервере
    // может занять много секунд (несколько вызовов инструментов подряд),
    // и без этого пользователь не видел, что вообще отправил сообщение.
    setPendingUserText(content);
    const controller = new AbortController();
    abortControllerRef.current = controller;
    try {
      await sendMessage.mutateAsync({ content, signal: controller.signal });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        throw err;
      }
    } finally {
      setPendingUserText(null);
      abortControllerRef.current = null;
    }

    // Пока этот ход шёл, могли накопиться ещё сообщения — отправляем их
    // все разом, одним следующим ходом, продолжая ту же тему.
    const queued = queuedMessagesRef.current;
    if (queued.length > 0) {
      setQueuedMessages([]);
      await sendOneMessage(queued.join("\n\n"));
    }
  }

  function cancelSend() {
    abortControllerRef.current?.abort();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (isRecording) stopStreaming();
    await submitContent(input.trim());
  }

  async function sendQuickReply(text: string) {
    if (isRecording) stopStreaming();
    await submitContent(text);
  }

  function updateInputDisplay(partial: string) {
    partialRef.current = partial;
    const parts = [baseTextRef.current, committedRef.current, partial].filter(Boolean);
    setInput(parts.join(" "));
  }

  function drawWaveform(data: Uint8Array) {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.beginPath();
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 1.5;
    const step = canvas.width / data.length;
    for (let i = 0; i < data.length; i++) {
      const x = i * step;
      const y = (data[i] / 255) * canvas.height;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function setMicPulse(volume: number) {
    const el = micPulseRef.current;
    if (!el) return;
    const level = Math.min(volume * 4, 1);
    el.style.transform = `scale(${1 + level * 0.7})`;
    el.style.opacity = String(0.25 + level * 0.75);
  }

  async function autoSend() {
    const content = inputRef.current.trim();
    stopStreaming();
    await submitContent(content);
  }

  function startVisualizerLoop() {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const data = new Uint8Array(analyser.fftSize);
    let lastProgressUpdate = 0;

    const tick = (now: number) => {
      if (!analyserRef.current) return;
      analyser.getByteTimeDomainData(data);

      let sumSquares = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sumSquares += v * v;
      }
      const volume = Math.sqrt(sumSquares / data.length);

      drawWaveform(data);
      setMicPulse(volume);

      const hasContent = committedRef.current.length > 0 || partialRef.current.length > 0;
      if (hasContent) {
        if (volume > SILENCE_VOLUME_THRESHOLD) {
          silenceStartRef.current = null;
          if (now - lastProgressUpdate > 100) {
            setSilenceProgress(0);
            lastProgressUpdate = now;
          }
        } else {
          if (silenceStartRef.current === null) silenceStartRef.current = now;
          const elapsed = now - silenceStartRef.current;
          const progress = Math.min(1, elapsed / SILENCE_AUTO_SEND_MS);
          if (now - lastProgressUpdate > 100) {
            setSilenceProgress(progress);
            lastProgressUpdate = now;
          }
          if (progress >= 1) {
            autoSend();
            return;
          }
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }

  function stopStreaming() {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    analyserRef.current = null;
    silenceStartRef.current = null;
    setSilenceProgress(0);
    wsRef.current?.close();
    wsRef.current = null;
    processorRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current?.disconnect();
    sourceRef.current = null;
    audioContextRef.current?.close();
    audioContextRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setIsRecording(false);
  }

  async function startStreaming() {
    setVoiceError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const audioContext = new AudioContext({ sampleRate: 16000 });

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${protocol}//${window.location.host}/api/voice/asr-stream?language=ru&sample_rate=${audioContext.sampleRate}`,
      );

      baseTextRef.current = input;
      committedRef.current = "";
      partialRef.current = "";

      ws.onopen = () => {
        const source = audioContext.createMediaStreamSource(stream);
        const processor = audioContext.createScriptProcessor(4096, 1, 1);
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048;

        processor.onaudioprocess = (e) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(floatTo16BitPCM(e.inputBuffer.getChannelData(0)));
          }
        };

        // Тишина на выходе: граф должен доходить до destination, чтобы
        // ScriptProcessorNode вообще получал колбэки, но озвучивать
        // собственный микрофон пользователю не нужно.
        const mute = audioContext.createGain();
        mute.gain.value = 0;
        source.connect(processor);
        processor.connect(mute);
        mute.connect(audioContext.destination);
        source.connect(analyser);

        sourceRef.current = source;
        processorRef.current = processor;
        analyserRef.current = analyser;
        startVisualizerLoop();
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.message_type === "transcription") {
            const text = msg.segment?.text ?? "";
            if (msg.is_eos) {
              committedRef.current = [committedRef.current, text].filter(Boolean).join(" ");
              updateInputDisplay("");
            } else {
              updateInputDisplay(text);
            }
          } else if (msg.message_type === "error") {
            setVoiceError(msg.data?.desc || "Голосовой ввод недоступен");
            stopStreaming();
          }
        } catch {
          // нераспознанное сообщение — игнорируем
        }
      };

      ws.onerror = () => setVoiceError("Обрыв голосового стрима");

      wsRef.current = ws;
      audioContextRef.current = audioContext;
      streamRef.current = stream;
      setIsRecording(true);
    } catch {
      setVoiceError("Нет доступа к микрофону");
    }
  }

  function toggleRecording() {
    if (isRecording) {
      stopStreaming();
    } else {
      startStreaming();
    }
  }

  const groups = groupMessages(dialog?.messages ?? []);
  // Тулы-результаты по ВСЕМУ диалогу, не только текущей группе — модель
  // иногда отвечает по памяти о более раннем search_base/get_note вместо
  // повторного вызова в этом ходу (наблюдалось вживую, промпт не
  // гарантия); бэкенд в этом случае донашивает tool_calls С ЭТИМИ ЖЕ id
  // на новое сообщение (run_dialog_turn, routers/dialogs.py), а результат
  // самого вызова остаётся лежать в истории там, где реально произошёл —
  // без общего по всему диалогу поиска карточка не находила бы результат
  // по id и не отрисовалась бы.
  const allToolResults = (dialog?.messages ?? []).filter((m) => m.role === "tool");

  async function handleExport(format: "md" | "html") {
    const title = dialog?.title || "Диалог";
    const filename = sanitizeFilename(title);
    const turns = groups.filter(({ message }) => (message.role === "user" || message.role === "assistant") && message.content);

    if (format === "md") {
      const parts = turns.map(
        ({ message }) => `**${message.role === "user" ? "Пользователь" : "Ассистент"}:**\n\n${message.content}`,
      );
      downloadFile(`${filename}.md`, `# ${title}\n\n${parts.join("\n\n---\n\n")}`, "text/markdown");
    } else {
      const partsHtml = turns.map(({ message }) => {
        const body =
          message.role === "assistant"
            ? ReactDOMServer.renderToStaticMarkup(
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{message.content}</ReactMarkdown>,
              )
            : `<p>${message.content.replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`;
        return `<p><strong>${message.role === "user" ? "Пользователь" : "Ассистент"}:</strong></p>${body}`;
      });
      downloadFile(`${filename}.html`, wrapHtmlDocument(title, partsHtml.join("<hr>")), "text/html");
    }
  }

  const widthClass =
    chatWidth === "narrow" ? "mx-auto max-w-3xl" : chatWidth === "wide" ? "mx-auto max-w-5xl" : "max-w-none";

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b p-3">
        <button
          onClick={onBack}
          title="Закрыть"
          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-surface text-primary shadow-card ${alwaysShowBack ? "" : "lg:hidden"}`}
        >
          <ChevronLeft size={20} strokeWidth={2.4} />
        </button>
        <span className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-brand text-white max-lg:flex" aria-hidden="true">
          <Sparkles size={18} strokeWidth={2.4} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col justify-center lg:flex-row lg:items-center lg:gap-1">
          <span className="flex min-w-0 items-center gap-1">
          <span className="truncate text-[15px] font-extrabold tracking-tight text-primary">{dialog?.title || "Диалог"}</span>
          <button
            onClick={() => setRenamingTitle(true)}
            title="Переименовать диалог"
            className="flex h-6 w-6 shrink-0 items-center justify-center text-subtle hover:text-secondary"
          >
            <Pencil size={12} />
          </button>
          </span>
          <span className="truncate text-xs font-semibold text-subtle lg:hidden">Видит все твои заметки, кроме сейфа</span>
        </div>
        <button
          onClick={toggleAutoSpeak}
          title={autoSpeak ? "Не озвучивать ответы автоматически" : "Озвучивать ответы автоматически"}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded ${
            autoSpeak ? "bg-muted-active text-primary" : "text-subtle hover:bg-muted-hover"
          }`}
        >
          {autoSpeak ? <Volume2 size={14} /> : <VolumeX size={14} />}
        </button>
        <button
          onClick={toggleShowToolDebug}
          title={showToolDebug ? "Скрыть технические детали вызовов инструментов" : "Показать технические детали вызовов инструментов"}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded ${
            showToolDebug ? "bg-muted-active text-primary" : "text-subtle hover:bg-muted-hover"
          }`}
        >
          <Wrench size={14} />
        </button>
        <div className="hidden shrink-0 items-center gap-0.5 md:flex">
          {WIDTH_OPTIONS.map(({ value, title, icon: Icon }) => (
            <button
              key={value}
              title={title}
              onClick={() => changeChatWidth(value)}
              className={`flex h-7 w-7 items-center justify-center rounded ${
                chatWidth === value ? "bg-muted-active text-primary" : "text-subtle hover:bg-muted-hover"
              }`}
            >
              <Icon size={14} />
            </button>
          ))}
        </div>
        <button
          onClick={() => setConfirmingCompact(true)}
          disabled={(dialog?.messages.length ?? 0) < 10}
          title="Сжать историю"
          className="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-subtle hover:bg-muted-hover disabled:opacity-30"
        >
          <Archive size={14} />
        </button>
        <div className="ml-1 shrink-0">
          <ExportMenu onExport={handleExport} />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className={`space-y-3 ${widthClass}`}>
          {contextNote && (
            <div className="mx-auto max-w-[85%] rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
              Обсуждается выделенный фрагмент: «{contextNote.length > 160 ? contextNote.slice(0, 160) + "…" : contextNote}»
            </div>
          )}
          {!compactBannerDismissed && (dialog?.messages.length ?? 0) > 60 && (
            <div className="mx-auto flex max-w-[85%] items-center gap-2 rounded-lg border border-link/30 bg-link/10 px-3 py-2 text-xs text-link">
              <span className="flex-1">
                Диалог уже большой ({dialog?.messages.length} сообщений) — каждый ответ становится медленнее.
                Сжать более раннюю часть в сводку?
              </span>
              <button onClick={() => setConfirmingCompact(true)} className="shrink-0 font-medium underline">
                Сжать
              </button>
              <button
                onClick={() => setCompactBannerDismissed(true)}
                title="Скрыть подсказку"
                className="shrink-0 text-link hover:text-link"
              >
                <X size={12} />
              </button>
            </div>
          )}
          {groups.length === 0 && (
            <div className="flex h-full items-center justify-center text-center text-sm text-subtle">
              Спросите что-нибудь о своих заметках или попросите создать новую
            </div>
          )}
          {groups.map(({ message, toolResults }, index) => {
            if (message.is_summary) {
              return (
                <SummaryMessageCard
                  key={message.id}
                  message={message}
                  onRevert={() => message.snapshot_id && revertCompaction.mutate(message.snapshot_id)}
                  isReverting={revertCompaction.isPending}
                />
              );
            }
            return (
            <div
              key={message.id}
              className={`message-fade-in flex items-start gap-1 ${message.role === "user" ? "justify-end" : "justify-start"}`}
            >
              {message.role === "assistant" && (
                <button
                  onClick={() => setDeletingMessageId(message.id)}
                  title="Удалить"
                  className="mt-2 flex h-6 w-6 shrink-0 items-center justify-center text-subtle hover:text-danger"
                >
                  <Trash2 size={13} />
                </button>
              )}
              <div
                className={`max-w-[85%] px-3.5 py-2.5 text-[15px] leading-relaxed ${
                  message.role === "user"
                    ? "rounded-3xl rounded-br-lg bg-brand text-white"
                    : "rounded-3xl rounded-bl-lg bg-surface text-primary shadow-card"
                }`}
              >
                {message.content &&
                  (message.role === "assistant" ? (
                    <AssistantMessageContent
                      message={message}
                      markdownComponents={markdownComponents}
                      onGalleryOpen={(images, startIndex) => setLightbox({ images, startIndex })}
                    />
                  ) : (
                    <div className="whitespace-pre-wrap">{message.content}</div>
                  ))}
                {showToolDebug && message.tool_calls.length > 0 && (
                  <ToolCallRow message={message} results={toolResults} />
                )}
                {message.tool_calls.length > 0 && (
                  <CreatedItemLinks message={message} results={toolResults} onOpenItem={onOpenItem} />
                )}
                {message.tool_calls.length > 0 && (
                  <ImageSourceLinks message={message} results={toolResults} onOpenItem={onOpenItem} />
                )}
                {message.tool_calls.length > 0 && (
                  <ImageGalleryLinks message={message} results={toolResults} onOpenItem={onOpenItem} />
                )}
                {message.tool_calls.length > 0 && <CalendarEventLinks message={message} results={toolResults} />}
                {message.tool_calls.length > 0 && <MapsLinkButtons message={message} results={toolResults} />}
                {message.cardToolCalls.length > 0 && (
                  <TicketResultCards message={message} results={allToolResults} onOpenItem={onOpenItem} />
                )}
                {message.cardToolCalls.length > 0 && (
                  <NoteResultLinks message={message} results={allToolResults} onOpenItem={onOpenItem} />
                )}
                {message.cardToolCalls.length > 0 && (
                  <LinkPreviewResultCards message={message} results={allToolResults} />
                )}
                {message.cardToolCalls.length > 0 && (
                  <DeliveryResultCards message={message} results={allToolResults} />
                )}
                {message.role === "assistant" && message.content && (
                  <div className="flex items-center gap-0.5">
                    <SpeakButton
                      isActive={activeSpeechId === message.id}
                      isLoading={speakMutation.isPending && activeSpeechId === message.id}
                      onClick={() => toggleSpeak(message.id, message.content)}
                    />
                    <CopyButton text={message.content} />
                    {onApplyToNote && (
                      <button
                        onClick={() => onApplyToNote(message.content)}
                        title="Вставить в заметку"
                        className="flex h-6 w-6 items-center justify-center rounded text-subtle hover:bg-muted-active hover:text-secondary"
                      >
                        <ClipboardPaste size={13} />
                      </button>
                    )}
                  </div>
                )}
                {/* Чипы актуальны только у последней реплики — старые из
                    прошлого хода кликать уже не в контексте. */}
                {message.role === "assistant" &&
                  index === groups.length - 1 &&
                  !sendMessage.isPending &&
                  message.suggested_replies.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {message.suggested_replies.map((option) => (
                        <button
                          key={option}
                          onClick={() => sendQuickReply(option)}
                          className="rounded-full border border-default bg-surface px-3 py-1 text-xs text-secondary hover:border-strong hover:bg-muted-hover"
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  )}
              </div>
              {message.role === "user" && (
                <button
                  onClick={() => setDeletingMessageId(message.id)}
                  title="Удалить"
                  className="mt-2 flex h-6 w-6 shrink-0 items-center justify-center text-subtle hover:text-danger"
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
            );
          })}
          {pendingUserText && (
            <div className="message-fade-in flex justify-end">
              <div className="max-w-[85%] rounded-3xl rounded-br-lg bg-brand px-3.5 py-2.5 text-[15px] text-white opacity-60">
                <div className="whitespace-pre-wrap">{pendingUserText}</div>
              </div>
            </div>
          )}
          {sendMessage.isPending && (
            <div className="flex justify-start">
              <div className="flex items-center gap-2 rounded-lg bg-muted-hover px-3 py-2 text-sm text-subtle">
                <Spinner size={14} /> Ассистент думает…
                <button
                  onClick={cancelSend}
                  className="ml-1 rounded border border-default px-2 py-0.5 text-xs text-secondary hover:bg-muted-active"
                >
                  Отменить
                </button>
              </div>
            </div>
          )}
          {queuedMessages.map((q, i) => (
            <div key={i} className="message-fade-in flex justify-end">
              <div className="max-w-[85%] rounded-lg border border-dashed border-default px-3 py-2 text-sm text-subtle">
                <div className="whitespace-pre-wrap">{q}</div>
                <div className="mt-0.5 text-xs text-subtle">В очереди — уйдёт, когда ассистент ответит</div>
              </div>
            </div>
          ))}
          <div ref={bottomRef} />
        </div>
      </div>

      {isRecording && (
        <div className="border-t bg-muted px-3 py-1.5">
          <canvas ref={canvasRef} width={600} height={28} className="h-7 w-full" />
        </div>
      )}

      {voiceError && <div className="border-t bg-warning/10 px-3 py-1.5 text-xs text-warning">{voiceError}</div>}

      {pendingAttachment && (
        <div className={`border-t bg-muted px-3 pt-2 ${widthClass}`}>
          <div className="flex items-center gap-2 rounded border bg-surface px-2 py-1.5 text-xs text-secondary">
            {pendingAttachment.status === "processing" ? (
              <Spinner size={12} />
            ) : (
              <Paperclip size={12} className={pendingAttachment.status === "error" ? "text-warning" : "text-subtle"} />
            )}
            <span className="flex-1 truncate">
              {pendingAttachment.filename}
              {pendingAttachment.status === "processing" && " — распознаю…"}
              {pendingAttachment.status === "error" && " — не удалось распознать содержимое"}
            </span>
            <button
              type="button"
              onClick={() => setPendingAttachment(null)}
              title="Убрать вложение"
              className="shrink-0 text-subtle hover:text-danger"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <div className="p-3">
        <form onSubmit={handleSubmit} className={`flex items-end gap-2 ${widthClass}`}>
          <input
            ref={attachInputRef}
            type="file"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) handleAttachFile(file);
            }}
          />
          <button
            type="button"
            onClick={() => attachInputRef.current?.click()}
            title="Прикрепить файл"
            disabled={sendMessage.isPending}
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-surface text-primary shadow-card hover:bg-muted disabled:opacity-50"
          >
            <Paperclip size={18} />
          </button>
          <button
            type="button"
            onClick={toggleRecording}
            title={isRecording ? "Остановить запись" : "Голосовой ввод"}
            className={`relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-2xl ${
              isRecording ? "bg-danger-soft text-danger" : "bg-lime text-on-lime hover:bg-lime/80"
            }`}
          >
            {isRecording && (
              <span
                ref={micPulseRef}
                className="pointer-events-none absolute inset-0 rounded-2xl bg-danger/40"
                style={{ opacity: 0.25 }}
              />
            )}
            <span className="relative">{isRecording ? <Square size={18} /> : <Mic size={18} />}</span>
          </button>
          <div className="relative flex-1">
            {isRecording && silenceProgress > 0 && (
              <div
                className="pointer-events-none absolute inset-y-0 left-0 rounded bg-success/15 transition-[width]"
                style={{ width: `${silenceProgress * 100}%` }}
              />
            )}
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (isRecording) stopStreaming();
                  submitContent(input.trim());
                }
              }}
              placeholder={sendMessage.isPending ? "Уйдёт следующим сообщением…" : "Написать ассистенту…"}
              rows={1}
              className="relative block min-h-12 w-full resize-none overflow-y-auto rounded-2xl bg-surface px-4 py-3 text-[15px] shadow-float outline-none focus:ring-2 focus:ring-brand/40"
            />
          </div>
          <button
            type="submit"
            disabled={pendingAttachment?.status === "processing" || (!input.trim() && !pendingAttachment)}
            title={sendMessage.isPending ? "Ассистент ещё отвечает — сообщение уйдёт следующим ходом" : undefined}
            aria-label={sendMessage.isPending ? "В очередь" : "Отправить"}
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-accent px-0 text-sm font-extrabold text-on-accent disabled:opacity-50 sm:w-auto sm:px-4"
          >
            {/* На телефоне — иконка: текстовая кнопка съедала ширину поля ввода. */}
            <Send size={18} className="sm:hidden" />
            <span className="hidden sm:inline">{sendMessage.isPending ? "В очередь" : "Отправить"}</span>
          </button>
        </form>
      </div>

      {deletingMessageId && (
        <ConfirmDialog
          title="Удалить это сообщение? Действие необратимо."
          danger
          onConfirm={() => {
            deleteMessage.mutate(deletingMessageId);
            setDeletingMessageId(null);
          }}
          onCancel={() => setDeletingMessageId(null)}
        />
      )}

      {confirmingCompact && (
        <ConfirmDialog
          title="Сжать более раннюю часть истории в одну сводку? Последние ~20 сообщений останутся как есть, старые можно будет восстановить."
          confirmLabel="Сжать"
          onConfirm={() => {
            compactDialog.mutate(undefined);
            setConfirmingCompact(false);
          }}
          onCancel={() => setConfirmingCompact(false)}
        />
      )}

      {renamingTitle && dialog && (
        <PromptDialog
          title="Название диалога"
          initialValue={dialog.title}
          onConfirm={async (value) => {
            const trimmed = value.trim();
            if (trimmed && trimmed !== dialog.title) {
              await updateItem.mutateAsync({ id: dialog.id, title: trimmed });
              qc.setQueryData(["dialog", dialogId], { ...dialog, title: trimmed });
              qc.invalidateQueries({ queryKey: ["dialogs", dialog.space_id] });
            }
            setRenamingTitle(false);
          }}
          onCancel={() => setRenamingTitle(false)}
        />
      )}

      {lightbox && (
        <ImageLightbox images={lightbox.images} startIndex={lightbox.startIndex} onClose={() => setLightbox(null)} />
      )}
    </div>
  );
}
