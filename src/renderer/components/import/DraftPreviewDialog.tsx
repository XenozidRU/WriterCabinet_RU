import { useMemo, useState } from 'react';
import Dialog from '../Dialog';
import type { ImportDraft, ImportDraftSelection, ImportDraftUpdateMode } from '../../api';

// Диалог «Предпросмотр черновика» (WP11, решение О7): результат ИИ-анализа
// книги показан по группам; в базу знаний записывается только отмеченное —
// ничего без явного выбора автора.

const CONCEPT_LABELS: { key: keyof ImportDraft['concept']; label: string }[] = [
  { key: 'genre', label: 'Жанр' },
  { key: 'audience', label: 'Аудитория' },
  { key: 'logline', label: 'Логлайн' },
  { key: 'theme', label: 'Тема' },
  { key: 'mood', label: 'Настроение' },
  { key: 'setting', label: 'Мир/сеттинг' },
  { key: 'protagonist', label: 'Протагонист' },
  { key: 'conflict', label: 'Конфликт' }
];

interface DraftPreviewDialogProps {
  draft: ImportDraft;
  applying: boolean;
  onApply: (selection: ImportDraftSelection) => void;
  onClose: () => void;
}

export default function DraftPreviewDialog({ draft, applying, onApply, onClose }: DraftPreviewDialogProps) {
  const conceptFields = useMemo(
    () => CONCEPT_LABELS.filter((f) => String(draft.concept?.[f.key] ?? '').trim()),
    [draft]
  );
  const worldCount =
    (draft.categories?.length ?? 0) +
    (draft.categories ?? []).reduce((acc, c) => acc + (c.elements?.length ?? 0), 0);

  const [sel, setSel] = useState<ImportDraftSelection>({
    concept: conceptFields.length > 0,
    world: worldCount > 0,
    characters: (draft.characters?.length ?? 0) > 0,
    plotlines: (draft.plotlines?.length ?? 0) > 0
  });
  // Режим обновления существующих элементов (замечание заказчика 21.12.2026):
  // сопоставленные по имени сущности книги обновляются, а не пропускаются.
  const [updateMode, setUpdateMode] = useState<ImportDraftUpdateMode>('fill');

  const toggle = (key: keyof ImportDraftSelection) =>
    setSel((prev) => ({ ...prev, [key]: !prev[key] }));

  const anySelected = !!(sel.concept || sel.world || sel.characters || sel.plotlines);

  return (
    <Dialog title="Предпросмотр черновика анализа" onClose={onClose} wide>
      <p className="panel-hint">
        Модель разобрала книгу и составила черновик базы знаний. Отметьте галочками, что записать
        в книгу, — остальное можно запустить анализ заново или добавить вручную.
      </p>

      {/* Существующие элементы: обновлять, а не пропускать (замечание 21.12.2026) */}
      <section className="sync__group">
        <h3 className="sync__group-title">Если элемент уже есть в книге</h3>
        <p className="panel-hint">
          Персонажи, элементы мира и сюжетные линии сопоставляются с существующими по названию —
          дубли не создаются. Как обновлять найденные:
        </p>
        <label className="sync__item">
          <input
            type="radio"
            name="draftUpdateMode"
            checked={updateMode === 'fill'}
            onChange={() => setUpdateMode('fill')}
            disabled={applying}
          />
          <span>
            <b>Дополнить</b> — заполнить пустые поля и дописать новый текст (авторские данные не
            стираются)
          </span>
        </label>
        <label className="sync__item">
          <input
            type="radio"
            name="draftUpdateMode"
            checked={updateMode === 'replace'}
            onChange={() => setUpdateMode('replace')}
            disabled={applying}
          />
          <span>
            <b>Заменить</b> — перезаписать поля значениями черновика (пустые значения черновика
            ничего не стирают)
          </span>
        </label>
      </section>

      {/* Концепция */}
      <section className="sync__group">
        <h3 className="sync__group-title">
          <label className="import__group-check">
            <input
              type="checkbox"
              checked={!!sel.concept}
              onChange={() => toggle('concept')}
              disabled={applying || conceptFields.length === 0}
            />
            Концепция книги
          </label>{' '}
          <span className="badge badge--small">{conceptFields.length}</span>
        </h3>
        {conceptFields.length === 0 ? (
          <p className="panel-hint">Модель не заполнила полей концепции.</p>
        ) : (
          conceptFields.map((f) => (
            <p key={f.key} className="import__kv">
              <span className="import__kv-key">{f.label}:</span>{' '}
              {String(draft.concept?.[f.key] ?? '')}
            </p>
          ))
        )}
      </section>

      {/* Основы мира */}
      <section className="sync__group">
        <h3 className="sync__group-title">
          <label className="import__group-check">
            <input
              type="checkbox"
              checked={!!sel.world}
              onChange={() => toggle('world')}
              disabled={applying || worldCount === 0}
            />
            Основы мира
          </label>{' '}
          <span className="badge badge--small">
            {draft.categories?.length ?? 0} кат. / {worldCount} эл.
          </span>
        </h3>
        {(draft.categories ?? []).length === 0 ? (
          <p className="panel-hint">Категории мира не предложены.</p>
        ) : (
          (draft.categories ?? []).map((cat, ci) => (
            <div key={ci} className="import__world-cat">
              <p className="import__kv-key">{cat.name}</p>
              {(cat.elements ?? []).map((el, ei) => (
                <p key={ei} className="import__kv">
                  <span className="import__kv-key">{el.title}:</span> {el.body}
                </p>
              ))}
            </div>
          ))
        )}
      </section>

      {/* Персонажи */}
      <section className="sync__group">
        <h3 className="sync__group-title">
          <label className="import__group-check">
            <input
              type="checkbox"
              checked={!!sel.characters}
              onChange={() => toggle('characters')}
              disabled={applying || !(draft.characters?.length ?? 0)}
            />
            Персонажи
          </label>{' '}
          <span className="badge badge--small">{draft.characters?.length ?? 0}</span>
        </h3>
        {(draft.characters ?? []).length === 0 ? (
          <p className="panel-hint">Персонажи не предложены.</p>
        ) : (
          (draft.characters ?? []).map((ch, i) => (
            <p key={i} className="import__kv">
              <span className="import__kv-key">
                {ch.name}
                {ch.role ? ` (${ch.role})` : ''}:
              </span>{' '}
              {ch.bio}
            </p>
          ))
        )}
      </section>

      {/* Сюжетные линии */}
      <section className="sync__group">
        <h3 className="sync__group-title">
          <label className="import__group-check">
            <input
              type="checkbox"
              checked={!!sel.plotlines}
              onChange={() => toggle('plotlines')}
              disabled={applying || !(draft.plotlines?.length ?? 0)}
            />
            Сюжетные линии
          </label>{' '}
          <span className="badge badge--small">{draft.plotlines?.length ?? 0}</span>
        </h3>
        {(draft.plotlines ?? []).length === 0 ? (
          <p className="panel-hint">Сюжетные линии не предложены.</p>
        ) : (
          (draft.plotlines ?? []).map((pl, i) => (
            <p key={i} className="import__kv">
              <span className="import__kv-key">{pl.name}:</span> {pl.description}
            </p>
          ))
        )}
      </section>

      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={applying}>
          Отмена
        </button>
        <button
          type="button"
          className="btn btn--accent"
          onClick={() => onApply({ ...sel, updateMode })}
          disabled={applying || !anySelected}
        >
          {applying ? 'Записываю…' : 'Записать в книгу'}
        </button>
      </div>
    </Dialog>
  );
}