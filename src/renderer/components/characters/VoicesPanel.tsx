import { useCallback, useEffect, useState } from 'react';
import {
  createVoice,
  deleteVoice,
  listVoices,
  updateVoice,
  type BookView,
  type VoiceView
} from '../../api';
import Dialog from '../Dialog';
import RowMenu from '../RowMenu';
import { ConfirmDialog } from '../structure/StructureDialogs';

// Панель «Голоса озвучки» (WP16 фазы 3, ТЗ 5.3): голоса текущей книги и
// глобальные голоса (видны и доступны всем книгам). Создание, переименование,
// описание тембра/характера/манеры речи (описание уходит в запрос TTS-модели —
// решение О5), удаление. Маппинг «персонаж → голос» — в карточке персонажа
// (селект «Голос озвучки»); здесь показывается, сколько персонажей использует голос.

interface VoicesPanelProps {
  book: BookView;
  /** После изменения голосов — перезагрузить данные (мог измениться маппинг). */
  onChanged: () => void | Promise<void>;
}

type FormState = { mode: 'create' } | { mode: 'edit'; voice: VoiceView };

// Склонение: 1 персонаж, 2-4 персонажа, 5+ персонажей.
function charactersWord(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'персонаж';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'персонажа';
  return 'персонажей';
}

export default function VoicesPanel({ book, onChanged }: VoicesPanelProps) {
  const [voices, setVoices] = useState<VoiceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<VoiceView | null>(null);

  const reload = useCallback(async () => {
    try {
      setVoices(await listVoices(book.id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [book.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const bookVoices = voices.filter((v) => v.book_id !== null);
  const globalVoices = voices.filter((v) => v.book_id === null);

  const removeVoice = async (voice: VoiceView) => {
    await deleteVoice(voice.id);
    await reload();
    await onChanged();
  };

  const renderRow = (v: VoiceView) => (
    <li className="voices-item" key={v.id}>
      <div className="voices-item__main">
        <span className="voices-item__name" title={v.description || undefined}>
          {v.name}
        </span>
        {v.book_id === null && <span className="badge badge--small">общий</span>}
        {v.character_count > 0 && (
          <span className="badge badge--small">
            {v.character_count} {charactersWord(v.character_count)}
          </span>
        )}
      </div>
      {v.description && <div className="voices-item__desc">{v.description}</div>}
      <RowMenu
        label={v.name}
        items={[
          { label: 'Изменить…', onClick: () => setForm({ mode: 'edit', voice: v }) },
          { label: 'Удалить', danger: true, onClick: () => setConfirmDelete(v) }
        ]}
      />
    </li>
  );

  return (
    <section className="card voices-card" aria-label="Голоса озвучки">
      <div className="voices-card__head">
        <div>
          <h3 className="voices-card__title">Голоса озвучки</h3>
          <p className="panel-hint">
            Голос — тембр, характер и манера речи персонажа; описание уходит в запрос
            TTS-модели. Голоса книги видны только в этой книге, общие — во всех.
          </p>
        </div>
        <button type="button" className="btn btn--accent" onClick={() => setForm({ mode: 'create' })}>
          + Создать голос
        </button>
      </div>

      {error && <p className="status-err">{error}</p>}

      {voices.length === 0 ? (
        <p className="panel-hint">
          Голосов пока нет. Создайте голос для книги или используйте общие голоса — их
          назначайте персонажам на вкладке «Персонажи» (поле «Голос озвучки»).
        </p>
      ) : (
        <div className="voices-groups">
          {bookVoices.length > 0 && (
            <div className="voices-group">
              <h4 className="voices-group__title">Эта книга</h4>
              <ul className="voices-list">{bookVoices.map(renderRow)}</ul>
            </div>
          )}
          {globalVoices.length > 0 && (
            <div className="voices-group">
              <h4 className="voices-group__title">Общие (для всех книг)</h4>
              <ul className="voices-list">{globalVoices.map(renderRow)}</ul>
            </div>
          )}
        </div>
      )}

      {form && (
        <VoiceFormDialog
          book={book}
          state={form}
          onClose={() => setForm(null)}
          onSaved={async () => {
            setForm(null);
            await reload();
            await onChanged();
          }}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title="Удалить голос?"
          message={
            <>
              Голос «{confirmDelete.name}» будет удалён.
              {confirmDelete.character_count > 0 && (
                <>
                  {' '}
                  Назначенные голоса персонажи ({confirmDelete.character_count}{' '}
                  {charactersWord(confirmDelete.character_count)}) останутся без голоса — сами
                  персонажи не удаляются.
                </>
              )}{' '}
              Готовые аудиозаписи не удаляются.
            </>
          }
          confirmLabel="Удалить голос"
          danger
          onConfirm={() => removeVoice(confirmDelete)}
          onClose={() => setConfirmDelete(null)}
        />
      )}
    </section>
  );
}

interface VoiceFormDialogProps {
  book: BookView;
  state: FormState;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

// Диалог создания/редактирования голоса: название, описание, область
// (книга или «доступен во всех книгах»).
function VoiceFormDialog({ book, state, onClose, onSaved }: VoiceFormDialogProps) {
  const editing = state.mode === 'edit' ? state.voice : null;
  const [name, setName] = useState(editing?.name ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [isGlobal, setIsGlobal] = useState(editing ? editing.book_id === null : false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        await updateVoice(editing.id, {
          name,
          description,
          bookId: isGlobal ? null : (editing.book_id ?? book.id)
        });
      } else {
        await createVoice({ bookId: isGlobal ? null : book.id, name, description });
      }
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={editing ? 'Голос: изменение' : 'Новый голос'} onClose={busy ? () => undefined : onClose}>
      <div className="dialog-form">
        <label className="field">
          <span className="field__label">Название голоса</span>
          <input
            className="input"
            type="text"
            autoFocus
            placeholder="Например: «Мария — мягкий alto» или «Диктор»"
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <label className="field">
          <span className="field__label">Описание тембра, характера и манеры речи</span>
          <textarea
            className="input dialog-form__textarea"
            rows={4}
            placeholder="Например: низкий бархатный голос, спокойная речь, лёгкая хрипотца; для пожилых персонажей — медленно…"
            value={description}
            disabled={busy}
            onChange={(e) => setDescription(e.target.value)}
          />
          <span className="field__hint">
            Для промпт-моделей TTS это описание уходит в запрос (решение О5).
          </span>
        </label>

        <label className="field field--check">
          <input
            type="checkbox"
            checked={isGlobal}
            disabled={busy}
            onChange={(e) => setIsGlobal(e.target.checked)}
          />
          <span>Доступен во всех книгах (глобальный голос)</span>
        </label>

        {error && <p className="status-err">{error}</p>}

        <div className="row row--end">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button type="button" className="btn" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Подождите…' : editing ? 'Сохранить' : 'Создать голос'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}