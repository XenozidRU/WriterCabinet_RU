'use strict';
// ============================================================================
// Preload: мост между рендерером и main-процессом через contextBridge.
// Рендерер видит только этот белый список API (window.api).
// ============================================================================

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  appInfo: () => ipcRenderer.invoke('app:info'),
  dbStatus: () => ipcRenderer.invoke('db:status'),
  openDataFolder: () => ipcRenderer.invoke('app:open-data-folder'),
  // WP2 (ТЗ 5.1.1): библиотека — серии, книги, обложки.
  library: {
    list: () => ipcRenderer.invoke('library:list'),
    createSeries: (name) => ipcRenderer.invoke('series:create', name),
    renameSeries: (id, name) => ipcRenderer.invoke('series:rename', id, name),
    deleteSeries: (id) => ipcRenderer.invoke('series:delete', id),
    seriesStats: (id) => ipcRenderer.invoke('series:stats', id),
    createBook: (data) => ipcRenderer.invoke('book:create', data),
    renameBook: (id, title) => ipcRenderer.invoke('book:rename', id, title),
    moveBook: (id, seriesId) => ipcRenderer.invoke('book:move', id, seriesId),
    deleteBook: (id) => ipcRenderer.invoke('book:delete', id),
    pickCover: (bookId) => ipcRenderer.invoke('book:pick-cover', bookId),
    // WP13: обложки серий (план фаза 2 §3).
    pickSeriesCover: (seriesId) => ipcRenderer.invoke('series:pick-cover', seriesId),
    setSeriesCover: (seriesId, assetId) => ipcRenderer.invoke('series:set-cover', seriesId, assetId),
    resetSeriesCover: (seriesId) => ipcRenderer.invoke('series:reset-cover', seriesId),
    readImage: (imageId) => ipcRenderer.invoke('asset:image', imageId)
  },
  // WP3 (ТЗ 5.1.5, 5.1.8): структура книги — линии, акты, главы, сцены,
  // ключевые точки, версии сцен.
  structure: {
    tree: (bookId) => ipcRenderer.invoke('structure:tree', bookId),
    createPlotline: (bookId, name, description) => ipcRenderer.invoke('plotline:create', bookId, name, description),
    updatePlotline: (id, name, description) => ipcRenderer.invoke('plotline:update', id, name, description),
    deletePlotline: (id) => ipcRenderer.invoke('plotline:delete', id),
    reorderPlotlines: (bookId, orderedIds) => ipcRenderer.invoke('plotline:reorder', bookId, orderedIds),
    // '[v9] Серийная база знаний': сюжетные линии серии.
    listSeriesPlotlines: (seriesId) => ipcRenderer.invoke('plotline:list-series', seriesId),
    createSeriesPlotline: (seriesId, name, description) => ipcRenderer.invoke('plotline:create-series', seriesId, name, description),
    // '[v10] Копирование карточек (решение №30)': события книга↔цикл.
    copyPlotlineToSeries: (plotlineId) => ipcRenderer.invoke('plotline:copy-to-series', plotlineId),
    copySeriesPlotlineToBook: (plotlineId, bookId) =>
      ipcRenderer.invoke('plotline:copy-series-to-book', plotlineId, bookId),
    createAct: (plotlineId, name) => ipcRenderer.invoke('act:create', plotlineId, name),
    updateAct: (id, name) => ipcRenderer.invoke('act:update', id, name),
    deleteAct: (id) => ipcRenderer.invoke('act:delete', id),
    reorderActs: (plotlineId, orderedIds) => ipcRenderer.invoke('act:reorder', plotlineId, orderedIds),
    createChapter: (actId, title, synopsis) => ipcRenderer.invoke('chapter:create', actId, title, synopsis),
    updateChapter: (id, title, synopsis) => ipcRenderer.invoke('chapter:update', id, title, synopsis),
    deleteChapter: (id) => ipcRenderer.invoke('chapter:delete', id),
    reorderChapters: (actId, orderedIds) => ipcRenderer.invoke('chapter:reorder', actId, orderedIds),
    createScene: (chapterId, title, synopsis) => ipcRenderer.invoke('scene:create', chapterId, title, synopsis),
    updateScene: (id, title, synopsis) => ipcRenderer.invoke('scene:update', id, title, synopsis),
    deleteScene: (id) => ipcRenderer.invoke('scene:delete', id),
    reorderScenes: (chapterId, orderedIds) => ipcRenderer.invoke('scene:reorder', chapterId, orderedIds),
    moveScene: (sceneId, chapterId) => ipcRenderer.invoke('scene:move', sceneId, chapterId),
    getScene: (id) => ipcRenderer.invoke('scene:get', id),
    saveScene: (id, contentJson, contentText) => ipcRenderer.invoke('scene:save', id, contentJson, contentText),
    lastScene: (bookId) => ipcRenderer.invoke('scene:last', bookId),
    createKeyPoint: (chapterId, plotlineId, title, description) =>
      ipcRenderer.invoke('keypoint:create', chapterId, plotlineId, title, description),
    updateKeyPoint: (id, title, description, plotlineId) =>
      ipcRenderer.invoke('keypoint:update', id, title, description, plotlineId),
    deleteKeyPoint: (id) => ipcRenderer.invoke('keypoint:delete', id),
    moveKeyPoint: (id, chapterId) => ipcRenderer.invoke('keypoint:move', id, chapterId),
    reorderKeyPoints: (chapterId, orderedIds) => ipcRenderer.invoke('keypoint:reorder', chapterId, orderedIds),
    listVersions: (sceneId) => ipcRenderer.invoke('scene:versions', sceneId),
    saveVersion: (sceneId, comment, origin) => ipcRenderer.invoke('scene:save-version', sceneId, comment, origin),
    restoreVersion: (versionId) => ipcRenderer.invoke('scene:restore-version', versionId)
  },
  // WP4 (ТЗ 5.1.2): концепция книги — 8 полей, индикатор готовности.
  concept: {
    get: (bookId) => ipcRenderer.invoke('concept:get', bookId),
    save: (bookId, data) => ipcRenderer.invoke('concept:save', bookId, data)
  },
  // WP4 (ТЗ 5.1.3): основы мира — категории и элементы.
  world: {
    get: (bookId) => ipcRenderer.invoke('world:get', bookId),
    createCategory: (bookId, name) => ipcRenderer.invoke('category:create', bookId, name),
    renameCategory: (id, name) => ipcRenderer.invoke('category:rename', id, name),
    deleteCategory: (id) => ipcRenderer.invoke('category:delete', id),
    createElement: (bookId, categoryId) => ipcRenderer.invoke('element:create', bookId, categoryId),
    updateElement: (id, data) => ipcRenderer.invoke('element:update', id, data),
    reorderElements: (bookId, orderedIds) => ipcRenderer.invoke('element:reorder', bookId, orderedIds),
    deleteElement: (id) => ipcRenderer.invoke('element:delete', id),
    pickImage: (elementId) => ipcRenderer.invoke('element:pick-image', elementId),
    removeImage: (elementId) => ipcRenderer.invoke('element:remove-image', elementId),
    // '[v9] Серийная база знаний': мир серии.
    getSeries: (seriesId) => ipcRenderer.invoke('world:get-series', seriesId),
    createSeriesCategory: (seriesId, name) => ipcRenderer.invoke('category:create-series', seriesId, name),
    createSeriesElement: (seriesId, categoryId) => ipcRenderer.invoke('element:create-series', seriesId, categoryId),
    reorderSeriesElements: (seriesId, orderedIds) => ipcRenderer.invoke('element:reorder-series', seriesId, orderedIds),
    // '[v10] Копирование карточек (решение №30)': элементы мира книга↔цикл.
    copyElementToSeries: (elementId) => ipcRenderer.invoke('element:copy-to-series', elementId),
    copySeriesElementToBook: (elementId, bookId) =>
      ipcRenderer.invoke('element:copy-series-to-book', elementId, bookId)
  },
  // WP4 (ТЗ 5.1.4): персонажи, атрибуты, связи.
  characters: {
    list: (bookId) => ipcRenderer.invoke('char:list', bookId),
    create: (bookId, name) => ipcRenderer.invoke('char:create', bookId, name),
    update: (id, data) => ipcRenderer.invoke('char:update', id, data),
    remove: (id) => ipcRenderer.invoke('char:delete', id),
    pickPortrait: (characterId) => ipcRenderer.invoke('char:pick-portrait', characterId),
    removePortrait: (characterId) => ipcRenderer.invoke('char:remove-portrait', characterId),
    listAttributes: (characterId) => ipcRenderer.invoke('attr:list', characterId),
    createAttribute: (characterId, title) => ipcRenderer.invoke('attr:create', characterId, title),
    updateAttribute: (id, data) => ipcRenderer.invoke('attr:update', id, data),
    deleteAttribute: (id) => ipcRenderer.invoke('attr:delete', id),
    listRelationships: (bookId) => ipcRenderer.invoke('rel:list', bookId),
    relationshipsOf: (characterId) => ipcRenderer.invoke('rel:for-character', characterId),
    createRelationship: (data) => ipcRenderer.invoke('rel:create', data),
    deleteRelationship: (id) => ipcRenderer.invoke('rel:delete', id),
    // '[v9] Серийная база знаний': персонажи и связи серии.
    listSeries: (seriesId) => ipcRenderer.invoke('char:list-series', seriesId),
    createSeries: (seriesId, name) => ipcRenderer.invoke('char:create-series', seriesId, name),
    listForBook: (bookId) => ipcRenderer.invoke('char:list-for-book', bookId),
    listSeriesRelationships: (seriesId) => ipcRenderer.invoke('rel:list-series', seriesId),
    // '[v10] Копирование карточек (решение №30)': персонажи книга↔цикл.
    copyToSeries: (characterId) => ipcRenderer.invoke('char:copy-to-series', characterId),
    copySeriesToBook: (characterId, bookId) =>
      ipcRenderer.invoke('char:copy-series-to-book', characterId, bookId)
  },
  // WP5 (ТЗ 4.3, 5.1.10): ИИ-чат + RAG. Соединения и ключи, чаты и история,
  // стриминг ответов, вставка в сцену, статус/переиндексация RAG.
  ai: {
    // Настройки и ключи (ключи хранятся в safeStorage/DPAPI, не в БД).
    // WP9: ключи — OpenRouter и локальный сервер ('openai').
    getSettings: () => ipcRenderer.invoke('ai:settings-get'),
    saveSettings: (data) => ipcRenderer.invoke('ai:settings-save', data),
    setKey: (provider, key) => ipcRenderer.invoke('ai:key-set', provider, key),
    deleteKey: (provider) => ipcRenderer.invoke('ai:key-delete', provider),
    // opts (WP9): { baseUrl } — необязательное переопределение адреса (черновик поля UI).
    listModels: (provider, opts) => ipcRenderer.invoke('ai:models', provider, opts),
    checkProvider: (provider, opts) => ipcRenderer.invoke('ai:check-provider', provider, opts),
    usage: (bookId) => ipcRenderer.invoke('ai:usage', bookId),
    // WP8 (ТЗ 5.1.13): журнал расхода — сводка по всем книгам и последние записи.
    usageAll: () => ipcRenderer.invoke('ai:usage-all'),
    usageRecent: (limit) => ipcRenderer.invoke('ai:usage-recent', limit),
    // Чаты и сообщения.
    listChats: (bookId) => ipcRenderer.invoke('ai:chats', bookId),
    createChat: (bookId) => ipcRenderer.invoke('ai:chat-create', bookId),
    renameChat: (id, title) => ipcRenderer.invoke('ai:chat-rename', id, title),
    deleteChat: (id) => ipcRenderer.invoke('ai:chat-delete', id),
    clearHistory: (bookId) => ipcRenderer.invoke('ai:chats-clear', bookId),
    listMessages: (chatId) => ipcRenderer.invoke('ai:messages', chatId),
    setMemory: (chatId, n) => ipcRenderer.invoke('ai:chat-memory', chatId, n),
    // Стриминг: send → события onChunk/onDone/onError; stop — прервать.
    send: (data) => ipcRenderer.invoke('ai:send', data),
    stop: (chatId) => ipcRenderer.invoke('ai:stop', chatId),
    onChunk: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('ai:chunk', handler);
      return () => ipcRenderer.removeListener('ai:chunk', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('ai:done', handler);
      return () => ipcRenderer.removeListener('ai:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('ai:error', handler);
      return () => ipcRenderer.removeListener('ai:error', handler);
    },
    // Вставка результата в сцену + RAG.
    insertIntoScene: (sceneId, text) => ipcRenderer.invoke('ai:insert-scene', sceneId, text),
    ragStatus: () => ipcRenderer.invoke('rag:status'),
    ragReindex: (bookId) => ipcRenderer.invoke('rag:reindex', bookId)
  },
  // WP6 (ТЗ 5.1.7): библиотека стилей — CRUD и drag-перестановка.
  styles: {
    list: (bookId) => ipcRenderer.invoke('styles:list', bookId),
    create: (bookId, name, opts) => ipcRenderer.invoke('styles:create', bookId, name, opts),
    update: (id, data) => ipcRenderer.invoke('styles:update', id, data),
    remove: (id) => ipcRenderer.invoke('styles:delete', id),
    reorder: (bookId, orderedIds) => ipcRenderer.invoke('styles:reorder', bookId, orderedIds)
  },
  // WP6 (ТЗ 5.1.6): генерация сцены и анализ стиля. Стриминг — события
  // gen:chunk/gen:phase/gen:done/gen:error; рендерер фильтрует по requestId.
  gen: {
    start: (req) => ipcRenderer.invoke('gen:start', req),
    stop: (requestId) => ipcRenderer.invoke('gen:stop', requestId),
    contextPreview: (sceneId) => ipcRenderer.invoke('gen:context', sceneId),
    listRefs: (sceneId) => ipcRenderer.invoke('gen:refs', sceneId),
    setRefs: (sceneId, ids) => ipcRenderer.invoke('gen:refs-set', sceneId, ids),
    listChars: (sceneId) => ipcRenderer.invoke('gen:chars', sceneId),
    setChars: (sceneId, ids) => ipcRenderer.invoke('gen:chars-set', sceneId, ids),
    analyzeStyle: (req) => ipcRenderer.invoke('gen:analyze-style', req),
    onChunk: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('gen:chunk', handler);
      return () => ipcRenderer.removeListener('gen:chunk', handler);
    },
    onPhase: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('gen:phase', handler);
      return () => ipcRenderer.removeListener('gen:phase', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('gen:done', handler);
      return () => ipcRenderer.removeListener('gen:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('gen:error', handler);
      return () => ipcRenderer.removeListener('gen:error', handler);
    }
  },
  // WP7 (ТЗ 5.1.14): управление ИИ-промптами — глобальные шаблоны в «Настройках».
  prompts: {
    list: () => ipcRenderer.invoke('prompts:list'),
    save: (key, body) => ipcRenderer.invoke('prompts:save', key, body),
    reset: (key) => ipcRenderer.invoke('prompts:reset', key)
  },
  // WP8 (ТЗ 5.1.13): настройки приложения (тема, карта истории, рабочая область).
  appsettings: {
    get: () => ipcRenderer.invoke('appsettings:get'),
    save: (data) => ipcRenderer.invoke('appsettings:save', data)
  },
  // WP8 (ТЗ 5.1.13): бэкапы и восстановление.
  backups: {
    create: (kind) => ipcRenderer.invoke('backup:create', kind),
    list: () => ipcRenderer.invoke('backup:list'),
    delete: (id) => ipcRenderer.invoke('backup:delete', id),
    restore: (id) => ipcRenderer.invoke('backup:restore', id),
    status: () => ipcRenderer.invoke('backup:status'),
    setAuto: (data) => ipcRenderer.invoke('backup:auto-settings', data),
    openFolder: () => ipcRenderer.invoke('backup:open-folder')
  },
  // WP8 (ТЗ 5.1.12): экспорт книги (TXT/MD/FB2/EPUB; книга/глава/сцена).
  exportBook: (req) => ipcRenderer.invoke('export:run', req),
  // WP8 (ТЗ 5.1.12): создать копию книги.
  copyBook: (bookId) => ipcRenderer.invoke('book:copy', bookId),
  // WP7 (ТЗ 5.1.9): ум-редактирование выделенного фрагмента. Стриминг —
  // события smart:chunk/smart:done/smart:error; рендерер фильтрует по requestId.
  smart: {
    start: (req) => ipcRenderer.invoke('smart:start', req),
    stop: (requestId) => ipcRenderer.invoke('smart:stop', requestId),
    onChunk: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('smart:chunk', handler);
      return () => ipcRenderer.removeListener('smart:chunk', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('smart:done', handler);
      return () => ipcRenderer.removeListener('smart:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('smart:error', handler);
      return () => ipcRenderer.removeListener('smart:error', handler);
    }
  },
  // WP10 (план фазы 2 §3): синхронизация текста сцены с базой знаний.
  // Предложения приходят событием sync:proposal; запись в базу — только через
  // apply по явному выбору автора. Рендерер фильтрует события по requestId.
  sync: {
    start: (sceneId) => ipcRenderer.invoke('sync:start', sceneId),
    stop: (requestId) => ipcRenderer.invoke('sync:stop', requestId),
    apply: (requestId, ids) => ipcRenderer.invoke('sync:apply', requestId, ids),
    onProposal: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('sync:proposal', handler);
      return () => ipcRenderer.removeListener('sync:proposal', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('sync:done', handler);
      return () => ipcRenderer.removeListener('sync:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('sync:error', handler);
      return () => ipcRenderer.removeListener('sync:error', handler);
    }
  },
  // WP11 (план фазы 2 §3, ТЗ 5.2/7.3): мастер импорта книги — шаги 1–4.
  // Прогресс анализа приходит событием import:progress, завершение —
  // import:done, ошибки — import:error; запись в базу знаний книги только
  // после подтверждения автора (applyDraft / applyChapters / applyScenes).
  bookImport: {
    pickFile: () => ipcRenderer.invoke('import:pick-file'),
    importText: (bookId, filePath) => ipcRenderer.invoke('import:import-text', bookId, filePath),
    getState: (bookId) => ipcRenderer.invoke('import:get-state', bookId),
    estimate: (bookId) => ipcRenderer.invoke('import:estimate', bookId),
    // WP-A: провайдер, который будет выполнять задачи анализа (без запуска).
    taskProvider: () => ipcRenderer.invoke('import:task-provider'),
    analyze: (bookId, opts) => ipcRenderer.invoke('import:analyze', bookId, opts),
    cancel: (bookId) => ipcRenderer.invoke('import:cancel', bookId),
    getDraft: (bookId) => ipcRenderer.invoke('import:get-draft', bookId),
    // '[v10] Копирование карточек (решение №30)'.
    draftMatches: (bookId) => ipcRenderer.invoke('import:draft-matches', bookId),
    applyDraft: (bookId, selection) => ipcRenderer.invoke('import:apply-draft', bookId, selection),
    splitChapters: (bookId) => ipcRenderer.invoke('import:split-chapters', bookId),
    applyChapters: (bookId, chapters, replace) =>
      ipcRenderer.invoke('import:apply-chapters', bookId, chapters, replace),
    proposeScenes: (bookId, chapterIds) => ipcRenderer.invoke('import:propose-scenes', bookId, chapterIds),
    applyScenes: (bookId, proposals) => ipcRenderer.invoke('import:apply-scenes', bookId, proposals),
    onProgress: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('import:progress', handler);
      return () => ipcRenderer.removeListener('import:progress', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('import:done', handler);
      return () => ipcRenderer.removeListener('import:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('import:error', handler);
      return () => ipcRenderer.removeListener('import:error', handler);
    }
  },
  // WP12 (план фаза 2 §3): арт-студия и модель изображений. Генерация
  // асинхронная: generate → requestId, прогресс/результат/ошибка приходят
  // событиями images:progress / images:done / images:error; рендерер
  // фильтрует события по requestId.
  images: {
    listModels: (opts) => ipcRenderer.invoke('images:list-models', opts),
    setModel: (modelId) => ipcRenderer.invoke('images:set-model', modelId),
    presets: () => ipcRenderer.invoke('images:presets'),
    generate: (req) => ipcRenderer.invoke('images:generate', req),
    cancel: (requestId) => ipcRenderer.invoke('images:cancel', requestId),
    improve: (req) => ipcRenderer.invoke('images:improve', req),
    // Локальная генерация (ComfyUI, 22.12.2026): проверка соединения и
    // список установленных на сервере моделей (GGUF/clip/vae).
    localCheck: (opts) => ipcRenderer.invoke('images:local-check', opts),
    onProgress: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('images:progress', handler);
      return () => ipcRenderer.removeListener('images:progress', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('images:done', handler);
      return () => ipcRenderer.removeListener('images:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('images:error', handler);
      return () => ipcRenderer.removeListener('images:error', handler);
    }
  },
  // WP12: галерея ассетов книги — список, загрузка своих файлов, удаление,
  // установка обложки/портрета/изображения элемента мира, сброс обложки.
  studio: {
    listAssets: (bookId, kind) => ipcRenderer.invoke('studio:list-assets', bookId, kind),
    upload: (req) => ipcRenderer.invoke('studio:upload', req),
    deleteAsset: (assetId) => ipcRenderer.invoke('studio:delete-asset', assetId),
    setCover: (req) => ipcRenderer.invoke('studio:set-cover', req),
    resetCover: (bookId) => ipcRenderer.invoke('studio:reset-cover', bookId),
    coverInfo: (bookId) => ipcRenderer.invoke('studio:cover-info', bookId),
    setPortrait: (req) => ipcRenderer.invoke('studio:set-portrait', req),
    setWorldImage: (req) => ipcRenderer.invoke('studio:set-world-image', req)
  },
  // WP14 (план фазы 3, WP14): аудиокниги — звуковые ассеты и сегменты
  // озвучки. Воспроизведение: read(id) возвращает байты, рендерер создаёт
  // Blob и играет через <audio> (кастомный протокол для фазы 3 не нужен).
  audio: {
    listAssets: (filter) => ipcRenderer.invoke('audio:list-assets', filter),
    getAsset: (id) => ipcRenderer.invoke('audio:get-asset', id),
    createAsset: (req) => ipcRenderer.invoke('audio:create-asset', req),
    updateAsset: (id, patch) => ipcRenderer.invoke('audio:update-asset', id, patch),
    deleteAsset: (id) => ipcRenderer.invoke('audio:delete-asset', id),
    read: (id) => ipcRenderer.invoke('audio:read', id),
    listSegments: (filter) => ipcRenderer.invoke('audio:list-segments', filter),
    createSegment: (req) => ipcRenderer.invoke('audio:create-segment', req),
    updateSegment: (id, patch) => ipcRenderer.invoke('audio:update-segment', id, patch),
    deleteSegment: (id) => ipcRenderer.invoke('audio:delete-segment', id),
    reorderSegments: (chapterId, ids) => ipcRenderer.invoke('audio:reorder-segments', chapterId, ids),
    attachAsset: (segmentId, assetId) => ipcRenderer.invoke('audio:attach-asset', segmentId, assetId)
  },
  // WP15 (план фазы 3, WP15): облачный TTS. Пробный отрывок — обычный
  // invoke (короткий текст, до 30 с): sample() возвращает { format, data }.
  // Источник настраиваемый (О1): tts_base_url в model_config + ключ 'tts'
  // (или ключ OpenRouter как запасной).
  tts: {
    listModels: (opts) => ipcRenderer.invoke('tts:list-models', opts),
    setModel: (modelId) => ipcRenderer.invoke('tts:set-model', modelId),
    settings: () => ipcRenderer.invoke('tts:settings'),
    setSettings: (patch) => ipcRenderer.invoke('tts:set-settings', patch),
    saveKey: (value) => ipcRenderer.invoke('tts:save-key', value),
    sample: (req) => ipcRenderer.invoke('tts:sample', req)
  },
  // WP16 (план фазы 3, WP16): голоса озвучки — голоса книги и глобальные,
  // создание/обновление/удаление, маппинг «персонаж → голос» (setCharacter;
  // null — снять голос).
  voices: {
    list: (bookId) => ipcRenderer.invoke('voice:list', bookId),
    create: (data) => ipcRenderer.invoke('voice:create', data),
    update: (id, data) => ipcRenderer.invoke('voice:update', id, data),
    remove: (id) => ipcRenderer.invoke('voice:delete', id),
    setCharacter: (characterId, voiceId) =>
      ipcRenderer.invoke('voice:set-character', characterId, voiceId)
  },
  // WP17 (план фазы 3, WP17): мастер подготовки озвучки — 3 шага: выбор
  // персонажей, ИИ-нарезка главы на сегменты (черновик в meta; запись в книгу
  // только через applyTags после подтверждения автора), группировка сегментов
  // под лимиты TTS. Прогресс — narration:progress, результат — narration:tagged,
  // ошибка/остановка — narration:error. Рендерер фильтрует события по requestId.
  narration: {
    state: (bookId) => ipcRenderer.invoke('narration:state', bookId),
    getDraft: (bookId, chapterId) => ipcRenderer.invoke('narration:get-draft', bookId, chapterId),
    setCharacters: (bookId, ids) => ipcRenderer.invoke('narration:set-characters', bookId, ids),
    tag: (bookId, chapterId) => ipcRenderer.invoke('narration:tag', bookId, chapterId),
    stopTag: (requestId) => ipcRenderer.invoke('narration:stop-tag', requestId),
    applyTags: (bookId, chapterId, ids) =>
      ipcRenderer.invoke('narration:apply-tags', bookId, chapterId, ids),
    clearSegments: (bookId, chapterId) =>
      ipcRenderer.invoke('narration:clear-segments', bookId, chapterId),
    buildGroups: (bookId, chapterIds, limit) =>
      ipcRenderer.invoke('narration:build-groups', bookId, chapterIds, limit),
    onProgress: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('narration:progress', handler);
      return () => ipcRenderer.removeListener('narration:progress', handler);
    },
    onTagged: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('narration:tagged', handler);
      return () => ipcRenderer.removeListener('narration:tagged', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('narration:error', handler);
      return () => ipcRenderer.removeListener('narration:error', handler);
    }
  },
  // WP18 (план фазы 3, WP18): конвейер озвучки — генерация WAV по сегментам,
  // монтаж главы в мастер, экспорт MP3/WAV, корзина сегментов. Прогресс —
  // voicegen:progress, завершение — voicegen:done, ошибка — voicegen:error.
  // Рендерер фильтрует события по requestId.
  voicegen: {
    state: (bookId) => ipcRenderer.invoke('voicegen:state', bookId),
    segments: (bookId, chapterId) => ipcRenderer.invoke('voicegen:segments', bookId, chapterId),
    generate: (bookId, chapterId) => ipcRenderer.invoke('voicegen:generate', bookId, chapterId),
    stop: (requestId) => ipcRenderer.invoke('voicegen:stop', requestId),
    regenerateSegment: (segmentId) => ipcRenderer.invoke('voicegen:generate-segment', segmentId),
    setNarrator: (bookId, voiceId) => ipcRenderer.invoke('voicegen:set-narrator', bookId, voiceId),
    montage: (bookId, chapterId, opts) => ipcRenderer.invoke('voicegen:montage', bookId, chapterId, opts),
    export: (bookId, chapterId, req) => ipcRenderer.invoke('voicegen:export', bookId, chapterId, req),
    trashList: (bookId) => ipcRenderer.invoke('voicegen:trash-list', bookId),
    trashSegment: (segmentId) => ipcRenderer.invoke('voicegen:trash-segment', segmentId),
    trashRestore: (bookId, segmentId) => ipcRenderer.invoke('voicegen:trash-restore', bookId, segmentId),
    trashRemove: (bookId, segmentId) => ipcRenderer.invoke('voicegen:trash-remove', bookId, segmentId),
    trashClear: (bookId) => ipcRenderer.invoke('voicegen:trash-clear', bookId),
    onProgress: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('voicegen:progress', handler);
      return () => ipcRenderer.removeListener('voicegen:progress', handler);
    },
    onDone: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('voicegen:done', handler);
      return () => ipcRenderer.removeListener('voicegen:done', handler);
    },
    onError: (callback) => {
      const handler = (_e, payload) => callback(payload);
      ipcRenderer.on('voicegen:error', handler);
      return () => ipcRenderer.removeListener('voicegen:error', handler);
    }
  },
  // WP19 (план фазы 3, WP19 — отложенный бэклог «Музыка», решение О8):
  // WAV-дорожки музыки — загрузка в книгу (pick → create), привязка к главе
  // (chapterId null — для всей книги), громкость 0–200 %, прослушивание.
  // Сведение дорожек в мастер главы выполняет voicegen.montage (buildMaster).
  music: {
    pick: () => ipcRenderer.invoke('music:pick'),
    list: (filter) => ipcRenderer.invoke('music:list', filter),
    get: (id) => ipcRenderer.invoke('music:get', id),
    create: (req) => ipcRenderer.invoke('music:create', req),
    update: (id, patch) => ipcRenderer.invoke('music:update', id, patch),
    remove: (id) => ipcRenderer.invoke('music:delete', id),
    read: (id) => ipcRenderer.invoke('music:read', id)
  },
  // S0.5: пункт меню «О программе» → рендерер открывает диалог.
  // Возвращает функцию отписки.
  onMenuAbout: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('menu:about', handler);
    return () => ipcRenderer.removeListener('menu:about', handler);
  }
});