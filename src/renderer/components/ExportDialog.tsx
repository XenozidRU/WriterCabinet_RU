import { useEffect, useMemo, useState } from 'react';
import Dialog from './Dialog';
import * as api from '../api';
import type { ExportFormat, ExportScope, StructureTree } from '../api';

// Диалог экспорта книги (WP8, ТЗ 5.1.12): формат (TXT/MD/FB2/EPUB) и область
// (вся книга / глава / сцена). Структура подгружается для выбора главы/сцены.
// Сохранение через диалог в главном процессе; отмена диалога закрывает окно.

interface ChapterOption {
  id: number;
  label: string;
  scenes: { id: number; label: string }[];
}

interface ExportDialogProps {
  bookId: number;
  bookTitle: string;
  onClose: () => void;
  /** Уведомление об успехе (показывается на экране проекта). */
  onDone: (message: string) => void;
}

export default function ExportDialog({ bookId, bookTitle, onClose, onDone }: ExportDialogProps) {
  const [tree, setTree] = useState<StructureTree | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [format, setFormat] = useState<ExportFormat>('epub');
  const [scope, setScope] = useState<ExportScope>('book');
  const [chapterId, setChapterId] = useState<number | null>(null);
  const [sceneId, setSceneId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Плоские списки глав и сцен для селекторов (с контекстом линия/акт).
  const chapters = useMemo<ChapterOption[]>(() => {
    const out: ChapterOption[] = [];
    for (const pl of tree?.plotlines ?? []) {
      for (const act of pl.acts) {
        for (const ch of act.chapters) {
          out.push({
            id: ch.id,
            label: `${pl.name} · ${act.name} · ${ch.title || 'Глава'}`,
            scenes: ch.scenes.map((s) => ({ id: s.id, label: s.title || `Сцена ${s.id}` }))
          });
        }
      }
    }
    return out;
  }, [tree]);

  const scenes = useMemo(
    () => chapters.flatMap((c) => c.scenes.map((s) => ({ ...s, chapter: c.label }))),
    [chapters]
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const t = await api.getTree(bookId);
        if (!cancelled) setTree(t);
      } catch (e) {
        if (!cancelled) setTreeError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  const needChapter = scope === 'chapter' || scope === 'scene';
  const canExport = !busy && (!needChapter || chapterId != null) && (scope !== 'scene' || sceneId != null);

  const doExport = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.exportBook({
        bookId,
        format,
        scope,
        chapterId: needChapter ? chapterId : null,
        sceneId: scope === 'scene' ? sceneId : null
      });
      if (res.cancelled) {
        onClose();
        return;
      }
      onDone(res.saved ? `Экспорт выполнен: ${res.path ?? 'файл сохранён'}` : 'Экспорт не выполнен');
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Экспорт — ${bookTitle}`} onClose={busy ? () => undefined : onClose}>
      <div className="dialog-form">
        <label className="field">
          <span className="field__label">Формат</span>
          <select
            className="input"
            value={format}
            disabled={busy}
            onChange={(e) => setFormat(e.target.value as ExportFormat)}
          >
            {api.EXPORT_FORMATS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span className="field__label">Что экспортировать</span>
          <select
            className="input"
            value={scope}
            disabled={busy}
            onChange={(e) => {
              setScope(e.target.value as ExportScope);
              setChapterId(null);
              setSceneId(null);
            }}
          >
            <option value="book">Вся книга</option>
            <option value="chapter">Глава</option>
            <option value="scene">Сцена</option>
          </select>
        </label>

        {needChapter && (
          <label className="field">
            <span className="field__label">Глава</span>
            <select
              className="input"
              value={chapterId ?? ''}
              disabled={busy}
              onChange={(e) => {
                setChapterId(e.target.value ? Number(e.target.value) : null);
                setSceneId(null);
              }}
            >
              <option value="">— выберите главу —</option>
              {chapters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {scope === 'scene' && (
          <label className="field">
            <span className="field__label">Сцена</span>
            <select
              className="input"
              value={sceneId ?? ''}
              disabled={busy}
              onChange={(e) => setSceneId(e.target.value ? Number(e.target.value) : null)}
            >
              <option value="">— выберите сцену —</option>
              {scenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label} ({s.chapter})
                </option>
              ))}
            </select>
          </label>
        )}

        {treeError && <p className="status-warn">Не удалось загрузить структуру: {treeError}</p>}
        {error && <p className="status-err">{error}</p>}

        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button type="button" className="btn" disabled={!canExport} onClick={() => void doExport()}>
            {busy ? 'Экспорт…' : 'Экспортировать'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}