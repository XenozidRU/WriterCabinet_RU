import { useEffect, useState } from 'react';
import { listLibrary, type BookView } from '../api';
import Dialog from './Dialog';

// '[v10] Копирование карточек (решение №30)': выбор целевой книги цикла при
// копировании серийной карточки (персонаж / элемент мира / событие) в книгу.
// Копия — независимая карточка книги; оригинал остаётся в цикле.

interface CopyToBookDialogProps {
  title: string;
  /** Название копируемой карточки — в подсказке. */
  itemName: string;
  seriesId: number;
  /** Текущая книга (предвыбирается в списке). */
  currentBookId: number;
  busy: boolean;
  onPick: (bookId: number) => void;
  onClose: () => void;
}

export default function CopyToBookDialog({
  title,
  itemName,
  seriesId,
  currentBookId,
  busy,
  onPick,
  onClose
}: CopyToBookDialogProps) {
  const [books, setBooks] = useState<BookView[]>([]);
  const [selected, setSelected] = useState<number>(currentBookId);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    listLibrary()
      .then((lib) => {
        if (!alive) return;
        const list = (lib?.books ?? []).filter((b) => b.series_id === seriesId);
        setBooks(list);
        if (list.some((b) => b.id === currentBookId)) setSelected(currentBookId);
        else if (list.length > 0) setSelected(list[0].id);
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [seriesId, currentBookId]);

  return (
    <Dialog title={title} onClose={busy ? () => undefined : onClose}>
      <p className="panel-hint">
        «{itemName}» будет скопирована как независимая карточка выбранной книги цикла; оригинал
        останется в цикле. Связи персонажей при копировании не создаются.
      </p>
      <label className="field">
        <span className="field__label">Книга цикла</span>
        <select
          className="input"
          value={selected}
          disabled={busy || books.length === 0}
          onChange={(e) => setSelected(Number(e.target.value))}
        >
          {books.map((b) => (
            <option key={b.id} value={b.id}>
              {b.title}
            </option>
          ))}
        </select>
      </label>
      {error && <p className="status-err">{error}</p>}
      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          Отмена
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => onPick(selected)}
          disabled={busy || !selected || books.length === 0}
        >
          {busy ? 'Копирую…' : 'Скопировать'}
        </button>
      </div>
    </Dialog>
  );
}
