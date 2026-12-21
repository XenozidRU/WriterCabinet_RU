import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { BookView } from '../api';

interface BookCardProps {
  book: BookView;
  /** Data URL обложки; null — обложки нет, undefined — ещё загружается. */
  coverUrl?: string | null;
  onOpen: (book: BookView) => void;
  /** «Продолжить» (WP3): открыть редактор на последней сцене книги. */
  onContinue?: (book: BookView) => void;
  onRename: (book: BookView) => void;
  onCover: (book: BookView) => void;
  onDelete: (book: BookView) => void;
  /** Отладка №5: «Импорт…» в меню для пустой книги (открывает вкладку «Импорт»). */
  onImport?: (book: BookView) => void;
  /** Хвост WP2: «Перенести в серию…» — перенос книги между сериями (IPC book:move). */
  onMove?: (book: BookView) => void;
}

// Карточка книги (ТЗ 5.1.1): обложка, название, серия; меню «⋮» —
// переименование, обложка, удаление. Клик по карточке открывает книгу.
export default function BookCard({ book, coverUrl, onOpen, onContinue, onRename, onCover, onDelete, onImport, onMove }: BookCardProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  // Отладка №1: меню открывалось position:absolute внутри карточки (148 px) и при
  // min-width 180 px уходило левым краем за границу карточки/скролл-контейнера и
  // обрезалось. Теперь меню — position:fixed с координатами от кнопки «⋮» и
  // зажимом в границы окна (не обрезается ни карточкой, ни каруселью).
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);

  // Меню закрывается по клику вне карточки и по Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  // Позиционирование fixed-меню: под кнопкой, с зажимом в окно; при тесноту —
  // вверх от кнопки. При прокрутке/изменении размера окна меню закрывается.
  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuStyle(null);
      return;
    }
    const btn = btnRef.current;
    const menu = menuRef.current;
    if (!btn || !menu) return;
    const place = () => {
      const r = btn.getBoundingClientRect();
      const mw = menu.offsetWidth;
      const mh = menu.offsetHeight;
      const maxLeft = Math.max(8, window.innerWidth - mw - 8);
      const left = Math.min(Math.max(8, r.right - mw), maxLeft);
      let top = r.bottom + 6;
      if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
      setMenuStyle({ position: 'fixed', left, top, right: 'auto', zIndex: 1000 });
    };
    place();
    const close = () => setMenuOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [menuOpen]);

  const letter = book.title.trim().charAt(0).toUpperCase() || 'К';

  return (
    <div className="book-card" ref={boxRef}>
      <button
        type="button"
        className="book-card__cover"
        title={`Открыть: ${book.title}`}
        onClick={() => onOpen(book)}
      >
        {coverUrl ? (
          <img src={coverUrl} alt="" draggable={false} />
        ) : (
          <span className="book-card__letter" aria-hidden="true">
            {letter}
          </span>
        )}
      </button>

      <div className="book-card__info">
        <button type="button" className="book-card__title" title={book.title} onClick={() => onOpen(book)}>
          {book.title}
        </button>
        {book.series_name && <div className="book-card__series" title={book.series_name}>
          Серия: {book.series_name}
        </div>}
        {onContinue && (
          <button
            type="button"
            className="book-card__continue"
            title={`Продолжить: ${book.title}`}
            onClick={() => onContinue(book)}
          >
            Продолжить →
          </button>
        )}
      </div>

      <button
        type="button"
        className="book-card__menu-btn"
        ref={btnRef}
        aria-label={`Действия: ${book.title}`}
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((v) => !v)}
      >
        ⋮
      </button>

      {menuOpen && (
        <div className="menu book-card__menu" ref={menuRef} role="menu" style={menuStyle ?? undefined}>
          <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpen(book); }}>
            Открыть
          </button>
          {onContinue && (
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onContinue(book); }}>
              Продолжить…
            </button>
          )}
          {/* Отладка №5: импорт доступен из меню, если книга пуста (нет глав и сцен). */}
          {onImport && (book.chapter_count ?? 0) === 0 && (book.scene_count ?? 0) === 0 && (
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onImport(book); }}>
              Импорт…
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onRename(book); }}>
            Переименовать…
          </button>
          {/* Хвост WP2: перенос книги между сериями (moveBook в API с WP2, UI — позже). */}
          {onMove && (
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onMove(book); }}>
              Перенести в серию…
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onCover(book); }}>
            {book.cover_image_id ? 'Заменить обложку…' : 'Загрузить обложку…'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu__danger"
            onClick={() => { setMenuOpen(false); onDelete(book); }}
          >
            Удалить…
          </button>
        </div>
      )}
    </div>
  );
}