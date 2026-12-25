import { useEffect, useMemo, useRef, useState } from 'react';
import {
  copySeriesWorldElementToBook,
  copyWorldElementToSeries,
  createSeriesWorldCategory,
  createSeriesWorldElement,
  createWorldCategory,
  createWorldElement,
  deleteWorldCategory,
  deleteWorldElement,
  getSeriesWorld,
  getWorld,
  pickWorldElementImage,
  readImage,
  removeWorldElementImage,
  renameWorldCategory,
  reorderSeriesWorldElements,
  reorderWorldElements,
  updateWorldElement,
  type BookView,
  type WorldCategoryView,
  type WorldData,
  type WorldElementView
} from '../../api';
import CopyToBookDialog from '../CopyToBookDialog';
import RowMenu from '../RowMenu';
import { ConfirmDialog, FormDialog } from '../structure/StructureDialogs';

// Вкладка «Основы мира» (WP4, ТЗ 5.1.3): категории и элементы мира.
// Элемент: заголовок с инлайн-переименованием (клик — правка, Esc — отмена),
// описание, категория (селект, по умолчанию «Нет»), чекбокс «включать в
// контекст ИИ», изображение (фаза 1 — загрузка файла), drag-сортировка,
// статус «Черновик»/«Готово», кнопки «Развернуть элемент»/«Удалить элемент».

type DragState = { id: number } | null;
type DropHint = { id: number; position: 'before' | 'after' } | null;

interface WorldTabProps {
  book: BookView;
}

export default function WorldTab({ book }: WorldTabProps) {
  const [data, setData] = useState<WorldData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [filterId, setFilterId] = useState<number | 'all'>('all');
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [images, setImages] = useState<Record<number, string>>({}); // imageId → dataUrl

  // Инлайн-переименование заголовка элемента.
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editValue, setEditValue] = useState('');

  // Диалоги: категория (создание/переименование), удаление.
  const [categoryDialog, setCategoryDialog] = useState<{ mode: 'create' } | { mode: 'rename'; category: WorldCategoryView } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'element'; element: WorldElementView } | { kind: 'category'; category: WorldCategoryView } | null>(null);
  // '[v10] Копирование карточек (решение №30)': элемент → книга цикла.
  const [copyEl, setCopyEl] = useState<WorldElementView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Drag-and-drop сортировка (как в WP3): только при фильтре «Все».
  const dragRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState<DragState>(null);
  const [dropHint, setDropHint] = useState<DropHint>(null);
  const bodyTimers = useRef<Map<number, number>>(new Map());

  const bookId = book.id;
  // '[v9] Серийная база знаний': область просмотра — книга или серия.
  const seriesId = book.series_id ?? null;
  const [scope, setScope] = useState<'book' | 'series'>('book');

  const reload = async () => {
    try {
      const w = scope === 'series' && seriesId != null ? await getSeriesWorld(seriesId) : await getWorld(bookId);
      setData(w);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    setData(null);
    setFilterId('all');
    setExpanded(new Set());
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, scope]);

  // Превью изображений элементов (data URL через asset:image).
  useEffect(() => {
    if (!data) return;
    let alive = true;
    for (const el of data.elements) {
      if (!el.image_asset_id || images[el.image_asset_id]) continue;
      readImage(el.image_asset_id)
        .then((url) => {
          if (alive && url) setImages((m) => ({ ...m, [el.image_asset_id as number]: url }));
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const filtered = useMemo(() => {
    if (!data) return [];
    if (filterId === 'all') return data.elements;
    return data.elements.filter((e) => e.category_id === filterId);
  }, [data, filterId]);

  const toggleExpand = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // --- Заголовок: инлайн-переименование (клик — правка, Esc — отмена) ---------
  const startRename = (el: WorldElementView) => {
    setEditingId(el.id);
    setEditValue(el.title);
  };

  const commitRename = async () => {
    if (editingId == null) return;
    const id = editingId;
    setEditingId(null);
    const value = editValue.trim();
    if (!value) {
      setError('Заголовок элемента: укажите название');
      return;
    }
    await run(() => updateWorldElement(id, { title: value }));
  };

  // --- Описание элемента: автосохранение с задержкой --------------------------
  const onBodyChange = (el: WorldElementView, value: string) => {
    setData((d) =>
      d
        ? { ...d, elements: d.elements.map((e) => (e.id === el.id ? { ...e, body: value } : e)) }
        : d
    );
    const timers = bodyTimers.current;
    const prev = timers.get(el.id);
    if (prev) window.clearTimeout(prev);
    timers.set(
      el.id,
      window.setTimeout(() => {
        void updateWorldElement(el.id, { body: value })
          .then(() => reload())
          .catch((e) => setError(e instanceof Error ? e.message : String(e)));
      }, 800)
    );
  };

  // --- Drag-and-drop ------------------------------------------------------------
  const dndEnabled = filterId === 'all';

  const startDrag = (e: React.DragEvent, id: number) => {
    dragRef.current = id;
    setDragging({ id });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `element:${id}`);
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

  const drop = async (e: React.DragEvent, targetId: number) => {
    e.preventDefault();
    e.stopPropagation();
    const draggedId = dragRef.current;
    const hint = dropHint;
    endDrag();
    if (draggedId == null || !hint || draggedId === targetId) return;

    const ids = filtered.map((el) => el.id);
    const from = ids.indexOf(draggedId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    const insertAt = hint.position === 'before' ? to : to + 1;
    ids.splice(insertAt, 0, draggedId);
    // '[v9]' Область сортировки: серия или книга.
    await run(() =>
      scope === 'series' && seriesId != null
        ? reorderSeriesWorldElements(seriesId, ids)
        : reorderWorldElements(bookId, ids)
    );
  };

  // --- Изображение элемента (фаза 1 — загрузка файла) --------------------------
  const onPickImage = (el: WorldElementView) => {
    void run(async () => {
      await pickWorldElementImage(el.id);
    });
  };

  const onRemoveImage = (el: WorldElementView) => {
    void run(() => removeWorldElementImage(el.id));
  };

  // --- Диалоги категорий ---------------------------------------------------------
  const submitCategoryDialog = async (values: Record<string, string>) => {
    if (!categoryDialog) return;
    if (categoryDialog.mode === 'create') {
      // '[v9]' Область категории: серия или книга.
      if (scope === 'series' && seriesId != null) {
        await createSeriesWorldCategory(seriesId, values.name);
      } else {
        await createWorldCategory(bookId, values.name);
      }
    } else {
      await renameWorldCategory(categoryDialog.category.id, values.name);
    }
    await reload();
  };

  const confirmAction = async () => {
    if (!confirm) return;
    if (confirm.kind === 'element') {
      await deleteWorldElement(confirm.element.id);
    } else {
      await deleteWorldCategory(confirm.category.id);
      if (filterId === confirm.category.id) setFilterId('all');
    }
    await reload();
  };

  if (loadError) {
    return (
      <div className="card">
        <p className="library-error">Не удалось загрузить основы мира: {loadError}</p>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="card">
        <p className="placeholder-note">Загрузка основ мира…</p>
      </div>
    );
  }

  return (
    <div className="world">
      <div className="world-toolbar">
        {/* '[v9]' Переключатель области: книга / серия (только если есть серия). */}
        {seriesId != null && (
          <div className="relmap-card__modes" role="radiogroup" aria-label="Область мира">
            {(
              [
                { key: 'book', label: 'Книга' },
                { key: 'series', label: 'Серия' }
              ] as { key: 'book' | 'series'; label: string }[]
            ).map((s) => (
              <button
                key={s.key}
                type="button"
                role="radio"
                aria-checked={scope === s.key}
                className={`relmap-mode${scope === s.key ? ' relmap-mode--active' : ''}`}
                disabled={busy}
                title={
                  s.key === 'series'
                    ? `Мир серии — общий для всех книг цикла «${book.series_name ?? ''}»`
                    : 'Мир этой книги'
                }
                onClick={() => setScope(s.key)}
              >
                {s.label}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="btn btn--accent"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              // '[v9]' Область элемента: серия или книга.
              const el =
                scope === 'series' && seriesId != null
                  ? await createSeriesWorldElement(seriesId, filterId === 'all' ? null : filterId)
                  : await createWorldElement(bookId, filterId === 'all' ? null : filterId);
              setExpanded((prev) => new Set(prev).add(el.id));
            })
          }
        >
          + Добавить элемент
        </button>
        <span className="world-toolbar__hint">
          {scope === 'series'
            ? 'Локации, правила мира и история — общие для всех книг цикла. Включённые элементы попадают в контекст ИИ любой книги серии.'
            : 'Локации, правила мира, история и другие элементы книги. Включённые элементы попадают в контекст ИИ.'}
        </span>
      </div>

      {error && <p className="status-err">{error}</p>}
      {notice && !error && <p className="status-ok">{notice}</p>}

      {/* Фильтр по категориям */}
      <div className="world-categories" role="tablist" aria-label="Категории мира">
        <button
          type="button"
          className={`world-chip${filterId === 'all' ? ' world-chip--active' : ''}`}
          onClick={() => setFilterId('all')}
        >
          Все
          <span className="world-chip__count">{data.elements.length}</span>
        </button>
        {data.categories.map((c) => (
          <span
            key={c.id}
            className={`world-chip-wrap${filterId === c.id ? ' world-chip-wrap--active' : ''}`}
          >
            <button
              type="button"
              className={`world-chip${filterId === c.id ? ' world-chip--active' : ''}`}
              onClick={() => setFilterId(c.id)}
            >
              {c.name}
              <span className="world-chip__count">{c.element_count}</span>
            </button>
            <RowMenu
              label={`Категория: ${c.name}`}
              items={[
                {
                  label: 'Переименовать категорию',
                  onClick: () => setCategoryDialog({ mode: 'rename', category: c })
                },
                {
                  label: 'Удалить категорию',
                  danger: true,
                  onClick: () => setConfirm({ kind: 'category', category: c })
                }
              ]}
            />
          </span>
        ))}
        <button
          type="button"
          className="world-chip world-chip--add"
          onClick={() => setCategoryDialog({ mode: 'create' })}
        >
          + Добавить категорию
        </button>
      </div>

      {/* Элементы мира */}
      {filtered.length === 0 ? (
        <div className="card tree-empty">
          {data.elements.length === 0
            ? 'Элементов мира пока нет. Нажмите «Добавить элемент», чтобы описать локации, правила мира и историю.'
            : 'В этой категории пока нет элементов.'}
        </div>
      ) : (
        <div className="world-list">
          {filtered.map((el) => {
            const isExpanded = expanded.has(el.id);
            const dragClasses = [
              dragging?.id === el.id ? 'world-element--dragging' : '',
              dropHint?.id === el.id && dropHint.position === 'before' ? 'world-element--drop-before' : '',
              dropHint?.id === el.id && dropHint.position === 'after' ? 'world-element--drop-after' : ''
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <article
                key={el.id}
                className={`world-element${isExpanded ? ' world-element--expanded' : ''} ${dragClasses}`}
                draggable={dndEnabled && editingId !== el.id}
                onDragStart={(e) => startDrag(e, el.id)}
                onDragOver={(e) => dragOver(e, el.id)}
                onDrop={(e) => void drop(e, el.id)}
                onDragEnd={endDrag}
              >
                <div className="world-element__head">
                  <span className="world-element__grip" title={dndEnabled ? 'Перетащите для сортировки' : 'Сортировка доступна при фильтре «Все»'}>
                    ⠿
                  </span>
                  {editingId === el.id ? (
                    <input
                      className="input input--small world-element__title-input"
                      autoFocus
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => void commitRename()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitRename();
                        } else if (e.key === 'Escape') {
                          setEditingId(null); // отмена без сохранения
                        }
                      }}
                    />
                  ) : (
                    <h3
                      className="world-element__title"
                      title="Кликните, чтобы переименовать"
                      onClick={() => startRename(el)}
                    >
                      {el.title || 'Без названия'}
                    </h3>
                  )}
                  <button
                    type="button"
                    className={`badge world-element__status${el.is_draft ? '' : ' world-element__status--ready'}`}
                    title="Статус элемента: нажмите, чтобы переключить"
                    disabled={busy}
                    onClick={() => void run(() => updateWorldElement(el.id, { is_draft: !el.is_draft }))}
                  >
                    {el.is_draft ? 'Черновик' : 'Готово'}
                  </button>
                  <span className="world-element__spacer" />
                  <label className="world-element__context" title="Включать элемент в контекст ИИ">
                    <input
                      type="checkbox"
                      checked={el.enabled}
                      disabled={busy}
                      onChange={(e) =>
                        void run(() => updateWorldElement(el.id, { enabled: e.target.checked }))
                      }
                    />
                    <span>в контекст ИИ</span>
                  </label>
                  <button
                    type="button"
                    className="btn btn--small btn--ghost"
                    onClick={() => toggleExpand(el.id)}
                  >
                    {isExpanded ? 'Свернуть элемент' : 'Развернуть элемент'}
                  </button>
                  <RowMenu
                    label={`Элемент: ${el.title}`}
                    items={[
                      { label: isExpanded ? 'Свернуть элемент' : 'Развернуть элемент', onClick: () => toggleExpand(el.id) },
                      { label: 'Переименовать', onClick: () => startRename(el) },
                      // '[v10] Решение №30': копирование карточки между областями.
                      ...(scope === 'book' && seriesId != null
                        ? [
                            {
                              label: 'Скопировать в цикл',
                              onClick: () =>
                                void run(async () => {
                                  const c = await copyWorldElementToSeries(el.id);
                                  setNotice(`Элемент «${c.title}» скопирован в сквозные данные цикла.`);
                                })
                            }
                          ]
                        : []),
                      ...(scope === 'series' && seriesId != null
                        ? [
                            {
                              label: 'Скопировать в книгу…',
                              onClick: () => {
                                setNotice(null);
                                setCopyEl(el);
                              }
                            }
                          ]
                        : []),
                      {
                        label: 'Удалить элемент',
                        danger: true,
                        onClick: () => setConfirm({ kind: 'element', element: el })
                      }
                    ]}
                  />
                </div>

                {isExpanded && (
                  <div className="world-element__body">
                    <div className="world-element__row">
                      <label className="field">
                        <span className="field__label">Категория</span>
                        <select
                          className="input"
                          value={el.category_id ?? ''}
                          disabled={busy}
                          onChange={(e) =>
                            void run(() =>
                              updateWorldElement(el.id, {
                                category_id: e.target.value === '' ? null : Number(e.target.value)
                              })
                            )
                          }
                        >
                          <option value="">Нет</option>
                          {data.categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="world-element__image">
                        <span className="field__label">Изображение элемента</span>
                        <div className="world-element__image-box">
                          {el.image_asset_id && images[el.image_asset_id] ? (
                            <img
                              className="world-element__thumb"
                              src={images[el.image_asset_id]}
                              alt={`Изображение элемента: ${el.title}`}
                            />
                          ) : (
                            <span className="world-element__image-empty">Нет изображения</span>
                          )}
                          <div className="row">
                            <button
                              type="button"
                              className="btn btn--small"
                              disabled={busy}
                              onClick={() => onPickImage(el)}
                            >
                              {el.image_asset_id ? 'Заменить…' : 'Загрузить…'}
                            </button>
                            {el.image_asset_id && (
                              <button
                                type="button"
                                className="btn btn--small btn--danger-ghost"
                                disabled={busy}
                                onClick={() => onRemoveImage(el)}
                              >
                                Удалить
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                    <label className="field">
                      <span className="field__label">Описание</span>
                      <textarea
                        className="input dialog-form__textarea"
                        rows={6}
                        placeholder='Свободное описание элемента мира (локация, правило, событие…)'
                        value={el.body}
                        onChange={(e) => onBodyChange(el, e.target.value)}
                      />
                    </label>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* Диалог категории: создание/переименование */}
      {categoryDialog && (
        <FormDialog
          title={categoryDialog.mode === 'create' ? 'Новая категория' : 'Переименовать категорию'}
          fields={[
            {
              name: 'name',
              label: 'Название категории',
              kind: 'text',
              placeholder: 'Например: Локации, Фракции, История мира',
              value: categoryDialog.mode === 'rename' ? categoryDialog.category.name : ''
            }
          ]}
          submitLabel={categoryDialog.mode === 'create' ? 'Создать' : 'Сохранить'}
          onSubmit={submitCategoryDialog}
          onClose={() => setCategoryDialog(null)}
        />
      )}

      {/* '[v10] Копирование карточек (решение №30)': выбор книги при копировании из цикла */}
      {copyEl && seriesId != null && (
        <CopyToBookDialog
          title="Скопировать элемент мира в книгу"
          itemName={copyEl.title || 'Без названия'}
          seriesId={seriesId}
          currentBookId={bookId}
          busy={busy}
          onPick={(bid) =>
            void run(async () => {
              const c = await copySeriesWorldElementToBook(copyEl.id, bid);
              setNotice(`Элемент «${c.title}» скопирован в книгу.`);
              setCopyEl(null);
            })
          }
          onClose={() => setCopyEl(null)}
        />
      )}

      {/* Подтверждение удаления */}
      {confirm && (
        <ConfirmDialog
          title={confirm.kind === 'element' ? 'Удалить элемент?' : 'Удалить категорию?'}
          message={
            confirm.kind === 'element' ? (
              <>
                Элемент «<b>{confirm.element.title}</b>» будет удалён вместе с изображением.
              </>
            ) : (
              <>
                Категория «<b>{confirm.category.name}</b>» будет удалена. Элементы
                ({confirm.category.element_count}) останутся, их категория станет «Нет».
              </>
            )
          }
          confirmLabel="Удалить"
          danger
          onConfirm={confirmAction}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}