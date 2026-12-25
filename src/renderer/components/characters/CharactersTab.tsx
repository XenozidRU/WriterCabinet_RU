import { useEffect, useMemo, useRef, useState } from 'react';
import {
  copyCharacterToSeries,
  copySeriesCharacterToBook,
  createCharacter,
  createCharacterAttribute,
  createRelationship,
  createSeriesCharacter,
  deleteCharacter,
  deleteCharacterAttribute,
  deleteRelationship,
  listBookRelationships,
  listCharacterAttributes,
  listCharacterRelationships,
  listCharacters,
  listSeriesCharacters,
  listSeriesRelationships,
  listVoices,
  pickCharacterPortrait,
  readImage,
  removeCharacterPortrait,
  setCharacterVoice,
  updateCharacter,
  updateCharacterAttribute,
  type AttributeView,
  type BookView,
  type CharacterRelationshipView,
  type CharacterView,
  type RelationshipView,
  type VoiceView
} from '../../api';
import Dialog from '../Dialog';
import CopyToBookDialog from '../CopyToBookDialog';
import RowMenu from '../RowMenu';
import { ConfirmDialog } from '../structure/StructureDialogs';
import RelationMap, { type RelationMapMode } from './RelationMap';
import VoicesPanel from './VoicesPanel';
import { RELATION_PALETTE, relationColor } from './relationColors';

// Вкладка «Персонажи» (WP4, ТЗ 5.1.4): счётчик, список с выбором, карточка
// персонажа (имя, роль в истории, портрет — загрузка файла), подвкладки
// «Атрибуты» (именованные блоки: контекст ИИ, статус, добавление/удаление)
// и «Связи» (двусторонний граф отношений: одна строка на ребро, цвет из
// палитры, создание/удаление отражается у обоих персонажей) и дашборд
// «Карта связей» (React Flow).

interface CharactersTabProps {
  book: BookView;
}

type ConfirmState =
  | { kind: 'character'; character: CharacterView }
  | { kind: 'attribute'; attribute: AttributeView }
  | { kind: 'relationship'; relationship: CharacterRelationshipView }
  | null;

export default function CharactersTab({ book }: CharactersTabProps) {
  const [characters, setCharacters] = useState<CharacterView[]>([]);
  const [relationships, setRelationships] = useState<RelationshipView[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [subtab, setSubtab] = useState<'attributes' | 'relations'>('attributes');

  const [attributes, setAttributes] = useState<AttributeView[]>([]);
  const [charRels, setCharRels] = useState<CharacterRelationshipView[]>([]);
  const [portraits, setPortraits] = useState<Record<number, string>>({});

  const [mapOpen, setMapOpen] = useState(false);
  const [mapMode, setMapMode] = useState<RelationMapMode>('roles');
  const [relDialogOpen, setRelDialogOpen] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  // WP16: голоса озвучки (панель + селект в карточке персонажа).
  const [voices, setVoices] = useState<VoiceView[]>([]);
  const [voicesOpen, setVoicesOpen] = useState(false);
  // '[v10] Копирование карточек (решение №30)': выбор книги при копировании из цикла.
  const [copyBookOpen, setCopyBookOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Инлайн-переименование имени персонажа / заголовка атрибута.
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState('');
  const [editingAttrId, setEditingAttrId] = useState<number | null>(null);
  const [attrValue, setAttrValue] = useState('');

  const roleTimer = useRef<number | null>(null);
  const bioTimer = useRef<number | null>(null);
  const attrTimers = useRef<Map<number, number>>(new Map());

  const bookId = book.id;
  // '[v9] Серийная база знаний': область просмотра — книга или серия.
  // Переключатель показывается только если у книги есть серия.
  const seriesId = book.series_id ?? null;
  const [scope, setScope] = useState<'book' | 'series'>('book');
  const selected = useMemo(
    () => characters.find((c) => c.id === selectedId) ?? null,
    [characters, selectedId]
  );

  // --- Загрузка данных (книга или серия) -----------------------------------------
  const reloadBook = async () => {
    try {
      let chars: CharacterView[];
      let rels: RelationshipView[];
      if (scope === 'series' && seriesId != null) {
        [chars, rels] = await Promise.all([
          listSeriesCharacters(seriesId),
          listSeriesRelationships(seriesId)
        ]);
      } else {
        [chars, rels] = await Promise.all([
          listCharacters(bookId),
          listBookRelationships(bookId)
        ]);
      }
      const voiceList = await listVoices(bookId);
      setCharacters(chars);
      setRelationships(rels);
      setVoices(voiceList);
      setLoadError(null);
      return chars;
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
      return null;
    }
  };

  const reloadCharacterData = async (characterId: number) => {
    try {
      const [attrs, rels] = await Promise.all([
        listCharacterAttributes(characterId),
        listCharacterRelationships(characterId)
      ]);
      setAttributes(attrs);
      setCharRels(rels);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    let alive = true;
    setSelectedId(null);
    setAttributes([]);
    setCharRels([]);
    setMapOpen(false);
    void reloadBook().then((chars) => {
      if (alive && chars && chars.length > 0) setSelectedId(chars[0].id);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, scope]);

  // Данные выбранного персонажа.
  useEffect(() => {
    if (selectedId == null) return;
    let alive = true;
    void (async () => {
      await reloadCharacterData(selectedId);
      if (!alive) return;
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // Превью портретов (data URL через asset:image).
  useEffect(() => {
    let alive = true;
    for (const c of characters) {
      // Отладка №4: ключ превью — id персонажа (единый ключ: загрузка, сохранение,
      // RelationMap, список и карточка используют portraits[c.id]).
      if (!c.portrait_image_id || portraits[c.id]) continue;
      readImage(c.portrait_image_id)
        .then((url) => {
          if (alive && url) {
            setPortraits((m) => ({ ...m, [c.id]: url }));
          }
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characters]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // --- Персонажи -----------------------------------------------------------------
  const addCharacter = () => {
    void run(async () => {
      // '[v9]' В области серии создаём серийного персонажа (виден всем книгам цикла).
      const c =
        scope === 'series' && seriesId != null
          ? await createSeriesCharacter(seriesId)
          : await createCharacter(bookId);
      const chars = await reloadBook();
      if (chars) setSelectedId(c.id);
      setSubtab('attributes');
    });
  };

  const commitName = async () => {
    if (!selected) return;
    setEditingName(false);
    const value = nameValue.trim();
    if (!value) {
      setError('Имя персонажа не может быть пустым');
      return;
    }
    if (value === selected.name) return;
    await run(async () => {
      await updateCharacter(selected.id, { name: value });
      await reloadBook();
    });
  };

  const onRoleChange = (value: string) => {
    if (!selected) return;
    setCharacters((list) =>
      list.map((c) => (c.id === selected.id ? { ...c, role: value } : c))
    );
    if (roleTimer.current) window.clearTimeout(roleTimer.current);
    const id = selected.id;
    roleTimer.current = window.setTimeout(() => {
      void updateCharacter(id, { role: value })
        .then(() => reloadBook())
        .catch((e) => setError(e instanceof Error ? e.message : String(e)));
    }, 800);
  };

  const onBioChange = (value: string) => {
    if (!selected) return;
    setCharacters((list) =>
      list.map((c) => (c.id === selected.id ? { ...c, bio: value } : c))
    );
    if (bioTimer.current) window.clearTimeout(bioTimer.current);
    const id = selected.id;
    bioTimer.current = window.setTimeout(() => {
      void updateCharacter(id, { bio: value })
        .then(() => reloadBook())
        .catch((e) => setError(e instanceof Error ? e.message : String(e)));
    }, 800);
  };

  const onPickPortrait = () => {
    if (!selected) return;
    void run(async () => {
      const res = await pickCharacterPortrait(selected.id);
      if (!res) return;
      setPortraits((m) => ({ ...m, [selected.id]: res.dataUrl }));
      await reloadBook();
    });
  };

  const onRemovePortrait = () => {
    if (!selected) return;
    void run(async () => {
      const updated = await removeCharacterPortrait(selected.id);
      setPortraits((m) => {
        const next = { ...m };
        delete next[selected.id];
        return next;
      });
      setCharacters((list) => list.map((c) => (c.id === updated.id ? updated : c)));
    });
  };

  // '[v10] Копирование карточек (решение №30)': персонаж книга↔цикл.
  const onCopyToSeries = () => {
    if (!selected) return;
    void run(async () => {
      const c = await copyCharacterToSeries(selected.id);
      setNotice(`Персонаж «${c.name}» скопирован в сквозные данные цикла.`);
      await reloadBook();
    });
  };

  const onCopyToBook = (targetBookId: number) => {
    if (!selected) return;
    void run(async () => {
      const c = await copySeriesCharacterToBook(selected.id, targetBookId);
      setNotice(`Персонаж «${c.name}» скопирован в книгу.`);
      setCopyBookOpen(false);
      await reloadBook();
    });
  };

  // --- Атрибуты --------------------------------------------------------------------
  const addAttribute = () => {
    if (!selected) return;
    void run(async () => {
      await createCharacterAttribute(selected.id);
      await reloadCharacterData(selected.id);
      await reloadBook();
    });
  };

  const onAttrBodyChange = (attr: AttributeView, value: string) => {
    setAttributes((list) =>
      list.map((a) => (a.id === attr.id ? { ...a, body: value } : a))
    );
    const timers = attrTimers.current;
    const prev = timers.get(attr.id);
    if (prev) window.clearTimeout(prev);
    timers.set(
      attr.id,
      window.setTimeout(() => {
        void updateCharacterAttribute(attr.id, { body: value })
          .then(() => reloadCharacterData(attr.character_id))
          .catch((e) => setError(e instanceof Error ? e.message : String(e)));
      }, 800)
    );
  };

  const commitAttrTitle = async () => {
    if (editingAttrId == null) return;
    const id = editingAttrId;
    const characterId = attributes.find((a) => a.id === id)?.character_id ?? selected?.id;
    setEditingAttrId(null);
    const value = attrValue.trim();
    if (!value) {
      setError('Название атрибута не может быть пустым');
      return;
    }
    await run(async () => {
      await updateCharacterAttribute(id, { title: value });
      if (characterId) await reloadCharacterData(characterId);
    });
  };

  // --- Подтверждение удаления -------------------------------------------------------
  const confirmAction = async () => {
    if (!confirm) return;
    if (confirm.kind === 'character') {
      const removedId = confirm.character.id;
      await run(async () => {
        await deleteCharacter(removedId);
        const chars = await reloadBook();
        if (chars && selectedId === removedId) {
          setSelectedId(chars.length > 0 ? chars[0].id : null);
        }
      });
    } else if (confirm.kind === 'attribute') {
      const characterId = confirm.attribute.character_id;
      await run(async () => {
        await deleteCharacterAttribute(confirm.attribute.id);
        if (selectedId === characterId) await reloadCharacterData(characterId);
        await reloadBook();
      });
    } else {
      await run(async () => {
        await deleteRelationship(confirm.relationship.id);
        if (selectedId != null) await reloadCharacterData(selectedId);
        await reloadBook();
      });
    }
  };

  if (loadError) {
    return (
      <div className="card">
        <p className="library-error">Не удалось загрузить персонажей: {loadError}</p>
      </div>
    );
  }

  return (
    <div className="characters">
      {/* Шапка вкладки: счётчик, добавление, дашборд карты связей */}
      <div className="characters-toolbar">
        <h2 className="characters-toolbar__title">
          Персонажи <span className="characters-toolbar__count">{characters.length}</span>
        </h2>
        {/* '[v9]' Переключатель области: книга / серия (только если есть серия). */}
        {seriesId != null && (
          <div className="relmap-card__modes" role="radiogroup" aria-label="Область персонажей">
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
                    ? `Серийные персонажи — общие для всех книг цикла «${book.series_name ?? ''}»`
                    : 'Персонажи этой книги'
                }
                onClick={() => setScope(s.key)}
              >
                {s.label}
              </button>
            ))}
          </div>
        )}
        <span className="characters-toolbar__spacer" />
        <button
          type="button"
          className={mapOpen ? 'btn' : 'btn btn--accent'}
          disabled={busy || characters.length === 0}
          title={characters.length === 0 ? 'Сначала добавьте персонажа' : 'Дашборд карты связей'}
          onClick={() => setMapOpen((v) => !v)}
        >
          {mapOpen ? 'Скрыть карту связей' : 'Карта связей'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          title="Голоса озвучки: голоса книги и общие голоса, назначение персонажам"
          onClick={() => setVoicesOpen((v) => !v)}
        >
          {voicesOpen ? 'Скрыть голоса' : 'Голоса озвучки'}
        </button>
        <button type="button" className="btn btn--accent" disabled={busy} onClick={addCharacter}>
          + Добавить нового персонажа
        </button>
      </div>

      {error && <p className="status-err">{error}</p>}
      {notice && !error && <p className="status-ok">{notice}</p>}

      {/* Дашборд «Карта связей» */}
      {mapOpen && (
        <div className="card relmap-card">
          <div className="relmap-card__head">
            <span className="relmap-card__title">Карта связей</span>
            <div className="relmap-card__modes" role="radiogroup" aria-label="Режим отображения карты">
              {(
                [
                  { key: 'roles', label: 'Роли в истории' },
                  { key: 'basic', label: 'Базовый вид' }
                ] as { key: RelationMapMode; label: string }[]
              ).map((m) => (
                <button
                  key={m.key}
                  type="button"
                  role="radio"
                  aria-checked={mapMode === m.key}
                  className={`relmap-mode${mapMode === m.key ? ' relmap-mode--active' : ''}`}
                  onClick={() => setMapMode(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
          <RelationMap
            characters={characters}
            relationships={relationships}
            portraits={portraits}
            mode={mapMode}
            onSelectCharacter={(id) => {
              setSelectedId(id);
              setSubtab('attributes');
            }}
          />
        </div>
      )}

      {/* Панель «Голоса озвучки» (WP16): голоса книги и глобальные */}
      {voicesOpen && <VoicesPanel book={book} onChanged={() => void reloadBook()} />}

      {characters.length === 0 ? (
        <div className="card tree-empty">
          Персонажей пока нет. Нажмите «Добавить нового персонажа», чтобы создать первого: имя,
          роль в истории, атрибуты и связи.
        </div>
      ) : (
        <div className="characters-layout">
          {/* Список персонажей (выбор) */}
          <aside className="card characters-list" aria-label="Список персонажей">
            {characters.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`characters-list__item${c.id === selectedId ? ' characters-list__item--active' : ''}`}
                onClick={() => setSelectedId(c.id)}
              >
                {c.portrait_image_id && portraits[c.id] ? (
                  <img className="characters-list__avatar" src={portraits[c.id]} alt="" />
                ) : (
                  <span className="characters-list__avatar characters-list__avatar--empty">
                    {c.name.trim().charAt(0).toUpperCase() || '?'}
                  </span>
                )}
                <span className="characters-list__name" title={c.name}>
                  {c.name}
                </span>
                <span className="characters-list__meta">
                  {c.attribute_count} атр. · {c.relationship_count} св.
                </span>
              </button>
            ))}
          </aside>

          {/* Карточка персонажа */}
          {selected && (
            <section className="card character-card">
              <div className="character-card__head">
                <div className="character-card__portrait">
                  {selected.portrait_image_id && portraits[selected.id] ? (
                    <img
                      className="character-card__portrait-img"
                      src={portraits[selected.id]}
                      alt={`Портрет: ${selected.name}`}
                    />
                  ) : (
                    <span className="character-card__portrait-empty">
                      {selected.name.trim().charAt(0).toUpperCase() || '?'}
                    </span>
                  )}
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn--small"
                      disabled={busy}
                      onClick={onPickPortrait}
                    >
                      {selected.portrait_image_id ? 'Заменить портрет…' : 'Загрузить портрет…'}
                    </button>
                    {selected.portrait_image_id && (
                      <button
                        type="button"
                        className="btn btn--small btn--danger-ghost"
                        disabled={busy}
                        onClick={onRemovePortrait}
                      >
                        Удалить
                      </button>
                    )}
                  </div>
                </div>

                <div className="character-card__fields">
                  {editingName ? (
                    <input
                      className="input input--small character-card__name-input"
                      autoFocus
                      value={nameValue}
                      onChange={(e) => setNameValue(e.target.value)}
                      onBlur={() => void commitName()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitName();
                        } else if (e.key === 'Escape') {
                          setEditingName(false); // отмена без сохранения
                        }
                      }}
                    />
                  ) : (
                    <h3
                      className="character-card__name"
                      title="Кликните, чтобы переименовать"
                      onClick={() => {
                        setEditingName(true);
                        setNameValue(selected.name);
                      }}
                    >
                      {selected.name}
                    </h3>
                  )}

                  <label className="field">
                    <span className="field__label">Роль в истории</span>
                    <input
                      className="input"
                      type="text"
                      placeholder="Например: главный герой, наставник, антагонист"
                      value={selected.role}
                      disabled={busy}
                      onChange={(e) => onRoleChange(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field__label">Описание персонажа</span>
                    <textarea
                      className="input dialog-form__textarea"
                      rows={4}
                      placeholder="Кто этот персонаж: происхождение, цели, особенности…"
                      value={selected.bio}
                      disabled={busy}
                      onChange={(e) => onBioChange(e.target.value)}
                    />
                  </label>

                  {/* WP16: маппинг «персонаж → голос озвучки». */}
                  <label className="field">
                    <span className="field__label">Голос озвучки</span>
                    <select
                      className="input"
                      value={selected.voice_id ?? ''}
                      disabled={busy}
                      onChange={(e) => {
                        const raw = e.target.value;
                        void run(async () => {
                          await setCharacterVoice(selected.id, raw === '' ? null : Number(raw));
                          await reloadBook();
                        });
                      }}
                    >
                      <option value="">— не выбран —</option>
                      {voices
                        // '[v9]' Серийному персонажу доступен только глобальный голос.
                        .filter((v) => scope === 'series' ? v.book_id === null : true)
                        .map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                            {v.book_id === null ? ' (общий)' : ''}
                          </option>
                        ))}
                    </select>
                    <span className="field__hint">
                      Голос для озвучки реплик персонажа; его описание уходит в TTS-модель.
                    </span>
                  </label>

                  <div className="row row--end">
                    {/* '[v10] Решение №30': копирование карточки между областями. */}
                    {scope === 'book' && seriesId != null && (
                      <button
                        type="button"
                        className="btn btn--small"
                        disabled={busy}
                        title={`Скопировать карточку в сквозные данные цикла «${book.series_name ?? ''}»`}
                        onClick={onCopyToSeries}
                      >
                        Скопировать в цикл
                      </button>
                    )}
                    {scope === 'series' && seriesId != null && (
                      <button
                        type="button"
                        className="btn btn--small"
                        disabled={busy}
                        title="Скопировать карточку в одну из книг цикла"
                        onClick={() => {
                          setNotice(null);
                          setCopyBookOpen(true);
                        }}
                      >
                        Скопировать в книгу…
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn--small btn--danger-ghost"
                      disabled={busy}
                      onClick={() => setConfirm({ kind: 'character', character: selected })}
                    >
                      Удалить персонажа
                    </button>
                  </div>
                </div>
              </div>

              {/* Подвкладки «Атрибуты» / «Связи» */}
              <div className="character-card__tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={subtab === 'attributes'}
                  className={`character-card__tab${subtab === 'attributes' ? ' character-card__tab--active' : ''}`}
                  onClick={() => setSubtab('attributes')}
                >
                  Атрибуты
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subtab === 'relations'}
                  className={`character-card__tab${subtab === 'relations' ? ' character-card__tab--active' : ''}`}
                  onClick={() => setSubtab('relations')}
                >
                  Связи
                </button>
              </div>

              {subtab === 'attributes' ? (
                <div className="character-card__panel">
                  <div className="row row--between">
                    <span className="panel-hint">
                      Именованные блоки профиля: «Детство», «Характер», «Внешность»… Включённые
                      блоки попадают в контекст ИИ.
                    </span>
                    <button
                      type="button"
                      className="btn btn--small"
                      disabled={busy}
                      onClick={addAttribute}
                    >
                      + Добавить атрибут
                    </button>
                  </div>

                  {attributes.length === 0 ? (
                    <p className="placeholder-note">Атрибутов пока нет.</p>
                  ) : (
                    attributes.map((a) => (
                      <div className="attr-block" key={a.id}>
                        <div className="attr-block__head">
                          {editingAttrId === a.id ? (
                            <input
                              className="input input--small attr-block__title-input"
                              autoFocus
                              value={attrValue}
                              onChange={(e) => setAttrValue(e.target.value)}
                              onBlur={() => void commitAttrTitle()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void commitAttrTitle();
                                } else if (e.key === 'Escape') {
                                  setEditingAttrId(null);
                                }
                              }}
                            />
                          ) : (
                            <h4
                              className="attr-block__title"
                              title="Кликните, чтобы переименовать"
                              onClick={() => {
                                setEditingAttrId(a.id);
                                setAttrValue(a.title);
                              }}
                            >
                              {a.title}
                            </h4>
                          )}
                          <button
                            type="button"
                            className={`badge${a.is_draft ? '' : ' world-element__status--ready'}`}
                            title="Статус атрибута: нажмите, чтобы переключить"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await updateCharacterAttribute(a.id, { is_draft: !a.is_draft });
                                await reloadCharacterData(a.character_id);
                              })
                            }
                          >
                            {a.is_draft ? 'Черновик' : 'Готово'}
                          </button>
                          <label className="attr-block__context" title="Включать атрибут в контекст ИИ">
                            <input
                              type="checkbox"
                              checked={a.enabled}
                              disabled={busy}
                              onChange={(e) =>
                                void run(async () => {
                                  await updateCharacterAttribute(a.id, { enabled: e.target.checked });
                                  await reloadCharacterData(a.character_id);
                                })
                              }
                            />
                            <span>в контекст ИИ</span>
                          </label>
                          <RowMenu
                            label={`Атрибут: ${a.title}`}
                            items={[
                              {
                                label: 'Переименовать',
                                onClick: () => {
                                  setEditingAttrId(a.id);
                                  setAttrValue(a.title);
                                }
                              },
                              {
                                label: 'Удалить атрибут',
                                danger: true,
                                onClick: () => setConfirm({ kind: 'attribute', attribute: a })
                              }
                            ]}
                          />
                        </div>
                        <textarea
                          className="input dialog-form__textarea"
                          rows={3}
                          placeholder="Текст атрибута…"
                          value={a.body}
                          onChange={(e) => onAttrBodyChange(a, e.target.value)}
                        />
                      </div>
                    ))
                  )}
                </div>
              ) : (
                <div className="character-card__panel">
                  <div className="row row--between">
                    <span className="panel-hint">
                      Связь — одно ребро графа: появляется у обоих персонажей, удаление исчезает
                      у обоих.
                    </span>
                    <button
                      type="button"
                      className="btn btn--small"
                      disabled={busy || characters.length < 2}
                      title={characters.length < 2 ? 'Нужно минимум два персонажа' : undefined}
                      onClick={() => setRelDialogOpen(true)}
                    >
                      + Добавить связь
                    </button>
                  </div>

                  {charRels.length === 0 ? (
                    <p className="placeholder-note">Связей пока нет.</p>
                  ) : (
                    charRels.map((r) => {
                      const { color, label: colorLabel } = relationColor(r.color);
                      const text =
                        r.direction === 'out'
                          ? `${selected.name} → ${r.other_name}`
                          : `${r.other_name} → ${selected.name}`;
                      const note = r.label?.trim() || r.type?.trim() || '';
                      return (
                        <div className="rel-row" key={r.id}>
                          <span
                            className="rel-row__dot"
                            style={{ background: color }}
                            title={`Цвет связи: ${colorLabel}`}
                          />
                          <span className="rel-row__text">
                            {text}
                            {note && <span className="rel-row__note">{note}</span>}
                          </span>
                          <button
                            type="button"
                            className="btn btn--small btn--danger-ghost"
                            disabled={busy}
                            onClick={() => setConfirm({ kind: 'relationship', relationship: r })}
                          >
                            Удалить
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* Модальное окно «Новая связь» (ТЗ 5.1.4) */}
      {relDialogOpen && selected && (
        <NewRelationDialog
          characters={characters}
          initialFromId={selected.id}
          onClose={() => setRelDialogOpen(false)}
          onCreated={async () => {
            if (selectedId != null) await reloadCharacterData(selectedId);
            await reloadBook();
          }}
        />
      )}

      {/* '[v10] Копирование карточек (решение №30)': выбор книги при копировании из цикла */}
      {copyBookOpen && selected && seriesId != null && (
        <CopyToBookDialog
          title="Скопировать персонажа в книгу"
          itemName={selected.name}
          seriesId={seriesId}
          currentBookId={bookId}
          busy={busy}
          onPick={(bid) => onCopyToBook(bid)}
          onClose={() => setCopyBookOpen(false)}
        />
      )}

      {/* Подтверждение удаления */}
      {confirm && (
        <ConfirmDialog
          title={
            confirm.kind === 'character'
              ? 'Удалить персонажа?'
              : confirm.kind === 'attribute'
                ? 'Удалить атрибут?'
                : 'Удалить связь?'
          }
          message={
            confirm.kind === 'character' ? (
              <>
                Персонаж «<b>{confirm.character.name}</b>» будет удалён вместе с атрибутами; все
                его связи исчезнут у обоих персонажей.
              </>
            ) : confirm.kind === 'attribute' ? (
              <>
                Атрибут «<b>{confirm.attribute.title}</b>» будет удалён.
              </>
            ) : (
              <>
                Связь «<b>{confirm.relationship.from_name} → {confirm.relationship.to_name}</b>»{' '}
                будет удалена у обоих персонажей.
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

// --- Модальное окно «Новая связь» --------------------------------------------------

interface NewRelationDialogProps {
  characters: CharacterView[];
  initialFromId: number;
  onClose: () => void;
  onCreated: () => Promise<void>;
}

function NewRelationDialog({ characters, initialFromId, onClose, onCreated }: NewRelationDialogProps) {
  const [fromId, setFromId] = useState<number>(initialFromId);
  const [toId, setToId] = useState<number | ''>('');
  const [color, setColor] = useState('neutral');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const from = characters.find((c) => c.id === fromId);
  const to = characters.find((c) => c.id === toId);
  const { color: hex } = relationColor(color);

  const submit = async () => {
    if (!from || !to || from.id === to.id) {
      setError('Выберите двух разных персонажей');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // '[v9]' Область связи определяется персонажем: серийный персонаж → связь
      // серии, книжный → связь книги (оба конца связи всегда в одной области).
      const scopeArg =
        from.series_id != null
          ? { seriesId: from.series_id }
          : { bookId: from.book_id ?? undefined };
      await createRelationship({
        ...scopeArg,
        fromId: from.id,
        toId: to.id,
        color
      });
      await onCreated();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Новая связь" onClose={busy ? () => undefined : onClose}>
      <div className="dialog-form">
        <label className="field">
          <span className="field__label">Первый персонаж</span>
          <select
            className="input"
            value={fromId}
            disabled={busy}
            onChange={(e) => setFromId(Number(e.target.value))}
          >
            {characters.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span className="field__label">Второй персонаж</span>
          <select
            className="input"
            value={toId}
            disabled={busy}
            onChange={(e) => setToId(e.target.value === '' ? '' : Number(e.target.value))}
          >
            <option value="">Выберите персонажа…</option>
            {characters
              .filter((c) => c.id !== fromId)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </select>
        </label>

        <div className="field">
          <span className="field__label">Цвет связи</span>
          <div className="rel-palette" role="radiogroup" aria-label="Цвет связи">
            {RELATION_PALETTE.map((c) => (
              <label
                key={c.key}
                className={`rel-palette__item${color === c.key ? ' rel-palette__item--active' : ''}`}
                title={c.label}
              >
                <input
                  type="radio"
                  name="rel-color"
                  value={c.key}
                  checked={color === c.key}
                  disabled={busy}
                  onChange={() => setColor(c.key)}
                />
                <span className="rel-palette__dot" style={{ background: c.color }} />
                <span className="rel-palette__label">{c.label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Предпросмотр направлений A → B / B → A */}
        <div className="rel-preview" aria-live="polite">
          {from && to ? (
            <>
              <span className="rel-preview__line" style={{ color: hex }}>
                {from.name} <span className="rel-preview__arrow">→</span> {to.name}
              </span>
              <span className="rel-preview__line rel-preview__line--muted">
                {to.name} <span className="rel-preview__arrow">→</span> {from.name}
              </span>
              <span className="field__hint">
                Связь появится у обоих персонажей (одно ребро графа в обе стороны).
              </span>
            </>
          ) : (
            <span className="field__hint">Выберите обоих персонажей, чтобы увидеть предпросмотр.</span>
          )}
        </div>

        {error && <p className="status-err">{error}</p>}

        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void submit()}
            disabled={busy || !from || !to || from.id === to.id}
          >
            {busy ? 'Подождите…' : 'Создать связь'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}