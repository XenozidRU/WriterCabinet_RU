import { useMemo, useState } from 'react';
import Dialog from '../Dialog';
import type {
  ImportDraft,
  ImportDraftItemSelection,
  ImportDraftMatches,
  ImportDraftSelection,
  ImportDraftUpdateMode
} from '../../api';

// Диалог «Предпросмотр черновика» (WP11, решение О7; решение №30, 26.12.2026):
// результат ИИ-анализа книги показан ПОЗАКАЗНО — у каждой карточки (персонаж,
// элемент мира, событие) чекбоксы «в книгу» и «в сквозные данные цикла»; для
// позиций, совпавших с карточкой цикла — решение «дополнить / заменить /
// пропустить». Если matches нет (старый вызов) — прежнее групповое поведение.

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

type SeriesMode = 'fill' | 'replace' | 'skip';

interface ItemSel {
  write: boolean;
  toSeries: boolean;
  seriesMode: SeriesMode;
}

const newItem = (): ItemSel => ({ write: true, toSeries: false, seriesMode: 'fill' });
const toWire = (i: ItemSel): ImportDraftItemSelection => ({
  write: i.write,
  toSeries: i.toSeries,
  seriesMode: i.seriesMode
});

interface DraftPreviewDialogProps {
  draft: ImportDraft;
  /** '[v10] Решение №30': сопоставление позиций с книгой/циклом (main). */
  matches?: ImportDraftMatches | null;
  applying: boolean;
  onApply: (selection: ImportDraftSelection) => void;
  onClose: () => void;
}

export default function DraftPreviewDialog({
  draft,
  matches,
  applying,
  onApply,
  onClose
}: DraftPreviewDialogProps) {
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
  // Режим обновления существующих элементов КНИГИ (замечание заказчика 21.12.2026):
  // сопоставленные по имени сущности книги обновляются, а не пропускаются.
  const [updateMode, setUpdateMode] = useState<ImportDraftUpdateMode>('fill');

  // '[v10] Решение №30': позаказный выбор (items-режим, если matches получен).
  const itemsMode = !!matches;
  const seriesId = matches?.seriesId ?? null;
  const [charItems, setCharItems] = useState<ItemSel[]>(() =>
    (draft.characters ?? []).map(newItem)
  );
  const [elItems, setElItems] = useState<ItemSel[]>(() => {
    const flat: ItemSel[] = [];
    for (const cat of draft.categories ?? []) {
      const count = (cat.elements ?? []).length;
      for (let i = 0; i < count; i++) flat.push(newItem());
    }
    return flat;
  });
  const [plItems, setPlItems] = useState<ItemSel[]>(() => (draft.plotlines ?? []).map(newItem));

  const toggle = (key: keyof ImportDraftSelection) =>
    setSel((prev) => ({ ...prev, [key]: !prev[key] }));

  const anySelected = itemsMode
    ? (conceptFields.length > 0 && !!sel.concept) ||
      [...charItems, ...elItems, ...plItems].some((i) => i.write || i.toSeries)
    : !!(sel.concept || sel.world || sel.characters || sel.plotlines);

  // Групповой чекбокс в items-режиме: «в книгу» для всех позиций группы.
  const groupAllWrite = (items: ItemSel[]) => items.length > 0 && items.every((i) => i.write);
  const setGroupAllWrite = (
    setter: React.Dispatch<React.SetStateAction<ItemSel[]>>,
    value: boolean
  ) => setter((prev) => prev.map((i) => ({ ...i, write: value })));

  const patchItem = (
    setter: React.Dispatch<React.SetStateAction<ItemSel[]>>,
    idx: number,
    patch: Partial<ItemSel>
  ) => setter((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));

  // --- Позаказная строка черновика (персонаж/элемент/событие) ---------------
  const renderItem = (
    kind: 'char' | 'el' | 'pl',
    idx: number,
    items: ItemSel[],
    setter: React.Dispatch<React.SetStateAction<ItemSel[]>>,
    match: { inBook: boolean; inSeries: boolean } | undefined,
    titleText: string,
    bodyText: string,
    keyName: string
  ) => {
    const it = items[idx] ?? newItem();
    return (
      <div key={`${kind}-${idx}`} className="import__item">
        <div className="import__item-head">
          <label className="import__item-check">
            <input
              type="checkbox"
              checked={it.write}
              onChange={(e) => patchItem(setter, idx, { write: e.target.checked })}
              disabled={applying}
            />
            в книгу
          </label>
          {seriesId != null && (
            <label className="import__item-check">
              <input
                type="checkbox"
                checked={it.toSeries}
                onChange={(e) => patchItem(setter, idx, { toSeries: e.target.checked })}
                disabled={applying}
              />
              в сквозные данные цикла
            </label>
          )}
          {match?.inBook && <span className="badge badge--small">есть в книге</span>}
          {match?.inSeries && <span className="badge badge--small">есть в цикле</span>}
        </div>
        {seriesId != null && it.toSeries && match?.inSeries && (
          <div className="import__item-modes" role="radiogroup" aria-label="Решение по карточке цикла">
            <span className="panel-hint">Карточка цикла уже есть — при записи в цикл:</span>
            <label className="import__item-check">
              <input
                type="radio"
                name={`${keyName}-${idx}`}
                checked={it.seriesMode === 'fill'}
                onChange={() => patchItem(setter, idx, { seriesMode: 'fill' })}
                disabled={applying}
              />
              дополнить
            </label>
            <label className="import__item-check">
              <input
                type="radio"
                name={`${keyName}-${idx}`}
                checked={it.seriesMode === 'replace'}
                onChange={() => patchItem(setter, idx, { seriesMode: 'replace' })}
                disabled={applying}
              />
              заменить
            </label>
            <label className="import__item-check">
              <input
                type="radio"
                name={`${keyName}-${idx}`}
                checked={it.seriesMode === 'skip'}
                onChange={() => patchItem(setter, idx, { seriesMode: 'skip' })}
                disabled={applying}
              />
              пропустить
            </label>
          </div>
        )}
        <p className="import__kv">
          <span className="import__kv-key">{titleText}:</span> {bodyText}
        </p>
      </div>
    );
  };

  // --- Items-режим (решение №30) --------------------------------------------
  if (itemsMode) {
    let elIdx = -1;
    return (
      <Dialog title="Предпросмотр черновика анализа" onClose={onClose} wide>
        <p className="panel-hint">
          Модель разобрала книгу и составила черновик базы знаний. Отметьте каждой карточке, что с
          ней сделать: записать в книгу и/или добавить в сквозные данные цикла. Карточки цикла
          сохраняются, а не дублируются: при совпадении имени выберите — дополнить, заменить или
          пропустить.
        </p>

        <section className="sync__group">
          <h3 className="sync__group-title">Если элемент уже есть в книге</h3>
          <p className="panel-hint">
            Карточки сопоставляются по названию (регистр, Ё/Е, пробелы) — дубли в одной области не
            создаются. Как обновлять найденные в книге:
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

        {/* Концепция (только книга) */}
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
          <p className="panel-hint">
            Концепция относится только к книге — в сквозные данные цикла не попадает.
          </p>
        </section>

        {/* Основы мира */}
        <section className="sync__group">
          <h3 className="sync__group-title">
            <label className="import__group-check">
              <input
                type="checkbox"
                checked={groupAllWrite(elItems)}
                onChange={(e) => setGroupAllWrite(setElItems, e.target.checked)}
                disabled={applying || elItems.length === 0}
              />
              Основы мира {elItems.length > 0 ? '(в книгу — все)' : ''}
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
                {(cat.elements ?? []).map((el, ei) => {
                  elIdx += 1;
                  const idx = elIdx;
                  return renderItem(
                    'el',
                    idx,
                    elItems,
                    setElItems,
                    matches?.elements?.[idx],
                    el.title,
                    el.body,
                    'elMode'
                  );
                })}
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
                checked={groupAllWrite(charItems)}
                onChange={(e) => setGroupAllWrite(setCharItems, e.target.checked)}
                disabled={applying || charItems.length === 0}
              />
              Персонажи {charItems.length > 0 ? '(в книгу — все)' : ''}
            </label>{' '}
            <span className="badge badge--small">{draft.characters?.length ?? 0}</span>
          </h3>
          {(draft.characters ?? []).length === 0 ? (
            <p className="panel-hint">Персонажи не предложены.</p>
          ) : (
            (draft.characters ?? []).map((ch, i) =>
              renderItem(
                'char',
                i,
                charItems,
                setCharItems,
                matches?.characters?.[i],
                `${ch.name}${ch.role ? ` (${ch.role})` : ''}`,
                ch.bio,
                'charMode'
              )
            )
          )}
        </section>

        {/* События */}
        <section className="sync__group">
          <h3 className="sync__group-title">
            <label className="import__group-check">
              <input
                type="checkbox"
                checked={groupAllWrite(plItems)}
                onChange={(e) => setGroupAllWrite(setPlItems, e.target.checked)}
                disabled={applying || plItems.length === 0}
              />
              События {plItems.length > 0 ? '(в книгу — все)' : ''}
            </label>{' '}
            <span className="badge badge--small">{draft.plotlines?.length ?? 0}</span>
          </h3>
          {(draft.plotlines ?? []).length === 0 ? (
            <p className="panel-hint">События не предложены.</p>
          ) : (
            (draft.plotlines ?? []).map((pl, i) =>
              renderItem(
                'pl',
                i,
                plItems,
                setPlItems,
                matches?.plotlines?.[i],
                pl.name,
                pl.description,
                'plMode'
              )
            )
          )}
        </section>

        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={applying}>
            Отмена
          </button>
          <button
            type="button"
            className="btn btn--accent"
            onClick={() =>
              onApply({
                concept: sel.concept,
                updateMode,
                items: {
                  characters: charItems.map(toWire),
                  elements: elItems.map(toWire),
                  plotlines: plItems.map(toWire)
                }
              })
            }
            disabled={applying || !anySelected}
          >
            {applying ? 'Записываю…' : 'Применить'}
          </button>
        </div>
      </Dialog>
    );
  }

  // --- Групповой режим (старый, matches не передан) --------------------------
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
          Персонажи, элементы мира и события сопоставляются с существующими по названию —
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

      {/* События */}
      <section className="sync__group">
        <h3 className="sync__group-title">
          <label className="import__group-check">
            <input
              type="checkbox"
              checked={!!sel.plotlines}
              onChange={() => toggle('plotlines')}
              disabled={applying || !(draft.plotlines?.length ?? 0)}
            />
            События
          </label>{' '}
          <span className="badge badge--small">{draft.plotlines?.length ?? 0}</span>
        </h3>
        {(draft.plotlines ?? []).length === 0 ? (
          <p className="panel-hint">События не предложены.</p>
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
