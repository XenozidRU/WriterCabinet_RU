'use strict';
// ============================================================================
// «Кабинет Кабира» — main-процесс Electron (этап 0: каркас)
// ТЗ v1.2, разделы 4.1–4.4; план: ПЛАН_разработки_этап0_и_фаза1.md (S0.2)
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const db = require('./db');
const library = require('./library');
const structure = require('./structure');
const world = require('./world');
const characters = require('./characters');
const secrets = require('./secrets');
const ai = require('./ai');
const aiSettings = require('./ai/settings');
const generate = require('./ai/generate');
const smartedit = require('./ai/smartedit');
const sync = require('./ai/sync');
const images = require('./ai/images'); // WP12: арт-студия и модель изображений
const audio = require('./audio'); // WP14 фазы 3: аудиокниги — хранилище и воспроизведение
const tts = require('./ai/tts'); // WP15 фазы 3: облачный TTS (настраиваемый источник)
const voices = require('./voices'); // WP16 фазы 3: голоса озвучки + маппинг персонаж → голос
const narration = require('./narration'); // WP17 фазы 3: мастер подготовки озвучки (нарезка + группировка)
const voicegen = require('./voicegen'); // WP18 фазы 3: конвейер озвучки (генерация + монтаж + экспорт)
const music = require('./music'); // WP19 фазы 3: музыка (отложенный бэклог, решение О8)
const bookImport = require('./import'); // WP11: мастер импорта книги
const prompts = require('./prompts');
const styles = require('./styles');
const chat = require('./chat');
const context = require('./context');
const rag = require('./rag');
// WP8 (ТЗ 5.1.12–5.1.13): настройки приложения, бэкапы, экспорт, копия книги.
const appsettings = require('./appsettings');
const backups = require('./backups');
const exporter = require('./exporter');
const bookcopy = require('./bookcopy');
const { installApplicationMenu } = require('./menu');

const DEV_URL = process.env.VITE_DEV_SERVER_URL || null;

// Папка данных (ТЗ 4.4 по умолчанию: %APPDATA%\kabir-cabinet — независимо от
// productName). Установщик позволяет выбрать место хранения данных и записывает
// его в файл-указатель %APPDATA%\kabir-cabinet-pointer.txt (UTF-16LE без BOM,
// только абсолютный путь; см. app/build/installer.nsh). Если указателя нет
// или он некорректен — используется каталог по умолчанию.
const DATA_POINTER_FILE = path.join(app.getPath('appData'), 'kabir-cabinet-pointer.txt');
const DEFAULT_DATA_DIR = path.join(app.getPath('appData'), 'kabir-cabinet');

function resolveDataDir() {
  try {
    let p = fs.readFileSync(DATA_POINTER_FILE).toString('utf16le');
    if (p.charCodeAt(0) === 0xFEFF) p = p.slice(1); // BOM — не должен быть, но снимем
    p = p.trim();
    if (p && path.isAbsolute(p)) return p;
  } catch (e) {
    // нет указателя или он не читается — каталог по умолчанию
  }
  return DEFAULT_DATA_DIR;
}

app.setPath('userData', resolveDataDir());

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    title: 'Кабинет Кабира',
    backgroundColor: '#F2F2F7',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, // рендерер не имеет прямого доступа к Node
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Внешние ссылки — в системный браузер; произвольные переходы запрещены.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = url.startsWith('file://') || url.startsWith('http://127.0.0.1');
    if (!allowed) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  if (DEV_URL) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', '..', 'dist', 'renderer', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ----------------------------------------------------------------------------
// IPC — единственный доступ рендерера к системе (белый список, ТЗ 4.1)
// ----------------------------------------------------------------------------

ipcMain.handle('app:info', () => ({
  name: app.getName(),
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  userData: app.getPath('userData'),
  platform: process.platform
}));

ipcMain.handle('db:status', () => {
  try {
    return { ok: true, ...db.status() };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('app:open-data-folder', () => {
  return shell.openPath(app.getPath('userData'));
});

// WP2 (ТЗ 5.1.1): серии, книги, обложки — каналы репозитория library.js.
library.registerIpc(ipcMain);

// WP3 (ТЗ 5.1.5, 5.1.8): структура книги, сцены, версии — каналы structure.js.
structure.registerIpc(ipcMain);

// WP4 (ТЗ 5.1.2–5.1.4): концепция, основы мира, персонажи, атрибуты, связи.
world.registerIpc(ipcMain);
characters.registerIpc(ipcMain);

// WP5 (ТЗ 4.3, 5.1.10): ИИ-чат + RAG — каналы оркестратора ai/index.js
// (настройки, ключи, чаты, стриминг, вставка в сцену, статус/переиндекс RAG).
ai.registerIpc(ipcMain);

// WP6 (ТЗ 5.1.6, 5.1.7): библиотека стилей — каналы styles.js; генерация сцены
// и анализ стиля — каналы ai/generate.js (стриминг через события gen:*).
styles.registerIpc(ipcMain);
generate.registerIpc(ipcMain);

// WP7 (ТЗ 5.1.9, 5.1.14): управление ИИ-промптами — каналы prompts.js;
// ум-редактирование выделенного фрагмента — каналы ai/smartedit.js
// (стриминг через события smart:*).
prompts.registerIpc(ipcMain);
smartedit.registerIpc(ipcMain);

// WP10 (план фазы 2 §3): синхронизация текста сцены с базой знаний — каналы
// ai/sync.js (предложения приходят событием sync:proposal; запись — только
// по явному выбору автора через sync:apply).
sync.registerIpc(ipcMain);

// WP12 (план фаза 2 §3): арт-студия и модель изображений — каналы ai/images.js
// (генерация через события images:*; галерея и связи — studio:*).
images.registerIpc(ipcMain);

// WP14 (план фазы 3, WP14): аудиокниги — каналы audio.js (ассеты, сегменты,
// воспроизведение через audio:read → байты → Blob в рендерере).
audio.registerIpc(ipcMain);

// WP15 (план фазы 3, WP15): облачный TTS — каналы tts:* (список speech-моделей,
// настройки источника, пробный отрывок). Ключи — через secrets (DPAPI).
tts.registerIpc(ipcMain);

// WP16 (план фазы 3, WP16): голоса озвучки — каналы voice:* (список голосов
// книги и глобальных, создание/обновление/удаление, маппинг персонаж → голос).
voices.registerIpc(ipcMain);

// WP17 (план фазы 3, WP17): мастер подготовки озвучки — каналы narration:*
// (выбор персонажей, ИИ-нарезка главы на сегменты с подтверждением автора,
// группировка сегментов под лимиты TTS; прогресс/остановка через события).
narration.registerIpc(ipcMain);

// WP18 (план фазы 3, WP18): конвейер озвучки — каналы voicegen:* (генерация
// WAV по сегментам с кэшем, монтаж главы в мастер, экспорт MP3/WAV, корзина
// сегментов; прогресс/остановка через события voicegen:progress|done|error).
voicegen.registerIpc(ipcMain);

// WP19 (план фазы 3, WP19 — отложенный бэклог «Музыка», решение О8): каналы
// music:* (загрузка WAV-дорожек в книгу, привязка к главе, громкость 0–200 %,
// прослушивание; сведение в мастер главы выполняет voicegen.buildMaster).
music.registerIpc(ipcMain);

// WP11 (ПЛАН фазы 2 §3, ТЗ 5.2/7.3): мастер импорта книги — каналы import.js
// (выбор файла, шаги 1–4, прогресс/остановка через события import:*; запись в
// базу знаний книги — только после подтверждения автора).
bookImport.registerIpc(ipcMain);

// WP8 (ТЗ 5.1.12–5.1.13): настройки приложения, бэкапы/восстановление,
// экспорт книги (TXT/MD/FB2/EPUB), создание копии книги.
appsettings.registerIpc(ipcMain);
backups.registerIpc(ipcMain);
exporter.registerIpc(ipcMain);
bookcopy.registerIpc(ipcMain);

// ----------------------------------------------------------------------------
// Жизненный цикл
// ----------------------------------------------------------------------------

// Одно экземпляры приложения (десктоп-приложение, ТЗ 8.5).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const userData = app.getPath('userData');
    // Каталог данных создаётся установщиком; мог быть удалён/перемещён или
    // потеряны права доступа. Проверяем до инициализации БД: при неудаче
    // сообщаем явно и завершаемся (молча работать не на чем).
    try {
      fs.mkdirSync(userData, { recursive: true });
      fs.accessSync(userData, fs.constants.W_OK);
    } catch (e) {
      dialog.showErrorBox(
        'Кабинет Кабира — нет доступа к каталогу данных',
        `Каталог:\n${userData}\n\nне удаётся создать или он не доступен для записи.\n` +
        `Проверьте путь и права доступа. Файл-указатель установщика:\n${DATA_POINTER_FILE}\n\n` +
        `Приложение будет закрыто.`
      );
      app.exit(1);
      return;
    }
    try {
      // WP8: отложенное восстановление из бэкапа — до открытия БД.
      backups.configure({ userDataDir: userData });
      const restored = backups.applyPendingRestore();
      if (restored) console.log(`Восстановление из бэкапа применено: ${restored.restoredFrom || '?'}`);
      const st = db.init(userData);
      // WP2: репозиторий библиотеки получает хэндл БД и папку ассетов.
      // Хук onBookDeleted — очистка RAG-индекса и аудио-файлов удалённой книги
      // (WP5 + WP14; каждая очистка в своём try — ошибки не блокируют друг друга).
      library.configure({
        db: db.handle(),
        assets: path.join(userData, 'assets'),
        onBookDeleted: (bookId) => {
          try {
            rag.deleteBookData(bookId);
          } catch (e) {
            console.error('RAG: очистка данных книги:', e.message);
          }
          try {
            audio.cleanupBookFiles(bookId); // также покрывает music/ (WP19) — внутри audio/<bookId>/
          } catch (e) {
            console.error('Аудио: очистка файлов книги:', e.message);
          }
          try {
            voicegen.cleanupBook(bookId);
          } catch (e) {
            console.error('Озвучка: очистка meta книги:', e.message);
          }
        }
      });
      // WP3: репозиторий структуры книги работает с той же БД.
      // Хуки WP5: дебаунс-переиндексация RAG при сохранении/удалении сцены.
      // Хук WP14: очистка аудио-файлов глав до их каскадного удаления.
      // Хук WP19: очистка файлов музыкальных дорожек глав (те же главы).
      structure.configure({
        db: db.handle(),
        onSceneSaved: ai.onSceneSaved,
        onSceneDeleted: ai.onSceneDeleted,
        onChaptersDeleting: (chapterIds) => {
          try {
            audio.cleanupChaptersFiles(chapterIds);
          } catch (e) {
            console.error('Аудио: очистка файлов глав:', e.message);
          }
          try {
            music.cleanupChaptersFiles(chapterIds);
          } catch (e) {
            console.error('Музыка: очистка файлов глав:', e.message);
          }
        }
      });
      // WP4: концепция/мир и персонажи/связи — та же БД и папка ассетов.
      world.configure({ db: db.handle(), assets: path.join(userData, 'assets') });
      characters.configure({ db: db.handle(), assets: path.join(userData, 'assets') });
      // WP5: секреты (safeStorage/DPAPI), настройки ИИ, чаты, контекст, RAG, оркестратор.
      secrets.configure({ userDataDir: userData });
      aiSettings.configure({ db: db.handle() });
      // WP7: хранилище промптов настраивается до чата/контекста — их системные
      // промпты берутся из него ('chat_system').
      prompts.configure({ db: db.handle() });
      chat.configure({ db: db.handle() });
      context.configure({ db: db.handle() });
      rag.configure({ db: db.handle() });
      ai.configure({ db: db.handle(), windowGetter: () => mainWindow });
      // WP6: библиотека стилей и генератор сцены — та же БД; генератор шлёт
      // события стриминга в то же окно.
      styles.configure({ db: db.handle() });
      generate.configure({ db: db.handle(), windowGetter: () => mainWindow });
      // WP7: ум-редактирование — та же БД и то же окно для событий стриминга.
      smartedit.configure({ db: db.handle(), windowGetter: () => mainWindow });
      // WP10: синхронизация сцены с базой знаний — та же БД и то же окно.
      sync.configure({ db: db.handle(), windowGetter: () => mainWindow });
      // WP12: арт-студия — та же БД, папка ассетов и окно для событий images:*.
      images.configure({
        db: db.handle(),
        assets: path.join(userData, 'assets'),
        windowGetter: () => mainWindow
      });
      // WP14: аудиослой — та же БД и та же папка ассетов (assets/audio/...).
      audio.configure({ db: db.handle(), assets: path.join(userData, 'assets') });
      // WP19: музыка — та же БД и папка ассетов (дорожки в assets/audio/<bookId>/music/);
      // настраивается до voicegen, который сводит дорожки в мастер при монтаже.
      music.configure({ db: db.handle(), assets: path.join(userData, 'assets') });
      // WP16: голоса озвучки — та же БД (voice, character.voice_id).
      voices.configure({ db: db.handle() });
      // WP17: мастер озвучки — та же БД и то же окно (события narration:*).
      narration.configure({ db: db.handle(), windowGetter: () => mainWindow });
      // WP18: конвейер озвучки — та же БД и то же окно (события voicegen:*);
      // файлы пишутся через audio.js (assets/audio/...), MP3 — в mp3-worker.js.
      voicegen.configure({ db: db.handle(), windowGetter: () => mainWindow });
      // WP11: мастер импорта книги — та же БД и то же окно; диалог выбора
      // файла открывается от лица главного окна.
      bookImport.configure({
        db: db.handle(),
        windowGetter: () => mainWindow,
        dialog: (opts) => dialog.showOpenDialog(mainWindow, opts)
      });
      // WP8: настройки приложения, бэкапы, экспорт и копия книги.
      appsettings.configure({ db: db.handle() });
      backups.configure({ db: db.handle(), userDataDir: userData });
      exporter.configure({ db: db.handle(), assets: path.join(userData, 'assets') });
      bookcopy.configure({ db: db.handle(), assets: path.join(userData, 'assets') });
      // WP8: автобэкап по расписанию (не блокирует запуск; ошибки — в консоль).
      backups.maybeAutoBackup().catch((e) => console.error('Автобэкап:', e));
      console.log(`БД готова: ${st.path} (таблиц: ${st.tables}, схема v${st.schemaVersion})`);
    } catch (e) {
      // Приложение всё равно открывается — ошибка БД будет показана в интерфейсе.
      console.error('Ошибка инициализации БД:', e);
    }
    installApplicationMenu(() => mainWindow); // S0.5: русское меню
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  app.quit(); // Windows-приложение: выход при закрытии всех окон
});