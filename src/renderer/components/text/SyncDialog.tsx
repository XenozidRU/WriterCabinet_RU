import { useMemo, useState } from 'react';
import Dialog from '../Dialog';
import type { SyncProposal, SyncProposalEvent } from '../../api';

// Диалог «Предложения синхронизации» (WP10, план фазы 2 §3): результат сверки
// текста сцены с базой знаний. Предложения сгруппированы, у каждого — чекбокс;
// в базу записывается только отмеченное (решение О4 — ничего без выбора автора).

const GROUP_ORDER: { id: SyncProposal['group']; label: string }[] = [
  { id: 'characters', label: 'Персонажи' },
  { id: 'attributes', label: 'Атрибуты персонажей' },
  { id: 'relations', label: 'Связи персонажей' },
  { id: 'plotlines', label: 'Сюжетные линии' },
  { id: 'keyPoints', label: 'Ключевые точки' }
];

function describe(p: SyncProposal): string {
  switch (p.group) {
    case 'characters': {
      const head = p.op === 'create' ? `Создать: «${p.name}»` : `Дополнить: «${p.name}»`;
      const parts: string[] = [];
      if (p.role) parts.push(`роль: ${p.role}`);
      if (p.bio) parts.push(p.bio);
      return parts.length ? `${head} — ${parts.join('; ')}` : head;
    }
    case 'attributes':
      return `Атрибут «${p.title}» → ${p.character}${p.characterNew ? ' (новый персонаж)' : ''}: ${p.body}`;
    case 'relations':
      return `Связь: «${p.fromName}» → «${p.toName}»${p.label ? ` (${p.label})` : p.type ? ` (${p.type})` : ''}`;
    case 'plotlines':
      return `Линия: «${p.name}»${p.description ? ` — ${p.description}` : ''}`;
    case 'keyPoints':
      return `Веха: «${p.title}» — глава «${p.chapter}»${p.description ? `: ${p.description}` : ''}`;
    default:
      return '';
  }
}

interface SyncDialogProps {
  /** Идёт запрос к модели — показываем состояние загрузки. */
  loading: boolean;
  /** Результат сверки (null — пока предложений нет). */
  result: SyncProposalEvent | null;
  /** Идёт применение выбранного. */
  applying: boolean;
  onCancel: () => void;
  onApply: (ids: string[]) => void;
}

export default function SyncDialog({ loading, result, applying, onCancel, onApply }: SyncDialogProps) {
  const allIds = useMemo(
    () => (result ? result.proposals.map((p) => p.id) : []),
    [result]
  );
  // picked === null — «выбрано всё» (результат только что пришёл).
  const [picked, setPicked] = useState<string[] | null>(null);
  const selected = picked ?? allIds;

  const groups = useMemo(() => {
    if (!result) return [];
    return GROUP_ORDER.map((g) => ({
      ...g,
      items: result.proposals.filter((p) => p.group === g.id)
    })).filter((g) => g.items.length > 0);
  }, [result]);

  const toggle = (id: string) => {
    const base = picked ?? allIds;
    setPicked(base.includes(id) ? base.filter((x) => x !== id) : [...base, id]);
  };

  if (loading) {
    return (
      <Dialog title="Предложения синхронизации" onClose={onCancel}>
        <p className="gen__status" role="status">
          Сверяю текст сцены с базой знаний книги…
        </p>
        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onCancel}>
            Остановить
          </button>
        </div>
      </Dialog>
    );
  }

  const proposals = result?.proposals ?? [];

  return (
    <Dialog title="Предложения синхронизации" onClose={onCancel} wide>
      <p className="panel-hint">
        Модель сверила текст сцены с базой знаний. Отметьте, что применить, — остальное можно
        добавить позже. Без вашего выбора ничего не записывается.
      </p>

      {proposals.length === 0 && (
        <p className="chat__history-empty">
          Модель не нашла ничего, что стоило бы обновить в базе знаний.
        </p>
      )}

      {groups.map((g) => (
        <section key={g.id} className="sync__group">
          <h3 className="sync__group-title">
            {g.label} <span className="badge badge--small">{g.items.length}</span>
          </h3>
          {g.items.map((p) => (
            <label key={p.id} className="sync__item">
              <input
                type="checkbox"
                checked={selected.includes(p.id)}
                onChange={() => toggle(p.id)}
                disabled={applying}
              />
              <span className="sync__item-text">
                <span className="badge badge--small">
                  {p.op === 'create' ? 'новое' : 'дополнить'}
                </span>{' '}
                {describe(p)}
              </span>
            </label>
          ))}
        </section>
      ))}

      {result && result.warnings.length > 0 && (
        <section className="sync__group">
          <h3 className="sync__group-title">Не предложено (проверка)</h3>
          {result.warnings.map((w, i) => (
            <p key={i} className="panel-hint">
              • {w}
            </p>
          ))}
        </section>
      )}

      <div className="row row--end">
        <button type="button" className="btn btn--ghost" onClick={onCancel} disabled={applying}>
          Отмена
        </button>
        <button
          type="button"
          className="btn btn--accent"
          onClick={() => onApply(selected)}
          disabled={applying || selected.length === 0}
        >
          {applying ? 'Применяю…' : `Применить выбранное (${selected.length})`}
        </button>
      </div>
    </Dialog>
  );
}