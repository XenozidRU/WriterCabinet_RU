export type ScreenId = 'library' | 'project' | 'models' | 'studio' | 'editor' | 'settings' | 'covers' | 'audio';
export type WorkMode = 'text' | 'covers' | 'audio';
export type ThemeMode = 'light' | 'dark' | 'system';

interface SidebarProps {
  active: ScreenId;
  onNavigate: (id: ScreenId) => void;
  /** WP13: активный рабочий режим (Текст/Обложки). */
  mode: WorkMode;
  onSetMode: (mode: WorkMode) => void;
  themeMode: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  onAbout: () => void;
  /** Отладка №7: метки версий — из фактических данных, а не захардкоженные. */
  appVersion?: string | null;
  schemaVersion?: number | null;
}

// Боковая панель по ТЗ 7.2. «Арт-студия» — WP12 (фаза 2);
// «Режим» Текст/Обложки — WP13 (план фаза 2 §3, решение О5);
// «Аудио» — WP18 (план фаза 3): экран озвучки и аудиокниг.
const ITEMS: { id: ScreenId; label: string }[] = [
  { id: 'library', label: 'Библиотека' },
  { id: 'project', label: 'Проект' },
  { id: 'models', label: 'Модели' },
  { id: 'studio', label: 'Арт-студия' },
  { id: 'editor', label: 'Редактор' },
  { id: 'settings', label: 'Настройки' }
];

const THEME_LABELS: Record<ThemeMode, string> = {
  light: 'Светлая',
  dark: 'Тёмная',
  system: 'Сист.'
};

export default function Sidebar({
  active,
  onNavigate,
  mode,
  onSetMode,
  themeMode,
  onThemeChange,
  onAbout,
  appVersion,
  schemaVersion
}: SidebarProps) {
  // Отладка №7: версия приложения — из package.json (app:info), схема БД — из db:status.
  // Захардкоженные «фаза 3 · v0.1.0» и «схема БД v6» заменены фактическими данными.
  const versionLabel = appVersion ? `v${appVersion}` : '';
  const schemaNote = schemaVersion != null ? `ТЗ v1.5 · схема БД v${schemaVersion}` : 'ТЗ v1.5';
  return (
    <aside className="sidebar">
      <div className="sidebar__brand">
        Кабинет Кабира
        {versionLabel ? <small>{versionLabel}</small> : null}
      </div>

      {/* WP13: переключатель «Режим» в верхней части боковой панели (ТЗ 3.1, 7.2). */}
      <div className="sidebar__modes">
        <div className="sidebar__modes-label" id="sidebar-modes-label">
          Режим
        </div>
        <div className="sidebar__modes-btns" role="group" aria-labelledby="sidebar-modes-label">
          <button
            type="button"
            className={`nav-item${mode === 'text' ? ' nav-item--active' : ''}`}
            aria-pressed={mode === 'text'}
            onClick={() => onSetMode('text')}
          >
            Текст
          </button>
          <button
            type="button"
            className={`nav-item${mode === 'covers' ? ' nav-item--active' : ''}`}
            aria-pressed={mode === 'covers'}
            onClick={() => onSetMode('covers')}
          >
            Обложки
          </button>
          <button
            type="button"
            className={`nav-item${mode === 'audio' ? ' nav-item--active' : ''}`}
            aria-pressed={mode === 'audio'}
            onClick={() => onSetMode('audio')}
          >
            Аудио
          </button>
        </div>
      </div>

      <nav className="sidebar__nav">
        {ITEMS.map((it) => (
          <button
            key={it.id}
            type="button"
            className={`nav-item${active === it.id ? ' nav-item--active' : ''}`}
            onClick={() => onNavigate(it.id)}
          >
            {it.label}
          </button>
        ))}
      </nav>

      <div className="sidebar__footer">
        {/* ТЗ 7.2: профиль (локальный) — в том числе «О приложении» (S0.5). */}
        <button type="button" className="nav-item sidebar__about" onClick={onAbout}>
          О программе
        </button>
        <div className="theme-switch" role="group" aria-label="Тема интерфейса">
          {(Object.keys(THEME_LABELS) as ThemeMode[]).map((m) => (
            <button
              key={m}
              type="button"
              className={themeMode === m ? 'active' : ''}
              onClick={() => onThemeChange(m)}
            >
              {THEME_LABELS[m]}
            </button>
          ))}
        </div>
        <div className="sidebar__note">{schemaNote}</div>
      </div>
    </aside>
  );
}