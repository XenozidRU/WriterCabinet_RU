import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BookView, StructureTree, PlotlineLeaf, ActLeaf, ChapterLeaf, SceneLeaf, KeyPointView, SeriesPlotlineView } from '../../api';
import * as api from '../../api';
import CopyToBookDialog from '../CopyToBookDialog';
import { FormDialog, ConfirmDialog } from './StructureDialogs';
import VersionsDialog from '../VersionsDialog';
import RowMenu from '../RowMenu';
import { formatK } from '../../format';

// Вкладка «Структура истории» (ТЗ 5.1.5, WP3).
// Дерево: сюжетная линия → акт → глава → сцена + ключевые точки («вехи»)
// внутри глав. Порядок меняется перетаскиванием (sort_order), вехи можно
// переносить между главами — вместе с ними меняется сюжетная линия.

type DragKind = 'plotline' | 'act' | 'chapter' | 'scene' | 'key_point';

interface DragItem {
  kind: DragKind;
  id: number;
  parentId: number;
}

interface DropHint {
  id: number;
  position: 'before' | 'after';
}

type DialogState =
  | { kind: 'plotline-new' }
  | { kind: 'plotline-edit'; item: PlotlineLeaf }
  | { kind: 'series-plotline-new' }
  | { kind: 'series-plotline-edit'; item: SeriesPlotlineView }
  | { kind: 'act-new'; plotlineId: number }
  | { kind: 'act-edit'; item: ActLeaf }
  | { kind: 'chapter-new'; actId: number }
  | { kind: 'chapter-edit'; item: ChapterLeaf }
  | { kind: 'scene-new'; chapterId: number }
  | { kind: 'scene-edit'; item: SceneLeaf }
  | { kind: 'kp-new'; chapterId: number }
  | { kind: 'kp-edit'; item: KeyPointView }
  | { kind: 'scene-move'; sceneId: number; sceneTitle: string }
  | { kind: 'versions'; sceneId: number; sceneTitle: string }
  | {
      kind: 'delete';
      title: string;
      message: string;
      run: () => Promise<void>;
    }
  | null;

function formatUtc(value: string): string {
  try {
    return new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z').toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return value;
  }
}

// Список id без элемента, затем вставка элемента перед/после цели.
function insertAt(list: number[], itemId: number, targetId: number, position: 'before' | 'after'): number[] {
  const without = list.filter((x) => x !== itemId);
  const idx = without.indexOf(targetId);
  if (idx === -1) return without;
  without.splice(position === 'before' ? idx : idx + 1, 0, itemId);
  return without;
}

// Контекстное меню — общий компонент components/RowMenu.tsx.

// '[v10] Копирование карточек (решение №30)': нормализация имени для затенения
// серийного события книжным-тёзкой (реестр, Ё→Е, пробелы — как в main).
function normKey(value: string): string {
  return String(value ?? '')
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

interface StructureTabProps {
  book: BookView;
  /** «Просмотреть текст» — открыть редактор на сцене. */
  onOpenScene: (sceneId: number) => void;
}

export default function StructureTab({ book, onOpenScene }: StructureTabProps) {
  const [tree, setTree] = useState<StructureTree | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showKeyPoints, setShowKeyPoints] = useState(true);
  const [dialog, setDialog] = useState<DialogState>(null);

  // '[v9] Серийная база знаний': сквозные сюжетные линии серии (без актов).
  const seriesId = book.series_id ?? null;
  const [seriesPlotlines, setSeriesPlotlines] = useState<SeriesPlotlineView[]>([]);
  // '[v10] Копирование карточек (решение №30)': событие цикла → книга.
  const [copySeriesPl, setCopySeriesPl] = useState<SeriesPlotlineView | null>(null);

  const dragRef = useRef<DragItem | null>(null);
  const [dragging, setDragging] = useState<DragItem | null>(null);
  const [dropHint, setDropHint] = useState<DropHint | null>(null);
  const initializedRef = useRef(false);

  const reload = useCallback(async () => {
    try {
      const t = await api.getTree(book.id);
      setTree(t);
      setError(null);
      if (t && !initializedRef.current) {
        // Первый показ — раскрываем всё.
        const keys = new Set<string>();
        for (const pl of t.plotlines) {
          keys.add(`pl:${pl.id}`);
          for (const act of pl.acts) {
            keys.add(`act:${act.id}`);
            for (const ch of act.chapters) keys.add(`ch:${ch.id}`);
          }
        }
        setExpanded(keys);
        initializedRef.current = true;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [book.id]);

  useEffect(() => {
    initializedRef.current = false;
    setLoading(true);
    void reload();
  }, [reload]);

  // '[v9]' Загрузка сквозных сюжетных линий серии (если серия есть).
  const reloadSeries = useCallback(async () => {
    if (seriesId == null) {
      setSeriesPlotlines([]);
      return;
    }
    try {
      const pls = await api.listSeriesPlotlines(seriesId);
      setSeriesPlotlines(pls);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [seriesId]);

  useEffect(() => {
    void reloadSeries();
  }, [reloadSeries]);

  // '[v10] Копирование карточек (решение №30)': книги цикла для копирования
  // серийного события; выбор — в диалоге CopyToBookDialog.
  const doCopyPlotlineToSeries = async (pl: PlotlineLeaf) => {
    try {
      await api.copyPlotlineToSeries(pl.id);
      setError(null);
      await reloadSeries();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const doCopySeriesPlotlineToBook = async (pl: SeriesPlotlineView, targetBookId: number) => {
    try {
      await api.copySeriesPlotlineToBook(pl.id, targetBookId);
      setCopySeriesPl(null);
      setError(null);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // «Развернуть всё / Свернуть всё» (план WP3, вехи).
  const allKeys = useMemo(() => {
    const keys = new Set<string>();
    if (!tree) return keys;
    for (const pl of tree.plotlines) {
      keys.add(`pl:${pl.id}`);
      for (const act of pl.acts) {
        keys.add(`act:${act.id}`);
        for (const ch of act.chapters) keys.add(`ch:${ch.id}`);
      }
    }
    return keys;
  }, [tree]);
  const everythingExpanded = allKeys.size > 0 && [...allKeys].every((k) => expanded.has(k));
  const toggleExpandAll = () => setExpanded(everythingExpanded ? new Set() : new Set(allKeys));

  // --- Drag-and-drop ---------------------------------------------------------

  const startDrag = (e: React.DragEvent, item: DragItem) => {
    dragRef.current = item;
    setDragging(item);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `${item.kind}:${item.id}`);
  };

  const endDrag = () => {
    dragRef.current = null;
    setDragging(null);
    setDropHint(null);
  };

  // Разрешён ли бросок данного элемента на строку данного типа.
  const canDrop = (target: { kind: DragKind; id: number; parentId: number }): boolean => {
    const d = dragRef.current;
    if (!d || d.id === target.id) return false;
    switch (d.kind) {
      case 'plotline':
        return target.kind === 'plotline';
      case 'act':
        return target.kind === 'act' && d.parentId === target.parentId;
      case 'chapter':
        return target.kind === 'chapter' && d.parentId === target.parentId;
      case 'scene':
        return target.kind === 'scene' || (target.kind === 'chapter' && d.parentId !== target.id);
      case 'key_point':
        return target.kind === 'key_point' || (target.kind === 'chapter' && d.parentId !== target.id);
      default:
        return false;
    }
  };

  const dragOver = (e: React.DragEvent, target: { kind: DragKind; id: number; parentId: number }) => {
    if (!canDrop(target)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    setDropHint({ id: target.id, position });
  };

  const chapterSceneIds = (chapterId: number): number[] => {
    for (const pl of tree?.plotlines ?? [])
      for (const act of pl.acts)
        for (const ch of act.chapters) if (ch.id === chapterId) return ch.scenes.map((s) => s.id);
    return [];
  };

  const drop = async (e: React.DragEvent, target: { kind: DragKind; id: number; parentId: number }) => {
    if (!canDrop(target)) return;
    e.preventDefault();
    e.stopPropagation();
    const d = dragRef.current;
    const hint = dropHint;
    endDrag();
    if (!d || !hint) return;

    try {
      if (d.kind === 'plotline') {
        const ids = insertAt((tree?.plotlines ?? []).map((p) => p.id), d.id, target.id, hint.position);
        await api.reorderPlotlines(book.id, ids);
      } else if (d.kind === 'act') {
        const ids = insertAt(
          (tree?.plotlines ?? []).find((p) => p.id === d.parentId)?.acts.map((a) => a.id) ?? [],
          d.id,
          target.id,
          hint.position
        );
        await api.reorderActs(d.parentId, ids);
      } else if (d.kind === 'chapter') {
        const ids = insertAt(
          (tree?.plotlines ?? [])
            .flatMap((p) => p.acts)
            .find((a) => a.id === d.parentId)?.chapters.map((c) => c.id) ?? [],
          d.id,
          target.id,
          hint.position
        );
        await api.reorderChapters(d.parentId, ids);
      } else if (d.kind === 'scene') {
        if (target.kind === 'scene') {
          if (d.parentId === target.parentId) {
            await api.reorderScenes(d.parentId, insertAt(chapterSceneIds(d.parentId), d.id, target.id, hint.position));
          } else {
            await api.moveScene(d.id, target.parentId);
            await api.reorderScenes(target.parentId, insertAt(chapterSceneIds(target.parentId), d.id, target.id, hint.position));
          }
        } else {
          // Бросок на главу — перенести сцену в конец главы.
          await api.moveScene(d.id, target.id);
        }
      } else if (d.kind === 'key_point') {
        if (target.kind === 'key_point') {
          if (d.parentId === target.parentId) {
            const kpIds = (tree?.plotlines ?? [])
              .flatMap((p) => p.acts)
              .flatMap((a) => a.chapters)
              .find((c) => c.id === d.parentId)?.key_points.map((k) => k.id) ?? [];
            await api.reorderKeyPoints(d.parentId, insertAt(kpIds, d.id, target.id, hint.position));
          } else {
            await api.moveKeyPoint(d.id, target.parentId);
            const kpIds = (tree?.plotlines ?? [])
              .flatMap((p) => p.acts)
              .flatMap((a) => a.chapters)
              .find((c) => c.id === target.parentId)?.key_points.map((k) => k.id) ?? [];
            await api.reorderKeyPoints(target.parentId, insertAt(kpIds, d.id, target.id, hint.position));
          }
        } else {
          await api.moveKeyPoint(d.id, target.id);
        }
      }
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // --- Диалоги ----------------------------------------------------------------

  const allPlotlines = useMemo(
    () =>
      (tree?.plotlines ?? []).map((p) => ({ value: String(p.id), label: p.name })),
    [tree]
  );

  const allChapters = useMemo(() => {
    const list: { value: string; label: string }[] = [];
    for (const pl of tree?.plotlines ?? [])
      for (const act of pl.acts) for (const ch of act.chapters)
        list.push({ value: String(ch.id), label: `${pl.name} → ${act.name} → ${ch.title}` });
    return list;
  }, [tree]);

  const renderDialog = () => {
    if (!dialog) return null;
    const close = () => setDialog(null);

    switch (dialog.kind) {
      case 'plotline-new':
        return (
          <FormDialog
            key="pl-new"
            title="Новое событие"
            submitLabel="Создать"
            fields={[
              { name: 'name', label: 'Название', kind: 'text', value: '', placeholder: 'Например: похищение героя…', hint: 'Оставьте пустым — имя будет создано автоматически' },
              { name: 'description', label: 'Описание', kind: 'textarea', value: '', placeholder: 'Суть события, конфликт, участники' }
            ]}
            onSubmit={async (v) => {
              await api.createPlotline(book.id, v.name, v.description);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'plotline-edit':
        return (
          <FormDialog
            key={`pl-edit-${dialog.item.id}`}
            title="Событие"
            submitLabel="Сохранить"
            fields={[
              { name: 'name', label: 'Название', kind: 'text', value: dialog.item.name },
              { name: 'description', label: 'Описание', kind: 'textarea', value: dialog.item.description ?? '' }
            ]}
            onSubmit={async (v) => {
              await api.updatePlotline(dialog.item.id, v.name, v.description);
              await reload();
            }}
            onClose={close}
          />
        );
      // '[v9] Серийная база знаний': сквозные линии серии (без актов).
      case 'series-plotline-new':
        return (
          <FormDialog
            key="s-pl-new"
            title="Новое событие цикла"
            submitLabel="Создать"
            fields={[
              { name: 'name', label: 'Название', kind: 'text', value: '', placeholder: 'Например: сквозное событие цикла…', hint: 'Оставьте пустым — имя будет создано автоматически' },
              { name: 'description', label: 'Описание', kind: 'textarea', value: '', placeholder: 'Суть события, конфликт, участники', hint: 'Событие цикла видно в контексте ИИ всех книг цикла' }
            ]}
            onSubmit={async (v) => {
              if (seriesId != null) await api.createSeriesPlotline(seriesId, v.name, v.description);
              await reloadSeries();
            }}
            onClose={close}
          />
        );
      case 'series-plotline-edit':
        return (
          <FormDialog
            key={`s-pl-edit-${dialog.item.id}`}
            title="Событие цикла"
            submitLabel="Сохранить"
            fields={[
              { name: 'name', label: 'Название', kind: 'text', value: dialog.item.name },
              { name: 'description', label: 'Описание', kind: 'textarea', value: dialog.item.description ?? '' }
            ]}
            onSubmit={async (v) => {
              await api.updatePlotline(dialog.item.id, v.name, v.description);
              await reloadSeries();
            }}
            onClose={close}
          />
        );
      case 'act-new':
        return (
          <FormDialog
            key="act-new"
            title="Новый акт"
            submitLabel="Создать"
            fields={[
              { name: 'name', label: 'Название', kind: 'text', value: '', placeholder: 'Акт 1…', hint: 'Оставьте пустым — имя будет создано автоматически' }
            ]}
            onSubmit={async (v) => {
              await api.createAct(dialog.plotlineId, v.name);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'act-edit':
        return (
          <FormDialog
            key={`act-edit-${dialog.item.id}`}
            title="Акт"
            submitLabel="Сохранить"
            fields={[{ name: 'name', label: 'Название', kind: 'text', value: dialog.item.name }]}
            onSubmit={async (v) => {
              await api.updateAct(dialog.item.id, v.name);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'chapter-new':
        return (
          <FormDialog
            key="ch-new"
            title="Новая глава"
            submitLabel="Создать"
            fields={[
              { name: 'title', label: 'Название', kind: 'text', value: '', placeholder: 'Глава 1…', hint: 'Оставьте пустым — имя будет создано автоматически' },
              { name: 'synopsis', label: 'Синопсис', kind: 'textarea', value: '', placeholder: 'Краткое содержание главы' }
            ]}
            onSubmit={async (v) => {
              await api.createChapter(dialog.actId, v.title, v.synopsis);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'chapter-edit':
        return (
          <FormDialog
            key={`ch-edit-${dialog.item.id}`}
            title="Глава"
            submitLabel="Сохранить"
            fields={[
              { name: 'title', label: 'Название', kind: 'text', value: dialog.item.title },
              { name: 'synopsis', label: 'Синопсис', kind: 'textarea', value: dialog.item.synopsis ?? '' }
            ]}
            onSubmit={async (v) => {
              await api.updateChapter(dialog.item.id, v.title, v.synopsis);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'scene-new':
        return (
          <FormDialog
            key="scene-new"
            title="Новая сцена"
            submitLabel="Создать"
            fields={[
              { name: 'title', label: 'Название', kind: 'text', value: '', placeholder: 'Сцена 1…', hint: 'Оставьте пустым — имя будет создано автоматически' },
              { name: 'synopsis', label: 'Синопсис', kind: 'textarea', value: '', placeholder: 'Что происходит в сцене' }
            ]}
            onSubmit={async (v) => {
              await api.createScene(dialog.chapterId, v.title, v.synopsis);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'scene-edit':
        return (
          <FormDialog
            key={`scene-edit-${dialog.item.id}`}
            title="Сцена"
            submitLabel="Сохранить"
            fields={[
              { name: 'title', label: 'Название', kind: 'text', value: dialog.item.title },
              { name: 'synopsis', label: 'Синопсис', kind: 'textarea', value: dialog.item.synopsis ?? '' }
            ]}
            onSubmit={async (v) => {
              await api.updateScene(dialog.item.id, v.title, v.synopsis);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'kp-new':
        return (
          <FormDialog
            key="kp-new"
            title="Ключевая точка"
            submitLabel="Создать"
            fields={[
              { name: 'title', label: 'Название', kind: 'text', value: '', placeholder: 'Веха 1…', hint: 'Оставьте пустым — имя будет создано автоматически' },
              { name: 'description', label: 'Описание', kind: 'textarea', value: '', placeholder: 'Что меняется после этой точки' },
              { name: 'plotline', label: 'Событие', kind: 'select', value: '', options: allPlotlines }
            ]}
            onSubmit={async (v) => {
              if (!v.plotline) throw new Error('Выберите событие');
              await api.createKeyPoint(dialog.chapterId, Number(v.plotline), v.title, v.description);
              await reload();
            }}
            onClose={close}
          />
        );
      case 'kp-edit':
        return (
          <FormDialog
            key={`kp-edit-${dialog.item.id}`}
            title="Ключевая точка"
            submitLabel="Сохранить"
            fields={[
              { name: 'title', label: 'Название', kind: 'text', value: dialog.item.title },
              { name: 'description', label: 'Описание', kind: 'textarea', value: dialog.item.description ?? '' },
              {
                name: 'plotline',
                label: 'Событие',
                kind: 'select',
                value: String(dialog.item.plotline_id),
                options: allPlotlines
              }
            ]}
            onSubmit={async (v) => {
              await api.updateKeyPoint(dialog.item.id, v.title, v.description, Number(v.plotline));
              await reload();
            }}
            onClose={close}
          />
        );
      case 'scene-move':
        return (
          <FormDialog
            key="scene-move"
            title={`Встроить сцену «${dialog.sceneTitle}» в сюжет`}
            submitLabel="Перенести"
            fields={[
              {
                name: 'chapter',
                label: 'Целевая глава',
                kind: 'select',
                value: '',
                options: allChapters,
                hint: 'Сцена будет добавлена в конец выбранной главы'
              }
            ]}
            onSubmit={async (v) => {
              if (!v.chapter) throw new Error('Выберите главу');
              await api.moveScene(dialog.sceneId, Number(v.chapter));
              await reload();
            }}
            onClose={close}
          />
        );
      case 'versions':
        return (
          <VersionsDialog
            sceneId={dialog.sceneId}
            sceneTitle={dialog.sceneTitle}
            onClose={close}
            onRestored={() => void reload()}
          />
        );
      case 'delete':
        return (
          <ConfirmDialog
            key="delete"
            title={dialog.title}
            message={dialog.message}
            confirmLabel="Удалить"
            danger
            onConfirm={dialog.run}
            onClose={close}
          />
        );
      default:
        return null;
    }
  };

  // --- Рендер дерева ----------------------------------------------------------

  const dropClass = (id: number): string => {
    if (!dropHint || dropHint.id !== id) return '';
    return dropHint.position === 'before' ? ' tree-row--drop-before' : ' tree-row--drop-after';
  };

  const draggingClass = (item: DragItem): string =>
    dragging && dragging.id === item.id ? ' tree-row--dragging' : '';

  const renderScene = (scene: SceneLeaf, index: number) => (
    <div
      key={`scene-${scene.id}`}
      className={`tree-row tree-row--scene${dropClass(scene.id)}${draggingClass({ kind: 'scene', id: scene.id, parentId: scene.chapter_id })}`}
      draggable
      onDragStart={(e) => startDrag(e, { kind: 'scene', id: scene.id, parentId: scene.chapter_id })}
      onDragEnd={endDrag}
      onDragOver={(e) => dragOver(e, { kind: 'scene', id: scene.id, parentId: scene.chapter_id })}
      onDrop={(e) => drop(e, { kind: 'scene', id: scene.id, parentId: scene.chapter_id })}
    >
      <span className="tree-row__num" aria-hidden="true">
        {index + 1}
      </span>
      <span className="tree-row__title" title={scene.title}>
        {scene.title}
      </span>
      <span className="tree-row__meta tree-row__meta--grow" title={scene.preview ?? ''}>
        {scene.preview || '— пусто —'}
      </span>
      <span className="tree-row__stats">{formatK(scene.char_count)} зн.</span>
      <RowMenu
        label={scene.title}
        items={[
          { label: 'Просмотреть текст', onClick: () => onOpenScene(scene.id) },
          { label: 'Изменить…', onClick: () => setDialog({ kind: 'scene-edit', item: scene }) },
          { label: 'Встроить в сюжет…', onClick: () => setDialog({ kind: 'scene-move', sceneId: scene.id, sceneTitle: scene.title }) },
          { label: 'История версий…', onClick: () => setDialog({ kind: 'versions', sceneId: scene.id, sceneTitle: scene.title }) },
          {
            label: 'Удалить…',
            danger: true,
            onClick: () =>
              setDialog({
                kind: 'delete',
                title: 'Удалить сцену?',
                message: `Сцена «${scene.title}» и все её версии будут удалены. Это действие необратимо.`,
                run: async () => {
                  await api.deleteScene(scene.id);
                  await reload();
                }
              })
          }
        ]}
      />
    </div>
  );

  const renderKeyPoint = (kp: KeyPointView) => (
    <div
      key={`kp-${kp.id}`}
      className={`tree-row tree-row--kp${dropClass(kp.id)}${draggingClass({ kind: 'key_point', id: kp.id, parentId: kp.chapter_id })}`}
      draggable
      onDragStart={(e) => startDrag(e, { kind: 'key_point', id: kp.id, parentId: kp.chapter_id })}
      onDragEnd={endDrag}
      onDragOver={(e) => dragOver(e, { kind: 'key_point', id: kp.id, parentId: kp.chapter_id })}
      onDrop={(e) => drop(e, { kind: 'key_point', id: kp.id, parentId: kp.chapter_id })}
    >
      <span className="tree-row__icon" aria-hidden="true">
        ◆
      </span>
      <span className="tree-row__title" title={kp.title}>
        {kp.title}
      </span>
      {kp.plotline_name && <span className="badge badge--small">{kp.plotline_name}</span>}
      <span className="tree-row__meta tree-row__meta--grow" title={kp.description ?? ''}>
        {kp.description ?? ''}
      </span>
      <RowMenu
        label={kp.title}
        items={[
          { label: 'Изменить…', onClick: () => setDialog({ kind: 'kp-edit', item: kp }) },
          {
            label: 'Удалить…',
            danger: true,
            onClick: () =>
              setDialog({
                kind: 'delete',
                title: 'Удалить ключевую точку?',
                message: `Ключевая точка «${kp.title}» будет удалена.`,
                run: async () => {
                  await api.deleteKeyPoint(kp.id);
                  await reload();
                }
              })
          }
        ]}
      />
    </div>
  );

  const renderChapter = (chapter: ChapterLeaf) => {
    const open = expanded.has(`ch:${chapter.id}`);
    return (
      <div key={`ch-${chapter.id}`} className="tree-branch">
        <div
          className={`tree-row tree-row--chapter${dropClass(chapter.id)}${draggingClass({ kind: 'chapter', id: chapter.id, parentId: chapter.act_id })}`}
          draggable
          onDragStart={(e) => startDrag(e, { kind: 'chapter', id: chapter.id, parentId: chapter.act_id })}
          onDragEnd={endDrag}
          onDragOver={(e) => dragOver(e, { kind: 'chapter', id: chapter.id, parentId: chapter.act_id })}
          onDrop={(e) => drop(e, { kind: 'chapter', id: chapter.id, parentId: chapter.act_id })}
        >
          <button
            type="button"
            className="tree-row__expander"
            aria-expanded={open}
            aria-label={open ? 'Свернуть главу' : 'Развернуть главу'}
            onClick={() => toggle(`ch:${chapter.id}`)}
          >
            {open ? '▼' : '▶'}
          </button>
          <span className="tree-row__title" title={chapter.title}>
            {chapter.title}
          </span>
          <span className="tree-row__stats">
            {chapter.scene_count} сц. · {formatK(chapter.char_count)} зн.
          </span>
          <button
            type="button"
            className="btn btn--small btn--ghost"
            onClick={(e) => {
              e.stopPropagation();
              setDialog({ kind: 'scene-new', chapterId: chapter.id });
            }}
          >
            + Сцена
          </button>
          {showKeyPoints && (
            <button
              type="button"
              className="btn btn--small btn--ghost"
              onClick={(e) => {
                e.stopPropagation();
                setDialog({ kind: 'kp-new', chapterId: chapter.id });
              }}
            >
              + Веха
            </button>
          )}
          <RowMenu
            label={chapter.title}
            items={[
              { label: 'Изменить…', onClick: () => setDialog({ kind: 'chapter-edit', item: chapter }) },
              { label: 'Добавить сцену', onClick: () => setDialog({ kind: 'scene-new', chapterId: chapter.id }) },
              { label: 'Добавить ключевую точку…', onClick: () => setDialog({ kind: 'kp-new', chapterId: chapter.id }) },
              {
                label: 'Удалить…',
                danger: true,
                onClick: () =>
                  setDialog({
                    kind: 'delete',
                    title: 'Удалить главу?',
                    message: `Глава «${chapter.title}» будет удалена вместе со всеми сценами, их версиями${showKeyPoints ? ' и ключевыми точками этой главы' : ''}. Это действие необратимо.`,
                    run: async () => {
                      await api.deleteChapter(chapter.id);
                      await reload();
                    }
                  })
              }
            ]}
          />
        </div>
        {open && (
          <div className="tree-children">
            {chapter.scenes.length === 0 && chapter.key_points.length === 0 && (
              <div className="tree-empty">В главе пока нет сцен. Нажмите «+ Сцена».</div>
            )}
            {chapter.scenes.map((s, i) => renderScene(s, i))}
            {showKeyPoints && chapter.key_points.map((kp) => renderKeyPoint(kp))}
          </div>
        )}
      </div>
    );
  };

  const renderAct = (act: ActLeaf) => {
    const open = expanded.has(`act:${act.id}`);
    return (
      <div key={`act-${act.id}`} className="tree-branch">
        <div
          className={`tree-row tree-row--act${dropClass(act.id)}${draggingClass({ kind: 'act', id: act.id, parentId: act.plotline_id })}`}
          draggable
          onDragStart={(e) => startDrag(e, { kind: 'act', id: act.id, parentId: act.plotline_id })}
          onDragEnd={endDrag}
          onDragOver={(e) => dragOver(e, { kind: 'act', id: act.id, parentId: act.plotline_id })}
          onDrop={(e) => drop(e, { kind: 'act', id: act.id, parentId: act.plotline_id })}
        >
          <button
            type="button"
            className="tree-row__expander"
            aria-expanded={open}
            aria-label={open ? 'Свернуть акт' : 'Развернуть акт'}
            onClick={() => toggle(`act:${act.id}`)}
          >
            {open ? '▼' : '▶'}
          </button>
          <span className="tree-row__title" title={act.name}>
            {act.name}
          </span>
          <button
            type="button"
            className="btn btn--small btn--ghost"
            onClick={(e) => {
              e.stopPropagation();
              setDialog({ kind: 'chapter-new', actId: act.id });
            }}
          >
            + Глава
          </button>
          <RowMenu
            label={act.name}
            items={[
              { label: 'Переименовать…', onClick: () => setDialog({ kind: 'act-edit', item: act }) },
              { label: 'Добавить главу', onClick: () => setDialog({ kind: 'chapter-new', actId: act.id }) },
              {
                label: 'Удалить…',
                danger: true,
                onClick: () =>
                  setDialog({
                    kind: 'delete',
                    title: 'Удалить акт?',
                    message: `Акт «${act.name}» будет удалён вместе со всеми главами, сценами и их версиями. Это действие необратимо.`,
                    run: async () => {
                      await api.deleteAct(act.id);
                      await reload();
                    }
                  })
              }
            ]}
          />
        </div>
        {open && <div className="tree-children">{act.chapters.map((ch) => renderChapter(ch))}</div>}
      </div>
    );
  };

  const renderPlotline = (pl: PlotlineLeaf) => {
    const open = expanded.has(`pl:${pl.id}`);
    return (
      <div key={`pl-${pl.id}`} className="tree-branch">
        <div
          className={`tree-row tree-row--plotline${dropClass(pl.id)}${draggingClass({ kind: 'plotline', id: pl.id, parentId: book.id })}`}
          draggable
          onDragStart={(e) => startDrag(e, { kind: 'plotline', id: pl.id, parentId: book.id })}
          onDragEnd={endDrag}
          onDragOver={(e) => dragOver(e, { kind: 'plotline', id: pl.id, parentId: book.id })}
          onDrop={(e) => drop(e, { kind: 'plotline', id: pl.id, parentId: book.id })}
        >
          <button
            type="button"
            className="tree-row__expander"
            aria-expanded={open}
            aria-label={open ? 'Свернуть событие' : 'Развернуть событие'}
            onClick={() => toggle(`pl:${pl.id}`)}
          >
            {open ? '▼' : '▶'}
          </button>
          <span className="tree-row__title" title={pl.name}>
            {pl.name}
          </span>
          {pl.description && (
            <span className="tree-row__meta tree-row__meta--grow" title={pl.description}>
              {pl.description}
            </span>
          )}
          <button
            type="button"
            className="btn btn--small btn--ghost"
            onClick={(e) => {
              e.stopPropagation();
              setDialog({ kind: 'act-new', plotlineId: pl.id });
            }}
          >
            + Акт
          </button>
          <RowMenu
            label={pl.name}
            items={[
              { label: 'Изменить…', onClick: () => setDialog({ kind: 'plotline-edit', item: pl }) },
              { label: 'Добавить акт', onClick: () => setDialog({ kind: 'act-new', plotlineId: pl.id }) },
              // '[v10] Решение №30': копия события в сквозные данные цикла.
              ...(seriesId != null
                ? [{ label: 'Скопировать в цикл', onClick: () => void doCopyPlotlineToSeries(pl) }]
                : []),
              {
                label: 'Удалить…',
                danger: true,
                onClick: () =>
                  setDialog({
                    kind: 'delete',
                    title: 'Удалить событие?',
                    message: `Событие «${pl.name}» будет удалено вместе со всеми актами, главами, сценами и их версиями. Это действие необратимо.`,
                    run: async () => {
                      await api.deletePlotline(pl.id);
                      await reload();
                    }
                  })
              }
            ]}
          />
        </div>
        {open && <div className="tree-children">{pl.acts.map((a) => renderAct(a))}</div>}
      </div>
    );
  };

  // '[v10] Решение №30': книжные события затеняют одноимённые события цикла —
  // в списке серии тёзки не показываются (в контексте ИИ их фильтрует main).
  const visibleSeriesPlotlines = useMemo(() => {
    const bookKeys = new Set((tree?.plotlines ?? []).map((p) => normKey(p.name)));
    return seriesPlotlines.filter((pl) => !bookKeys.has(normKey(pl.name)));
  }, [tree, seriesPlotlines]);

  // --- Основной рендер ---------------------------------------------------------

  if (loading) {
    return (
      <div className="structure">
        <p className="placeholder-note">Загрузка структуры…</p>
      </div>
    );
  }

  return (
    <div className="structure">
      <div className="structure__toolbar">
        <button type="button" className="btn btn--small" onClick={() => setDialog({ kind: 'plotline-new' })}>
          + Событие
        </button>
        <button
          type="button"
          className="btn btn--small btn--ghost"
          onClick={() => setShowKeyPoints((v) => !v)}
          title="Показывать или скрывать ключевые точки во всех главах"
        >
          {showKeyPoints ? 'Скрыть ключевые точки' : 'Показать ключевые точки'}
        </button>
        {tree && tree.plotlines.length > 0 && (
          <button type="button" className="btn btn--small btn--ghost" onClick={toggleExpandAll}>
            {everythingExpanded ? 'Свернуть всё' : 'Развернуть всё'}
          </button>
        )}
        <span className="structure__hint">
          Перетаскивайте строки, чтобы изменить порядок; сцену или веху можно бросить на другую
          главу.
        </span>
      </div>

      {error && <p className="status-err">{error}</p>}

      {/* '[v9] Серийная база знаний': сквозные сюжетные линии серии. */}
      {seriesId != null && (
        <div className="card structure-series">
          <div className="row row--between">
            <span className="panel-hint">
              События цикла «{book.series_name ?? ''}» — сквозные для всех книг цикла и
              попадают в контекст ИИ каждой книги. Без актов, глав и сцен.
            </span>
            <button
              type="button"
              className="btn btn--small"
              disabled={seriesId == null}
              onClick={() => setDialog({ kind: 'series-plotline-new' })}
            >
              + Событие цикла
            </button>
          </div>
          {visibleSeriesPlotlines.length === 0 ? (
            <p className="placeholder-note">Сквозных событий цикла пока нет.</p>
          ) : (
            visibleSeriesPlotlines.map((pl) => (
              <div className="rel-row" key={pl.id}>
                <span className="rel-row__text">
                  {pl.name}
                  {pl.description && <span className="rel-row__note">{pl.description}</span>}
                </span>
                <RowMenu
                  label={pl.name}
                  items={[
                    {
                      label: 'Изменить…',
                      onClick: () => setDialog({ kind: 'series-plotline-edit', item: pl })
                    },
                    // '[v10] Решение №30': копия события в книгу цикла.
                    {
                      label: 'Скопировать в книгу…',
                      onClick: () => {
                        setError(null);
                        setCopySeriesPl(pl);
                      }
                    },
                    {
                      label: 'Удалить…',
                      danger: true,
                      onClick: () =>
                        setDialog({
                          kind: 'delete',
                          title: 'Удалить событие цикла?',
                          message: `Событие цикла «${pl.name}» будет удалено. Это действие необратимо.`,
                          run: async () => {
                            await api.deletePlotline(pl.id);
                            await reloadSeries();
                          }
                        })
                    }
                  ]}
                />
              </div>
            ))
          )}
        </div>
      )}

      {!tree || tree.plotlines.length === 0 ? (
        <div className="card">
          <p className="placeholder-note">
            Структура пока пуста. Создайте событие — внутри него появятся акты, главы и
            сцены (ТЗ 5.1.5).
          </p>
          <div className="row">
            <button type="button" className="btn" onClick={() => setDialog({ kind: 'plotline-new' })}>
              Создать событие
            </button>
          </div>
        </div>
      ) : (
        <div className="tree" onDragOver={(e) => e.preventDefault()} onDrop={() => endDrag()}>
          {tree.plotlines.map((pl) => renderPlotline(pl))}
        </div>
      )}

      {renderDialog()}

      {/* '[v10] Копирование карточек (решение №30)': выбор книги при копировании события из цикла */}
      {copySeriesPl && seriesId != null && (
        <CopyToBookDialog
          title="Скопировать событие в книгу"
          itemName={copySeriesPl.name}
          seriesId={seriesId}
          currentBookId={book.id}
          busy={false}
          onPick={(bid) => void doCopySeriesPlotlineToBook(copySeriesPl, bid)}
          onClose={() => setCopySeriesPl(null)}
        />
      )}
    </div>
  );
}