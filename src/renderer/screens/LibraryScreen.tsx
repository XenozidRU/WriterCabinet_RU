import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  createBook,
  createSeries,
  deleteBook,
  deleteSeries,
  getAppInfo,
  getDbStatus,
  isElectron,
  listLibrary,
  moveBook,
  openDataFolder,
  pickBookCover,
  pickSeriesCover,
  readImage,
  renameBook,
  renameSeries,
  resetSeriesCoverAsset,
  seriesStats,
  type AppInfo,
  type BookView,
  type DbStatus,
  type LibraryData,
  type SeriesStats,
  type SeriesView
} from '../api';
import Dialog from '../components/Dialog';
import BookCard from '../components/BookCard';

type SortMode = 'updated' | 'title' | 'created';

type DialogState =
  | { kind: 'series-form'; series?: SeriesView }
  | { kind: 'book-form'; book?: BookView }
  | { kind: 'delete-series'; series: SeriesView }
  | { kind: 'delete-book'; book: BookView }
  | { kind: 'move-book'; book: BookView }
  | null;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Склонение: 1 книга / 2 книги / 5 книг.
function booksWord(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'книга';
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return 'книги';
  return 'книг';
}

// --- Диалоги -----------------------------------------------------------------

function SeriesFormDialog({
  series,
  onClose,
  onSubmit
}: {
  series?: SeriesView;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(series?.name ?? '');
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
    <Dialog title={series ? 'Переименовать серию' : 'Новая серия'} onClose={onClose}>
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
            {series ? 'Сохранить' : 'Создать серию'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function BookFormDialog({
  book,
  seriesList,
  onClose,
  onSubmit
}: {
  book?: BookView;
  seriesList: SeriesView[];
  onClose: () => void;
  onSubmit: (data: { title: string; seriesId: number | null }) => Promise<void>;
}) {
  const [title, setTitle] = useState(book?.title ?? '');
  const [seriesId, setSeriesId] = useState<string>(book?.series_id != null ? String(book.series_id) : '');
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
    <Dialog title={book ? 'Переименовать книгу' : 'Новая книга'} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span>Название книги</span>
          <input
            className="input"
            autoFocus
            value={title}
            maxLength={200}
            placeholder="Например: «Окно в Союз»"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        {!book && (
          <label className="field">
            <span>Серия (необязательно)</span>
            <select className="input" value={seriesId} onChange={(e) => setSeriesId(e.target.value)}>
              <option value="">Без серии</option>
              {seriesList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {err && <p className="status-err">{err}</p>}
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="btn" disabled={busy || !title.trim()}>
            {book ? 'Сохранить' : 'Создать книгу'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Хвост WP2: перенос книги между сериями (moveBook в API с WP2; UI добавлен позже).
// Селект целевой серии: «Без серии» или любая серия; текущая серия предвыбрана.
function MoveBookDialog({
  book,
  seriesList,
  onClose,
  onSubmit
}: {
  book: BookView;
  seriesList: SeriesView[];
  onClose: () => void;
  onSubmit: (seriesId: number | null) => Promise<void>;
}) {
  const [seriesId, setSeriesId] = useState<string>(book.series_id != null ? String(book.series_id) : '');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await onSubmit(seriesId === '' ? null : Number(seriesId));
    } catch (e2) {
      setErr(errorMessage(e2));
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Перенести книгу «${book.title}»`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span>Серия</span>
          <select className="input" value={seriesId} onChange={(e) => setSeriesId(e.target.value)} autoFocus>
            <option value="">Без серии</option>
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
          <button type="submit" className="btn" disabled={busy}>
            {busy ? 'Перенос…' : 'Перенести'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ConfirmDialog({
  title,
  text,
  confirmLabel,
  onClose,
  onConfirm
}: {
  title: string;
  text: string;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onConfirm();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={title} onClose={onClose}>
      <p className="confirm-text">{text}</p>
      {err && <p className="status-err">{err}</p>}
      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          Отмена
        </button>
        <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void confirm()}>
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

// '[v9] Серийная база знаний': подтверждение удаления серии со счётчиками
// серийных сущностей (персонажи, мир, линии, связи), которые будут удалены.
function DeleteSeriesDialog({
  series,
  onClose,
  onConfirm
}: {
  series: SeriesView;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [stats, setStats] = useState<SeriesStats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    seriesStats(series.id)
      .then((s) => {
        if (alive) setStats(s);
      })
      .catch((e) => {
        if (alive) setErr(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, [series.id]);

  const confirm = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onConfirm();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };

  const total = stats
    ? stats.characters + stats.categories + stats.elements + stats.plotlines + stats.relationships
    : 0;

  return (
    <Dialog title="Удалить серию?" onClose={onClose}>
      <p className="confirm-text">
        Серия «{series.name}» будет удалена. Книги серии сохранятся и станут книгами без серии.
      </p>
      {stats && total > 0 && (
        <p className="confirm-text confirm-text--warn">
          Вместе с серией будут безвозвратно удалены её серийные сущности:{' '}
          {stats.characters > 0 && <>персонажей — {stats.characters}; </>}
          {stats.elements > 0 && <>элементов мира — {stats.elements}; </>}
          {stats.plotlines > 0 && <>сюжетных линий — {stats.plotlines}; </>}
          {stats.relationships > 0 && <>связей — {stats.relationships}.</>}
        </p>
      )}
      {stats && total === 0 && (
        <p className="confirm-text">В серии нет серийных сущностей — удаляется только сама серия.</p>
      )}
      {err && <p className="status-err">{err}</p>}
      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          Отмена
        </button>
        <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void confirm()}>
          Удалить серию
        </button>
      </div>
    </Dialog>
  );
}

// --- Экран -------------------------------------------------------------------

interface LibraryScreenProps {
  onOpenBook: (book: BookView) => void;
  /** WP3: «Продолжить» — открыть редактор на последней сцене книги. */
  onContinueBook: (book: BookView) => void;
  /** Отладка №5: «Импорт…» в меню пустой книги — открыть проект на вкладке «Импорт». */
  onImportBook: (book: BookView) => void;
}

export default function LibraryScreen({ onOpenBook, onContinueBook, onImportBook }: LibraryScreenProps) {
  const [data, setData] = useState<LibraryData | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [status, setStatus] = useState<DbStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortMode>('updated');
  const [dialog, setDialog] = useState<DialogState>(null);
  const [covers, setCovers] = useState<Record<number, string | null>>({});

  const loadDiag = useCallback(async () => {
    try {
      const [i, s] = await Promise.all([getAppInfo(), getDbStatus()]);
      setInfo(i);
      setStatus(s);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!isElectron) return;
    const lib = await listLibrary();
    if (lib) setData(lib);
  }, []);

  useEffect(() => {
    void refresh();
    void loadDiag();
  }, [refresh, loadDiag]);

  // Обложки: загружаем data URL для всех cover_image_id, которых ещё нет в кэше.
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

  // --- Производные списки ---

  const q = query.trim().toLowerCase();
  const matches = (b: BookView) =>
    q === '' || b.title.toLowerCase().includes(q) || (b.series_name ?? '').toLowerCase().includes(q);

  const sortBooks = (books: BookView[]): BookView[] => {
    const arr = [...books];
    if (sortBy === 'title') arr.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
    else if (sortBy === 'created')
      arr.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
    else arr.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
    return arr;
  };

  const filteredBooks = data ? sortBooks(data.books.filter(matches)) : [];
  const visibleSeries = data
    ? data.series.filter((s) => {
        if (q === '') return true;
        if (s.name.toLowerCase().includes(q)) return true;
        return data.books.some((b) => b.series_id === s.id && matches(b));
      })
    : [];
  const isEmptyLibrary = !!data && data.series.length === 0 && data.books.length === 0;

  // --- Действия ---

  const openBook = (book: BookView) => onOpenBook(book);

  const continueSeries = (series: SeriesView) => {
    if (!data) return;
    // data.books отсортированы по updated_at DESC — первая книга серии и есть последняя обновлённая.
    const last = data.books.find((b) => b.series_id === series.id);
    if (last) openBook(last);
  };

  const runAndRefresh = async (fn: () => Promise<unknown>) => {
    await fn();
    await refresh();
    setError(null);
  };

  const submitNewSeries = async (name: string) => {
    await runAndRefresh(() => createSeries(name));
    setDialog(null);
  };

  const submitRenameSeries = async (series: SeriesView, name: string) => {
    await runAndRefresh(() => renameSeries(series.id, name));
    setDialog(null);
  };

  const submitNewBook = async (input: { title: string; seriesId: number | null }) => {
    await runAndRefresh(() => createBook(input));
    setDialog(null);
  };

  const submitRenameBook = async (book: BookView, title: string) => {
    await runAndRefresh(() => renameBook(book.id, title));
    setDialog(null);
  };

  // Хвост WP2: перенос книги в серию / из серии (seriesId = null — «Без серии»).
  const submitMoveBook = async (book: BookView, seriesId: number | null) => {
    await runAndRefresh(() => moveBook(book.id, seriesId));
    setDialog(null);
  };

  const confirmDeleteSeries = async (series: SeriesView) => {
    await runAndRefresh(() => deleteSeries(series.id));
    setDialog(null);
  };

  const confirmDeleteBook = async (book: BookView) => {
    await runAndRefresh(() => deleteBook(book.id));
    setDialog(null);
  };

  const changeCover = async (book: BookView) => {
    try {
      const res = await pickBookCover(book.id);
      if (res) {
        setCovers((prev) => ({ ...prev, [res.imageId]: res.dataUrl }));
        await refresh();
      }
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  // WP13: обложка серии — загрузка файла (замена прежней обложки).
  const changeSeriesCover = async (s: SeriesView) => {
    try {
      const res = await pickSeriesCover(s.id);
      if (res) {
        setCovers((prev) => ({ ...prev, [res.imageId]: res.dataUrl }));
        await refresh();
      }
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  // WP13: сброс обложки серии (файл остаётся на диске, связь снимается).
  const removeSeriesCover = async (s: SeriesView) => {
    try {
      await resetSeriesCoverAsset(s.id);
      await refresh();
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const coverOf = (b: { cover_image_id: number | null }) =>
    b.cover_image_id == null ? null : covers[b.cover_image_id] ?? null;

  const cardProps = (book: BookView) => ({
    book,
    coverUrl: coverOf(book),
    onOpen: openBook,
    onContinue: onContinueBook,
    onImport: onImportBook,
    onRename: (b: BookView) => setDialog({ kind: 'book-form', book: b }),
    onMove: (b: BookView) => setDialog({ kind: 'move-book', book: b }),
    onCover: (b: BookView) => void changeCover(b),
    onDelete: (b: BookView) => setDialog({ kind: 'delete-book', book: b })
  });

  // --- Разметка ---

  return (
    <section className="screen screen--library">
      <div className="library-head">
        <div>
          <h1>Мои книги</h1>
          <p className="screen__subtitle">Серии и книги — ТЗ 5.1.1 (WP2)</p>
        </div>
        <div className="library-head__actions">
          <button
            type="button"
            className="btn btn--ghost"
            disabled={!isElectron}
            onClick={() => setDialog({ kind: 'series-form' })}
          >
            Новая серия
          </button>
          <button
            type="button"
            className="btn"
            disabled={!isElectron}
            onClick={() => setDialog({ kind: 'book-form' })}
          >
            Новая книга
          </button>
        </div>
      </div>

      {!isElectron && (
        <div className="banner banner--warn">
          Запуск без оболочки Electron: доступ к системе и БД недоступен.
          Выполните <code>npm run dev</code> или <code>npm run start</code>.
        </div>
      )}

      {isElectron && (
        <div className="library-toolbar">
          <input
            className="input library-toolbar__search"
            type="search"
            placeholder="Поиск: название книги или серии…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Поиск по библиотеке"
          />
          <select
            className="input library-toolbar__sort"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortMode)}
            aria-label="Сортировка книг"
          >
            <option value="updated">Сначала обновлённые</option>
            <option value="title">По названию (А–Я)</option>
            <option value="created">Сначала новые</option>
          </select>
        </div>
      )}

      {error && <p className="status-err library-error">Ошибка: {error}</p>}

      {data === null && isElectron && <p className="placeholder-note">Загрузка библиотеки…</p>}

      {data && isEmptyLibrary && q === '' && (
        <div className="card library-empty">
          <h2>Библиотека пуста</h2>
          <p className="placeholder-note">
            Создайте первую книгу или серию — и она появится здесь. Обложку книги можно загрузить
            в меню карточки («⋮» → «Загрузить обложку…»).</p>
          <div className="row">
            <button type="button" className="btn" onClick={() => setDialog({ kind: 'book-form' })}>
              Новая книга
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => setDialog({ kind: 'series-form' })}
            >
              Новая серия
            </button>
          </div>
        </div>
      )}

      {data && !isEmptyLibrary && visibleSeries.length === 0 && filteredBooks.length === 0 && (
        <p className="placeholder-note">По запросу «{query}» ничего не найдено.</p>
      )}

      {visibleSeries.map((s) => {
        const sBooks = filteredBooks.filter((b) => b.series_id === s.id);
        const lastBook = data?.books.find((b) => b.series_id === s.id) ?? null;
        const sCover = coverOf(s);
        return (
          <section className="lib-series" key={s.id}>
            <div className="lib-series__head">
              {/* WP13: обложка серии — миниатюра или буква-заглушка. */}
              <span className="lib-series__cover" aria-hidden="true">
                {sCover ? <img src={sCover} alt="" /> : s.name.trim().charAt(0).toUpperCase() || '✦'}
              </span>
              <h2 title={s.name}>{s.name}</h2>
              <span className="badge">
                {s.book_count} {booksWord(s.book_count)}
              </span>
              <div className="lib-series__actions">
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={!lastBook}
                  title={lastBook ? `Открыть последнюю книгу: ${lastBook.title}` : 'В серии пока нет книг'}
                  onClick={() => lastBook && openBook(lastBook)}
                >
                  Продолжить
                </button>
                <button
                  type="button"
                  className="btn btn--small btn--ghost"
                  onClick={() => setDialog({ kind: 'series-form', series: s })}
                >
                  Переименовать
                </button>
                {/* WP13: загрузка/замена обложки серии. */}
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
                    title="Связь серии с обложкой снимается; файл остаётся на диске"
                    onClick={() => void removeSeriesCover(s)}
                  >
                    Убрать обложку
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--small btn--ghost btn--danger-ghost"
                  onClick={() => setDialog({ kind: 'delete-series', series: s })}
                >
                  Удалить
                </button>
              </div>
            </div>
            <div className="carousel">
              {sBooks.map((b) => (
                <BookCard key={b.id} {...cardProps(b)} />
              ))}
            </div>
          </section>
        );
      })}

      {data && filteredBooks.length > 0 && (
        <section className="lib-series">
          <div className="lib-series__head">
            <h2>Все книги</h2>
            <span className="badge">
              {filteredBooks.length} {booksWord(filteredBooks.length)}
            </span>
          </div>
          <div className="books-grid">
            {filteredBooks.map((b) => (
              <BookCard key={b.id} {...cardProps(b)} />
            ))}
          </div>
        </section>
      )}

      {/* Диагностика этапа 0 (критерий S0.2) — свёрнута, но доступна. */}
      <details className="card library-diag">
        <summary>Система и база данных — диагностика</summary>
        <dl className="kv">
          <dt>Версия приложения</dt>
          <dd>{info ? info.version : '…'}</dd>
          <dt>Electron / Node</dt>
          <dd>{info ? `${info.electron} / ${info.node}` : '…'}</dd>
          <dt>Папка данных</dt>
          <dd><code>{info?.userData ?? '…'}</code></dd>
          <dt>Файл БД</dt>
          <dd><code>{status?.ok ? status.path : 'недоступна'}</code></dd>
          <dt>Схема БД</dt>
          <dd>
            v{status?.schemaVersion} (user_version = {status?.userVersion})
          </dd>
          <dt>Таблицы / триггеры</dt>
          <dd>{status?.ok ? `${status.tables} / ${status.triggers}` : '…'}</dd>
          <dt>Режим журнала</dt>
          <dd>{status?.ok ? status.journalMode : '…'}</dd>
        </dl>
        {status && !status.ok && <p className="status-err">БД: {status.error}</p>}
        <div className="row">
          <button type="button" className="btn btn--small" onClick={() => void loadDiag()}>
            Обновить
          </button>
          <button
            type="button"
            className="btn btn--small btn--ghost"
            onClick={openDataFolder}
            disabled={!isElectron}
          >
            Открыть папку данных
          </button>
        </div>
      </details>

      {/* Диалоги WP2 */}
      {dialog?.kind === 'series-form' && (
        <SeriesFormDialog
          series={dialog.series}
          onClose={() => setDialog(null)}
          onSubmit={(name) =>
            dialog.series ? submitRenameSeries(dialog.series, name) : submitNewSeries(name)
          }
        />
      )}
      {dialog?.kind === 'book-form' && (
        <BookFormDialog
          book={dialog.book}
          seriesList={data?.series ?? []}
          onClose={() => setDialog(null)}
          onSubmit={(input) =>
            dialog.book ? submitRenameBook(dialog.book, input.title) : submitNewBook(input)
          }
        />
      )}
      {dialog?.kind === 'delete-series' && (
        <DeleteSeriesDialog
          series={dialog.series}
          onClose={() => setDialog(null)}
          onConfirm={() => confirmDeleteSeries(dialog.series)}
        />
      )}
      {dialog?.kind === 'delete-book' && (
        <ConfirmDialog
          title="Удалить книгу?"
          text={`Книга «${dialog.book.title}» и все её данные (концепция, мир, персонажи, структура, сцены) будут удалены безвозвратно.`}
          confirmLabel="Удалить книгу"
          onClose={() => setDialog(null)}
          onConfirm={() => confirmDeleteBook(dialog.book)}
        />
      )}
      {dialog?.kind === 'move-book' && (
        <MoveBookDialog
          book={dialog.book}
          seriesList={data?.series ?? []}
          onClose={() => setDialog(null)}
          onSubmit={(seriesId) => submitMoveBook(dialog.book, seriesId)}
        />
      )}
    </section>
  );
}