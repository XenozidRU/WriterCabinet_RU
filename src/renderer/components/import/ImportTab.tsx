import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../../api';
import type {
  BookView,
  ImportChapterPreview,
  ImportChapterProposal,
  ImportDraft,
  ImportEstimate,
  ImportState
} from '../../api';
import Dialog from '../Dialog';
import { ConfirmDialog, dialogError } from '../structure/StructureDialogs';
import DraftPreviewDialog from './DraftPreviewDialog';
import ChapterPreviewDialog from './ChapterPreviewDialog';
import ScenePreviewDialog from './ScenePreviewDialog';

// Вкладка «Импорт» (WP11, ТЗ 5.2/7.3): мастер импорта книги из четырёх
// последовательных шагов — текст → ИИ-анализ → главы → сцены. Каждый шаг
// имеет статус и может быть повторён; запись в базу знаний книги происходит
// только после подтверждения автора (черновики, предпросмотр, чекбоксы).

interface ImportTabProps {
  book: BookView;
}

type StepId = 1 | 2 | 3 | 4;

interface ProgressInfo {
  step: number;
  phase: 'chunk' | 'reduce' | 'check' | 'chapter';
  current: number;
  total: number;
  /** WP-B: заголовок единицы анализа (глава) — для человекочитаемого прогресса. */
  unit?: string;
}

const STEP_LABELS: Record<StepId, string> = {
  1: 'Импорт текста',
  2: 'Анализ книги',
  3: 'Разбиение на главы',
  4: 'Разбивка на сцены'
};

function formatNum(n: number): string {
  return n.toLocaleString('ru-RU');
}

// WP-A: подписи провайдеров для строки «Провайдер задачи».
const PROVIDER_LABELS: Record<string, string> = {
  openrouter: 'OpenRouter (облако)',
  ollama: 'Ollama (локально)',
  openai: 'Локальный сервер (OpenAI-совместимый)'
};

export default function ImportTab({ book }: ImportTabProps) {
  const [state, setState] = useState<ImportState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Шаг 2: оценка, анализ, черновик.
  const [estimateOpen, setEstimateOpen] = useState(false);
  const [estimate, setEstimate] = useState<ImportEstimate | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<ProgressInfo | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const [draft, setDraft] = useState<ImportDraft | null>(null);
  // '[v10] Решение №30': сопоставление позиций черновика с книгой/циклом.
  const [draftMatches, setDraftMatches] = useState<api.ImportDraftMatches | null>(null);
  const [applyingDraft, setApplyingDraft] = useState(false);
  // WP-A: провайдер, который будет выполнять задачи анализа (показываем до запуска).
  const [taskProvider, setTaskProvider] = useState<api.ImportTaskProviderInfo | null>(null);
  // WP-D: контроль полноты. null — значение по умолчанию (включён для книг > 150 КЗ);
  // булево — явное решение автора (чекбокс в диалоге оценки).
  const [completenessOverride, setCompletenessOverride] = useState<boolean | null>(null);
  const [completenessReport, setCompletenessReport] = useState<api.ImportCompletenessReport | null>(null);

  // Шаг 3: предпросмотр глав и подтверждение замены.
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [chapters, setChapters] = useState<ImportChapterPreview[] | null>(null);
  const [replaceAsk, setReplaceAsk] = useState(false);

  // Шаг 4: мультивыбор глав и предложения сцен.
  const [tree, setTree] = useState<api.StructureTree | null>(null);
  const [selectedChapters, setSelectedChapters] = useState<number[]>([]);
  const [sceneBusy, setSceneBusy] = useState(false);
  const [sceneOpen, setSceneOpen] = useState(false);
  const [sceneProposals, setSceneProposals] = useState<ImportChapterProposal[] | null>(null);
  const [sceneWarnings, setSceneWarnings] = useState<string[]>([]);
  const [applyingScenes, setApplyingScenes] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const st = await api.getImportState(book.id);
      if (mounted.current) setState(st);
      return st;
    } catch (e) {
      if (mounted.current) setError(dialogError(e));
      return null;
    }
  }, [book.id]);

  const reloadTree = useCallback(async () => {
    try {
      const t = await api.getTree(book.id);
      if (mounted.current) setTree(t);
    } catch {
      /* структура может быть пуста */
    }
  }, [book.id]);

  useEffect(() => {
    void reload();
    void reloadTree();
  }, [reload, reloadTree]);

  // WP-A: Какой провайдер выполнит задачи анализа (видно до запуска).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const tp = await api.getImportTaskProvider();
        if (!cancelled && mounted.current) setTaskProvider(tp);
      } catch {
        /* не критично — строка просто не покажется */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [book.id]);

  // События импорта (шаг 2 шлёт прогресс и завершение; шаг 4 — только прогресс).
  useEffect(() => {
    const offProgress = api.onImportProgress((p) => {
      if (p.bookId !== book.id || !mounted.current) return;
      setProgress({ step: p.step, phase: p.phase, current: p.current, total: p.total, unit: p.unit });
      if (p.step === 4) setSceneBusy(true);
    });
    const offDone = api.onImportDone((p) => {
      if (p.bookId !== book.id || !mounted.current) return;
      if (p.step === 2) {
        setAnalyzing(false);
        setProgress(null);
        setCompletenessReport(p.completeness ?? null);
        setNotice('Анализ книги завершён — черновик готов к предпросмотру.');
        void reload();
      }
    });
    const offError = api.onImportError((p) => {
      if (p.bookId !== book.id || !mounted.current) return;
      if (p.step === 2) {
        setAnalyzing(false);
        setProgress(null);
        if (p.stopped) setNotice('Анализ остановлен.');
        else setError(p.error);
        void reload();
      }
    });
    return () => {
      offProgress?.();
      offDone?.();
      offError?.();
    };
  }, [book.id, reload]);

  // --- Шаг 1: импорт текста ---------------------------------------------------------------

  const doPickFile = async () => {
    setError(null);
    setNotice(null);
    try {
      const pick = await api.pickImportFile();
      if (!pick.path) return; // автор отменил диалог
      setBusy(true);
      const res = await api.importBookText(book.id, pick.path);
      // Отладка №5: пустая книга заполняется сразу — главы создаются по разметке
      // текста файла («Глава 1», «Глава 01», «Пролог/Эпилог» и т.д.).
      let msg = `Текст импортирован: ${formatNum(res.chars)} знаков (${res.encoding}).`;
      if (res.chaptersCreated > 0) {
        msg += ` Пустая книга заполнена: создано глав — ${res.chaptersCreated}, сцен — ${res.scenesCreated}.`;
      } else {
        msg += ' Можно запускать анализ.';
      }
      setNotice(msg);
      await reload();
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  // --- Шаг 2: анализ ----------------------------------------------------------------------

  const openEstimate = async () => {
    setError(null);
    try {
      const est = await api.estimateImportAnalysis(book.id);
      setEstimate(est);
      setEstimateOpen(true);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  // WP-D: по умолчанию проверка полноты включена для книг > 150 КЗ
  // (зеркало COMPLETENESS_MIN_CHARS в main/import.js).
  const completenessDefault = (state?.info?.chars ?? 0) > 150000;

  const startAnalysis = async () => {
    setEstimateOpen(false);
    setError(null);
    setNotice(null);
    setAnalyzing(true);
    setProgress(null);
    setCompletenessReport(null);
    try {
      await api.startImportAnalysis(book.id, {
        completeness: completenessOverride ?? completenessDefault
      });
      // Прогресс и завершение придут событиями import:progress / import:done.
    } catch (e) {
      setAnalyzing(false);
      setError(dialogError(e));
    }
  };

  const stopAnalysis = async () => {
    try {
      await api.cancelImportRun(book.id);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const openDraft = async () => {
    setError(null);
    try {
      const d = await api.getImportDraft(book.id);
      if (!d) {
        setError('Черновик не найден — запустите анализ книги.');
        return;
      }
      // '[v10] Решение №30': позаказный выбор доступен с сопоставлением
      // позиций с книгой и циклом; при ошибке — старый групповый режим.
      let matches: api.ImportDraftMatches | null = null;
      try {
        matches = await api.getImportDraftMatches(book.id);
      } catch {
        matches = null;
      }
      setDraft(d);
      setDraftMatches(matches);
      setDraftOpen(true);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const applyDraft = async (selection: api.ImportDraftSelection) => {
    setApplyingDraft(true);
    setError(null);
    try {
      const res = await api.applyImportDraft(book.id, selection);
      const parts: string[] = [];
      if (res.concept) parts.push(`концепция: ${res.concept} полей`);
      if (res.categories || res.elements)
        parts.push(`мир: ${res.categories} категорий / ${res.elements} элементов`);
      if (res.characters) parts.push(`персонажи: ${res.characters}`);
      if (res.plotlines) parts.push(`события: ${res.plotlines}`);
      // Обновление существующих сущностей (замечание заказчика 21.12.2026).
      const upd = res.updated;
      const updParts: string[] = [];
      if (upd?.concept) updParts.push(`концепция: ${upd.concept}`);
      if (upd?.elements) updParts.push(`элементы мира: ${upd.elements}`);
      if (upd?.characters) updParts.push(`персонажи: ${upd.characters}`);
      if (upd?.plotlines) updParts.push(`события: ${upd.plotlines}`);
      // '[v10] Решение №30': сквозные данные цикла.
      const ser = res.series;
      const serParts: string[] = [];
      if (ser) {
        if (ser.elements) serParts.push(`элементы мира: ${ser.elements}`);
        if (ser.characters) serParts.push(`персонажи: ${ser.characters}`);
        if (ser.plotlines) serParts.push(`события: ${ser.plotlines}`);
        const su = ser.updated;
        if (su?.characters) serParts.push(`обновлено персонажей: ${su.characters}`);
        if (su?.elements) serParts.push(`обновлено элементов: ${su.elements}`);
        if (su?.plotlines) serParts.push(`обновлено событий: ${su.plotlines}`);
      }
      setNotice(
        `Черновик записан в книгу${parts.length ? ` (${parts.join('; ')})` : ''}.` +
          (updParts.length ? ` Обновлено существующих: ${updParts.join('; ')}.` : '') +
          (serParts.length ? ` Сквозные данные цикла: ${serParts.join('; ')}.` : '') +
          (res.skipped.length ? ` Пропущено: ${res.skipped.join('; ')}.` : '')
      );
      setDraftOpen(false);
      await reload();
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setApplyingDraft(false);
    }
  };

  // --- Шаг 3: главы ------------------------------------------------------------------------

  const doSplitChapters = async () => {
    setError(null);
    setNotice(null);
    try {
      const list = await api.splitImportChapters(book.id);
      if (!list.length) {
        setError(
          'В тексте не найдено заголовков глав. Можно добавить главы вручную в предпросмотре — откройте его кнопкой «Разбить на главы».'
        );
      }
      setChapters(list);
      setChaptersOpen(true);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  // Фикс п.24: замена касается только структуры глав (акты/главы/сцены);
  // сюжетные линии сохраняются, поэтому сами по себе замены не требуют.
  const hasStructure = !!state && (state.counts.chapters > 0 || state.counts.acts > 0);

  const applyChaptersNow = async (replace: boolean) => {
    if (!chapters) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.applyImportChapters(
        book.id,
        chapters.map((c) => ({ title: c.title, text: c.text })),
        replace
      );
      setNotice(
        `Создано глав: ${res.chapters}, сцен: ${res.scenes}.` +
          (res.replaced ? ' Существующая структура заменена (бэкап сохранён).' : '') +
          (res.plotlines > 0 ? ` События сохранены: ${res.plotlines}.` : '')
      );
      setChaptersOpen(false);
      await reload();
      await reloadTree();
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const onApplyChapters = () => {
    if (hasStructure) setReplaceAsk(true);
    else void applyChaptersNow(false);
  };

  // --- Шаг 4: сцены -------------------------------------------------------------------------

  const chapterOptions = useMemo(() => {
    const out: { id: number; title: string; sceneCount: number }[] = [];
    for (const pl of tree?.plotlines ?? []) {
      for (const act of pl.acts) {
        for (const ch of act.chapters) {
          out.push({ id: ch.id, title: ch.title, sceneCount: ch.scene_count });
        }
      }
    }
    return out;
  }, [tree]);

  const toggleChapter = (id: number) => {
    setSelectedChapters((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const doProposeScenes = async () => {
    if (!selectedChapters.length) {
      setError('Выберите хотя бы одну главу для разбивки на сцены.');
      return;
    }
    setError(null);
    setNotice(null);
    setSceneBusy(true);
    setProgress(null);
    try {
      const res = await api.proposeImportScenes(book.id, selectedChapters);
      setSceneProposals(res.proposals);
      setSceneWarnings(res.warnings);
      setSceneOpen(true);
    } catch (e) {
      const msg = dialogError(e);
      if (/остановлен/i.test(msg)) setNotice('Разбивка на сцены остановлена.');
      else setError(msg);
    } finally {
      setSceneBusy(false);
      setProgress(null);
    }
  };

  const stopScenes = async () => {
    try {
      await api.cancelImportRun(book.id);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const applyScenesNow = async (proposals: ImportChapterProposal[]) => {
    setApplyingScenes(true);
    setError(null);
    try {
      const res = await api.applyImportScenes(book.id, proposals);
      setNotice(`Создано сцен: ${res.scenes} в главах: ${res.chapters}.`);
      setSceneOpen(false);
      await reload();
      await reloadTree();
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setApplyingScenes(false);
    }
  };

  // --- Индикатор готовности шагов ------------------------------------------------------------

  const stepStatus = (step: StepId): 'done' | 'ready' | 'todo' => {
    if (!state) return 'todo';
    switch (step) {
      case 1:
        return state.hasText ? 'done' : 'todo';
      case 2:
        return state.hasDraft ? 'done' : 'todo';
      case 3:
        return state.counts.chapters > 0 ? 'done' : 'todo';
      case 4:
        return state.scenesAppliedAt ? 'done' : 'todo';
      default:
        return 'todo';
    }
  };

  const stepHint = (step: StepId): string => {
    if (!state) return '…';
    switch (step) {
      case 1:
        return state.hasText
          ? `Импортировано: ${formatNum(state.chars)} знаков${state.info ? ` · ${state.info.encoding}` : ''}`
          : 'Текст ещё не импортирован';
      case 2:
        if (!state.hasText) return 'Сначала импортируйте текст';
        if (state.hasDraft)
          return state.draftAppliedAt
            ? `Черновик записан в книгу (${new Date(state.draftAppliedAt).toLocaleDateString('ru-RU')})`
            : 'Черновик готов — можно записать в книгу';
        return 'Анализ ещё не запускался';
      case 3:
        if (!state.hasText) return 'Сначала импортируйте текст';
        return state.counts.chapters > 0
          ? `Глав в книге: ${state.counts.chapters} · сцен: ${state.counts.scenes}`
          : 'Главы ещё не созданы';
      case 4:
        if (state.counts.chapters === 0) return 'Сначала выполните шаг 3';
        return state.scenesAppliedAt
          ? `Сцены созданы (${new Date(state.scenesAppliedAt).toLocaleDateString('ru-RU')})`
          : 'Выберите главы и запустите разбивку';
      default:
        return '';
    }
  };

  const progressText = (p: ProgressInfo): string => {
    if (p.phase === 'chunk') {
      // WP-B: единицы анализа — главы; показываем заголовок главы и счётчик.
      return p.unit ? `${p.unit} (${p.current}/${p.total})` : `Часть ${p.current}/${p.total}`;
    }
    if (p.phase === 'reduce') return 'Сводка результатов анализа…';
    if (p.phase === 'check') return `Проверка полноты (${p.current}/${p.total})…`;
    return `Глава ${p.current}/${p.total}`;
  };

  return (
    <div className="import-tab">
      <p className="panel-hint">
        Мастер импорта готовой книги: текст → анализ базы знаний → главы → сцены. Каждый шаг можно
        повторить; в книгу записывается только то, что вы подтвердите.
      </p>

      {(notice || error) && (
        <div className="row import__alerts">
          {notice && <span className="status-ok">{notice}</span>}
          {error && <span className="status-err">{error}</span>}
        </div>
      )}

      {/* Индикатор готовности шагов */}
      <div className="import__steps" role="list" aria-label="Шаги импорта">
        {([1, 2, 3, 4] as StepId[]).map((s) => {
          const st = stepStatus(s);
          return (
            <div
              key={s}
              role="listitem"
              className={`import__step import__step--${st}${analyzing && s === 2 ? ' import__step--active' : ''}`}
            >
              <span className="import__step-num" aria-hidden="true">
                {st === 'done' ? '✓' : s}
              </span>
              <span className="import__step-body">
                <span className="import__step-title">{STEP_LABELS[s]}</span>
                <span className="import__step-hint">{stepHint(s)}</span>
              </span>
            </div>
          );
        })}
      </div>

      {/* Шаг 1 */}
      <section className="card import__card">
        <h3 className="import__card-title">Шаг 1. Импортируйте текст книги</h3>
        <p className="panel-hint">
          Поддерживаются TXT, MD и DOCX. Кодировка определяется автоматически (UTF-8 или
          Windows-1251). Повторный импорт заменяет ранее импортированный текст. Если книга
          пуста, она заполняется сразу: текст разбивается на главы по разметке файла
          («Глава 1», «Глава 01», «Пролог/Эпилог», заголовки Markdown и т.д.).
        </p>
        <div className="row">
          <button
            type="button"
            className="btn"
            onClick={() => void doPickFile()}
            disabled={busy || analyzing}
          >
            {state?.hasText ? 'Импортировать другой файл…' : 'Выбрать файл…'}
          </button>
          {busy && <span className="gen__status" role="status">Читаю файл…</span>}
        </div>
        {state?.info && (
          <p className="panel-hint">
            Файл: {state.info.sourcePath} · {formatNum(state.info.chars)} знаков ·{' '}
            {state.info.encoding} · импортировано{' '}
            {new Date(state.info.importedAt).toLocaleString('ru-RU')}
          </p>
        )}
      </section>

      {/* Шаг 2 */}
      <section className="card import__card">
        <h3 className="import__card-title">Шаг 2. Проанализируйте книгу</h3>
        <p className="panel-hint">
          ИИ прочитает книгу частями и составит черновик базы знаний: концепцию, основы мира,
          персонажей и события. Черновик можно просмотреть и записать в книгу только
          после подтверждения.
        </p>
        {/* WP-A: какой провайдер выполнит анализ (видно до запуска). */}
        {taskProvider && (
          <p className={taskProvider.ok ? 'panel-hint' : 'status-err'}>
            {taskProvider.ok
              ? `Провайдер задачи: ${
                  PROVIDER_LABELS[taskProvider.provider || ''] || taskProvider.provider
                } · ${taskProvider.model}`
              : `Провайдер задачи недоступен: ${taskProvider.error}`}
          </p>
        )}
        {analyzing ? (
          <div className="row row--between">
            <span className="gen__status" role="status">
              {progress ? `${progressText(progress)} — идёт анализ…` : 'Подготовка анализа…'}
            </span>
            <button type="button" className="btn btn--ghost" onClick={() => void stopAnalysis()}>
              Остановить
            </button>
          </div>
        ) : (
          <div className="row">
            <button
              type="button"
              className="btn"
              onClick={() => void openEstimate()}
              disabled={!state?.hasText || busy}
            >
              Проанализировать книгу…
            </button>
            {state?.hasDraft && (
              <button type="button" className="btn btn--ghost" onClick={() => void openDraft()}>
                Предпросмотр черновика
              </button>
            )}
          </div>
        )}
        {!state?.hasText && <p className="panel-hint">Сначала выполните шаг 1.</p>}
        {state?.hasDraft && state.draft && (
          <p className="panel-hint">
            В черновике: концепция — {state.draft.conceptFields} полей; мир — {state.draft.categories}{' '}
            категорий / {state.draft.elements} элементов; персонажей — {state.draft.characters};
            событий — {state.draft.plotlines}.
          </p>
        )}
        {/* WP-D: отчёт проверки полноты последнего анализа. */}
        {completenessReport && (
          <p className="panel-hint">
            Проверка полноты: сверено групп — {completenessReport.batches};{' '}
            {completenessReport.supplemented
              ? `дополнено: персонажей — ${completenessReport.characters}, категорий — ${completenessReport.categories} (${completenessReport.elements} элементов), событий — ${completenessReport.plotlines}${completenessReport.conceptFields ? `, полей концепции — ${completenessReport.conceptFields}` : ''}.`
              : 'пропусков не найдено.'}
          </p>
        )}
      </section>

      {/* Шаг 3 */}
      <section className="card import__card">
        <h3 className="import__card-title">Шаг 3. Разбейте текст на главы</h3>
        <p className="panel-hint">
          Заголовки глав ищутся автоматически («Глава N», «Chapter N», «Пролог/Эпилог», заголовки
          Markdown, строки ЗАГЛАВНЫМИ, нумерованные заголовки). Перед записью откроется
          предпросмотр с возможностью переименовать, объединить, разбить или добавить главы вручную.
        </p>
        <div className="row">
          <button
            type="button"
            className="btn"
            onClick={() => void doSplitChapters()}
            disabled={!state?.hasText || busy || analyzing}
          >
            Разбить на главы…
          </button>
        </div>
        {!state?.hasText && <p className="panel-hint">Сначала выполните шаг 1.</p>}
      </section>

      {/* Шаг 4 */}
      <section className="card import__card">
        <h3 className="import__card-title">Шаг 4. Разбейте главы на сцены</h3>
        <p className="panel-hint">
          Выберите главы — ИИ разобьёт их текст на сцены с названиями, синопсисами и назначением
          события. После предпросмотра сцены заменяют текущее содержимое глав (бэкап
          сохраняется).
        </p>
        {chapterOptions.length === 0 ? (
          <p className="panel-hint">В книге нет глав — сначала выполните шаг 3.</p>
        ) : (
          <>
            <div className="import__chapter-picker" role="group" aria-label="Выбор глав для разбивки">
              {chapterOptions.map((ch) => (
                <label key={ch.id} className="sync__item">
                  <input
                    type="checkbox"
                    checked={selectedChapters.includes(ch.id)}
                    onChange={() => toggleChapter(ch.id)}
                    disabled={sceneBusy}
                  />
                  <span className="sync__item-text">
                    {ch.title} <span className="badge badge--small">сцен: {ch.sceneCount}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="row row--between">
              <button
                type="button"
                className="btn"
                onClick={() => void doProposeScenes()}
                disabled={sceneBusy || !selectedChapters.length}
              >
                {sceneBusy
                  ? progress
                    ? `${progressText(progress)}…`
                    : 'Готовлю разбивку…'
                  : `Разбить на сцены (${selectedChapters.length})`}
              </button>
              {sceneBusy && (
                <button type="button" className="btn btn--ghost" onClick={() => void stopScenes()}>
                  Остановить
                </button>
              )}
            </div>
          </>
        )}
      </section>

      {/* Журнал шагов */}
      <section className="card import__card">
        <h3 className="import__card-title">Журнал шагов</h3>
        {!state || state.jobs.length === 0 ? (
          <p className="panel-hint">Пока ничего не запускалось.</p>
        ) : (
          <table className="import__journal">
            <thead>
              <tr>
                <th>Шаг</th>
                <th>Статус</th>
                <th>Источник</th>
                <th>Когда</th>
              </tr>
            </thead>
            <tbody>
              {state.jobs.map((j) => (
                <tr key={j.id}>
                  <td>{STEP_LABELS[(j.step as StepId)] ?? `Шаг ${j.step}`}</td>
                  <td>
                    <span
                      className={
                        j.status === 'done'
                          ? 'status-ok'
                          : j.status === 'error'
                            ? 'status-err'
                            : 'panel-hint'
                      }
                    >
                      {j.status === 'done'
                        ? 'выполнено'
                        : j.status === 'error'
                          ? 'ошибка'
                          : j.status === 'running'
                            ? 'выполняется'
                            : 'отменено'}
                    </span>
                  </td>
                  <td className="import__journal-path" title={j.source_path ?? ''}>
                    {j.source_path ? j.source_path.split(/[\\/]/).pop() : '—'}
                  </td>
                  <td>{new Date(j.created_at).toLocaleString('ru-RU')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* Диалоги */}
      {estimateOpen && estimate && (
        <Dialog title="Оценка анализа книги" onClose={() => setEstimateOpen(false)}>
          <p className="panel-hint">
            Текст книги будет разбит на {estimate.chunks}{' '}
            {estimate.chunks === 1 ? 'часть' : estimate.chunks < 5 ? 'части' : 'частей'} по ~50 000
            знаков. Оценка расхода токенов до запуска:
          </p>
          <ul className="import__estimate">
            <li>входные токены (промпт): ≈ {formatNum(estimate.estimatedPromptTokens)}</li>
            <li>выходные токены (ответ модели): ≈ {formatNum(estimate.estimatedCompletionTokens)}</li>
          </ul>
          <p className="panel-hint">
            Точный расход зависит от модели. Фактический расход будет виден в журнале ИИ после
            завершения.
          </p>
          {/* WP-D: контроль полноты — для книг > 150 КЗ включён по умолчанию. */}
          <label className="sync__item">
            <input
              type="checkbox"
              checked={completenessOverride ?? completenessDefault}
              onChange={(e) => setCompletenessOverride(e.target.checked)}
              disabled={analyzing}
            />
            <span className="sync__item-text">
              Проверять полноту черновика: сверить его с результатами анализа всех частей книги и
              дополнить упущенное
              {completenessOverride === null && completenessDefault
                ? ' (включено — книга крупная)'
                : ''}
            </span>
          </label>
          <div className="row row--end">
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => setEstimateOpen(false)}
            >
              Отмена
            </button>
            <button type="button" className="btn btn--accent" onClick={() => void startAnalysis()}>
              Начать анализ
            </button>
          </div>
        </Dialog>
      )}

      {draftOpen && draft && (
        <DraftPreviewDialog
          draft={draft}
          matches={draftMatches}
          applying={applyingDraft}
          onApply={(sel) => void applyDraft(sel)}
          onClose={() => setDraftOpen(false)}
        />
      )}

      {chaptersOpen && chapters && (
        <ChapterPreviewDialog
          chapters={chapters}
          onChange={setChapters}
          busy={busy}
          onApply={onApplyChapters}
          onClose={() => setChaptersOpen(false)}
        />
      )}

      {replaceAsk && (
        <ConfirmDialog
          title="Заменить существующую структуру?"
          message={
            <>
              В книге уже есть структура ({state?.counts.chapters ?? 0} глав, {state?.counts.scenes ?? 0}{' '}
              сцен). Текущие сцены будут удалены и заменены сценами из импортированного текста.
              Перед удалением бэкап сохраняется в служебной памяти книги. События сохраняются.
              Продолжить?
            </>
          }
          confirmLabel="Заменить структуру"
          danger
          onConfirm={async () => {
            await applyChaptersNow(true);
          }}
          onClose={() => setReplaceAsk(false)}
        />
      )}

      {sceneOpen && sceneProposals && (
        <ScenePreviewDialog
          proposals={sceneProposals}
          warnings={sceneWarnings}
          applying={applyingScenes}
          onApply={(p) => void applyScenesNow(p)}
          onClose={() => setSceneOpen(false)}
        />
      )}
    </div>
  );
}