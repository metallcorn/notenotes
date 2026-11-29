import { FormEvent, useEffect, useRef, useState, type CSSProperties } from "react";
import { useParams } from "react-router-dom";
import { Lock, FileText } from "lucide-react";
import { ApiError, api } from "../api/client";
import ContentScaleButton, { ContentScaleBadge } from "../components/ContentScaleControl";
import PublicNoteView from "../components/PublicNoteView";
import ReaderMode, { ReaderEnterButton, exitNativeFullscreen, requestNativeFullscreen } from "../components/ReaderMode";
import Spinner from "../components/Spinner";
import { t } from "../i18n";
import { useContentScale, useScaleScrollAnchor, useZoomGestures } from "../lib/contentScale";
import type { PlayerSettings } from "../lib/player";

interface PublicNote {
  title: string;
  content: string;
  updated_at: string;
  // Настройка плеера, сделанная автором (lib/player.ts): гость включает
  // прокрутку с теми же вступлением и длиной песни.
  player?: PlayerSettings | null;
}

// Ссылки на вложения в content — "/api/uploads/{id}", как у обычных
// заметок (см. app/frontend/src/api/hooks.ts, UPLOAD_URL_RE и
// decryptUploadUrlsInContent — тот же приём для сейфа: подмена ссылок
// прямо в тексте content ДО того, как он попадёт в редактор). Анониму
// обычный /api/uploads/{id} отдаст 401 — переписываем на анонимный путь,
// который проверяет валидность самого токена шаринга, не сессию.
function rewriteUploadUrls(content: string, token: string): string {
  return content.replace(/\/api\/uploads\/([0-9a-f-]{36})/gi, (_match, id) => `/api/public/${token}/uploads/${id}`);
}

type ViewState =
  | { kind: "loading" }
  | { kind: "password" }
  | { kind: "ready"; note: PublicNote }
  | { kind: "error"; message: string };

export default function PublicNotePage() {
  const { token } = useParams<{ token: string }>();
  const [state, setState] = useState<ViewState>({ kind: "loading" });
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  // Размер содержимого и полный экран с плеером — те же, что в приложении
  // (просьба 29.11: «я настроил и пошарил, а он может включить»). Размер —
  // настройка устройства гостя. Плеер стартует с настройки автора; что
  // гость подкрутит у себя, живёт до закрытия страницы и автору не уходит:
  // у анонима нет права менять заметку.
  const scale = useContentScale();
  const [reader, setReader] = useState(false);
  const [ownPlayer, setOwnPlayer] = useState<PlayerSettings | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const ready = state.kind === "ready";
  const zoomGestureActive = useZoomGestures(cardRef, ready);
  useScaleScrollAnchor(cardRef, scale);

  useEffect(() => {
    if (!token) return;
    api
      .get<PublicNote | { requires_password: true }>(`/public/${token}`)
      .then((data) => {
        if ("requires_password" in data) {
          setState({ kind: "password" });
        } else {
          setState({ kind: "ready", note: data });
        }
      })
      .catch((err) => {
        setState({ kind: "error", message: err instanceof ApiError ? err.message : t("public.notFound") });
      });
  }, [token]);

  async function onSubmitPassword(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setPasswordError(null);
    setUnlocking(true);
    try {
      const note = await api.post<PublicNote>(`/public/${token}/unlock`, { password });
      setState({ kind: "ready", note });
    } catch (err) {
      setPasswordError(err instanceof ApiError ? err.message : t("public.unlockFailed"));
    } finally {
      setUnlocking(false);
    }
  }

  return (
    <div className="min-h-dvh bg-muted">
      <div className="mx-auto max-w-3xl px-4 py-10">
        {state.kind === "loading" && (
          <div className="flex items-center justify-center gap-2 py-20 text-subtle">
            <Spinner size={16} /> {t("public.loading")}
          </div>
        )}

        {state.kind === "error" && (
          <div className="rounded-lg border bg-surface p-8 text-center text-sm text-subtle">{state.message}</div>
        )}

        {state.kind === "password" && (
          <form
            onSubmit={onSubmitPassword}
            className="mx-auto mt-16 w-full max-w-sm rounded-lg border bg-surface p-5 shadow-sm"
          >
            <div className="mb-3 flex items-center gap-1.5 text-sm font-medium text-primary">
              <Lock size={14} /> {t("public.passwordTitle")}
            </div>
            <input
              autoFocus
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("public.password")}
              disabled={unlocking}
              className="mb-2 w-full rounded border px-3 py-2 text-sm disabled:opacity-50"
            />
            {passwordError && <div className="mb-2 text-xs text-danger">{passwordError}</div>}
            <button
              type="submit"
              disabled={unlocking || !password}
              className="flex w-full items-center justify-center gap-1.5 rounded bg-accent px-3 py-2 text-sm text-on-accent disabled:opacity-50"
            >
              {unlocking && <Spinner size={12} />}
              {t("public.open")}
            </button>
          </form>
        )}

        {state.kind === "ready" && token && (
          // В полном экране та же карточка ложится на весь экран и сама
          // становится прокручиваемой — плеер двигает её scrollTop.
          // --content-scale читают карточки внутри заметки (index.css);
          // touch-pan-*: щипок меняет размер содержимого, а не страницы.
          <div
            ref={cardRef}
            style={{ "--content-scale": scale } as CSSProperties}
            className={`touch-pan-x touch-pan-y bg-surface ${
              reader
                ? "fixed inset-0 z-[60] overflow-y-auto overscroll-contain px-5 pb-[50vh] pt-[calc(84px+var(--safe-top))] [@media(pointer:coarse)]:select-none"
                : "rounded-lg border p-6 shadow-sm"
            }`}
          >
            <div className={reader ? "mx-auto max-w-3xl" : ""}>
              {reader ? (
                <div style={{ fontSize: `${scale}em` }}>
                  <h1 data-testid="reader-title" className="pb-[0.5em] text-[1.9em] font-extrabold leading-[1.1] tracking-tight text-primary">
                    {state.note.title || t("public.untitled")}
                  </h1>
                </div>
              ) : (
                <div className="mb-4 flex items-center gap-2 border-b pb-4">
                  <FileText size={16} className="shrink-0 text-subtle" />
                  <h1 className="min-w-0 flex-1 truncate text-lg font-semibold text-primary">
                    {state.note.title || t("public.untitled")}
                  </h1>
                  <ContentScaleButton variant="pill" />
                  <ReaderEnterButton
                    variant="pill"
                    onClick={() => {
                      setReader(true);
                      requestNativeFullscreen();
                    }}
                  />
                </div>
              )}
              <PublicNoteView content={rewriteUploadUrls(state.note.content, token)} token={token!} scale={scale} />
            </div>
            {reader && (
              <ReaderMode
                scrollRef={cardRef}
                title={state.note.title || t("public.untitled")}
                settings={ownPlayer ?? state.note.player}
                shared={false}
                onSave={setOwnPlayer}
                onExit={() => {
                  setReader(false);
                  exitNativeFullscreen();
                }}
              />
            )}
          </div>
        )}
      </div>
      {/* Плашка с процентом при щипке — по центру экрана, а не карточки. */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-[80]">
        <ContentScaleBadge visible={zoomGestureActive} />
      </div>
    </div>
  );
}
