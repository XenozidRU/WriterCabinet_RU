import { useEffect, useState } from 'react';
import Sidebar, { type ScreenId, type ThemeMode, type WorkMode } from './components/Sidebar';
import AboutDialog from './components/AboutDialog';
import LibraryScreen from './screens/LibraryScreen';
import ProjectScreen from './screens/ProjectScreen';
import EditorScreen from './screens/EditorScreen';
import SettingsScreen, { THEME_EVENT } from './screens/SettingsScreen';
import ModelsScreen from './screens/ModelsScreen';
import StudioScreen from './screens/StudioScreen';
import CoversScreen from './screens/CoversScreen';
import AudioScreen from './screens/AudioScreen';
import { getAppSettings, getAppInfo, getDbStatus, getLastScene, onMenuAbout, saveAppSettings, type BookView } from './api';

const THEME_KEY = 'kabir.theme';

function initialTheme(): ThemeMode {
  const saved = localStorage.getItem(THEME_KEY);
  return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
}

export default function App() {
  const [screen, setScreen] = useState<ScreenId>('library');
  const [themeMode, setThemeModeState] = useState<ThemeMode>(initialTheme);
  const [aboutOpen, setAboutOpen] = useState(false);
  // WP2: активная книга (открывается из библиотеки в рабочую область «Проект»).
  const [activeBook, setActiveBook] = useState<BookView | null>(null);
  // WP3: сцена, на которую открыт редактор (null — последняя по времени).
  const [editorSceneId, setEditorSceneId] = useState<number | null>(null);
  // WP13 (план фаза 2 §3, решение О5): экран, на который возвращает режим «Текст».
  const [lastTextScreen, setLastTextScreen] = useState<ScreenId>('library');
  // Отладка №5: стартовая вкладка «Проекта» (null — «Структура»). Используется,
  // когда книгу открывают из меню «Импорт…» в библиотеке.
  const [projectTab, setProjectTab] = useState<'structure' | 'import' | null>(null);
  // Отладка №7: фактическая версия приложения и версия схемы БД — для подписей сайдбара.
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [schemaVersion, setSchemaVersion] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const info = await getAppInfo();
        if (!cancelled && info?.version) setAppVersion(info.version);
      } catch {
        // нет данных — подпись просто не покажет версию
      }
      try {
        const st = await getDbStatus();
        if (!cancelled && st && st.ok && typeof st.userVersion === 'number') setSchemaVersion(st.userVersion);
      } catch {
        // БД недоступна — покажем только «ТЗ v1.5»
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // WP13: рабочий режим производен от экрана; «Обложки» — отдельный экран.
  // WP18: «Аудио» — аналогично (экран озвучки, ТЗ 5.3/7.2).
  const mode: WorkMode = screen === 'covers' ? 'covers' : screen === 'audio' ? 'audio' : 'text';

  const setMode = (m: WorkMode) => {
    if (m === 'covers' || m === 'audio') {
      if (screen !== m) setLastTextScreen(screen);
      setScreen(m);
    } else if (screen === 'covers' || screen === 'audio') {
      setScreen(lastTextScreen);
    }
  };

  // Открыть книгу из библиотеки → рабочая область «Проект».
  const openBook = (book: BookView, initialTab?: 'import') => {
    setActiveBook(book);
    setProjectTab(initialTab ?? null);
    setScreen('project');
  };

  // Отладка №5: «Импорт…» в меню книги — открыть проект сразу на вкладке «Импорт».
  const openBookImport = (book: BookView) => openBook(book, 'import');

  // Открыть редактор (WP3): на конкретной сцене или на последней.
  const openEditor = (sceneId: number | null) => {
    setEditorSceneId(sceneId);
    setScreen('editor');
  };

  // «Продолжить» из библиотеки: редактор на последней обновлённой сцене.
  const continueBook = async (book: BookView) => {
    setActiveBook(book);
    let sceneId: number | null = null;
    try {
      const last = await getLastScene(book.id);
      sceneId = last?.id ?? null;
    } catch {
      // недоступна структура — откроем редактор без фокуса
    }
    openEditor(sceneId);
  };

  // Навигация через боковую панель: «Проект» и «Редактор» требуют открытой книги.
  const navigate = (id: ScreenId) => {
    if ((id === 'project' || id === 'editor') && !activeBook) {
      // Экраны сами покажут подсказку «Книга не выбрана» и кнопку в библиотеку.
      setScreen(id);
      return;
    }
    if (id === 'editor') {
      openEditor(editorSceneId);
      return;
    }
    setScreen(id);
  };

  // S0.5: пункт меню «Справка → О программе» открывает диалог.
  useEffect(() => onMenuAbout(() => setAboutOpen(true)), []);

  const setThemeMode = (mode: ThemeMode) => {
    setThemeModeState(mode);
    localStorage.setItem(THEME_KEY, mode);
    // WP8 (ТЗ 5.1.13): тема хранится в app_settings.theme; запись — без ожидания.
    void saveAppSettings({ theme: mode }).catch(() => undefined);
  };

  // WP8: при запуске сверяем localStorage (кэш/миграция) с app_settings.theme.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const saved = await getAppSettings();
        if (cancelled || !saved) return;
        const local = localStorage.getItem(THEME_KEY);
        if (local === 'light' || local === 'dark' || local === 'system') {
          // Есть локальный выбор — закрепляем его в app_settings (миграция).
          if (saved.theme !== local) await saveAppSettings({ theme: local }).catch(() => undefined);
        } else if (saved.theme !== themeMode) {
          setThemeModeState(saved.theme);
          localStorage.setItem(THEME_KEY, saved.theme);
        }
      } catch {
        // Настройки недоступны — остаётся тема из localStorage.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // WP8: экран «Настройки» может сменить тему — синхронизируем состояние здесь.
  useEffect(() => {
    const onThemeEvent = (e: Event) => {
      const mode = (e as CustomEvent<ThemeMode>).detail;
      if (mode === 'light' || mode === 'dark' || mode === 'system') {
        setThemeModeState(mode);
        localStorage.setItem(THEME_KEY, mode);
      }
    };
    window.addEventListener(THEME_EVENT, onThemeEvent);
    return () => window.removeEventListener(THEME_EVENT, onThemeEvent);
  }, []);

  // Тема: data-theme на <html>; «системная» следит за ОС.
  useEffect(() => {
    const apply = () => {
      const dark =
        themeMode === 'dark' ||
        (themeMode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [themeMode]);

  return (
    <div className="app">
      <Sidebar
        active={screen}
        onNavigate={navigate}
        mode={mode}
        onSetMode={setMode}
        themeMode={themeMode}
        onThemeChange={setThemeMode}
        onAbout={() => setAboutOpen(true)}
        appVersion={appVersion}
        schemaVersion={schemaVersion}
      />
      <main className="content">
        {screen === 'library' && (
          <LibraryScreen onOpenBook={openBook} onContinueBook={continueBook} onImportBook={openBookImport} />
        )}
        {screen === 'project' && (
          <ProjectScreen
            key={`project:${activeBook?.id ?? 0}:${projectTab ?? 'structure'}`}
            book={activeBook}
            initialTab={projectTab ?? undefined}
            onBack={() => setScreen('library')}
            onOpenScene={(sceneId) => openEditor(sceneId)}
          />
        )}
        {screen === 'models' && <ModelsScreen />}
        {screen === 'studio' && (
          <StudioScreen initialBookId={activeBook?.id ?? null} onOpenModels={() => setScreen('models')} />
        )}
        {screen === 'covers' && (
          <CoversScreen onOpenBook={openBook} onOpenModels={() => setScreen('models')} />
        )}
        {screen === 'audio' && (
          <AudioScreen initialBookId={activeBook?.id ?? null} onOpenModels={() => setScreen('models')} />
        )}
        {screen === 'editor' &&
          (activeBook ? (
            <EditorScreen
              key={`${activeBook.id}:${editorSceneId ?? 'last'}`}
              book={activeBook}
              initialSceneId={editorSceneId}
              onBack={() => setScreen('project')}
              onOpenStructure={() => setScreen('project')}
            />
          ) : (
            <section className="screen">
              <h1>Редактор</h1>
              <div className="card">
                <p className="placeholder-note">
                  Редактор доступен после открытия книги. Откройте книгу на экране «Библиотека» — она появится здесь.
                </p>
                <div className="row">
                  <button type="button" className="btn" onClick={() => setScreen('library')}>
                    Перейти к библиотеке
                  </button>
                </div>
              </div>
            </section>
          ))}
        {screen === 'settings' && <SettingsScreen />}
      </main>
      <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} />
    </div>
  );
}