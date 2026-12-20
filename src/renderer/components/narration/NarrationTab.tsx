import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../../api';
import type {
  BookView,
  NarrationChapter,
  NarrationDraft,
  NarrationDraftSegment,
  NarrationProgressEvent,
  NarrationState
} from '../../api';
import Dialog from '../Dialog';
import { ConfirmDialog, dialogError } from '../structure/StructureDialogs';

// Вкладка «Озвучка» (WP17, план фазы 3 §3): мастер подготовки озвучки из
// трёх шагов — 1) выбор персонажей книги для озвучки (голоса назначаются на
// вкладке «Персонажи и связи»), 2) ИИ-нарезка главы на сегменты
// «повествование/диалог» с предпросмотром и записью только после
// подтверждения автора, 3) группировка сегментов под лимиты модели TTS.
// Прогресс нарезки — события narration:progress; результат — narration:tagged.

interface NarrationTabProps {
  book: BookView;
}

interface TaggingInfo {
  chapterId: number;
  chapterTitle: string;
  requestId: string;
}

interface PreviewInfo {
  chapter: NarrationChapter;
  draft: NarrationDraft;
}

const STEP_LABELS: Record<1 | 2 | 3, string> = {
  1: 'Персонажи для озвучки',
  2: 'Нарезка глав на сегменты',
  3: 'Группировка под лимиты TTS'
};

function formatNum(n: number): string {
  return n.toLocaleString('ru-RU');
}

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('ru-RU');
  } catch {
    return iso;
  }
}

function segmentPreview(s: NarrationDraftSegment): string {
  const t = s.text.replace(/\s+/g, ' ').trim();
  return t.length > 180 ? `${t.slice(0, 180)}…` : t;
}

export default function NarrationTab({ book }: NarrationTabProps) {
  const [state, setState] = useState<NarrationState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Шаг 1: локальный выбор персонажей (сохраняется кнопкой).
  const [selectedChars, setSelectedChars] = useState<number[] | null>(null);

  // Шаг 2: активная нарезка, прогресс, предпросмотр черновика.
  const [tagging, setTagging] = useState<TaggingInfo | null>(null);
  const [progress, setProgress] = useState<NarrationProgressEvent | null>(null);
  const [preview, setPreview] = useState<PreviewInfo | null>(null);
  const [previewSel, setPreviewSel] = useState<Set<number>>(new Set());
  const [applyAsk, setApplyAsk] = useState(false);
  const [clearAsk, setClearAsk] = useState<NarrationChapter | null>(null);

  // Шаг 3: главы для группировки и лимит.
  const [groupSel, setGroupSel] = useState<number[]>([]);
  const [groupLimit, setGroupLimit] = useState<string>('');

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async (): Promise<NarrationState | null> => {
    try {
      const st = await api.getNarrationState(book.id);
      if (!mounted.current) return null;
      setState(st);
      setSelectedChars((prev) => (prev === null ? st.selectedCharacterIds : prev));
      setGroupLimit((prev) => (prev === '' ? String(st.limits.groupDefault) : prev));
      return st;
    } catch (e) {
      if (mounted.current) setError(dialogError(e));
      return null;
    }
  }, [book.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // События мастера: прогресс, готовность нарезки, ошибки/остановка.
  useEffect(() => {
    const offProgress = api.onNarrationProgress((p) => {
      if (p.bookId !== book.id || !mounted.current) return;
      setProgress(p);
    });
    const offTagged = api.onNarrationTagged(async (p) => {
      if (p.bookId !== book.id || !mounted.current) return;
      setTagging(null);
      setProgress(null);
      const st = await reload();
      const ch = st?.chapters.find((c) => c.id === p.chapterId) ?? null;
      if (ch) {
        try {
          const draft = await api.getNarrationDraft(book.id, p.chapterId);
          if (draft && mounted.current) {
            setPreview({ chapter: ch, draft });
            setPreviewSel(new Set(draft.segments.map((_, i) => i)));
          }
        } catch (e) {
          if (mounted.current) setError(dialogError(e));
        }
      }
      if (mounted.current) setNotice('Нарезка готова — проверьте сегменты и подтвердите запись.');
    });
    const offError = api.onNarrationError((p) => {
      if (p.bookId !== book.id || !mounted.current) return;
      setTagging(null);
      setProgress(null);
      if (!p.stopped) setError(p.error);
      else setNotice('Нарезка остановлена.');
    });
    return () => {
      offProgress?.();
      offTagged?.();
      offError?.();
    };
  }, [book.id, reload]);

  // --- Шаг 1 ----------------------------------------------------------------

  const charSelection = selectedChars ?? state?.selectedCharacterIds ?? [];

  const toggleChar = (id: number) => {
    setSelectedChars((prev) => {
      const base = prev ?? state?.selectedCharacterIds ?? [];
      return base.includes(id) ? base.filter((x) => x !== id) : [...base, id];
    });
  };

  const doSaveChars = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await api.setNarrationCharacters(book.id, charSelection);
      setNotice(
        res.count
          ? `Сохранено: персонажей для озвучки — ${res.count}.`
          : 'Выбор очищен — при нарезке будут использованы все персонажи книги.'
      );
      await reload();
    } catch (e) {
      setError(dialogError(e));
    }
  };

  // --- Шаг 2 ----------------------------------------------------------------

  const doTag = async (ch: NarrationChapter) => {
    setError(null);
    setNotice(null);
    try {
      const res = await api.startNarrationTagging(book.id, ch.id);
      setTagging({ chapterId: ch.id, chapterTitle: ch.title, requestId: res.requestId });
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const doStopTag = async () => {
    if (!tagging) return;
    try {
      await api.stopNarrationTagging(tagging.requestId);
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const openPreview = async (ch: NarrationChapter) => {
    setError(null);
    try {
      const draft = await api.getNarrationDraft(book.id, ch.id);
      if (!draft) {
        setNotice('Черновик нарезки не найден — выполните нарезку заново.');
        return;
      }
      setPreview({ chapter: ch, draft });
      setPreviewSel(new Set(draft.segments.map((_, i) => i)));
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const togglePreviewSeg = (i: number) => {
    setPreviewSel((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  const requestApply = () => {
    if (!preview) return;
    if (!previewSel.size) {
      setNotice('Не выбрано ни одного сегмента.');
      return;
    }
    if (preview.chapter.segment_count > 0) setApplyAsk(true);
    else void doApply();
  };

  const doApply = async () => {
    if (!preview) return;
    setApplyAsk(false);
    setError(null);
    setNotice(null);
    try {
      const ids = [...previewSel].sort((a, b) => a - b);
      const res = await api.applyNarrationTags(book.id, preview.chapter.id, ids);
      setPreview(null);
      setNotice(
        `Записано сегментов: ${res.applied}` +
          (res.replaced ? ` (заменено прежних: ${res.replaced})` : '') +
          '.'
      );
      await reload();
    } catch (e) {
      setError(dialogError(e));
    }
  };

  const doClear = async (ch: NarrationChapter) => {
    setClearAsk(null);
    setError(null);
    setNotice(null);
    try {
      const res = await api.clearNarrationSegments(book.id, ch.id);
      setNotice(`Сегменты главы удалены: ${res.deleted}.`);
      await reload();
    } catch (e) {
      setError(dialogError(e));
    }
  };

  // --- Шаг 3 ----------------------------------------------------------------

  const chaptersWithSegments = useMemo(
    () => (state?.chapters ?? []).filter((c) => c.segment_count > 0),
    [state]
  );

  const toggleGroupChapter = (id: number) => {
    setGroupSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const doBuildGroups = async () => {
    setError(null);
    setNotice(null);
    try {
      const limit = Number(groupLimit);
      const res = await api.buildNarrationGroups(
        book.id,
        groupSel.length ? groupSel : undefined,
        Number.isFinite(limit) && limit > 0 ? limit : undefined
      );
      setNotice(`Групп собрано: ${res.groups.length} (лимит ${formatNum(res.limit)} знаков).`);
      await reload();
    } catch (e) {
      setError(dialogError(e));
    }
  };

  if (!state) {
    return (
      <div className="narration-tab">
        {error ? <p className="status-err">{error}</p> : <p className="panel-hint">Загружаю мастер озвучки…</p>}
      </div>
    );
  }

  const chapters = state.chapters;
  const groups = state.groups;
  const stepStatus = (s: 1 | 2 | 3): 'done' | 'ready' | 'todo' => {
    if (s === 1) return charSelection.length ? 'done' : 'todo';
    if (s === 2) return chapters.some((c) => c.segment_count > 0) ? 'done' : 'todo';
    return groups ? 'done' : 'todo';
  };

  return (
    <div className="narration-tab">
      <p className="panel-hint">
        Подготовка озвучки: выберите персонажей, разбейте главы на сегменты «повествование/диалог»
        с ИИ и соберите группы под лимиты модели TTS. В книгу записывается только то, что вы
        подтвердите; сама генерация аудио — следующий этап (WP18).
      </p>

      {(notice || error) && (
        <div className="row narration__alerts">
          {notice && <span className="status-ok">{notice}</span>}
          {error && <span className="status-err">{error}</span>}
        </div>
      )}

      {/* Индикатор шагов */}
      <div className="import__steps" role="list" aria-label="Шаги мастера озвучки">
        {([1, 2, 3] as const).map((s) => {
          const st = stepStatus(s);
          return (
            <div
              key={s}
              role="listitem"
              className={`import__step import__step--${st}${tagging && s === 2 ? ' import__step--active' : ''}`}
            >
              <span className="import__step-num" aria-hidden="true">
                {st === 'done' ? '✓' : s}
              </span>
              <span className="import__step-body">
                <span className="import__step-title">{STEP_LABELS[s]}</span>
              </span>
            </div>
          );
        })}
      </div>

      {/* Шаг 1: персонажи */}
      <section className="card narration__card">
        <h3 className="narration__card-title">Шаг 1. Персонажи для озвучки</h3>
        <p className="panel-hint">
          Отметьте персонажей, чьи реплики попадут в нарезку. Голоса назначаются на вкладке
          «Персонажи и связи»; при нарезке имя говорящего сопоставляется с этим списком. Если
          список пуст — будут использованы все персонажи книги.
        </p>
        {state.characters.length === 0 ? (
          <p className="panel-hint">В книге нет персонажей — добавьте их на вкладке «Персонажи и связи».</p>
        ) : (
          <>
            <div className="narration__char-list" role="group" aria-label="Персонажи для озвучки">
              {state.characters.map((c) => (
                <label key={c.id} className="sync__item">
                  <input
                    type="checkbox"
                    checked={charSelection.includes(c.id)}
                    onChange={() => toggleChar(c.id)}
                  />
                  <span className="sync__item-text">
                    {c.name}
                    {c.role && <span className="badge badge--small">{c.role}</span>}
                    {c.voice_name ? (
                      <span className="badge badge--small">голос: {c.voice_name}</span>
                    ) : (
                      <span className="narration__no-voice">голос не назначен</span>
                    )}
                  </span>
                </label>
              ))}
            </div>
            <div className="row row--between">
              <button type="button" className="btn" onClick={() => void doSaveChars()}>
                Сохранить выбор ({charSelection.length})
              </button>
              {charSelection.length > 0 && (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => setSelectedChars([])}
                >
                  Снять выделение
                </button>
              )}
            </div>
          </>
        )}
      </section>

      {/* Шаг 2: нарезка глав */}
      <section className="card narration__card">
        <h3 className="narration__card-title">Шаг 2. Нарезка глав на сегменты</h3>
        <p className="panel-hint">
          ИИ разобьёт текст главы на сегменты «повествование/диалог» и определит говорящих.
          Результат — черновик: сначала предпросмотр, затем запись в книгу после подтверждения.
          Длинная глава режется на фрагменты автоматически.
        </p>
        {chapters.length === 0 ? (
          <p className="panel-hint">В книге нет глав — сначала создайте структуру на вкладке «Структура».</p>
        ) : (
          <div className="narration__chapter-list">
            {chapters.map((ch) => {
              const isTagging = tagging?.chapterId === ch.id;
              const canTag = ch.char_count > 0 && !tagging;
              return (
                <div key={ch.id} className="narration__chapter-row">
                  <div className="narration__chapter-info">
                    <span className="narration__chapter-title" title={ch.title}>
                      {ch.title}
                    </span>
                    <span className="narration__chapter-meta">
                      {ch.act_name} · {formatNum(ch.char_count)} знаков · сцен: {ch.scene_count} ·
                      сегментов: {ch.segment_count}
                      {ch.draft && (
                        <>
                          {' '}
                          · черновик: {formatWhen(ch.draft.createdAt)}
                          {ch.draft.appliedAt ? ' (записан)' : ''}
                          {ch.draft.warnings > 0 && (
                            <span className="badge badge--small">предупреждений: {ch.draft.warnings}</span>
                          )}
                        </>
                      )}
                    </span>
                  </div>
                  <div className="row narration__chapter-actions">
                    {isTagging ? (
                      <>
                        <span className="gen__status" role="status">
                          {progress?.chapterId === ch.id && progress.total > 1
                            ? `${progress.message} (${progress.current}/${progress.total})`
                            : 'Анализирую текст главы…'}
                        </span>
                        <button type="button" className="btn btn--ghost" onClick={() => void doStopTag()}>
                          Остановить
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn--small"
                          disabled={!canTag}
                          title={
                            ch.char_count === 0
                              ? 'Глава пуста — нет текста сцен'
                              : ch.draft
                                ? 'Повторная нарезка заменит черновик'
                                : 'Разбить текст главы на сегменты'
                          }
                          onClick={() => void doTag(ch)}
                        >
                          {ch.draft || ch.segment_count > 0 ? 'Перенарезать…' : 'Нарезать…'}
                        </button>
                        {ch.draft && (
                          <button
                            type="button"
                            className="btn btn--small btn--ghost"
                            onClick={() => void openPreview(ch)}
                          >
                            Черновик…
                          </button>
                        )}
                        {ch.segment_count > 0 && (
                          <button
                            type="button"
                            className="btn btn--small btn--danger"
                            title="Удалить все сегменты главы"
                            onClick={() => setClearAsk(ch)}
                          >
                            Очистить
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {tagging && (
          <p className="panel-hint">
            Идёт нарезка главы «{tagging.chapterTitle}» — дождитесь окончания или остановите.
          </p>
        )}
      </section>

      {/* Шаг 3: группировка */}
      <section className="card narration__card">
        <h3 className="narration__card-title">Шаг 3. Группировка под лимиты TTS</h3>
        <p className="panel-hint">
          Сегменты объединяются в группы по лимиту символов на один запрос к модели озвучки
          (по умолчанию {formatNum(state.limits.groupDefault)} — ориентир eleven-multilingual).
          Группы не пересекают границы глав. Результат сохраняется для следующего этапа (WP18).
        </p>
        {chaptersWithSegments.length === 0 ? (
          <p className="panel-hint">
            Нет записанных сегментов — сначала выполните шаг 2 (нарезка и подтверждение записи).
          </p>
        ) : (
          <>
            <div className="narration__char-list" role="group" aria-label="Главы для группировки">
              {chaptersWithSegments.map((ch) => (
                <label key={ch.id} className="sync__item">
                  <input
                    type="checkbox"
                    checked={groupSel.includes(ch.id)}
                    onChange={() => toggleGroupChapter(ch.id)}
                  />
                  <span className="sync__item-text">
                    {ch.title} <span className="badge badge--small">сегментов: {ch.segment_count}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="row row--between">
              <label className="row">
                <span className="panel-hint">Лимит знаков:</span>
                <input
                  type="number"
                  className="input input--small"
                  min={state.limits.groupMin}
                  max={state.limits.groupMax}
                  value={groupLimit}
                  onChange={(e) => setGroupLimit(e.target.value)}
                  style={{ width: 110 }}
                />
              </label>
              <button type="button" className="btn" onClick={() => void doBuildGroups()}>
                Собрать группы…
              </button>
            </div>
            <p className="panel-hint">
              Без выбора глав группировка охватит все главы книги с сегментами.
            </p>
          </>
        )}
        {groups && groups.groups.length > 0 && (
          <div className="narration__groups">
            <p className="panel-hint">
              Группы ({formatNum(groups.groups.length)}, лимит {formatNum(groups.limit)} знаков,
              собраны {formatWhen(groups.createdAt)}:
            </p>
            <div className="narration__group-list">
              {groups.groups.map((g) => (
                <div key={g.index} className="narration__group-row">
                  <span className="badge badge--small">№{g.index}</span>
                  <span className="narration__group-info">
                    {g.chapterTitle} · {formatNum(g.chars)} знаков · сегментов: {g.segmentIds.length}
                    {g.oversized && <span className="badge badge--small">сегмент больше лимита</span>}
                  </span>
                </div>
              ))}
            </div>
            {groups.warnings.length > 0 && (
              <ul className="narration__warnings">
                {groups.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* Журнал шагов */}
      {state.journal.length > 0 && (
        <details className="narration__journal">
          <summary>Журнал мастера ({state.journal.length})</summary>
          <ul>
            {state.journal.slice(0, 30).map((j, i) => (
              <li key={i} className={`narration__journal-item narration__journal-item--${j.level}`}>
                <span className="narration__journal-time">{formatWhen(j.at)}</span> {j.text}
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* Предпросмотр черновика нарезки */}
      {preview && (
        <Dialog title={`Черновик нарезки — «${preview.chapter.title}»`} onClose={() => setPreview(null)} wide>
          <div className="narration__preview">
            <p className="panel-hint">
              Сегментов: {preview.draft.segments.length} · знаков в исходнике:{' '}
              {formatNum(preview.draft.sourceChars)} · фрагментов анализа: {preview.draft.chunks}
              {preview.draft.appliedAt && ` · уже записан ${formatWhen(preview.draft.appliedAt)}`}
            </p>
            {preview.draft.warnings.length > 0 && (
              <ul className="narration__warnings">
                {preview.draft.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
            <div className="narration__segment-list">
              {preview.draft.segments.map((s, i) => (
                <label key={i} className="narration__segment">
                  <input
                    type="checkbox"
                    checked={previewSel.has(i)}
                    onChange={() => togglePreviewSeg(i)}
                  />
                  <span className="narration__segment-body">
                    <span className="narration__segment-head">
                      <span
                        className={`badge badge--small${s.kind === 'dialogue' ? ' badge--dialogue' : ''}`}
                      >
                        {s.kind === 'dialogue' ? 'Диалог' : 'Повествование'}
                      </span>
                      {s.kind === 'dialogue' && (
                        <span className="narration__segment-char">
                          {s.character ? `— ${s.character}` : '— говорящий не определён'}
                        </span>
                      )}
                    </span>
                    <span className="narration__segment-text">{segmentPreview(s)}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="row row--between">
              <span className="panel-hint">
                Выбрано: {previewSel.size} из {preview.draft.segments.length}
              </span>
              <div className="row">
                <button type="button" className="btn btn--ghost" onClick={() => setPreview(null)}>
                  Отмена
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!previewSel.size}
                  onClick={() => requestApply()}
                >
                  Записать выбранные сегменты…
                </button>
              </div>
            </div>
          </div>
        </Dialog>
      )}

      {/* Подтверждение замены сегментов главы */}
      {applyAsk && preview && (
        <ConfirmDialog
          title="Заменить сегменты главы"
          message={
            <>
              В главе «{preview.chapter.title}» уже записано сегментов:{' '}
              {preview.chapter.segment_count}. Записанные сегменты будут полностью заменены
              выбранными из черновика ({previewSel.size}). Продолжить?
            </>
          }
          confirmLabel="Заменить и записать"
          danger
          onConfirm={doApply}
          onClose={() => setApplyAsk(false)}
        />
      )}

      {/* Подтверждение удаления сегментов */}
      {clearAsk && (
        <ConfirmDialog
          title="Удалить сегменты главы"
          message={
            <>
              Все сегменты главы «{clearAsk.title}» ({clearAsk.segment_count} шт.) будут удалены
              из книги. Черновик нарезки сохранится. Продолжить?
            </>
          }
          confirmLabel="Удалить"
          danger
          onConfirm={() => doClear(clearAsk)}
          onClose={() => setClearAsk(null)}
        />
      )}
    </div>
  );
}