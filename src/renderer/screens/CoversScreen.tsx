import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  createBook,
  createSeries,
  isElectron,
  listLibrary,
  pickSeriesCover,
  readImage,
  resetSeriesCoverAsset,
  type BookView,
  type LibraryData,
  type SeriesView
} from '../api';
import Dialog from '../components/Dialog';
import StudioScreen from './StudioScreen';

// WP13 (ТЗ 3.1, план фаза 2 §3, решение О5 — «лёгкая версия»):
// режим «Обложки» = арт-студия + компактный список книг и серий + инструкция.
// Обложки серий: загрузка файла (тот же поток, что и у книг) либо применение
// сгенерированного изображения из студии («Сделать обложкой серии»).

interface CoversScreenProps {
  onOpenBook: (book: BookView) => void;
  onOpenModels: () => void;
}

type DialogKind = 'series-form' | 'book-form' | null;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fmtDate(s: string): string {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

// Склонение: 1 книга / 2 книги / 5 книг.
function booksWord(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'книга';
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return 'книги';
  return 'книг';
}

// --- Диалоги (компактные версии библиотечных форм) ---------------------------

function SeriesFormDialog({ onClose, onSubmit }: { onClose: () => void; onSubmit: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await onSubmit(name);
    } catch (e2) {
      setErr(errorMessage(e2));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Новая серия" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span>Название серии</span>
          <input
            className="input"
            autoFocus
            value={name}
            maxLength={200}
            placeholder="Например: «Хроники Изумрудного города»"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {err && <p className="status-err">{err}</p>}
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="btn" disabled={busy || !name.trim()}>
            Создать серию
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function BookFormDialog({
  seriesList,
  onClose,
  onSubmit
}: {
  seriesList: SeriesView[];
  onClose: () => void;
  onSubmit: (data: { title: string; seriesId: number | null }) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [seriesId, setSeriesId] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({ title, seriesId: seriesId === '' ? null : Number(seriesId) });
    } catch (e2) {
      setErr(errorMessage(e2));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Новая книга" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span>Название книги</span>
          <input
            className="input"
            autoFocus
            value={title}
            maxLength={200}
            placeholder="Например: «Изумрудный город»"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Серия (необязательно)</span>
          <select className="input" value={seriesId} onChange={(e) => setSeriesId(e.target.value)}>
            <option value="">— Без серии —</option>
            {seriesList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {err && <p className="status-err">{err}</p>}
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="btn" disabled={busy || !title.trim()}>
            Создать книгу
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// --- Экран ---------------------------------------------------------------------

export default function CoversScreen({ onOpenBook, onOpenModels }: CoversScreenProps) {
  const [data, setData] = useState<LibraryData | null>(null);
  const [covers, setCovers] = useState<Record<number, string | null>>({});
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  // WP13: счётчик изменений библиотеки — студия перечитывает список книг.
  const [libVersion, setLibVersion] = useState(0);

  const refresh = useCallback(async () => {
    if (!isElectron) return;
    try {
      const lib = await listLibrary();
      if (lib) setData(lib);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Обложки: data URL для всех cover_image_id, которых ещё нет в кэше.
  useEffect(() => {
    if (!data) return;
    const ids = new Set<number>();
    for (const s of data.series) if (s.cover_image_id != null) ids.add(s.cover_image_id);
    for (const b of data.books) if (b.cover_image_id != null) ids.add(b.cover_image_id);
    const missing = [...ids].filter((id) => !(id in covers));
    if (missing.length === 0) return;
    let alive = true;
    void (async () => {
      for (const id of missing) {
        let url: string | null = null;
        try {
          url = await readImage(id);
        } catch {
          url = null;
        }
        if (alive) setCovers((prev) => ({ ...prev, [id]: url }));
      }
    })();
    return () => {
      alive = false;
    };
    // covers намеренно не в зависимостях: кэш пополняется внутри эффекта.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const coverOf = (b: { cover_image_id: number | null }) =>
    b.cover_image_id == null ? null : covers[b.cover_image_id] ?? null;

  // --- Действия ---

  const submitNewSeries = async (name: string) => {
    await createSeries(name);
    await refresh();
    setLibVersion((v) => v + 1);
    setDialog(null);
  };

  const submitNewBook = async (input: { title: string; seriesId: number | null }) => {
    await createBook(input);
    await refresh();
    setLibVersion((v) => v + 1);
    setDialog(null);
  };

  // Обложка серии: загрузка файла (тот же поток, что и у книг).
  const changeSeriesCover = async (s: SeriesView) => {
    try {
      const res = await pickSeriesCover(s.id);
      if (res) {
        setCovers((prev) => ({ ...prev, [res.imageId]: res.dataUrl }));
        await refresh();
        setLibVersion((v) => v + 1);
      }
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  // Сброс обложки серии (файл остаётся на диске, связь снимается).
  const removeSeriesCover = async (s: SeriesView) => {
    try {
      await resetSeriesCoverAsset(s.id);
      await refresh();
      setLibVersion((v) => v + 1);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  // --- Разметка ---

  const seriesList = data?.series ?? [];
  const seriesBooks = (s: SeriesView) => (data?.books ?? []).filter((b) => b.series_id === s.id);
  const looseBooks = (data?.books ?? []).filter((b) => b.series_id == null);

  const bookRow = (b: BookView) => {
    const bCover = coverOf(b);
    return (
      <button
        type="button"
        className="covers-book"
        key={b.id}
        title={`Открыть книгу: ${b.title}`}
        onClick={() => onOpenBook(b)}
      >
        <span className="covers-book__cover" aria-hidden="true">
          {bCover ? <img src={bCover} alt="" /> : '✦'}
        </span>
        <span className="covers-book__title">{b.title}</span>
        <span className="covers-book__date">{fmtDate(b.updated_at)}</span>
      </button>
    );
  };

  return (
    <section className="screen screen--covers">
      <div className="library-head">
        <div>
          <h1>Режим «Обложки»</h1>
          <p className="screen__subtitle">Обложки книг и серий — ТЗ 3.1 (WP13)</p>
        </div>
      </div>

      {!isElectron && (
        <div className="banner banner--warn">
          Запуск без оболочки Electron: доступ к системе и БД недоступен.
          Выполните <code>npm run dev</code> или <code>npm run start</code>.
        </div>
      )}

      {error && <p className="status-err">Ошибка: {error}</p>}

      {/* Инструкция (лёгкая версия, решение О5) */}
      <div className="card covers-instructions">
        <h2>Как это работает</h2>
        <ol className="covers-instructions__steps">
          <li>Выберите книгу в списке ниже или в поле «Книга» ниже.</li>
          <li>Опишите будущую обложку и нажмите «Создать обложку» — изображение сгенерирует модель.</li>
          <li>Примените результат кнопками «Сделать обложкой книги» или «Сделать обложкой серии» (они же есть у каждого изображения в галерее).</li>
          <li>Свои файлы можно загрузить кнопкой «Загрузить файл» в галерее книги или кнопкой «Загрузить обложку» у серии.</li>
          <li>Чтобы вернуться к написанию текста, переключите режим на «Текст» в боковой панели.</li>
        </ol>
        <p className="field__hint">
          Модель изображений выбирается на экране «Модели».{' '}
          <button type="button" className="btn btn--small btn--ghost" onClick={onOpenModels}>
            Открыть «Модели»
          </button>
        </p>
      </div>

      {/* Компактный список книг и серий */}
      <div className="card covers-list">
        <div className="row row--between">
          <h2>Книги и серии</h2>
          <div className="row">
            <button
              type="button"
              className="btn btn--small btn--ghost"
              disabled={!isElectron}
              onClick={() => setDialog('series-form')}
            >
              Новая серия
            </button>
            <button
              type="button"
              className="btn btn--small"
              disabled={!isElectron}
              onClick={() => setDialog('book-form')}
            >
              Новая книга
            </button>
          </div>
        </div>

        {data === null && isElectron && <p className="placeholder-note">Загрузка библиотеки…</p>}

        {data && seriesList.length === 0 && looseBooks.length === 0 && (
          <p className="placeholder-note">
            Библиотека пуста. Создайте первую книгу или серию — они появятся здесь и в студии.
          </p>
        )}

        {seriesList.map((s) => {
          const sCover = coverOf(s);
          const books = seriesBooks(s);
          return (
            <div className="covers-series" key={s.id}>
              <div className="covers-series__head">
                <span className="lib-series__cover" aria-hidden="true">
                  {sCover ? <img src={sCover} alt="" /> : s.name.trim().charAt(0).toUpperCase() || '✦'}
                </span>
                <span className="covers-series__name" title={s.name}>
                  {s.name}
                </span>
                <span className="badge badge--small">
                  {s.book_count} {booksWord(s.book_count)}
                </span>
                <div className="covers-series__actions">
                  <button
                    type="button"
                    className="btn btn--small btn--ghost"
                    disabled={!isElectron}
                    onClick={() => void changeSeriesCover(s)}
                  >
                    {s.cover_image_id != null ? 'Заменить обложку' : 'Загрузить обложку'}
                  </button>
                  {s.cover_image_id != null && (
                    <button
                      type="button"
                      className="btn btn--small btn--ghost"
                      disabled={!isElectron}
                      onClick={() => void removeSeriesCover(s)}
                      title="Снять связь с изображением (файл останется в assets)"
                    >
                      Убрать
                    </button>
                  )}
                </div>
              </div>
              {books.length === 0 ? (
                <p className="placeholder-note covers-series__empty">В серии пока нет книг.</p>
              ) : (
                <div className="covers-books">{books.map(bookRow)}</div>
              )}
            </div>
          );
        })}

        {looseBooks.length > 0 && (
          <div className="covers-series">
            <div className="covers-series__head">
              <span className="covers-series__name">Без серии</span>
              <span className="badge badge--small">
                {looseBooks.length} {booksWord(looseBooks.length)}
              </span>
            </div>
            <div className="covers-books">{looseBooks.map(bookRow)}</div>
          </div>
        )}
      </div>

      {/* Встроенная арт-студия */}
      <StudioScreen embedded libraryVersion={libVersion} onOpenModels={onOpenModels} />

      {dialog === 'series-form' && (
        <SeriesFormDialog onClose={() => setDialog(null)} onSubmit={submitNewSeries} />
      )}
      {dialog === 'book-form' && (
        <BookFormDialog seriesList={seriesList} onClose={() => setDialog(null)} onSubmit={submitNewBook} />
      )}
    </section>
  );
}