import { useCallback, useEffect, useReducer, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { GripVertical, Maximize, Minimize, Pause, Play, SkipBack, SlidersHorizontal } from "lucide-react";
import { t } from "../i18n";
import { uiStorage, type FloatPos } from "../lib/storage";
import {
  BEAT_DOT_PX,
  BEAT_LOOKS,
  BEAT_SCALES,
  MAX_BEAT_CORNER,
  MAX_BPM,
  MIN_BPM,
  TOUCH_BEAT_CORNER,
  pushTap,
  stepBeatCorner,
  stepBeatScale,
  stepBpm,
  tapTempo,
  withBpm,
  type BeatLook,
} from "../lib/metronome";
import { floatStyle, useFloatDrag } from "../lib/useFloatDrag";
import { useHoldRepeat } from "../lib/useHoldRepeat";
import { useWakeLock } from "../lib/useWakeLock";
import {
  formatClock,
  formatCountdown,
  normalizePlayer,
  progressDelta,
  retime,
  samePlayer,
  scrollSeconds,
  stepDuration,
  stepIntro,
  timeAt,
  withByTempo,
  withIntro,
  type PlayerSettings,
} from "../lib/player";
import BeatPulse from "./BeatPulse";
import ContentScaleButton from "./ContentScaleControl";

// Полный экран и плеер (просьба 29.11: «на репетиции — чтобы видеть текст»).
// На экране остаётся только заметка; тап показывает кнопки, через три секунды
// они прячутся сами. Плеер прокручивает текст так, чтобы он доехал до конца
// к концу песни (арифметика — lib/player.ts). Метроном (просьба 30.11:
// «гитарист вступает без барабанщика») мигает в темпе песни, пока плеер идёт:
// рамкой по краям экрана или точкой — lib/metronome.ts, BeatPulse. Экран при
// этом не гаснет всё время, пока режим открыт (lib/useWakeLock.ts).
//
// Компонент ничего не знает про редактор: ему дают прокручиваемый контейнер,
// и он двигает его scrollTop. Поэтому один и тот же режим работает и в
// заметке (NoteEditor), и на публичной странице (PublicNotePage).

const HIDE_MS = 3000;
const NOTE_MS = 2600;
const SAVE_DEBOUNCE_MS = 800;
// Сколько висит показ после шага размера точки или скругления рамки.
const DEMO_MS = 1500;
// Рамка «Края экрана». На телефоне свечение уже: текст начинается в 14 px от
// края, и широкая вспышка ложилась бы на первые буквы каждой строки.
const EDGE_GLOW =
  "pointer-events-none fixed inset-0 shadow-[inset_0_0_0_5px_rgb(var(--color-brand)),inset_0_0_18px_5px_rgb(var(--color-brand)/0.55)] sm:shadow-[inset_0_0_0_6px_rgb(var(--color-brand)),inset_0_0_44px_14px_rgb(var(--color-brand)/0.6)]";
// Отсчёт, пока его не двигали: внизу по центру.
const COUNTDOWN_HOME: FloatPos = { x: 0.5, y: 1 };
// Точка метронома — в правом верхнем углу: текст песни прижат к левому краю.
const BEAT_HOME: FloatPos = { x: 1, y: 0 };
// Тап по этим элементам — действие с ними, а не «показать/спрятать кнопки».
const INTERACTIVE = "a,button,input,textarea,select,summary,label,video,audio,[role=button]";

type Phase = "idle" | "intro" | "play" | "pause" | "done";

type FullscreenDoc = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};
type FullscreenEl = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };

const nativeFullscreenElement = (): Element | null => {
  const doc = document as FullscreenDoc;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
};

/**
 * Настоящий полный экран браузера — там, где он есть (на iPhone его нет:
 * режим всё равно работает, просто с адресной строкой). Звать из самого
 * обработчика клика: браузер разрешает это только по жесту человека.
 */
export function requestNativeFullscreen(): void {
  try {
    const el = document.documentElement as FullscreenEl;
    const result = el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen?.();
    // Отказ (встроенный браузер мессенджера, политика страницы) — не ошибка.
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // нет так нет
  }
}

export function exitNativeFullscreen(): void {
  try {
    if (!nativeFullscreenElement()) return;
    const doc = document as FullscreenDoc;
    const result = doc.exitFullscreen ? doc.exitFullscreen() : doc.webkitExitFullscreen?.();
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // уже вышли
  }
}

/** Кнопка входа в полный экран — для шапки заметки и публичной страницы. */
export function ReaderEnterButton({ variant = "header", onClick }: { variant?: "header" | "pill"; onClick: () => void }) {
  const pill = variant === "pill";
  return (
    <button
      type="button"
      title={t("reader.enter")}
      aria-label={t("reader.enter")}
      onClick={onClick}
      className={
        pill
          ? "flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-secondary hover:bg-muted"
          : "flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-surface text-primary shadow-card"
      }
    >
      <Maximize size={pill ? 16 : 20} strokeWidth={pill ? 2 : 2.4} />
    </button>
  );
}

// Скругление рамки, пока человек его не выбирал: угадываем по устройству.
const defaultBeatCorner = (): number => {
  try {
    return window.matchMedia("(pointer: coarse)").matches ? TOUCH_BEAT_CORNER : 0;
  } catch {
    return 0;
  }
};

export default function ReaderMode({
  scrollRef,
  title,
  settings,
  onSave,
  shared,
  onExit,
}: {
  scrollRef: RefObject<HTMLElement>;
  title: string;
  /** Настройка плеера, сохранённая у заметки; пусто — умолчания. */
  settings: PlayerSettings | null | undefined;
  onSave: (next: PlayerSettings) => void;
  /** true — onSave сохраняет для всех, кто открывает заметку; false — гость. */
  shared: boolean;
  onExit: () => void;
}) {
  const [cfg, setCfg] = useState<PlayerSettings>(() => normalizePlayer(settings));
  const [phase, setPhaseState] = useState<Phase>("idle");
  const [shown, setShownState] = useState(true);
  const [sheet, setSheetState] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [hint, setHint] = useState(false);
  const [look, setLook] = useState<BeatLook>(() => uiStorage.getReaderBeatLook());
  const [beatScale, setBeatScale] = useState(() => uiStorage.getReaderBeatScale());
  const [beatCorner, setBeatCorner] = useState(() => uiStorage.getReaderBeatCorner() ?? defaultBeatCorner());
  // Шаг размера или скругления на секунду показывает результат поверх шторки.
  const [demo, setDemo] = useState<"edge" | "dot" | null>(null);
  // Часы тикают в ref'ах, а не в state: иначе кадр прокрутки перерисовывал
  // бы панель 60 раз в секунду. repaint — раз в 200 мс.
  const [, repaint] = useReducer((n: number) => n + 1, 0);

  const cfgRef = useRef(cfg);
  const phaseRef = useRef<Phase>("idle");
  const shownRef = useRef(true);
  const sheetRef = useRef(false);
  const progress = useRef(0); // доля прокрутки, 0…1
  const introElapsed = useRef(0); // сколько вступления уже отыграно, с
  const touching = useRef(false);
  const holdUntil = useRef(0);
  const lastPointer = useRef("mouse");
  const hideTimer = useRef<ReturnType<typeof setTimeout>>();
  const noteTimer = useRef<ReturnType<typeof setTimeout>>();
  const hintTimer = useRef<ReturnType<typeof setTimeout>>();
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const demoTimer = useRef<ReturnType<typeof setTimeout>>();
  const saved = useRef(cfg);
  const topRef = useRef<HTMLDivElement>(null);
  const floatArea = useRef<HTMLDivElement>(null);
  const swallowClickUntil = useRef(0);
  const taps = useRef<number[]>([]);
  // «Скорость по темпу»: настройка, с которой начали крутить темп (retime).
  const tempoAnchor = useRef<PlayerSettings | null>(null);
  const onSaveRef = useRef(onSave);
  const onExitRef = useRef(onExit);
  onSaveRef.current = onSave;
  onExitRef.current = onExit;

  useWakeLock();

  const setPhase = (next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  };
  const setShown = (next: boolean) => {
    shownRef.current = next;
    setShownState(next);
  };
  const setSheet = (next: boolean) => {
    sheetRef.current = next;
    setSheetState(next);
  };

  // Кнопки прячутся сами, только пока идёт текст или ещё ничего не начато:
  // на паузе и в конце человеку нужна кнопка, а не чистый экран.
  const arm = useCallback(() => {
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (sheetRef.current || phaseRef.current === "pause" || phaseRef.current === "done") return;
      setShown(false);
      if (!uiStorage.getReaderHintSeen()) {
        setHint(true);
        clearTimeout(hintTimer.current);
        hintTimer.current = setTimeout(() => setHint(false), NOTE_MS);
      }
    }, HIDE_MS);
  }, []);

  const reveal = useCallback(() => {
    setShown(true);
    setHint(false);
    arm();
  }, [arm]);

  const say = (text: string) => {
    setNote(text);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), NOTE_MS);
  };

  const flushSave = useCallback(() => {
    clearTimeout(saveTimer.current);
    const next = cfgRef.current;
    if (samePlayer(next, saved.current)) return;
    saved.current = next;
    onSaveRef.current(next);
  }, []);

  // «Быстрее» жмут несколько раз подряд — сохраняем итог, а не каждый шаг.
  // Любая правка, кроме самого темпа (setTempo), — новая точка отсчёта для
  // «скорости по темпу».
  const apply = (next: PlayerSettings, now = false) => {
    tempoAnchor.current = null;
    cfgRef.current = next;
    setCfg(next);
    clearTimeout(saveTimer.current);
    if (now) flushSave();
    else saveTimer.current = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  };

  // Настройку поменял кто-то другой (или пришёл ответ сервера) — берём её.
  const incomingIntro = settings?.intro;
  const incomingDuration = settings?.duration;
  const incomingBpm = settings?.bpm;
  const incomingByTempo = settings?.by_tempo;
  useEffect(() => {
    if (incomingIntro === undefined || incomingDuration === undefined) return;
    const next = normalizePlayer({ intro: incomingIntro, duration: incomingDuration, bpm: incomingBpm, by_tempo: incomingByTempo });
    if (samePlayer(next, saved.current)) return;
    saved.current = next;
    tempoAnchor.current = null;
    cfgRef.current = next;
    setCfg(next);
  }, [incomingIntro, incomingDuration, incomingBpm, incomingByTempo]);

  useEffect(() => {
    arm();
    return () => {
      clearTimeout(hideTimer.current);
      clearTimeout(noteTimer.current);
      clearTimeout(hintTimer.current);
      clearTimeout(demoTimer.current);
      flushSave();
      // Режим закрыли не кнопкой (ушли со страницы заметки) — настоящий
      // полный экран без него не нужен.
      exitNativeFullscreen();
    };
  }, [arm, flushSave]);

  // Тап по тексту, мышь, палец на экране.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const fraction = () => {
      const max = el.scrollHeight - el.clientHeight;
      return max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 0;
    };
    const onPointerDown = (e: PointerEvent) => {
      lastPointer.current = e.pointerType || "mouse";
    };
    // Где мышь была в последний раз — следим по всему окну, а не только по
    // тексту. Курсор стоит на кнопке «пуск», панель прячется, под курсором
    // оказывается текст — и WebKit шлёт тексту «движение», хотя мышь никто
    // не трогал; так же он делает, когда текст едет под неподвижным курсором.
    // Настоящее движение отличается одним: у него другие координаты.
    let lastX = -1;
    let lastY = -1;
    let mouseMoved = false;
    const trackMouse = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      mouseMoved = e.clientX !== lastX || e.clientY !== lastY;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onClick = (e: MouseEvent) => {
      if (performance.now() < swallowClickUntil.current) return;
      const target = e.target as Element | null;
      if (target?.closest?.(INTERACTIVE)) return;
      // Выделяли текст мышью — это не просьба показать кнопки. К пальцу не
      // относится: там тап и есть единственный способ их вызвать.
      if (lastPointer.current === "mouse" && window.getSelection()?.toString()) return;
      // Мышью кнопки вызывает само движение (ниже) — щелчок их не прячет,
      // иначе они мигали бы: спрятались от щелчка, появились от движения.
      if (shownRef.current && lastPointer.current !== "mouse") {
        clearTimeout(hideTimer.current);
        setShown(false);
        return;
      }
      if (!shownRef.current) uiStorage.setReaderHintSeen(true);
      reveal();
    };
    let lastMove = 0;
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !mouseMoved) return;
      const now = performance.now();
      if (shownRef.current && now - lastMove < 400) return;
      lastMove = now;
      reveal();
    };
    const onTouchStart = () => {
      touching.current = true;
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length > 0) return;
      touching.current = false;
      holdUntil.current = performance.now() + 150;
    };
    const onWheel = () => {
      holdUntil.current = performance.now() + 200;
    };
    // Пока плеер стоит, часы всё равно показывают место в тексте: человек
    // пролистал до второго куплета — видит, с какой минуты песни поедет.
    let scheduled = 0;
    const onScroll = () => {
      if (phaseRef.current === "intro" || phaseRef.current === "play" || scheduled) return;
      scheduled = requestAnimationFrame(() => {
        scheduled = 0;
        progress.current = fraction();
        if (phaseRef.current === "done" && progress.current < 0.999) setPhase("pause");
        repaint();
      });
    };
    // capture: успеть раньше обработчика на самом тексте.
    window.addEventListener("pointermove", trackMouse, { capture: true, passive: true });
    window.addEventListener("pointerdown", trackMouse, { capture: true, passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("click", onClick);
    el.addEventListener("pointermove", onPointerMove, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (scheduled) cancelAnimationFrame(scheduled);
      window.removeEventListener("pointermove", trackMouse, { capture: true });
      window.removeEventListener("pointerdown", trackMouse, { capture: true });
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("click", onClick);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", onScroll);
    };
  }, [scrollRef, reveal]);

  // Сама прокрутка. Один цикл на вступление и на текст: переход между ними
  // не должен пересоздавать кадр и терять долю секунды.
  const running = phase === "intro" || phase === "play";
  useEffect(() => {
    const el = scrollRef.current;
    if (!running || !el) return;
    const maxScroll = () => el.scrollHeight - el.clientHeight;
    const fraction = () => {
      const max = maxScroll();
      return max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 1;
    };
    let raf = 0;
    let last = performance.now();
    let lastPaint = 0;
    let lastTop = el.scrollTop;
    if (phaseRef.current === "play") progress.current = fraction();

    const frame = (now: number) => {
      const dt = Math.max(0, (now - last) / 1000);
      last = now;
      const settingsNow = cfgRef.current;
      if (phaseRef.current === "intro") {
        introElapsed.current += dt;
        if (introElapsed.current >= settingsNow.intro) {
          introElapsed.current = settingsNow.intro;
          progress.current = fraction();
          lastTop = el.scrollTop;
          setPhase("play");
        }
      } else {
        const top = el.scrollTop;
        const max = maxScroll();
        // Человек тянет текст сам (палец, колесо, инерция после броска) —
        // не спорим с ним за scrollTop, а запоминаем, куда он приехал:
        // дальше поедем оттуда.
        const moved = Math.abs(top - lastTop) > 1.5;
        if (moved) holdUntil.current = Math.max(holdUntil.current, now + 120);
        if (touching.current || now < holdUntil.current || moved) {
          progress.current = fraction();
          lastTop = top;
        } else {
          progress.current = Math.min(1, progress.current + progressDelta(dt, settingsNow));
          el.scrollTop = progress.current * max;
          // Браузер округляет scrollTop — сравнивать на следующем кадре
          // надо с тем, что он реально поставил, а не с тем, что просили.
          lastTop = el.scrollTop;
          if (progress.current >= 1 || max <= 0) {
            progress.current = 1;
            clearTimeout(hideTimer.current);
            setPhase("done");
            setShown(true);
            return;
          }
        }
      }
      if (now - lastPaint > 200) {
        lastPaint = now;
        repaint();
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [running, scrollRef]);

  const toTop = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
    progress.current = 0;
    introElapsed.current = 0;
  };

  // С самого верха — через вступление; с середины текста — едем сразу:
  // вступление имеет смысл только в начале песни.
  const start = () => {
    const el = scrollRef.current;
    const atTop = !el || el.scrollTop <= 2;
    setPhase(atTop && introElapsed.current < cfgRef.current.intro ? "intro" : "play");
    arm();
  };

  const toggle = () => {
    if (phaseRef.current === "intro" || phaseRef.current === "play") {
      clearTimeout(hideTimer.current);
      setPhase("pause");
      setShown(true);
      return;
    }
    if (phaseRef.current === "done") toTop();
    start();
  };

  const restart = () => {
    const wasRunning = phaseRef.current === "intro" || phaseRef.current === "play";
    toTop();
    if (wasRunning) start();
    else {
      setPhase("idle");
      arm();
    }
    repaint();
  };

  const changeSpeed = (direction: 1 | -1) => {
    apply(stepDuration(cfgRef.current, direction));
    arm();
  };

  const skipIntro = () => {
    if (phaseRef.current !== "intro") return;
    const next = withIntro(cfgRef.current, introElapsed.current);
    introElapsed.current = next.intro;
    apply(next, true);
    const el = scrollRef.current;
    const max = el ? el.scrollHeight - el.clientHeight : 0;
    progress.current = el && max > 0 ? el.scrollTop / max : 0;
    setPhase("play");
    say(t(shared ? "reader.introSaved" : "reader.introSet", { time: formatClock(next.intro) }));
    arm();
  };

  const openSheet = () => {
    clearTimeout(hideTimer.current);
    if (phaseRef.current === "intro" || phaseRef.current === "play") setPhase("pause");
    setSheet(true);
    setShown(true);
  };

  const closeSheet = () => {
    clearTimeout(demoTimer.current);
    setDemo(null);
    setSheet(false);
    flushSave();
    arm();
  };

  const exit = () => {
    flushSave();
    onExitRef.current();
  };

  // Клавиатура (компьютер, планшет с клавиатурой, педаль-перелистывалка,
  // которая шлёт пробел): пробел — пуск/пауза, Esc — выход.
  const toggleRef = useRef(toggle);
  const closeSheetRef = useRef(closeSheet);
  const exitRef = useRef(exit);
  toggleRef.current = toggle;
  closeSheetRef.current = closeSheet;
  exitRef.current = exit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Открыта плашка «A− % A+» — Esc закрывает её (она слушает сама).
        if (topRef.current?.querySelector('[aria-expanded="true"]')) return;
        e.preventDefault();
        if (sheetRef.current) closeSheetRef.current();
        else exitRef.current();
        return;
      }
      if (e.key !== " " || sheetRef.current) return;
      if ((e.target as Element | null)?.closest?.("input,textarea,select,button,[contenteditable=true]")) return;
      e.preventDefault();
      toggleRef.current();
    };
    // Из настоящего полного экрана человек вышел сам (Esc, жест «назад») —
    // закрываем и режим: иначе он остался бы в приложении без шапки.
    const onFullscreenChange = () => {
      if (!nativeFullscreenElement()) exitRef.current();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
    };
  }, []);

  // Отсчёт вступления можно утащить туда, где он не закрывает текст
  // (lib/useFloatDrag.ts). Короткое касание — «слова пошли».
  const countdownDrag = useFloatDrag<HTMLButtonElement>({
    area: floatArea,
    load: uiStorage.getReaderCountdownPos,
    save: uiStorage.setReaderCountdownPos,
    onTap: () => {
      // Плашка исчезает раньше, чем браузер досылает click, и тот достаётся
      // тексту под ней — а там он показал бы или спрятал кнопки.
      swallowClickUntil.current = performance.now() + 500;
      skipIntro();
    },
  });
  // Щелчок без указателя — это Enter или пробел с клавиатуры.
  const onCountdownClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (e.detail === 0) skipIntro();
  };
  // Точка метронома ездит по тому же полю; тап по ней ничего не делает.
  const beatDrag = useFloatDrag<HTMLDivElement>({
    area: floatArea,
    load: uiStorage.getReaderBeatPos,
    save: uiStorage.setReaderBeatPos,
  });

  const chooseLook = (next: BeatLook) => {
    setLook(next);
    uiStorage.setReaderBeatLook(next);
  };
  const show = (what: "edge" | "dot") => {
    setDemo(what);
    clearTimeout(demoTimer.current);
    demoTimer.current = setTimeout(() => setDemo(null), DEMO_MS);
  };
  const resizeDot = (direction: 1 | -1) => {
    const next = stepBeatScale(beatScale, direction);
    setBeatScale(next);
    uiStorage.setReaderBeatScale(next);
    show("dot");
  };
  const cornerRef = useRef(beatCorner);
  cornerRef.current = beatCorner;
  const roundCorner = (direction: 1 | -1) => {
    const next = stepBeatCorner(cornerRef.current, direction);
    cornerRef.current = next;
    setBeatCorner(next);
    uiStorage.setReaderBeatCorner(next);
    show("edge");
  };
  const sharperCorner = useHoldRepeat(() => roundCorner(-1));
  const rounderCorner = useHoldRepeat(() => roundCorner(1));

  // Темп песни. При «скорости по темпу» вместе с ним меняются и времена —
  // от настройки, с которой начали его крутить, а не от предыдущего шага.
  const setTempo = (bpm: number | null) => {
    const cur = cfgRef.current;
    if (bpm === null || !cur.by_tempo || !cur.bpm) {
      apply(withBpm(cur, bpm));
      return;
    }
    const anchor = tempoAnchor.current ?? cur;
    apply(retime(anchor, bpm));
    tempoAnchor.current = anchor;
  };
  const stepTempo = (direction: 1 | -1) => setTempo(stepBpm(cfgRef.current, direction).bpm ?? null);
  const slowerTempo = useHoldRepeat(() => stepTempo(-1));
  const fasterTempo = useHoldRepeat(() => stepTempo(1));
  // Темп тапами: со второго тапа он уже есть, дальше уточняется. Момент
  // тапа — время самого события, а не его обработки: занятая страница
  // обрабатывает касание с опозданием, и темп выходил бы неровным.
  const tapBeat = (at: number) => {
    taps.current = pushTap(taps.current, at > 0 ? at : performance.now());
    const bpm = tapTempo(taps.current);
    if (bpm !== null) setTempo(bpm);
  };
  // Метроном идёт, пока идёт плеер, — и во вступлении тоже: ради него всё и
  // затевалось. Каждый пуск начинает с удара.
  const beatOn = look !== "off" && !!cfg.bpm;
  const dotPx = Math.round(BEAT_DOT_PX * beatScale);
  // Точка без темпа не мигает, но пока подбирают её размер — показывается.
  const dotOn = look === "dot" && (!!cfg.bpm || demo === "dot");
  const byTempo = !!cfg.by_tempo;

  const el = scrollRef.current;
  const atTop = !el || el.scrollTop <= 2;
  const time =
    phase === "done"
      ? cfg.duration
      : phase === "intro" || (atTop && phase !== "play")
        ? Math.min(introElapsed.current, cfg.intro)
        : timeAt(progress.current, cfg);
  const timePct = Math.min(100, (100 * time) / cfg.duration);
  const introPct = Math.min(100, (100 * cfg.intro) / cfg.duration);

  // visibility вместе с прозрачностью: спрятанные кнопки не должны ловить
  // ни тап, ни Tab.
  const chrome = `transition-[opacity,visibility] duration-200 ${shown ? "visible opacity-100" : "invisible opacity-0"}`;
  const panelButton = "flex h-12 items-center justify-center rounded-[14px] bg-white/10 text-nav-text active:bg-white/20";
  const stepButton =
    "flex h-11 w-11 shrink-0 items-center justify-center rounded-[14px] bg-muted text-xl font-extrabold text-primary hover:bg-muted-hover disabled:opacity-30";

  return (
    <>
      {phase !== "idle" && (
        <div
          aria-hidden
          data-testid="reader-progress"
          className="pointer-events-none fixed bottom-0 left-0 z-[70] h-1 rounded-r bg-brand"
          style={{ width: `${timePct}%` }}
        />
      )}

      {hint && (
        <div className="pointer-events-none fixed inset-x-0 bottom-[34px] z-[70] flex justify-center px-4" data-testid="reader-hint">
          <div className="rounded-full bg-nav/90 px-[18px] py-[11px] text-sm font-bold text-nav-text shadow-nav">{t("reader.hint")}</div>
        </div>
      )}

      {note && (
        <div className="pointer-events-none fixed inset-x-0 top-[calc(84px+var(--safe-top))] z-[72] flex justify-center px-4" role="status">
          <div className="rounded-full bg-lime px-[18px] py-[11px] text-sm font-extrabold text-on-lime shadow-card">{note}</div>
        </div>
      )}

      {beatOn && look === "edge" && (
        <BeatPulse
          bpm={cfg.bpm}
          active={running}
          testId="reader-beat-edge"
          className={`${EDGE_GLOW} z-[69]`}
          style={{ borderRadius: beatCorner }}
        />
      )}
      {/* Пока подбирают скругление, рамка горит ровно и поверх шторки: видно,
          как она ложится в углы экрана. */}
      {sheet && look === "edge" && (
        <span
          aria-hidden
          data-testid="reader-beat-edge-demo"
          className={`${EDGE_GLOW} z-[76] transition-opacity duration-200 ${demo === "edge" ? "opacity-100" : "opacity-0"}`}
          style={{ borderRadius: beatCorner }}
        />
      )}

      {(phase === "intro" || dotOn) && (
        // Поле, по которому ездят плавающие плашки — отсчёт вступления и
        // точка метронома: весь экран, а пока видны кнопки или подсказка —
        // без них, чтобы плашки их не закрывали. Место плашки — доля
        // свободного места поля, поэтому за край она не уходит.
        <div
          ref={floatArea}
          className={`pointer-events-none fixed inset-x-3 transition-[top,bottom] duration-200 ${demo === "dot" ? "z-[76]" : "z-[70]"} ${
            shown
              ? "bottom-[calc(206px+var(--safe-bottom))] top-[calc(84px+var(--safe-top))]"
              : `top-[calc(12px+var(--safe-top))] ${hint ? "bottom-[calc(92px+var(--safe-bottom))]" : "bottom-[calc(20px+var(--safe-bottom))]"}`
          }`}
        >
          {dotOn && (
            <div
              {...beatDrag.handlers}
              title={t("reader.beatDrag")}
              data-testid="reader-beat-dot"
              style={{ ...floatStyle(beatDrag.pos ?? BEAT_HOME), width: dotPx, height: dotPx }}
              className="pointer-events-auto absolute flex cursor-grab touch-none select-none items-center justify-center rounded-full bg-nav shadow-nav active:cursor-grabbing"
            >
              {/* Потухшая точка видна и между ударами, и пока плеер стоит: её можно найти и переставить. */}
              <span aria-hidden className="absolute h-[58%] w-[58%] rounded-full bg-white/15" />
              {/* Пока подбирают размер, точка мигает и на паузе — видно, какой она будет. */}
              <BeatPulse
                bpm={cfg.bpm}
                active={running || demo === "dot"}
                testId="reader-beat-light"
                className="relative h-[58%] w-[58%] rounded-full bg-lime"
                style={{ boxShadow: `0 0 ${(dotPx * 0.29).toFixed(1)}px ${(dotPx * 0.1).toFixed(1)}px rgb(var(--color-lime) / 0.65)` }}
              />
            </div>
          )}
          {phase === "intro" && (
            <button
              type="button"
              onClick={onCountdownClick}
              {...countdownDrag.handlers}
              aria-label={t("reader.countdownAria")}
              title={t("reader.countdownDrag")}
              data-testid="reader-countdown"
              style={floatStyle(countdownDrag.pos ?? COUNTDOWN_HOME)}
              className="pointer-events-auto absolute flex max-w-full cursor-grab touch-none select-none items-center gap-3 rounded-full bg-nav py-2.5 pl-3 pr-2.5 text-left text-nav-text shadow-nav active:cursor-grabbing"
            >
              <span className="flex h-11 min-w-[62px] items-center justify-center rounded-full bg-lime px-2.5 text-xl font-extrabold tabular-nums text-on-lime">
                {formatCountdown(cfg.intro - introElapsed.current)}
              </span>
              <span className="flex min-w-0 flex-col gap-px">
                <span className="truncate text-sm font-extrabold">{t("reader.countdownTitle")}</span>
                <span className="truncate text-xs font-semibold text-nav-muted">{t("reader.countdownSkip")}</span>
              </span>
              <GripVertical size={18} strokeWidth={2.2} aria-hidden className="shrink-0 text-nav-muted" />
            </button>
          )}
        </div>
      )}

      <div
        ref={topRef}
        data-testid="reader-top"
        onPointerDown={arm}
        className={`fixed inset-x-0 top-0 z-[71] flex items-center gap-1.5 border-b bg-app/95 px-3 pb-3 pt-[calc(14px+var(--safe-top))] ${chrome}`}
      >
        <button
          type="button"
          onClick={exit}
          title={t("reader.exit")}
          aria-label={t("reader.exit")}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-surface text-primary shadow-card"
        >
          <Minimize size={20} strokeWidth={2.4} />
        </button>
        <div className="min-w-0 flex-1 truncate text-center text-[15px] font-extrabold text-primary">{title}</div>
        <ContentScaleButton />
      </div>

      <div
        data-testid="reader-panel"
        onPointerDown={arm}
        className={`fixed inset-x-3 bottom-[calc(18px+var(--safe-bottom))] z-[70] mx-auto max-w-[420px] rounded-[26px] bg-nav px-2.5 pb-2.5 pt-3.5 text-nav-text shadow-nav ${chrome}`}
      >
        <div className="flex items-center gap-2.5 px-1.5">
          <span className="min-w-[34px] text-[13px] font-extrabold tabular-nums" data-testid="reader-clock">
            {formatClock(time)}
          </span>
          <div className="relative h-2 flex-1 overflow-hidden rounded bg-white/15">
            <div className="absolute inset-y-0 left-0 bg-white/35" style={{ width: `${introPct}%` }} />
            <div className="absolute inset-y-0 left-0 bg-lime" style={{ width: `${timePct}%` }} />
          </div>
          <span className="min-w-[34px] text-right text-[13px] font-extrabold tabular-nums" data-testid="reader-total">
            {formatClock(cfg.duration)}
          </span>
        </div>
        <div className="flex gap-2 pl-[50px] pr-1.5 pt-1 text-[11px] font-bold text-nav-muted">
          <span className="min-w-0 flex-1 truncate">
            {cfg.intro > 0 ? t("reader.introCaption", { time: formatClock(cfg.intro) }) : t("reader.noIntro")}
          </span>
          {!!cfg.bpm && (look !== "off" || byTempo) && (
            <span className="shrink-0 tabular-nums" data-testid="reader-tempo">
              {t("reader.tempoCaption", { bpm: cfg.bpm ?? 0 })}
            </span>
          )}
        </div>
        <div className="mt-2.5 flex items-center gap-1.5">
          <button type="button" onClick={restart} title={t("reader.restart")} aria-label={t("reader.restart")} className={`${panelButton} w-11 shrink-0`}>
            <SkipBack size={18} strokeWidth={2.4} />
          </button>
          <button type="button" onClick={() => changeSpeed(1)} className={`${panelButton} min-w-0 flex-1 text-[13px] font-extrabold`}>
            {t("reader.slower")}
          </button>
          <button
            type="button"
            onClick={toggle}
            aria-label={running ? t("reader.pause") : t("reader.play")}
            data-testid="reader-toggle"
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-lime text-on-lime active:opacity-80"
          >
            {running ? <Pause size={22} fill="currentColor" strokeWidth={0} /> : <Play size={22} fill="currentColor" strokeWidth={0} className="ml-0.5" />}
          </button>
          <button type="button" onClick={() => changeSpeed(-1)} className={`${panelButton} min-w-0 flex-1 text-[13px] font-extrabold`}>
            {t("reader.faster")}
          </button>
          <button type="button" onClick={openSheet} title={t("reader.setup")} aria-label={t("reader.setup")} className={`${panelButton} w-11 shrink-0`}>
            <SlidersHorizontal size={19} strokeWidth={2.2} />
          </button>
        </div>
      </div>

      {sheet && (
        <div
          className="modal-in fixed inset-0 z-[75] flex items-end justify-center bg-black/40 sm:items-center sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeSheet();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("reader.sheet.title")}
            className="sheet-in max-h-[calc(100dvh-16px-var(--safe-top))] w-full max-w-[520px] overflow-y-auto overscroll-contain rounded-t-[28px] bg-surface px-5 pt-2.5 shadow-xl sm:rounded-[28px] sm:pt-5"
          >
            <div className="mx-auto mb-4 h-[5px] w-11 rounded-full bg-muted-active sm:hidden" aria-hidden />
            <div className="text-[22px] font-extrabold tracking-tight text-primary">{t("reader.sheet.title")}</div>
            <div className="mt-1 text-[13px] font-semibold text-subtle">{t(shared ? "reader.sheet.shared" : "reader.sheet.local")}</div>

            <div className="mt-5 flex items-center gap-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-base font-extrabold text-primary">{t("reader.sheet.intro")}</div>
                <div className="mt-0.5 text-[13px] font-semibold text-subtle">{t("reader.sheet.introHint")}</div>
              </div>
              <button
                type="button"
                onClick={() => apply(stepIntro(cfg, -1))}
                disabled={samePlayer(stepIntro(cfg, -1), cfg)}
                aria-label={t("reader.sheet.introLess")}
                className={stepButton}
              >
                −
              </button>
              <div className="min-w-[54px] text-center text-xl font-extrabold tabular-nums text-primary" data-testid="reader-intro-value">
                {formatClock(cfg.intro)}
              </div>
              <button
                type="button"
                onClick={() => apply(stepIntro(cfg, 1))}
                disabled={samePlayer(stepIntro(cfg, 1), cfg)}
                aria-label={t("reader.sheet.introMore")}
                className={stepButton}
              >
                +
              </button>
            </div>

            <div className="mt-[18px] flex items-center gap-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-base font-extrabold text-primary">{t("reader.sheet.total")}</div>
                <div className="mt-0.5 text-[13px] font-semibold text-subtle">{t("reader.sheet.totalHint")}</div>
              </div>
              <button
                type="button"
                onClick={() => apply(stepDuration(cfg, -1))}
                disabled={samePlayer(stepDuration(cfg, -1), cfg)}
                aria-label={t("reader.sheet.totalLess")}
                className={stepButton}
              >
                −
              </button>
              <div className="min-w-[54px] text-center text-xl font-extrabold tabular-nums text-primary" data-testid="reader-total-value">
                {formatClock(cfg.duration)}
              </div>
              <button
                type="button"
                onClick={() => apply(stepDuration(cfg, 1))}
                disabled={samePlayer(stepDuration(cfg, 1), cfg)}
                aria-label={t("reader.sheet.totalMore")}
                className={stepButton}
              >
                +
              </button>
            </div>

            <div className="mt-5 rounded-[18px] bg-brand-soft px-4 py-3.5 text-sm font-bold leading-snug text-brand-text">
              {t(shared ? "reader.sheet.summaryShared" : "reader.sheet.summaryLocal", { time: formatClock(scrollSeconds(cfg)) })}
            </div>

            {/* Темп — свойство песни, как и два времени выше: он общий, а
                нужен и метроному, и «скорости по темпу». */}
            <div className="mt-6 border-t pt-5">
              <div className="flex items-center gap-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-base font-extrabold text-primary">
                    {t("reader.sheet.tempo")}
                    {/* Пока шторка открыта, темп видно сразу: точка мигает так же, как будет на экране. */}
                    <span className="relative flex h-3 w-3" aria-hidden>
                      <span className="absolute inset-0 rounded-full bg-muted-active" />
                      <BeatPulse bpm={cfg.bpm} active testId="reader-beat-preview" className="relative h-3 w-3 rounded-full bg-brand" />
                    </span>
                  </div>
                  <div className="mt-0.5 text-[13px] font-semibold text-subtle">
                    {t(cfg.bpm ? "reader.sheet.tempoHint" : "reader.sheet.tempoUnset")}
                  </div>
                </div>
                <button
                  type="button"
                  {...slowerTempo}
                  disabled={cfg.bpm === MIN_BPM}
                  aria-label={t("reader.sheet.tempoLess")}
                  className={`${stepButton} touch-manipulation select-none`}
                >
                  −
                </button>
                <div className="min-w-[54px] text-center text-xl font-extrabold tabular-nums text-primary" data-testid="reader-tempo-value">
                  {cfg.bpm ?? "—"}
                </div>
                <button
                  type="button"
                  {...fasterTempo}
                  disabled={cfg.bpm === MAX_BPM}
                  aria-label={t("reader.sheet.tempoMore")}
                  className={`${stepButton} touch-manipulation select-none`}
                >
                  +
                </button>
              </div>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onPointerDown={(e) => {
                    if (e.pointerType !== "mouse" || e.button === 0) tapBeat(e.timeStamp);
                  }}
                  onClick={(e) => {
                    if (e.detail === 0) tapBeat(e.timeStamp);
                  }}
                  className="h-12 min-w-0 flex-1 touch-manipulation select-none rounded-2xl bg-muted text-sm font-extrabold text-primary hover:bg-muted-hover active:bg-muted-active"
                >
                  {t("reader.sheet.tap")}
                </button>
                {cfg.bpm != null && (
                  <button
                    type="button"
                    onClick={() => setTempo(null)}
                    className="h-12 shrink-0 rounded-2xl px-4 text-sm font-extrabold text-subtle hover:bg-muted"
                  >
                    {t("reader.sheet.tempoClear")}
                  </button>
                )}
              </div>

              <div className="mt-[18px] text-base font-extrabold text-primary">{t("reader.sheet.speed")}</div>
              <div role="group" aria-label={t("reader.sheet.speed")} className="mt-2.5 grid grid-cols-2 gap-1 rounded-2xl bg-muted p-1">
                {[false, true].map((option) => (
                  <button
                    key={String(option)}
                    type="button"
                    aria-pressed={byTempo === option}
                    onClick={() => apply(withByTempo(cfg, option))}
                    className={`h-10 rounded-xl text-sm font-extrabold ${byTempo === option ? "bg-surface text-primary shadow-card" : "text-subtle"}`}
                  >
                    {t(option ? "reader.sheet.speed.tempo" : "reader.sheet.speed.time")}
                  </button>
                ))}
              </div>
              <div className="mt-2 text-[13px] font-semibold leading-snug text-subtle" data-testid="reader-speed-hint">
                {t(!byTempo ? "reader.sheet.speedTimeHint" : cfg.bpm ? "reader.sheet.speedTempoHint" : "reader.sheet.speedTempoUnset")}
              </div>
            </div>

            <div className="mt-6 border-t pt-5">
              <div className="text-base font-extrabold text-primary">{t("reader.sheet.beat")}</div>
              <div className="mt-0.5 text-[13px] font-semibold text-subtle">{t("reader.sheet.beatHint")}</div>
              <div role="group" aria-label={t("reader.sheet.beat")} className="mt-3 grid grid-cols-3 gap-1 rounded-2xl bg-muted p-1">
                {BEAT_LOOKS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={look === option}
                    onClick={() => chooseLook(option)}
                    className={`h-10 rounded-xl text-sm font-extrabold ${look === option ? "bg-surface text-primary shadow-card" : "text-subtle"}`}
                  >
                    {t(`reader.sheet.beat.${option}`)}
                  </button>
                ))}
              </div>

              {look === "edge" && (
                <div className="mt-[18px] flex items-center gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-base font-extrabold text-primary">{t("reader.sheet.corner")}</div>
                    <div className="mt-0.5 text-[13px] font-semibold text-subtle">{t("reader.sheet.cornerHint")}</div>
                  </div>
                  <button
                    type="button"
                    {...sharperCorner}
                    disabled={beatCorner <= 0}
                    aria-label={t("reader.sheet.cornerLess")}
                    className={`${stepButton} touch-manipulation select-none`}
                  >
                    −
                  </button>
                  <div className="min-w-[54px] text-center text-xl font-extrabold tabular-nums text-primary" data-testid="reader-corner-value">
                    {beatCorner}
                  </div>
                  <button
                    type="button"
                    {...rounderCorner}
                    disabled={beatCorner >= MAX_BEAT_CORNER}
                    aria-label={t("reader.sheet.cornerMore")}
                    className={`${stepButton} touch-manipulation select-none`}
                  >
                    +
                  </button>
                </div>
              )}

              {look === "dot" && (
                <div className="mt-[18px] flex items-center gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-base font-extrabold text-primary">{t("reader.sheet.dotSize")}</div>
                    <div className="mt-0.5 text-[13px] font-semibold text-subtle">{t("reader.sheet.dotSizeHint")}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => resizeDot(-1)}
                    disabled={beatScale <= BEAT_SCALES[0]}
                    aria-label={t("reader.sheet.dotSmaller")}
                    className={stepButton}
                  >
                    −
                  </button>
                  <div className="min-w-[54px] text-center text-xl font-extrabold tabular-nums text-primary" data-testid="reader-dot-size-value">
                    {Math.round(beatScale * 100)}%
                  </div>
                  <button
                    type="button"
                    onClick={() => resizeDot(1)}
                    disabled={beatScale >= BEAT_SCALES[BEAT_SCALES.length - 1]}
                    aria-label={t("reader.sheet.dotLarger")}
                    className={stepButton}
                  >
                    +
                  </button>
                </div>
              )}
            </div>

            {/* С темпом и метрономом шторка выше телефона и прокручивается —
                «Готово» держится у нижнего края, за ним не надо листать.
                Подложка — во всю ширину шторки: с краем посреди неё Chrome на
                экранах с дробной плотностью рисовал по краю волосяную линию. */}
            <div className="sticky bottom-0 -mx-5 bg-surface px-5 pb-[max(24px,var(--safe-bottom))] pt-4 sm:pb-6">
              <button
                type="button"
                onClick={closeSheet}
                className="h-[52px] w-full rounded-full bg-accent text-[15px] font-extrabold text-on-accent"
              >
                {t("reader.sheet.done")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
