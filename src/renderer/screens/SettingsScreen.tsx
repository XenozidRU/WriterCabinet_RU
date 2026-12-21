import { useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type {
  BackupAutoSettings,
  BackupRow,
  BackupStatus,
  MapView,
  PromptTemplateView,
  ThemeMode
} from '../api';
import { ConfirmDialog, dialogError } from '../components/structure/StructureDialogs';

// Настройки приложения (WP7–WP8, ТЗ 5.1.13–5.1.14). Разделы:
//  • «Приложение» — тема, карта истории, рабочая область;
//  • «Хранилище и бэкапы» — ручной/автоматический бэкап, восстановление, папка;
//  • «ИИ → Промпты» — редактирование промптов (глобальны для всех книг).
// Тема синхронизируется с App.tsx через событие 'kabir:theme' и app_settings.theme.

export const THEME_EVENT = 'kabir:theme';
const THEME_KEY = 'kabir.theme';

// Маска имени плейсхолдера промпта — ЗЕРКАЛО PLACEHOLDER_NAME_RE в
// src/main/prompts.js: имя плейсхолдера — слово из букв/цифр/пробелов/дефисов.
// Фрагменты, не похожие на имя (примеры JSON в тексте промпта: {"name": ...}),
// плейсхолдерами не считаются — тот же фильтр должен стоять в UI-валидаторе
// ниже (иначе красные ошибки на шаблонах с JSON-примерами). Держать в синхроне.
const PLACEHOLDER_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u;

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} МБ`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
}

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('ru-RU');
}

// --- Раздел «Приложение» -------------------------------------------------------------

const THEME_OPTIONS: { id: ThemeMode; label: string }[] = [
  { id: 'light', label: 'Светлая' },
  { id: 'dark', label: 'Тёмная' },
  { id: 'system', label: 'Системная' }
];

const MAP_VIEW_OPTIONS: { id: MapView; label: string }[] = [
  { id: 'graph', label: 'Граф' },
  { id: 'list', label: 'Список' }
];

function AppSettingsCard() {
  const [settings, setSettings] = useState<api.AppSettingsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const view = await api.getAppSettings();
        if (cancelled) return;
        if (view) setSettings(view);
        else setLoadError('Настройки недоступны: приложение запущено вне Electron.');
      } catch (e) {
        if (!cancelled) setLoadError(dialogError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const patch = async (data: api.AppSettingsInput, themeEcho?: ThemeMode) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.saveAppSettings(data);
      setSettings(saved);
      setNotice('Сохранено');
      if (themeEcho) {
        localStorage.setItem(THEME_KEY, themeEcho);
        window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: themeEcho }));
      }
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <div className="card">
        <h2>Приложение</h2>
        <p className="status-err">{loadError}</p>
      </div>
    );
  }
  if (!settings) {
    return (
      <div className="card">
        <h2>Приложение</h2>
        <p className="muted-note">Загрузка настроек…</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h2>Приложение</h2>

      <div className="field">
        <span className="field__label">Тема оформления</span>
        <div className="seg" role="group" aria-label="Тема">
          {THEME_OPTIONS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`seg__btn${settings.theme === t.id ? ' seg__btn--active' : ''}`}
              disabled={busy}
              onClick={() => void patch({ theme: t.id }, t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <span className="field__hint">Светлая, тёмная или как в системе. Интерфейс — только русский.</span>
      </div>

      <div className="field">
        <span className="field__label">Карта истории</span>
        <div className="seg" role="group" aria-label="Вид карты истории">
          {MAP_VIEW_OPTIONS.map((v) => (
            <button
              key={v.id}
              type="button"
              className={`seg__btn${settings.map_view === v.id ? ' seg__btn--active' : ''}`}
              disabled={busy}
              onClick={() => void patch({ map_view: v.id })}
            >
              {v.label}
            </button>
          ))}
        </div>
      </div>

      <label className="field field--check">
        <input
          type="checkbox"
          checked={settings.map_scenes_as_list === 1}
          disabled={busy}
          onChange={(e) => void patch({ map_scenes_as_list: e.target.checked })}
        />
        <span>Показывать сцены в виде списка</span>
      </label>

      <label className="field">
        <span className="field__label">Сюжетных линий на странице</span>
        <input
          className="input input--num"
          type="number"
          min={2}
          max={5}
          value={settings.plotlines_per_page}
          disabled={busy}
          onChange={(e) => {
            const n = Number(e.target.value);
            setSettings((s) => (s ? { ...s, plotlines_per_page: n } : s));
          }}
          onBlur={(e) => {
            const n = Math.round(Number(e.target.value));
            // Отладка №3: диапазон 2–5, по умолчанию 2.
            if (!Number.isFinite(n) || n < 2 || n > 5) {
              setError('Число линий на стр.: от 2 до 5');
              setSettings((s) => (s ? { ...s, plotlines_per_page: 2 } : s));
              return;
            }
            if (n !== settings.plotlines_per_page) void patch({ plotlines_per_page: n });
          }}
        />
        <span className="field__hint">От 2 до 5.</span>
      </label>

      <label className="field field--check">
        <input
          type="checkbox"
          checked={settings.workspace_behavior === 'auto'}
          disabled={busy}
          onChange={(e) => void patch({ workspace_behavior: e.target.checked ? 'auto' : 'manual' })}
        />
        <span>Автооткрытие панелей и переключение вкладок при смене активного объекта</span>
      </label>

      {error && <p className="status-err">{error}</p>}
      {notice && !error && <p className="status-ok">{notice}</p>}
    </div>
  );
}

// --- Раздел «Хранилище и бэкапы» -----------------------------------------------------

function StorageCard() {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoDraft, setAutoDraft] = useState<BackupAutoSettings | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BackupRow | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<BackupRow | null>(null);
  const [restored, setRestored] = useState<{ restartRequired: boolean } | null>(null);

  const load = async () => {
    try {
      const s = await api.getBackupStatus();
      setStatus(s);
      setLoadError(null);
      if (s) setAutoDraft({ enabled: s.autoEnabled, intervalDays: s.intervalDays, keep: s.keep });
    } catch (e) {
      setLoadError(dialogError(e));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const createManual = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const row = await api.createBackup('manual');
      setNotice(`Бэкап создан: ${fmtBytes(row.size_bytes)}`);
      await load();
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const saveAuto = async () => {
    if (!autoDraft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.setBackupAuto(autoDraft);
      setNotice('Настройки автобэкапа сохранены');
      await load();
    } catch (e) {
      setError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    await api.deleteBackup(deleteTarget.id);
    setNotice('Бэкап удалён');
    await load();
  };

  const doRestore = async () => {
    if (!restoreTarget) return;
    const res = await api.restoreBackup(restoreTarget.id);
    setRestored({ restartRequired: res.restartRequired });
    setNotice('Восстановление подготовлено');
    await load();
  };

  if (loadError) {
    return (
      <div className="card">
        <h2>Хранилище и бэкапы</h2>
        <p className="status-err">{loadError}</p>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="card">
        <h2>Хранилище и бэкапы</h2>
        <p className="muted-note">Загрузка…</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h2>Хранилище и бэкапы</h2>

      {status.pendingRestore && (
        <div className="banner banner--warn">
          Есть отложенное восстановление: оно применится при следующем запуске приложения.
        </div>
      )}
      {restored && (
        <div className="banner banner--warn">
          {restored.restartRequired
            ? 'Восстановление будет применено при следующем запуске. Перезапустите приложение.'
            : 'Восстановление выполнено.'}
        </div>
      )}

      <div className="storage-grid">
        <div className="storage-item">
          <b>{fmtBytes(status.dbSizeBytes)}</b>
          <span>база данных</span>
        </div>
        <div className="storage-item">
          <b>{fmtBytes(status.assetsSizeBytes)}</b>
          <span>ресурсы (обложки, вложения)</span>
        </div>
        <div className="storage-item">
          <b>{status.backups.length}</b>
          <span>бэкапов</span>
        </div>
      </div>
      <p className="muted-note storage-item__path">Папка: {status.backupsDir}</p>

      <div className="row">
        <button type="button" className="btn btn--small" disabled={busy} onClick={() => void createManual()}>
          {busy ? 'Создание…' : 'Создать бэкап'}
        </button>
        <button type="button" className="btn btn--small btn--ghost" onClick={() => api.openBackupsFolder()}>
          Открыть папку
        </button>
      </div>

      <div className="field">
        <span className="field__label">Автобэкап</span>
        <label className="field field--check">
          <input
            type="checkbox"
            checked={autoDraft?.enabled ?? false}
            disabled={busy}
            onChange={(e) => setAutoDraft((d) => (d ? { ...d, enabled: e.target.checked } : d))}
          />
          <span>Включить автоматический бэкап</span>
        </label>
        <div className="row">
          <label className="field field--inline">
            <span className="field__label">Раз в дней</span>
            <input
              className="input input--num"
              type="number"
              min={1}
              max={365}
              value={autoDraft?.intervalDays ?? 7}
              disabled={busy || !autoDraft?.enabled}
              onChange={(e) =>
                setAutoDraft((d) => (d ? { ...d, intervalDays: Math.max(1, Math.round(Number(e.target.value)) || 1) } : d))
              }
            />
          </label>
          <label className="field field--inline">
            <span className="field__label">Хранить копий</span>
            <input
              className="input input--num"
              type="number"
              min={1}
              max={100}
              value={autoDraft?.keep ?? 5}
              disabled={busy || !autoDraft?.enabled}
              onChange={(e) =>
                setAutoDraft((d) => (d ? { ...d, keep: Math.max(1, Math.round(Number(e.target.value)) || 1) } : d))
              }
            />
          </label>
          <button
            type="button"
            className="btn btn--small btn--ghost"
            disabled={busy}
            onClick={() => void saveAuto()}
          >
            Сохранить
          </button>
        </div>
        {status.nextAutoDue && <span className="field__hint">Следующий автобэкап: {fmtDateTime(status.nextAutoDue)}</span>}
        {status.lastBackup && (
          <span className="field__hint">Последний бэкап: {fmtDateTime(status.lastBackup.created_at)}</span>
        )}
      </div>

      {status.backups.length > 0 && (
        <table className="backup-table">
          <thead>
            <tr>
              <th>Когда</th>
              <th>Тип</th>
              <th>Размер</th>
              <th>Файл</th>
              <th aria-label="Действия" />
            </tr>
          </thead>
          <tbody>
            {status.backups.map((b) => (
              <tr key={b.id}>
                <td>{fmtDateTime(b.created_at)}</td>
                <td>
                  <span className="backup-table__kind">{b.kind === 'auto' ? 'авто' : 'ручной'}</span>
                </td>
                <td>{fmtBytes(b.size_bytes)}</td>
                <td>{b.exists === false ? <span className="status-warn">нет на диске</span> : 'есть'}</td>
                <td className="backup-table__actions">
                  <button
                    type="button"
                    className="btn btn--small btn--ghost"
                    disabled={busy || b.exists === false}
                    onClick={() => setRestoreTarget(b)}
                    title="Восстановить книгу из этого бэкапа"
                  >
                    Восстановить
                  </button>
                  <button
                    type="button"
                    className="btn btn--small btn--danger"
                    disabled={busy}
                    onClick={() => setDeleteTarget(b)}
                    title="Удалить файл бэкапа"
                  >
                    Удалить
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {status.backups.length === 0 && <p className="muted-note">Бэкапов пока нет.</p>}

      {error && <p className="status-err">{error}</p>}
      {notice && !error && <p className="status-ok">{notice}</p>}

      {deleteTarget && (
        <ConfirmDialog
          title="Удалить бэкап"
          message={`Бэкап от ${fmtDateTime(deleteTarget.created_at)} будет удалён с диска. Действие необратимо.`}
          confirmLabel="Удалить"
          danger
          onConfirm={doDelete}
          onClose={() => setDeleteTarget(null)}
        />
      )}
      {restoreTarget && (
        <ConfirmDialog
          title="Восстановить из бэкапа"
          message={
            <>
              Текущая база будет заменена содержимым бэкапа от {fmtDateTime(restoreTarget.created_at)}.
              {restoreTarget.kind === 'auto' ? ' Авто-' : ' Ручной'} бэкап. Перед заменой создаётся резервная копия.
              {' '}Требуется перезапуск приложения.
            </>
          }
          confirmLabel="Восстановить"
          danger
          onConfirm={doRestore}
          onClose={() => setRestoreTarget(null)}
        />
      )}
    </div>
  );
}

// --- Основной экран -------------------------------------------------------------------

export default function SettingsScreen() {
  const [prompts, setPrompts] = useState<PromptTemplateView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState('');
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resetTarget, setResetTarget] = useState<PromptTemplateView | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const selectPrompt = (list: PromptTemplateView[] | null, key: string) => {
    const p = list?.find((x) => x.key === key);
    setSelectedKey(key);
    if (p) {
      setDraft(p.body);
      setDirty(false);
      setSaveError(null);
      setNotice(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await api.listPrompts();
        if (cancelled) return;
        setPrompts(list);
        setLoadError(null);
        if (list.length) selectPrompt(list, list[0].key);
      } catch (e) {
        if (!cancelled) setLoadError(dialogError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = useMemo(() => prompts?.find((p) => p.key === selectedKey) ?? null, [prompts, selectedKey]);

  // Группы в порядке появления в реестре.
  const groups = useMemo(() => {
    if (!prompts) return [];
    const order: string[] = [];
    const map = new Map<string, PromptTemplateView[]>();
    for (const p of prompts) {
      if (!map.has(p.group)) {
        map.set(p.group, []);
        order.push(p.group);
      }
      map.get(p.group)!.push(p);
    }
    return order.map((g) => ({ name: g, items: map.get(g)! }));
  }, [prompts]);

  // Валидация черновика (зеркалит проверки main-процесса, prompts.js): из
  // учёта исключаются фрагменты, не похожие на имя плейсхолдера (JSON-примеры).
  const unknownPlaceholders = useMemo(() => {
    if (!selected) return [];
    const allowed = new Set(selected.placeholders);
    const re = /\{([^{}\n]+)\}/g;
    const out = new Set<string>();
    let m;
    while ((m = re.exec(draft)) !== null) {
      if (!PLACEHOLDER_NAME_RE.test(m[1])) continue;
      if (!allowed.has(m[1])) out.add(m[1]);
    }
    return [...out];
  }, [draft, selected]);

  const missingRequired = useMemo(() => {
    if (!selected) return [];
    return selected.required.filter((r) => !draft.includes(`{${r}}`));
  }, [draft, selected]);

  // Вставка плейсхолдера в позицию курсора.
  const insertPlaceholder = (name: string) => {
    const token = `{${name}}`;
    const ta = textareaRef.current;
    if (!ta) {
      setDraft((d) => d + token);
      setDirty(true);
      return;
    }
    const start = ta.selectionStart ?? draft.length;
    const end = ta.selectionEnd ?? start;
    const next = draft.slice(0, start) + token + draft.slice(end);
    setDraft(next);
    setDirty(true);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + token.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  const save = async () => {
    if (!selected || busy) return;
    setBusy(true);
    setSaveError(null);
    setNotice(null);
    try {
      await api.savePrompt(selected.key, draft);
      const list = await api.listPrompts();
      setPrompts(list);
      setDirty(false);
      setNotice('Промпт сохранён');
    } catch (e) {
      setSaveError(dialogError(e));
    } finally {
      setBusy(false);
    }
  };

  const doReset = async () => {
    if (!resetTarget) return;
    await api.resetPrompt(resetTarget.key);
    const list = await api.listPrompts();
    setPrompts(list);
    selectPrompt(list, resetTarget.key);
    setNotice('Возвращён образец промпта');
  };

  return (
    <section className="screen">
      <h1>Настройки</h1>
      <p className="screen__subtitle">Приложение, хранилище и ИИ</p>

      <AppSettingsCard />
      <StorageCard />

      <div className="card prompts-card">
        <h2>ИИ → Промпты</h2>
        <p className="placeholder-note">
          Все промпты, которые приложение отправляет в модель: роль ИИ-ассистента, обёртка стиля,
          генерация сцены, очеловечивание, анализ стиля и AI-редактирование. Промпты глобальны —
          общие для всех книг. Плейсхолдеры в фигурных скобках заменяются данными книги при
          отправке запроса; список допустимых плейсхолдеров показан под каждым промптом.
        </p>

        {loadError && <p className="status-err">{loadError}</p>}
        {!prompts && !loadError && <p className="muted-note">Загрузка промптов…</p>}

        {prompts && (
          <div className="prompts-layout">
            <nav className="prompts-nav" aria-label="Список промптов">
              {groups.map((g) => (
                <div key={g.name} className="prompts-nav__group">
                  <div className="prompts-nav__title">{g.name}</div>
                  {g.items.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      className={`prompts-nav__item${p.key === selectedKey ? ' prompts-nav__item--active' : ''}`}
                      onClick={() => selectPrompt(prompts, p.key)}
                    >
                      <span>{p.title}</span>
                      {p.changed && <span className="badge badge--changed" title="Отличается от образца">изменён</span>}
                    </button>
                  ))}
                </div>
              ))}
            </nav>

            {selected && (
              <div className="prompts-editor">
                <div className="prompts-editor__head">
                  <h3>{selected.title}</h3>
                  {selected.changed && (
                    <span className="badge badge--changed" title="Отличается от образца">изменён</span>
                  )}
                </div>
                <p className="prompts-editor__desc">{selected.description}</p>

                <div className="prompts-editor__placeholders">
                  <span className="muted-note">Плейсхолдеры (нажмите, чтобы вставить):</span>
                  {selected.placeholders.length === 0 && <span className="muted-note"> нет</span>}
                  {selected.placeholders.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className="chip"
                      title={
                        selected.required.includes(name)
                          ? 'Обязательный плейсхолдер: при удалении из промпта его значение всё равно будет добавлено'
                          : 'Необязательный плейсхолдер'
                      }
                      onClick={() => insertPlaceholder(name)}
                    >
                      {`{${name}}`}
                    </button>
                  ))}
                </div>

                <textarea
                  ref={textareaRef}
                  className="prompts-editor__text"
                  value={draft}
                  rows={14}
                  spellCheck={false}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setDirty(true);
                    setSaveError(null);
                  }}
                />

                {unknownPlaceholders.length > 0 && (
                  <p className="status-err">
                    Неизвестный плейсхолдер: {'{'}
                    {unknownPlaceholders.join('}, {')}
                    {'}'}. Допустимые:{' '}
                    {selected.placeholders.length
                      ? selected.placeholders.map((p) => `{${p}}`).join(', ')
                      : 'в этом промпте плейсхолдеров нет'}
                    .
                  </p>
                )}
                {missingRequired.length > 0 && (
                  <p className="status-warn">
                    Из промпта удалён обязательный плейсхолдер{' '}
                    {missingRequired.map((r) => `{${r}}`).join(', ')} — его значение всё равно будет
                    добавлено в конец промпта при отправке запроса.
                  </p>
                )}
                {saveError && <p className="status-err">{saveError}</p>}
                {notice && !saveError && <p className="status-ok">{notice}</p>}

                <div className="row row--end">
                  <button
                    type="button"
                    className="btn btn--ghost"
                    disabled={busy || !selected.changed}
                    onClick={() => setResetTarget(selected)}
                    title="Вернуть текст промпта по умолчанию"
                  >
                    Вернуть образец
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !dirty || unknownPlaceholders.length > 0 || !draft.trim()}
                    onClick={() => void save()}
                  >
                    {busy ? 'Сохранение…' : 'Сохранить'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {resetTarget && (
        <ConfirmDialog
          title="Вернуть образец промпта"
          message={`Промпт «${resetTarget.title}» вернётся к тексту по умолчанию. Ваши изменения будут потеряны.`}
          confirmLabel="Вернуть образец"
          onConfirm={doReset}
          onClose={() => setResetTarget(null)}
        />
      )}
    </section>
  );
}