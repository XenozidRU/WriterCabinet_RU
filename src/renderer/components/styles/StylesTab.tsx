import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createStyle,
  deleteStyle,
  listStyles,
  onGenChunk,
  onGenDone,
  onGenError,
  reorderStyles,
  startStyleAnalysis,
  updateStyle,
  type BookView,
  type StyleView
} from '../../api';
import { ConfirmDialog } from '../structure/StructureDialogs';

// Вкладка «Стили» (WP6, ТЗ 5.1.7): библиотека стилей книги — создание,
// переименование, правка промпта, перетаскивание для сортировки, удаление;
// блок анализа стиля по отрывку текста (≤40 000 знаков) со стримингом результата.

const SAMPLE_MAX = 40000;

interface StylesTabProps {
  book: BookView;
}

export default function StylesTab({ book }: StylesTabProps) {
  const [styles, setStyles] = useState<StyleView[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Инлайн-редактирование названия.
  const [renaming, setRenaming] = useState<{ id: number; value: string } | null>(null);
  const bodyTimers = useRef(new Map<number, number>());

  // Удаление (подтверждение).
  const [confirmStyle, setConfirmStyle] = useState<StyleView | null>(null);

  // Перетаскивание.
  const dragRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState<{ id: number } | null>(null);
  const [dropHint, setDropHint] = useState<{ id: number; position: 'before' | 'after' } | null>(null);

  // Анализ стиля.
  const [sampleText, setSampleText] = useState('');
  const [sampleName, setSampleName] = useState('');
  const [reqId, setReqId] = useState<string | null>(null);
  const [streamText, setStreamText] = useState('');
  const [analysisDone, setAnalysisDone] = useState(false);
  const activeReqRef = useRef<string | null>(null);

  const reload = useCallback(async () => {
    const list = await listStyles(book.id);
    setStyles(list);
    return list;
  }, [book.id]);

  useEffect(() => {
    setStyles(null);
    setSampleText('');
    setSampleName('');
    setAnalysisDone(false);
    setError(null);
    reload().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [reload]);

  // Стриминг анализа (события gen:* фильтруются по requestId).
  useEffect(() => {
    const offChunk = onGenChunk((p) => {
      if (p.requestId !== activeReqRef.current) return;
      setStreamText((t) => t + p.delta);
    });
    const offDone = onGenDone((p) => {
      if (p.requestId !== activeReqRef.current || p.kind !== 'style_analysis') return;
      activeReqRef.current = null;
      setReqId(null);
      setAnalysisDone(true);
      if (p.text) setStreamText(p.text);
      void reload().catch(() => undefined);
    });
    const offError = onGenError((p) => {
      if (p.requestId !== activeReqRef.current) return;
      activeReqRef.current = null;
      setReqId(null);
      setError(p.error);
    });
    return () => {
      offChunk?.();
      offDone?.();
      offError?.();
    };
  }, [reload]);

  useEffect(() => () => bodyTimers.current.forEach((t) => window.clearTimeout(t)), []);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // --- CRUD -------------------------------------------------------------------

  const onAdd = () => void run(async () => {
    const created = await createStyle(book.id);
    setStyles((prev) => (prev ? [...prev, created] : [created]));
    setRenaming({ id: created.id, value: created.name });
  });

  const commitRename = (style: StyleView) => {
    const value = renaming && renaming.id === style.id ? renaming.value.trim() : '';
    setRenaming(null);
    if (!value || value === style.name) return;
    void run(async () => {
      const updated = await updateStyle(style.id, { name: value });
      setStyles((prev) => (prev ? prev.map((s) => (s.id === style.id ? updated : s)) : prev));
    });
  };

  const onBodyChange = (style: StyleView, value: string) => {
    setStyles((prev) => (prev ? prev.map((s) => (s.id === style.id ? { ...s, prompt_body: value } : s)) : prev));
    const timers = bodyTimers.current;
    const prevTimer = timers.get(style.id);
    if (prevTimer) window.clearTimeout(prevTimer);
    timers.set(
      style.id,
      window.setTimeout(() => {
        void updateStyle(style.id, { promptBody: value }).catch((e) =>
          setError(e instanceof Error ? e.message : String(e))
        );
      }, 800)
    );
  };

  const onRemove = async (style: StyleView) => {
    await run(async () => {
      await deleteStyle(style.id);
      setStyles((prev) => (prev ? prev.filter((s) => s.id !== style.id) : prev));
    });
  };

  // --- Перетаскивание (сортировка) ----------------------------------------------

  const startDrag = (e: React.DragEvent, id: number) => {
    dragRef.current = id;
    setDragging({ id });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `style:${id}`);
  };

  const endDrag = () => {
    dragRef.current = null;
    setDragging(null);
    setDropHint(null);
  };

  const dragOver = (e: React.DragEvent, targetId: number) => {
    if (dragRef.current == null || dragRef.current === targetId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    setDropHint({ id: targetId, position });
  };

  const drop = (e: React.DragEvent, targetId: number) => {
    e.preventDefault();
    e.stopPropagation();
    const draggedId = dragRef.current;
    const hint = dropHint;
    endDrag();
    if (draggedId == null || !hint || draggedId === targetId || !styles) return;
    const ids = styles.map((s) => s.id);
    const from = ids.indexOf(draggedId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    const insertAt = hint.position === 'before' ? to : to + 1;
    ids.splice(insertAt, 0, draggedId);
    void run(async () => {
      setStyles(await reorderStyles(book.id, ids));
    });
  };

  // --- Анализ стиля --------------------------------------------------------------

  const analyzing = reqId !== null;

  const onAnalyze = () => {
    if (!sampleText.trim() || analyzing) return;
    setError(null);
    setAnalysisDone(false);
    setStreamText('');
    void run(async () => {
      const res = await startStyleAnalysis({
        bookId: book.id,
        text: sampleText,
        name: sampleName.trim() || undefined
      });
      activeReqRef.current = res.requestId;
      setReqId(res.requestId);
    });
  };

  const counterWarn = sampleText.length > SAMPLE_MAX - 1000;

  return (
    <div className="styles-tab">
      <div className="row row--between">
        <div>
          <h2>Библиотека стилей</h2>
          <p className="panel-hint">
            Стиль описывает, как книга должна звучать. Выберите его в панели генерации текста.
          </p>
        </div>
        <button type="button" className="btn btn--accent" onClick={onAdd} disabled={analyzing}>
          Добавить стиль
        </button>
      </div>

      {error && <p className="status-err">{error}</p>}

      {/* Анализ стиля по отрывку */}
      <div className="card styles-analyze">
        <h3 className="styles-analyze__title">Проанализировать стиль по отрывку</h3>
        <p className="panel-hint">
          Вставьте фрагмент текста в авторской манере — ИИ опишет особенности стиля и создаст новый
          стиль в библиотеке.
        </p>
        <label className="field">
          <span className="field__label">
            Отрывок текста{' '}
            <span className={`styles-counter${counterWarn ? ' styles-counter--warn' : ''}`}>
              {sampleText.length.toLocaleString('ru-RU')} / {SAMPLE_MAX.toLocaleString('ru-RU')}
            </span>
          </span>
          <textarea
            className="input dialog-form__textarea"
            rows={6}
            maxLength={SAMPLE_MAX}
            placeholder="Вставьте 2–10 тысяч знаков прозы…"
            value={sampleText}
            disabled={analyzing}
            onChange={(e) => setSampleText(e.target.value)}
          />
        </label>
        <div className="styles-analyze__row">
          <input
            className="input input--small styles-analyze__name"
            placeholder="Название стиля (необязательно)"
            value={sampleName}
            disabled={analyzing}
            onChange={(e) => setSampleName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onAnalyze();
              }
            }}
          />
          <button
            type="button"
            className="btn btn--accent"
            onClick={onAnalyze}
            disabled={analyzing || !sampleText.trim()}
          >
            {analyzing ? 'Анализирую…' : 'Проанализировать стиль'}
          </button>
        </div>
        {analyzing && (
          <div className="gen__status" role="status">
            Анализ стиля…
          </div>
        )}
        {analysisDone && !analyzing && (
          <div className="banner banner--ok" role="status">
            Стиль создан на основе анализа — он добавлен в библиотеку ниже.
          </div>
        )}
        {(streamText || analyzing) && (
          <div className="gen__output" aria-live="polite">
            {streamText}
            {analyzing && <span className="gen__cursor" aria-hidden="true" />}
          </div>
        )}
      </div>

      {/* Список стилей */}
      {styles === null ? (
        <p className="placeholder-note">Загрузка…</p>
      ) : styles.length === 0 ? (
        <div className="card">
          <p className="placeholder-note">
            Стилей пока нет. Нажмите «Добавить стиль» или проанализируйте отрывок текста выше.
          </p>
        </div>
      ) : (
        <div className="styles-list">
          {styles.map((style, index) => {
            const hintClass =
              dropHint && dropHint.id === style.id
                ? dropHint.position === 'before'
                  ? ' styles-list__item--drop-before'
                  : ' styles-list__item--drop-after'
                : '';
            return (
              <article
                key={style.id}
                className={
                  'card styles-list__item' +
                  (dragging?.id === style.id ? ' styles-list__item--dragging' : '') +
                  hintClass
                }
                draggable
                onDragStart={(e) => startDrag(e, style.id)}
                onDragEnd={endDrag}
                onDragOver={(e) => dragOver(e, style.id)}
                onDrop={(e) => drop(e, style.id)}
              >
                <div className="styles-list__head">
                  <span className="world-element__grip" aria-hidden="true">
                    ⠿
                  </span>
                  <span className="styles-list__num">{index + 1}</span>
                  {renaming?.id === style.id ? (
                    <input
                      className="input input--small styles-list__name-input"
                      value={renaming.value}
                      autoFocus
                      onChange={(e) => setRenaming({ id: style.id, value: e.target.value })}
                      onBlur={() => commitRename(style)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename(style);
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="styles-list__name"
                      title="Переименовать"
                      onClick={() => setRenaming({ id: style.id, value: style.name })}
                    >
                      {style.name}
                    </button>
                  )}
                  {style.source_sample_id && (
                    <span className="badge badge--small" title="Создан на основе анализа отрывка">
                      анализ
                    </span>
                  )}
                  <span className="world-element__spacer" />
                  <button
                    type="button"
                    className="btn btn--small btn--danger-ghost"
                    onClick={() => setConfirmStyle(style)}
                  >
                    Удалить
                  </button>
                </div>
                <label className="field styles-list__body-field">
                  <span className="field__hint">Описание стиля для ИИ (сохраняется автоматически)</span>
                  <textarea
                    className="input dialog-form__textarea"
                    rows={4}
                    placeholder="Например: короткими рублеными фразами, без прилагательных, диалоги динамичные…"
                    value={style.prompt_body}
                    onChange={(e) => onBodyChange(style, e.target.value)}
                  />
                </label>
              </article>
            );
          })}
        </div>
      )}

      {confirmStyle && (
        <ConfirmDialog
          title="Удалить стиль?"
          message={
            <>
              Стиль «<b>{confirmStyle.name}</b>» будет удалён из библиотеки. Сцены, сгенерированные
              с этим стилем, останутся без изменений.
            </>
          }
          confirmLabel="Удалить"
          danger
          onConfirm={() => onRemove(confirmStyle)}
          onClose={() => setConfirmStyle(null)}
        />
      )}
    </div>
  );
}