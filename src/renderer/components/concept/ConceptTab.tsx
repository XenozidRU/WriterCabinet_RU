import { useEffect, useRef, useState } from 'react';
import { getConcept, saveConcept, type BookView, type ConceptField, type ConceptView } from '../../api';

// Вкладка «Концепция» (WP4, ТЗ 5.1.2): 8 полей концепции книги с индикатором
// готовности «N из 8, X%» и сообщением «Концепция готова!». Автосохранение
// с задержкой 800 мс (как в редакторе WP3); концепция — «паспорт книги» для
// будущих ИИ-промптов (фаза 1: хранение и учёт заполненности).

const FIELDS: { key: ConceptField; label: string; hint: string; rows: number }[] = [
  { key: 'genre', label: 'Жанр', hint: 'Например: фэнтези, детектив, фантастика', rows: 2 },
  { key: 'audience', label: 'Целевая аудитория', hint: 'Кто будет читать книгу', rows: 2 },
  { key: 'logline', label: 'Логлайн', hint: 'Одно-два предложения о сути книги', rows: 3 },
  { key: 'theme', label: 'Тема', hint: 'О чём книга на самом деле', rows: 2 },
  { key: 'mood', label: 'Настроение/Тон', hint: 'Атмосфера и интонация повествования', rows: 2 },
  { key: 'setting', label: 'Сеттинг', hint: 'Место и время действия', rows: 2 },
  { key: 'protagonist', label: 'Протагонист', hint: 'Главный герой и его цель', rows: 2 },
  { key: 'conflict', label: 'Конфликт/Антагонист', hint: 'Главное препятствие или противник', rows: 2 }
];

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

interface ConceptTabProps {
  book: BookView;
}

export default function ConceptTab({ book }: ConceptTabProps) {
  const [concept, setConcept] = useState<ConceptView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  const timerRef = useRef<number | null>(null);
  const bookId = book.id;

  // Загрузка концепции при открытии вкладки/смене книги.
  useEffect(() => {
    let alive = true;
    setConcept(null);
    setLoadError(null);
    setSaveState('idle');
    getConcept(bookId)
      .then((c) => {
        if (alive) setConcept(c);
      })
      .catch((e) => {
        if (alive) setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [bookId]);

  const setField = (key: ConceptField, value: string) => {
    setConcept((c) =>
      c ? { ...c, fields: { ...c.fields, [key]: value } } : c
    );
    setSaveState('dirty');
    setSaveError(null);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => void persist({ [key]: value }), 800);
  };

  // Сохранение одного изменённого поля (автосохранение с задержкой).
  const persist = async (patch: Partial<Record<ConceptField, string>>) => {
    setSaveState('saving');
    try {
      const updated = await saveConcept(bookId, patch);
      setConcept(updated);
      setSaveState('saved');
    } catch (e) {
      setSaveState('error');
      setSaveError(e instanceof Error ? e.message : String(e));
    }
  };

  if (loadError) {
    return (
      <div className="card">
        <p className="library-error">Не удалось загрузить концепцию: {loadError}</p>
      </div>
    );
  }

  if (!concept) {
    return (
      <div className="card">
        <p className="placeholder-note">Загрузка концепции…</p>
      </div>
    );
  }

  const filledLocal = FIELDS.filter((f) => concept.fields[f.key]?.trim()).length;
  const percentLocal = Math.round((filledLocal / FIELDS.length) * 100);
  const readyLocal = filledLocal === FIELDS.length;

  const statusText: Record<SaveState, string> = {
    idle: '',
    dirty: 'Есть изменения…',
    saving: 'Сохранение…',
    saved: 'Сохранено',
    error: 'Ошибка сохранения'
  };

  return (
    <div className="concept">
      <div className="concept-head">
        <div>
          <h2 className="concept-head__title">Концепция книги</h2>
          <p className="concept-head__hint">
            Паспорт книги: используется ИИ как контекст при генерации (фаза 1 — заполнение).
          </p>
        </div>
        <div className="concept-meter">
          <div className="concept-meter__text" aria-live="polite">
            {readyLocal ? (
              <span className="concept-meter__ready">Концепция готова!</span>
            ) : (
              <span>
                Заполнено {filledLocal} из {FIELDS.length}, {percentLocal}%
              </span>
            )}
          </div>
          <div className="concept-meter__bar" role="progressbar" aria-valuenow={percentLocal} aria-valuemin={0} aria-valuemax={100}>
            <div className="concept-meter__fill" style={{ width: `${percentLocal}%` }} />
          </div>
          <span className={`concept-save concept-save--${saveState}`}>
            {saveState === 'error' ? saveError || statusText[saveState] : statusText[saveState]}
          </span>
        </div>
      </div>

      {/* Подложка-карточка под боксами полей — как карточка блока «Проанализировать
          стиль» (02-35-15): боксы того же оттенка, что и карточка, отделены от
          страницы её фоном и рамкой. */}
      <div className="card concept-card">
        <div className="concept-grid">
          {FIELDS.map((f) => (
            <label className="field concept-field" key={f.key}>
              <span className="field__label">{f.label}</span>
              <textarea
                className="input concept-field__input"
                rows={f.rows}
                placeholder={f.hint}
                value={concept.fields[f.key] ?? ''}
                onChange={(e) => setField(f.key, e.target.value)}
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}