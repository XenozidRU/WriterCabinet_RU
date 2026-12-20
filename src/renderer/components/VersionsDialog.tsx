import { useCallback, useEffect, useState } from 'react';
import * as api from '../api';
import type { SceneVersionView, SceneView } from '../api';
import Dialog from './Dialog';
import { ConfirmDialog } from './structure/StructureDialogs';
import { formatK } from '../format';

// История версий сцены (ТЗ 5.1.8 / 8.2, WP3): список снимков, явное
// сохранение версии с комментарием и откат. Перед откатом приложение
// автоматически сохраняет текущее состояние как страховочную версию.

const ORIGIN_LABELS: Record<string, string> = {
  manual: 'Сохранено вручную',
  ai_generation: 'ИИ-генерация',
  ai_edit: 'ИИ-правка',
  import: 'Импорт',
  restore: 'Страховочный снимок (перед откатом)'
};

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

interface VersionsDialogProps {
  sceneId: number;
  sceneTitle: string;
  onClose: () => void;
  /** Вызывается после успешного отката (для обновления содержимого). */
  onRestored?: (scene: SceneView) => void;
}

export default function VersionsDialog({ sceneId, sceneTitle, onClose, onRestored }: VersionsDialogProps) {
  const [versions, setVersions] = useState<SceneVersionView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [confirmVersion, setConfirmVersion] = useState<SceneVersionView | null>(null);

  const reload = useCallback(async () => {
    try {
      setVersions(await api.listSceneVersions(sceneId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [sceneId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const saveVersion = async () => {
    try {
      await api.saveSceneVersion(sceneId, comment.trim());
      setComment('');
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const restore = async (version: SceneVersionView) => {
    try {
      const scene = await api.restoreSceneVersion(version.id);
      onRestored?.(scene);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Dialog title={`История версий: ${sceneTitle}`} onClose={onClose} wide>
      <div className="dialog-form">
        <div className="versions-save">
          <input
            className="input"
            type="text"
            placeholder="Комментарий к версии (необязательно)"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          <button type="button" className="btn btn--small" onClick={() => void saveVersion()}>
            Сохранить версию
          </button>
        </div>

        {error && <p className="status-err">{error}</p>}

        {!versions && !error && <p className="placeholder-note">Загрузка…</p>}
        {versions && versions.length === 0 && (
          <p className="placeholder-note">
            Версий пока нет. Сохраните снимок вручную — либо он появится автоматически при
            откате и (позже) при ИИ-генерациях.
          </p>
        )}
        {versions && versions.length > 0 && (
          <ul className="versions-list">
            {versions.map((v) => (
              <li key={v.id} className="versions-list__item">
                <div className="versions-list__info">
                  <div className="versions-list__title">
                    {ORIGIN_LABELS[v.origin] ?? v.origin}
                    {v.comment && <span className="versions-list__comment"> — {v.comment}</span>}
                  </div>
                  <div className="versions-list__meta">
                    {formatUtc(v.created_at)} · {formatK(v.char_count)} знаков
                  </div>
                </div>
                <button type="button" className="btn btn--small" onClick={() => setConfirmVersion(v)}>
                  Откатить
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Закрыть
          </button>
        </div>
      </div>

      {confirmVersion && (
        <ConfirmDialog
          title="Откатить сцену?"
          message={
            <>
              Содержимое сцены «{sceneTitle}» вернётся к состоянию от{' '}
              {formatUtc(confirmVersion.created_at)}. Текущий текст будет сохранён как
              страховочная версия — ничего не потеряется.
            </>
          }
          confirmLabel="Откатить"
          onConfirm={() => restore(confirmVersion)}
          onClose={() => setConfirmVersion(null)}
        />
      )}
    </Dialog>
  );
}