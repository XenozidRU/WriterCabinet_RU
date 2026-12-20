import { useMemo, useState } from 'react';
import Dialog from '../Dialog';
import type { ImportChapterPreview } from '../../api';

// Диалог «Предпросмотр разбиения на главы» (WP11, шаг 3): автоматическое
// разбиение с ручной доводкой — переименование, объединение с следующей,
// разбив надвое, добавление и удаление глав. В книгу пишется только после
// нажатия «Создать структуру» (подтверждение замены — на стороне вкладки).

interface EditableChapter {
  title: string;
  text: string;
}

function wordCount(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

/** Разделить текст надвое: по границе абзаца, ближайшей к середине. */
function splitTextInHalf(text: string): [string, string] {
  const mid = Math.floor(text.length / 2);
  let best = -1;
  let bestDist = Infinity;
  const re = /\n\s*\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const d = Math.abs(m.index - mid);
    if (d < bestDist) {
      bestDist = d;
      best = m.index;
    }
  }
  let cut = best;
  if (cut < 0) {
    // Нет пустых строк — режем по пробелу, ближайшему к середине.
    const from = text.indexOf(' ', mid);
    const to = text.lastIndexOf(' ', mid);
    if (from >= 0 && (to < 0 || from - mid <= mid - to)) cut = from;
    else if (to >= 0) cut = to;
    else cut = mid;
  }
  return [text.slice(0, cut + 1), text.slice(cut + 1)];
}

interface ChapterPreviewDialogProps {
  chapters: ImportChapterPreview[];
  onChange: (chapters: ImportChapterPreview[]) => void;
  busy: boolean;
  onApply: () => void;
  onClose: () => void;
}

export default function ChapterPreviewDialog({
  chapters,
  onChange,
  busy,
  onApply,
  onClose
}: ChapterPreviewDialogProps) {
  const [items, setItems] = useState<EditableChapter[]>(() =>
    chapters.map((c) => ({ title: c.title, text: c.text }))
  );

  const update = (next: EditableChapter[]) => {
    setItems(next);
    onChange(
      next.map((c, i) => ({
        index: i,
        title: c.title,
        text: c.text,
        chars: c.text.trim().length,
        words: wordCount(c.text),
        preview: c.text.trim().replace(/\n+/g, ' ').slice(0, 200)
      }))
    );
  };

  const rename = (idx: number, title: string) => {
    const next = items.map((c, i) => (i === idx ? { ...c, title } : c));
    update(next);
  };

  const mergeWithNext = (idx: number) => {
    if (idx >= items.length - 1) return;
    const a = items[idx];
    const b = items[idx + 1];
    // Убираем строку-заголовок следующей главы, если она дублирует название.
    let bText = b.text;
    const firstBreak = bText.indexOf('\n');
    const firstLine = (firstBreak >= 0 ? bText.slice(0, firstBreak) : bText).trim();
    if (firstLine && firstLine.toLowerCase() === b.title.trim().toLowerCase()) {
      bText = firstBreak >= 0 ? bText.slice(firstBreak + 1) : '';
    }
    const next = [...items.slice(0, idx), { title: a.title, text: `${a.text.trimEnd()}\n\n${bText.trim()}` }, ...items.slice(idx + 2)];
    update(next);
  };

  const splitChapter = (idx: number) => {
    const c = items[idx];
    const [part1, part2] = splitTextInHalf(c.text);
    if (!part2.trim()) return;
    const next = [...items];
    next[idx] = { title: c.title, text: part1 };
    next.splice(idx + 1, 0, {
      title: c.title ? `${c.title} (продолжение)` : 'Продолжение',
      text: part2
    });
    update(next);
  };

  const remove = (idx: number) => update(items.filter((_, i) => i !== idx));

  const addManual = () => update([...items, { title: `Глава ${items.length + 1}`, text: '' }]);

  const totalWords = useMemo(() => items.reduce((acc, c) => acc + wordCount(c.text), 0), [items]);

  return (
    <Dialog title="Предпросмотр: разбиение на главы" onClose={busy ? () => undefined : onClose} wide>
      <p className="panel-hint">
        Найдено глав: {items.length} · всего слов: {totalWords.toLocaleString('ru-RU')}. Проверьте
        названия и границы — при необходимости переименуйте, объедините, разбей или добавьте главы
        вручную.
      </p>

      {items.length === 0 && (
        <p className="panel-hint">
          Глав нет. Добавьте главы вручную кнопкой ниже — текст можно вставить в поле главы.
        </p>
      )}

      <div className="import__chapter-list">
        {items.map((c, idx) => (
          <div key={idx} className="import__chapter-row">
            <div className="row row--between">
              <input
                className="input import__chapter-title"
                value={c.title}
                placeholder={`Глава ${idx + 1}`}
                onChange={(e) => rename(idx, e.target.value)}
                disabled={busy}
                aria-label={`Название главы ${idx + 1}`}
              />
              <span className="panel-hint">
                {c.text.trim().length.toLocaleString('ru-RU')} знаков ·{' '}
                {wordCount(c.text).toLocaleString('ru-RU')} слов
              </span>
            </div>
            <p className="import__chapter-preview">
              {c.text.trim() ? c.text.trim().replace(/\n+/g, ' ').slice(0, 160) : '(пусто)'}
              {c.text.trim().length > 160 ? '…' : ''}
            </p>
            <div className="row">
              <button
                type="button"
                className="btn btn--small btn--ghost"
                onClick={() => mergeWithNext(idx)}
                disabled={busy || idx >= items.length - 1}
                title="Объединить с следующей главой"
              >
                Объединить с следующей
              </button>
              <button
                type="button"
                className="btn btn--small btn--ghost"
                onClick={() => splitChapter(idx)}
                disabled={busy || !c.text.trim()}
                title="Разбить надвое по границе абзаца"
              >
                Разбить
              </button>
              <button
                type="button"
                className="btn btn--small btn--danger-ghost"
                onClick={() => remove(idx)}
                disabled={busy}
              >
                Удалить
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="row row--between">
        <button type="button" className="btn btn--small" onClick={addManual} disabled={busy}>
          + Добавить главу вручную
        </button>
      </div>

      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          Отмена
        </button>
        <button
          type="button"
          className="btn btn--accent"
          onClick={onApply}
          disabled={busy || items.length === 0 || items.every((c) => !c.text.trim())}
        >
          {busy ? 'Создаю…' : 'Создать структуру'}
        </button>
      </div>
    </Dialog>
  );
}