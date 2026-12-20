import { useState } from 'react';
import Dialog from '../Dialog';
import type { ImportChapterProposal, ImportSceneProposal } from '../../api';

// Диалог «Предпросмотр разбивки на сцены» (WP11, шаг 4): предложения ИИ по
// выбранным главам. Поля сцен можно править; без подтверждения сцены не
// создаются. При применении сцены глав заменяются (бэкап сохраняется).

interface ScenePreviewDialogProps {
  proposals: ImportChapterProposal[];
  warnings: string[];
  applying: boolean;
  onApply: (proposals: ImportChapterProposal[]) => void;
  onClose: () => void;
}

export default function ScenePreviewDialog({
  proposals,
  warnings,
  applying,
  onApply,
  onClose
}: ScenePreviewDialogProps) {
  const [edited, setEdited] = useState<ImportChapterProposal[]>(() =>
    proposals.map((p) => ({ ...p, scenes: p.scenes.map((s) => ({ ...s })) }))
  );

  const patchScene = (pi: number, si: number, patch: Partial<ImportSceneProposal>) => {
    setEdited((prev) =>
      prev.map((p, i) =>
        i !== pi
          ? p
          : { ...p, scenes: p.scenes.map((s, j) => (j !== si ? s : { ...s, ...patch })) }
      )
    );
  };

  const removeScene = (pi: number, si: number) => {
    setEdited((prev) =>
      prev.map((p, i) => (i !== pi ? p : { ...p, scenes: p.scenes.filter((_, j) => j !== si) }))
    );
  };

  const totalScenes = edited.reduce((acc, p) => acc + p.scenes.length, 0);

  return (
    <Dialog title="Предпросмотр: разбивка на сцены" onClose={onClose} wide>
      <p className="panel-hint">
        Предложено сцен: {totalScenes} в главах: {edited.length}. Проверьте названия, синопсисы и
        назначение сюжетных линий — после подтверждения сцены заменят текущее содержимое глав
        (бэкап сохраняется).
      </p>

      {edited.length === 0 && (
        <p className="panel-hint">Модель не предложила сцен ни по одной главе.</p>
      )}

      {edited.map((p, pi) => (
        <section key={p.chapterId} className="sync__group">
          <h3 className="sync__group-title">
            Глава «{p.chapterTitle}» <span className="badge badge--small">{p.scenes.length}</span>
          </h3>
          {p.scenes.length === 0 && <p className="panel-hint">Сцены не распознаны.</p>}
          {p.scenes.map((s, si) => (
            <div key={si} className="import__scene-row">
              <div className="row">
                <input
                  className="input import__scene-title"
                  value={s.title}
                  placeholder={`Сцена ${si + 1}`}
                  onChange={(e) => patchScene(pi, si, { title: e.target.value })}
                  disabled={applying}
                  aria-label={`Название сцены ${si + 1} главы «${p.chapterTitle}»`}
                />
                <input
                  className="input import__scene-plotline"
                  value={s.plotline}
                  placeholder="Сюжетная линия"
                  onChange={(e) => patchScene(pi, si, { plotline: e.target.value })}
                  disabled={applying}
                  aria-label={`Сюжетная линия сцены ${si + 1}`}
                />
                <button
                  type="button"
                  className="btn btn--small btn--danger-ghost"
                  onClick={() => removeScene(pi, si)}
                  disabled={applying}
                  title="Удалить сцену из предложения"
                >
                  Удалить
                </button>
              </div>
              <textarea
                className="input import__scene-synopsis"
                value={s.synopsis}
                placeholder="Синопсис сцены"
                rows={2}
                onChange={(e) => patchScene(pi, si, { synopsis: e.target.value })}
                disabled={applying}
                aria-label={`Синопсис сцены ${si + 1}`}
              />
              <textarea
                className="input import__scene-start"
                value={s.startText}
                placeholder="Начальный текст (по нему сцена находится в тексте главы)"
                rows={2}
                onChange={(e) => patchScene(pi, si, { startText: e.target.value })}
                disabled={applying}
                aria-label={`Начальный текст сцены ${si + 1}`}
              />
            </div>
          ))}
        </section>
      ))}

      {warnings.length > 0 && (
        <section className="sync__group">
          <h3 className="sync__group-title">Предупреждения</h3>
          {warnings.map((w, i) => (
            <p key={i} className="panel-hint">
              • {w}
            </p>
          ))}
        </section>
      )}

      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={applying}>
          Отмена
        </button>
        <button
          type="button"
          className="btn btn--accent"
          onClick={() => onApply(edited.filter((p) => p.scenes.length > 0))}
          disabled={applying || totalScenes === 0}
        >
          {applying ? 'Создаю сцены…' : `Создать сцены (${totalScenes})`}
        </button>
      </div>
    </Dialog>
  );
}