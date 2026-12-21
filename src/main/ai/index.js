'use strict';
// ============================================================================
// Оркестратор ИИ-чата — WP5 (ТЗ 4.3, 5.1.10).
//
// Связывает: настройки (ai/settings.js) + секреты (secrets.js) + провайдеры
// (providers.js) + историю чатов (chat.js) + контекст книги (context.js) +
// RAG-индекс (rag.js).
//
// Поток одного сообщения («ai:send»):
//   1. сохранить сообщение пользователя, обновить заголовок чата;
//   2. RAG: доиндексировать книгу (hash-проверка), найти топ-k фрагментов;
//   3. собрать контекст книги (context.buildBookContext);
//   4. сообщения провайдеру = system + последние N (память чата) сообщений;
//   5. стриминг: каждый чанк → событие 'ai:chunk' в окно;
//   6. сохранить ответ ассистента, записать usage, событие 'ai:done'.
// Ошибки: usage ok=0 + событие 'ai:error'. Останов («ai:stop»): частичный
// ответ сохраняется как сообщение ассистента.
//
// Вставка в сцену («ai:insert-scene»): снимок версии origin='ai_generation',
// дописывание текста в конец сцены, пересчёт слов через structure.saveScene,
// фоновая переиндексация RAG.
// ============================================================================

const settings = require('./settings');
const providers = require('./providers');
const secrets = require('../secrets');
const chatRepo = require('../chat');
const contextRepo = require('../context');
const rag = require('../rag');
const structure = require('../structure');

/** Модели по умолчанию для «auto» (ТЗ 5.1.10: выбор модели — на вкладке «Модели»). */
const DEFAULT_TEXT_MODEL_OPENROUTER = 'deepseek/deepseek-chat';
const DEFAULT_EMBED_MODEL_OLLAMA = 'nomic-embed-text';
const DEFAULT_EMBED_MODEL_OPENROUTER = 'openai/text-embedding-3-small';
// WP9: у произвольного OpenAI-совместимого сервера модель эмбеддингов может
// отсутствовать — пробная проверка в resolveEmbedder откатит цепочку, если так.
const DEFAULT_EMBED_MODEL_OPENAI = 'text-embedding-3-small';
const MENTION_TYPES = new Set(['scene', 'character']);

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** () => BrowserWindow | null — для отправки событий стриминга. */
let getWindow = null;
/** Переопределение адреса Ollama (только для тестов, через configure). */
let ollamaBaseUrl = null;
/** Активные стримы: chatId -> AbortController. */
const activeStreams = new Map();
/** Дебаунс фоновой переиндексации: bookId -> timeout. */
const syncTimers = new Map();
const SYNC_DEBOUNCE_MS = 8000;

/**
 * Адрес облачного провайдера по приоритету: env AI_OPENROUTER_BASE (переопределение
 * для тестов через сторонние роутеры, например RouterAI) → настройка UI
 * settings.cloud_base_url (meta; свой OpenRouter-совместимый адрес — роутер/прокси) →
 * undefined (провайдер возьмёт https://openrouter.ai/api/v1 по умолчанию).
 */
function orBaseUrl() {
  const u = String(process.env.AI_OPENROUTER_BASE || '').trim();
  if (u) return u;
  // Адрес облачного провайдера из настроек (meta, settings.cloud_base_url);
  // пуст — undefined, провайдер возьмёт https://openrouter.ai/api/v1 по умолчанию.
  return settings.getCloudBaseUrl() || undefined;
}

function configure({ db, windowGetter, ollamaBaseUrl: baseUrl }) {
  dbh = db;
  getWindow = windowGetter || null;
  ollamaBaseUrl = baseUrl || null;
}

function requireReady() {
  if (!dbh) throw new Error('ИИ ещё не настроен (ai.configure)');
}

function sendToWindow(channel, payload) {
  try {
    const win = getWindow ? getWindow() : null;
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  } catch {
    /* окно могло закрыться — не критично */
  }
}

// --- Разрешение провайдеров --------------------------------------------------

/**
 * Эффективный адрес Ollama (WP9): переопределение из тестов (configure) →
 * собственный адрес из model_config.local_base_url (когда provider='ollama') →
 * undefined (провайдер возьмёт http://127.0.0.1:11434 по умолчанию).
 */
function ollamaBase() {
  if (ollamaBaseUrl) return ollamaBaseUrl;
  const cfg = settings.get();
  if (cfg.provider === 'ollama' && cfg.local_base_url) return String(cfg.local_base_url).trim();
  return undefined;
}

/**
 * Провайдер текстовой генерации по model_config.
 * mixed → OpenRouter при наличии ключа, иначе Ollama.
 * openai (WP9) → локальный/внешний OpenAI-совместимый сервер: требуются адрес
 * (local_base_url) и явно выбранная модель (не «auto»); ключ опционален.
 *
 * WP-A (план импорта больших книг): пока настройка «Разрешить облачных
 * провайдеров» выключена (по умолчанию), openrouter исключается из выбора —
 * при явном выборе облака бросается понятная ошибка, а mixed работает только
 * на локальных провайдерах (OpenAI-совместимый сервер → Ollama).
 */
function resolveChatProvider() {
  const cfg = settings.get();
  const allowCloud = settings.getAllowCloud();
  const orKey = secrets.getSecret('openrouter');
  let provider = cfg.provider;
  if (provider === 'openrouter' && !allowCloud) {
    throw new Error(
      'Облачные провайдеры выключены — откройте «Модели» и включите «Разрешить облачных провайдеров» ' +
        'либо выберите локального провайдера'
    );
  }
  if (provider === 'mixed') {
    // Облако разрешено и ключ задан — OpenRouter (как раньше).
    if (allowCloud && orKey) provider = 'openrouter';
    // Облако выключено — только локальные: OpenAI-совместимый сервер → Ollama.
    else if (!allowCloud && String(cfg.local_base_url || '').trim()) provider = 'openai';
    else provider = 'ollama';
  }
  if (provider === 'openrouter' && !orKey) {
    throw new Error('Не задан ключ OpenRouter — откройте «Подключение» в панели чата');
  }
  if (provider === 'openai') {
    const base = String(cfg.local_base_url || '').trim();
    if (!base) {
      throw new Error('Адрес локального сервера не задан — откройте «Модели» и укажите адрес (например, http://127.0.0.1:11434/v1)');
    }
    const model = String(cfg.text_model || '').trim();
    if (!model || model === 'auto') {
      throw new Error('Модель для локального сервера не выбрана — откройте «Модели» и загрузите список моделей');
    }
    return { provider: 'openai', model, apiKey: secrets.getSecret('openai') || null, baseUrl: base, cfg };
  }
  let model = cfg.text_model;
  if (!model || model === 'auto') {
    model = provider === 'openrouter' ? DEFAULT_TEXT_MODEL_OPENROUTER : '';
  }
  return {
    provider,
    model: String(model || ''),
    apiKey: provider === 'openrouter' ? orKey : null,
    baseUrl: provider === 'openrouter' ? orBaseUrl() : provider === 'ollama' ? ollamaBase() : undefined,
    cfg
  };
}

/**
 * WP-A: описание провайдера, который будет выполнять задачи ИИ (вкладка
 * импорта). Не бросает исключение: при недоступности провайдера возвращает
 * { ok: false, error }.
 * @returns {{ ok: true, provider: string, model: string, allowCloud: boolean }
 *          | { ok: false, error: string }}
 */
function taskProviderInfo() {
  try {
    const rp = resolveChatProvider();
    let model = rp.model;
    if (!model) model = rp.provider === 'ollama' ? '(авто — первая модель из Ollama)' : '(авто)';
    return { ok: true, provider: rp.provider, model, allowCloud: settings.getAllowCloud() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * Провайдер эмбеддингов. Порядок (WP9): при provider='openai' — сначала
 * /embeddings локального сервера, затем Ollama (бесплатно, локально), затем
 * OpenRouter (если задан ключ). Прочие провайдеры — как в WP5.
 * WP-A: пока «Разрешить облачных провайдеров» выключено, OpenRouter
 * исключается из цепочки кандидатов.
 * Кандидат проверяется пробным эмбеддингом; при неудаче переходим к следующему.
 * Возвращает {provider, model, embed(texts)} или null.
 */
async function resolveEmbedder() {
  const cfg = settings.get();
  const allowCloud = settings.getAllowCloud();
  const orKey = secrets.getSecret('openrouter');
  const localKey = secrets.getSecret('openai');
  const localBase = String(cfg.local_base_url || '').trim();
  const candidates = [];
  if (cfg.provider === 'openai' && localBase) {
    candidates.push({
      provider: 'openai',
      model: cfg.context_model || DEFAULT_EMBED_MODEL_OPENAI,
      apiKey: localKey || null,
      baseUrl: localBase
    });
  }
  if (cfg.provider !== 'openrouter') {
    const ollamaModel =
      cfg.provider === 'ollama' && cfg.context_model ? cfg.context_model : DEFAULT_EMBED_MODEL_OLLAMA;
    candidates.push({ provider: 'ollama', model: ollamaModel, apiKey: null, baseUrl: ollamaBase() });
  }
  if (allowCloud && cfg.provider !== 'ollama' && orKey) {
    const orModel = cfg.context_model || DEFAULT_EMBED_MODEL_OPENROUTER;
    candidates.push({ provider: 'openrouter', model: orModel, apiKey: orKey, baseUrl: orBaseUrl() });
  }

  for (const cand of candidates) {
    try {
      const probe = await providers.embed({
        provider: cand.provider,
        apiKey: cand.apiKey,
        baseUrl: cand.baseUrl,
        model: cand.model,
        texts: ['probe'],
        signal: AbortSignal.timeout(20000)
      });
      if (Array.isArray(probe) && probe[0] && probe[0].length) {
        return {
          provider: cand.provider,
          model: cand.model,
          embed: (texts) =>
            providers.embed({
              provider: cand.provider,
              apiKey: cand.apiKey,
              baseUrl: cand.baseUrl,
              model: cand.model,
              texts
            })
        };
      }
    } catch {
      /* пробуем следующего кандидата */
    }
  }
  return null;
}

/**
 * Доиндексация книги перед использованием RAG.
 * Лёгкая проверка (hash) — без пробных эмбеддингов, если меняться нечего.
 */
async function ensureRagSync(bookId, { force = false } = {}) {
  if (!rag.status().available) return null;
  if (!force && rag.pendingScenes(bookId).length === 0) return { indexed: 0, skipped: 0, chunks: 0 };
  const embedder = await resolveEmbedder();
  if (!embedder) return { indexed: 0, skipped: 0, chunks: 0, reason: 'Нет доступного провайдера эмбеддингов' };
  return rag.syncBook(bookId, embedder, { force });
}

// --- Вспомогательные ---------------------------------------------------------

function sanitizeMentions(mentions) {
  if (!Array.isArray(mentions)) return [];
  const out = [];
  const seen = new Set();
  for (const m of mentions) {
    const type = String((m && m.type) || '');
    const id = Number(m && m.id);
    if (!MENTION_TYPES.has(type) || !Number.isInteger(id) || id <= 0) continue;
    const key = `${type}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, id });
  }
  return out;
}

function stopStream(chatId) {
  const ctrl = activeStreams.get(Number(chatId));
  if (ctrl) ctrl.abort();
}

/** Текст → TipTap JSON (абзацы по строкам) для вставки в редактор. */
function textToTipTapJson(text) {
  const lines = String(text).split('\n');
  return JSON.stringify({
    type: 'doc',
    content: lines.map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : []
    }))
  });
}

function bookIdOfScene(sceneId) {
  const row = dbh
    .prepare(
      `SELECT c.book_id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE s.id = ?`
    )
    .get(Number(sceneId));
  return row ? row.book_id : null;
}

// --- Отправка сообщения ------------------------------------------------------

async function handleSend(event, { bookId, chatId, text, mentions }) {
  requireReady();
  const body = String(text || '').trim();
  if (!body) throw new Error('Пустое сообщение');
  const cid = Number(chatId);
  const bid = Number(bookId);
  const chat = chatRepo.getChat(cid);
  if (!chat) throw new Error('Чат не найден');
  if (Number(chat.bookId) !== bid) throw new Error('Чат принадлежит другой книге');

  stopStream(cid);

  const userMsg = chatRepo.addMessage({
    chatId: cid,
    role: 'user',
    content: body,
    mentions: sanitizeMentions(mentions)
  });
  chatRepo.titleFromFirstMessage(cid, body);

  const ctrl = new AbortController();
  activeStreams.set(cid, ctrl);

  let assistantText = '';
  let rp = null;
  let ragUsed = false;
  try {
    // 1. RAG: доиндексация + поиск релевантных фрагментов (не критично).
    let ragResults = [];
    try {
      if (rag.status().available) {
        const embedder = await resolveEmbedder();
        if (embedder) {
          await rag.syncBook(bid, embedder);
          const qv = await embedder.embed([body]);
          ragResults = rag.search(bid, qv[0], 5);
          ragUsed = ragResults.length > 0;
          settings.logUsage({
            bookId: bid,
            subsystem: 'context_search',
            provider: embedder.provider,
            model: embedder.model,
            promptTokens: 0,
            completionTokens: 0,
            ok: true
          });
        }
      }
    } catch (e) {
      console.warn('RAG: поиск контекста завершился ошибкой:', e.message);
    }

    // 2. Контекст книги.
    const ctx = contextRepo.buildBookContext(bid, {
      mentions: userMsg.mentions,
      ragResults
    });

    // 3. Память чата: последние N сообщений (включая текущее сообщение).
    const memoryN = chat.memoryMessages || 20;
    const history = chatRepo.listMessages(cid);
    const memory = history
      .slice(-memoryN)
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));

    // 4. Провайдер + модель.
    rp = resolveChatProvider();
    let model = rp.model;
    if (rp.provider === 'ollama' && !model) {
      const list = await providers.listOllamaModels({ baseUrl: ollamaBase() });
      if (!list.length) throw new Error('В Ollama нет моделей — установите, например: ollama pull llama3.2');
      model = list[0].id || list[0].name;
    }

    const messages = [{ role: 'system', content: ctx.systemPrompt }, ...memory];

    // 5. Стриминг.
    const result = await providers.chatStream(
      {
        provider: rp.provider,
        apiKey: rp.apiKey,
        baseUrl: rp.baseUrl,
        model,
        messages,
        reasoningLevel: rp.cfg.reasoning_level,
        signal: ctrl.signal
      },
      (delta) => {
        assistantText += delta;
        sendToWindow('ai:chunk', { chatId: cid, delta });
      }
    );

    // 6. Ответ ассистента + usage.
    const finalText = result.content || assistantText;
    const assistMsg = chatRepo.addMessage({
      chatId: cid,
      role: 'assistant',
      content: finalText,
      model,
      promptTokens: result.promptTokens ?? null,
      completionTokens: result.completionTokens ?? null
    });
    settings.logUsage({
      bookId: bid,
      subsystem: 'chat',
      provider: rp.provider,
      model,
      promptTokens: result.promptTokens ?? providers.estimateTokens(messages.map((m) => m.content).join('\n')),
      completionTokens: result.completionTokens ?? providers.estimateTokens(finalText),
      ok: true
    });
    sendToWindow('ai:done', {
      chatId: cid,
      message: assistMsg,
      context: { estimatedTokens: result.promptTokens ?? ctx.estimatedTokens, ragUsed }
    });
  } catch (e) {
    const aborted = ctrl.signal.aborted || /abort/i.test(String(e && e.message));
    if (aborted && assistantText.trim()) {
      // Остановлено пользователем: частичный ответ сохраняем.
      const partial = chatRepo.addMessage({
        chatId: cid,
        role: 'assistant',
        content: assistantText,
        model: (rp && rp.model) || '(остановлено)',
        promptTokens: null,
        completionTokens: null
      });
      settings.logUsage({
        bookId: bid,
        subsystem: 'chat',
        // CHECK в ai_usage допускает только openrouter/ollama; если rp ещё не
        // разрешён (например, нет ключа), ошибка относится к провайдеру по умолчанию.
        provider: (rp && rp.provider) || 'openrouter',
        model: (rp && rp.model) || '',
        promptTokens: 0,
        completionTokens: providers.estimateTokens(assistantText),
        ok: false
      });
      sendToWindow('ai:done', { chatId: cid, message: partial, aborted: true, context: { ragUsed } });
    } else if (aborted) {
      sendToWindow('ai:done', { chatId: cid, aborted: true, context: { ragUsed } });
    } else {
      settings.logUsage({
        bookId: bid,
        subsystem: 'chat',
        provider: (rp && rp.provider) || 'openrouter',
        model: (rp && rp.model) || '',
        promptTokens: 0,
        completionTokens: 0,
        ok: false
      });
      sendToWindow('ai:error', { chatId: cid, error: String((e && e.message) || 'Ошибка запроса к ИИ') });
    }
  } finally {
    activeStreams.delete(cid);
  }

  return { started: true, messageId: userMsg.id };
}

// --- Вставка результата в сцену (ТЗ 5.1.10) ---------------------------------

function insertIntoScene(sceneId, text) {
  requireReady();
  const body = String(text || '').trim();
  if (!body) throw new Error('Нечего вставлять: пустой текст');
  const scene = structure.getScene(sceneId);

  // Снимок текущего состояния — на случай отката (origin='ai_generation').
  dbh
    .prepare(
      `INSERT INTO scene_version (scene_id, content_json, content_text, origin, comment)
       VALUES (?, ?, ?, 'ai_generation', 'Перед вставкой из чата')`
    )
    .run(scene.id, scene.content_json, scene.content_text);

  const newText = scene.content_text && scene.content_text.trim()
    ? `${scene.content_text.trim()}\n\n${body}`
    : body;
  const updated = structure.saveScene(scene.id, textToTipTapJson(newText), newText);

  const bookId = bookIdOfScene(scene.id);
  if (bookId) scheduleRagSync(bookId);
  return updated;
}

// --- Фоновая переиндексация RAG (хуки structure) ----------------------------

function scheduleRagSync(bookId) {
  const bid = Number(bookId);
  if (!bid) return;
  const prev = syncTimers.get(bid);
  if (prev) clearTimeout(prev);
  syncTimers.set(
    bid,
    setTimeout(() => {
      syncTimers.delete(bid);
      ensureRagSync(bid).catch((e) => console.warn('RAG: фоновая переиндексация:', e.message));
    }, SYNC_DEBOUNCE_MS)
      .unref?.() // таймер не должен удерживать процесс (тесты, выход из приложения)
  );
}

function onSceneSaved(_sceneId, bookId) {
  scheduleRagSync(bookId);
}

function onSceneDeleted(sceneId, bookId) {
  try {
    if (rag.status().available) rag.deleteScene(sceneId);
  } catch (e) {
    console.warn('RAG: очистка после удаления сцены:', e.message);
  }
  scheduleRagSync(bookId);
}

// --- IPC ---------------------------------------------------------------------

function registerIpc(ipcMain) {
  // Настройки и ключи.
  ipcMain.handle('ai:settings-get', () => ({
    config: settings.get(),
    encryptionAvailable: secrets.isEncryptionAvailable(),
    hasOpenRouterKey: Boolean(secrets.getSecret('openrouter')),
    // WP9: ключ локального OpenAI-совместимого сервера (провайдер 'openai').
    hasLocalKey: Boolean(secrets.getSecret('openai'))
  }));
  ipcMain.handle('ai:settings-save', (_e, data) => settings.save(data));
  ipcMain.handle('ai:key-set', (_e, provider, key) => {
    // WP9: ключи хранятся для OpenRouter и для локального сервера ('openai').
    if (provider !== 'openrouter' && provider !== 'openai') {
      throw new Error('Ключ можно сохранить только для провайдера OpenRouter или локального сервера');
    }
    return secrets.setSecret(provider, key);
  });
  ipcMain.handle('ai:key-delete', (_e, provider) => {
    // WP9: необязательный аргумент — какой ключ удалить (по умолчанию OpenRouter).
    return secrets.deleteSecret(provider === 'openai' ? 'openai' : 'openrouter');
  });
  ipcMain.handle('ai:models', async (_e, provider, opts) => {
    // Возвращаем строки — идентификаторы моделей (контракт UI: string[]).
    // opts.baseUrl (WP9) — необязательное переопределение адреса (черновик поля в UI).
    const base = String((opts && opts.baseUrl) || '').trim() || undefined;
    if (provider === 'openai') {
      // Локальный OpenAI-совместимый сервер (WP9): ключ опционален, отправляется
      // в Authorization — это чинит 401 на защищённых эндпоинтах /models.
      const cfg = settings.get();
      const list = await providers.listOpenAIModels({
        baseUrl: base || String(cfg.local_base_url || '').trim() || undefined,
        apiKey: secrets.getSecret('openai'),
        label: 'Локальный сервер'
      });
      return list.map((m) => m.id);
    }
    if (provider === 'ollama') {
      const list = await providers.listOllamaModels({ baseUrl: base || ollamaBase() });
      return list.map((m) => m.id);
    }
    if (provider === 'openrouter') {
      // Ключ передаём всегда, если есть (WP9): исправляет 401 на эндпоинтах,
      // требующих авторизацию, в том числе для списков моделей.
      const list = await providers.listOpenRouterModels({
        baseUrl: base || orBaseUrl(),
        apiKey: secrets.getSecret('openrouter')
      });
      return list.map((m) => m.id);
    }
    throw new Error('Неизвестный провайдер');
  });
  ipcMain.handle('ai:check-provider', async (_e, provider, opts) => {
    const base = String((opts && opts.baseUrl) || '').trim() || undefined;
    if (provider === 'openai') {
      // WP9: проверка локального сервера (GET /models с ключом, без исключений).
      const cfg = settings.get();
      return providers.checkOpenAI({
        baseUrl: base || String(cfg.local_base_url || '').trim() || undefined,
        apiKey: secrets.getSecret('openai'),
        label: 'Локальный сервер'
      });
    }
    if (provider === 'ollama') return providers.checkOllama({ baseUrl: base || ollamaBase() });
    if (provider === 'openrouter') {
      return providers.checkOpenRouterKey({
        apiKey: secrets.getSecret('openrouter'),
        baseUrl: base || orBaseUrl()
      });
    }
    throw new Error('Неизвестный провайдер');
  });
  ipcMain.handle('ai:usage', (_e, bookId) => settings.usageSummary(bookId));
  // WP8 (ТЗ 5.1.13): журнал расхода — сводка по всем книгам и последние записи.
  ipcMain.handle('ai:usage-all', () => settings.usageAll());
  ipcMain.handle('ai:usage-recent', (_e, limit) => settings.usageRecent(limit));

  // Чаты и история.
  ipcMain.handle('ai:chats', (_e, bookId) => chatRepo.listChats(bookId));
  ipcMain.handle('ai:chat-create', (_e, bookId) => chatRepo.createChat(bookId));
  ipcMain.handle('ai:chat-rename', (_e, id, title) => chatRepo.renameChat(id, title));
  ipcMain.handle('ai:chat-delete', (_e, id) => chatRepo.deleteChat(id));
  ipcMain.handle('ai:chats-clear', (_e, bookId) => chatRepo.clearBookHistory(bookId));
  ipcMain.handle('ai:messages', (_e, chatId) => chatRepo.listMessages(chatId));
  ipcMain.handle('ai:chat-memory', (_e, chatId, n) => chatRepo.setMemory(chatId, n));

  // Стриминг.
  ipcMain.handle('ai:send', (event, req) => handleSend(event, req));
  ipcMain.handle('ai:stop', (_e, chatId) => {
    stopStream(chatId);
    return { stopped: true };
  });

  // Вставка в сцену + RAG.
  ipcMain.handle('ai:insert-scene', (_e, sceneId, text) => insertIntoScene(sceneId, text));
  ipcMain.handle('rag:status', () => rag.status());
  ipcMain.handle('rag:reindex', async (_e, bookId) => ensureRagSync(Number(bookId), { force: true }));
}

module.exports = {
  configure,
  registerIpc,
  onSceneSaved,
  onSceneDeleted,
  resolveEmbedder,
  resolveChatProvider,
  taskProviderInfo,
  ensureRagSync,
  handleSend,
  insertIntoScene,
  textToTipTapJson
};