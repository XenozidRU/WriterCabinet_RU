// ============================================================================
// Самопроверка провайдера «локальный OpenAI-совместимый сервер» (WP9, план фазы 2 §3).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/ai/providers.js, settings.js,
// migrations.js, backups.js, ai/index.js) на временной БД и ДВУХ локальных
// мок-серверах, эмулирующих Strata/RouterAI-подобный сервер:
//
//   мок 1 — OpenAI-совместимый, ТРЕБУЕТ ключ (Authorization: Bearer):
//           GET /v1/models, POST /v1/chat/completions (SSE), POST /v1/embeddings;
//   мок 2 — без /models (404), только POST /v1/chat/completions — проверка
//           запасного пути checkOpenAI (пробный чат при отсутствии /models).
//
// Покрыто: список моделей с ключом и без (401), проверка соединения (включая
// запасной путь), стриминг чата (ключ уходит, поля reasoning/usage НЕ уходят —
// риск 400 на «диких» серверах), эмбеддинги, понятная ошибка при недоступном
// сервере; настройки (local_base_url, нормализация, провайдер 'openai');
// миграция v1→v2 с бэкапом (данные сохраняются, CHECK расширен, идемпотентность);
// resolveChatProvider/resolveEmbedder и полный поток handleSend через 'openai'.
//
// Примечание: DPAPI (safeStorage) доступен только в Electron, поэтому в самом
// Node хранилище секретов эмулируется подменой secrets.getSecret — проверяется
// сам поток «ключ → заголовок Authorization», а не шифрование ОС.
//
// Запуск: npm run smoke-provider
// ============================================================================

import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-provider-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

// --- Детерминированные «эмбеддинги» (мешок символов, нормировка) -------------
const EMB_DIM = 8;
function emb(text, dim = EMB_DIM) {
  const s = String(text || '');
  const v = new Array(dim).fill(0);
  for (let i = 0; i < s.length; i++) v[s.charCodeAt(i) % dim] += 1;
  const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

const MOCK_KEY = 'mock-local-key-42';
const lastRequests = { chat: null, embed: null, modelsCount: 0 };
const lastChatHeaders = {};

// --- Мок 1: OpenAI-совместимый сервер, требующий ключ (как Strata) -----------
const server = http.createServer((req, res) => {
  const url = req.url || '';
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let json = {};
    try {
      json = body ? JSON.parse(body) : {};
    } catch {
      /* тело не JSON — мок не сломается */
    }
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const hasKey = (req.headers.authorization || '') === `Bearer ${MOCK_KEY}`;

    // Вспомогательный route без ключа — для проверки совместимых обёрток.
    if (url === '/openrouter-compat/models' && req.method === 'GET') {
      return sendJson(200, { object: 'list', data: [{ id: 'compat/model' }] });
    }

    // Ollama-протокол — для проверки отката цепочки эмбеддингов.
    if (url === '/api/embed' && req.method === 'POST') {
      const texts = Array.isArray(json.input) ? json.input : [json.input];
      return sendJson(200, { embeddings: texts.map((t) => emb(String(t))) });
    }

    if (url === '/v1/models' && req.method === 'GET') {
      lastRequests.modelsCount++;
      if (!hasKey) return sendJson(401, { error: { message: 'Invalid API key' } });
      return sendJson(200, {
        object: 'list',
        data: [
          { id: 'local-model', name: 'Local Model' },
          { id: 'embed-model', name: 'Embed Model' }
        ]
      });
    }

    if (url === '/v1/chat/completions' && req.method === 'POST') {
      lastRequests.chat = json;
      Object.assign(lastChatHeaders, req.headers);
      if (!hasKey) return sendJson(401, { error: { message: 'Invalid API key' } });
      if (json.stream === false) {
        return sendJson(200, { choices: [{ message: { role: 'assistant', content: 'pong' } }] });
      }
      // WP-E.1 (idle-таймаут): движок затих — заголовки и один чанк отправлены,
      // затем сервер молчит, сокет открыт (именно так вёл себя зависший движок
      // Strata 21.12; прежний таймер снимался после заголовков и не спасал).
      if (json.model === 'stall-model') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Первый чанк' } }] })}\n\n`);
        res.on('close', () => {}); // клиент прервал запрос — этим тестом и является
        return; // ответ не завершается — сервер «молчит»
      }
      // WP-E.1 (сброс idle-таймера): чанки приходят каждые 120 мс — таймер должен
      // обнуляться на каждом чанке, запрос обязан завершиться (ложного таймаута нет).
      if (json.model === 'trickle-model') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const deltas = ['Раз ', 'два ', 'три ', 'четыре'];
        let i = 0;
        const timer = setInterval(() => {
          if (i < deltas.length) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: deltas[i] } }] })}\n\n`);
            i++;
          } else {
            clearInterval(timer);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 120);
        res.on('close', () => { if (!res.writableEnded) clearInterval(timer); });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const deltas = ['Локально ', 'тоже ', 'ответило'];
      let i = 0;
      const timer = setInterval(() => {
        if (i < deltas.length) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: deltas[i] } }] })}\n\n`);
          i++;
        } else {
          clearInterval(timer);
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 31, completion_tokens: 3 } })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 5);
      res.on('close', () => { if (!res.writableEnded) clearInterval(timer); });
      return;
    }

    if (url === '/v1/embeddings' && req.method === 'POST') {
      lastRequests.embed = json;
      if (!hasKey) return sendJson(401, { error: { message: 'Invalid API key' } });
      const texts = Array.isArray(json.input) ? json.input : [json.input];
      return sendJson(200, {
        object: 'list',
        data: texts.map((t, index) => ({ index, embedding: emb(String(t)) }))
      });
    }

    sendJson(404, { error: 'not found' });
  });
});

// --- Мок 2: сервер без /models — только чат (запасной путь checkOpenAI) ------
const server2 = http.createServer((req, res) => {
  const url = req.url || '';
  req.on('data', () => {});
  req.on('end', () => {
    if (url === '/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
});

/** Свободный (заведомо закрытый) порт — для теста «сервер недоступен». */
function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

let dbMod = null;
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${server.address().port}`;
  const mock2Url = `http://127.0.0.1:${server2.address().port}`;
  const deadUrl = `http://127.0.0.1:${await closedPort()}/v1`;
  log(`мок-серверы: ${mockUrl} (с ключом), ${mock2Url} (без /models), недоступный: ${deadUrl}`);

  const providers = require(path.join(root, 'src', 'main', 'ai', 'providers.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const ai = require(path.join(root, 'src', 'main', 'ai', 'index.js'));
  const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));
  const chatRepo = require(path.join(root, 'src', 'main', 'chat.js'));
  const contextRepo = require(path.join(root, 'src', 'main', 'context.js'));
  const rag = require(path.join(root, 'src', 'main', 'rag.js'));
  const migrations = require(path.join(root, 'src', 'main', 'migrations.js'));
  const backups = require(path.join(root, 'src', 'main', 'backups.js'));
  dbMod = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));

  // DPAPI в обычном Node недоступен — эмулируем хранилище секретов.
  secrets.configure({ userDataDir: tmpDir });
  secrets.getSecret = (name) => (name === 'openai' ? MOCK_KEY : null);

  // ==========================================================================
  // 1. Провайдер 'openai': список моделей и проверка соединения
  // ==========================================================================
  log('openai: список моделей');
  const models = await providers.listOpenAIModels({ baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY });
  check(
    'openai: список моделей с ключом получен',
    models.length === 2 && models[0].id === 'local-model' && models[1].id === 'embed-model',
    JSON.stringify(models.map((m) => m.id))
  );

  let noKeyRejected = false;
  try {
    await providers.listOpenAIModels({ baseUrl: `${mockUrl}/v1` });
  } catch (e) {
    noKeyRejected = /401/.test(String(e.message));
  }
  check('openai: без ключа сервер отвечает 401 (исправление Strata)', noKeyRejected);

  const okCheck = await providers.checkOpenAI({ baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY });
  check('openai: проверка соединения успешна', okCheck.ok === true && okCheck.models === 2, JSON.stringify(okCheck));

  const badKeyCheck = await providers.checkOpenAI({ baseUrl: `${mockUrl}/v1`, apiKey: 'wrong-key' });
  check('openai: неверный ключ — понятная ошибка 401', badKeyCheck.ok === false && /401/.test(badKeyCheck.error), badKeyCheck.error);

  const noAddrCheck = await providers.checkOpenAI({ baseUrl: '' });
  check('openai: без адреса — ошибка «адрес не задан»', noAddrCheck.ok === false && /адрес/i.test(noAddrCheck.error), noAddrCheck.error);

  // Запасной путь: /models нет (404) — сервер отвечает на пробный чат.
  const noModelsCheck = await providers.checkOpenAI({ baseUrl: `${mock2Url}/v1` });
  check(
    'openai: без /models — запасная проверка чатом',
    noModelsCheck.ok === true && noModelsCheck.note && /models недоступен/.test(noModelsCheck.note),
    noModelsCheck.note || noModelsCheck.error
  );

  // ==========================================================================
  // 2. Провайдер 'openai': чат (SSE) и эмбеддинги
  // ==========================================================================
  log('openai: стриминг чата');
  let chunks = [];
  const chatRes = await providers.chatStream(
    { provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY, model: 'local-model', messages: [{ role: 'user', content: 'Привет' }] },
    (d) => chunks.push(d)
  );
  check('openai: SSE собран из чанков', chatRes.content === 'Локально тоже ответило' && chunks.length === 3, chatRes.content);
  check('openai: usage из финального чанка', chatRes.promptTokens === 31 && chatRes.completionTokens === 3);
  check('openai: ключ ушёл в Authorization', lastChatHeaders.authorization === `Bearer ${MOCK_KEY}`);
  check(
    'openai: поля reasoning/usage НЕ отправлены (риск 400)',
    lastRequests.chat && lastRequests.chat.reasoning === undefined && lastRequests.chat.usage === undefined && lastRequests.chat.stream === true
  );
  check('openai: заголовки атрибуции OpenRouter отсутствуют', lastChatHeaders['http-referer'] === undefined && lastChatHeaders['x-title'] === undefined);

  let badKeyStream = false;
  try {
    await providers.chatStream(
      { provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: 'wrong', model: 'local-model', messages: [{ role: 'user', content: 'x' }] },
      () => {}
    );
  } catch (e) {
    badKeyStream = /401/.test(String(e.message));
  }
  check('openai: стрим с неверным ключом — ошибка 401', badKeyStream);

  const embRes = await providers.embed({ provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY, model: 'embed-model', texts: ['текст один', 'текст два'] });
  check(
    'openai: эмбеддинги получены',
    Array.isArray(embRes) && embRes.length === 2 && embRes[0].length === EMB_DIM,
    `dim=${embRes[0]?.length}`
  );
  const embSame1 = await providers.embed({ provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY, model: 'embed-model', texts: ['одинаковый'] });
  const embSame2 = await providers.embed({ provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY, model: 'embed-model', texts: ['одинаковый'] });
  check('openai: эмбеддинги детерминированы', JSON.stringify(embSame1[0]) === JSON.stringify(embSame2[0]));

  // Недоступный сервер — понятная ошибка вместо «fetch failed».
  let deadErr = '';
  try {
    await providers.chatStream({ provider: 'openai', baseUrl: deadUrl, apiKey: MOCK_KEY, model: 'm', messages: [{ role: 'user', content: 'x' }] }, () => {});
  } catch (e) {
    deadErr = String(e.message);
  }
  check('openai: недоступный сервер — понятная ошибка', /недоступен/.test(deadErr), deadErr);

  // ==========================================================================
  // WP-E.1: idle-таймаут стрима — затихший движок убивается, живой (но медленный)
  // стрим не обрывается ложно.
  // ==========================================================================
  log('openai: idle-таймаут (затихший и медленный стримы)');
  let stallErr = '';
  let stallMs = 0;
  const stallT0 = Date.now();
  try {
    await providers.chatStream(
      { provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY, model: 'stall-model', messages: [{ role: 'user', content: 'x' }], idleTimeoutMs: 250 },
      () => {}
    );
  } catch (e) {
    stallErr = String(e.message);
  }
  stallMs = Date.now() - stallT0;
  check('openai: затихший движок — запрос прерван с «Таймаут»', /таймаут/i.test(stallErr), stallErr);
  check('openai: idle-таймаут срабатывает быстро (< 3 с)', stallMs > 0 && stallMs < 3000, `${stallMs} мс`);

  const trickleChunks = [];
  let trickleOk = false;
  let trickleErr = '';
  try {
    const r = await providers.chatStream(
      { provider: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: MOCK_KEY, model: 'trickle-model', messages: [{ role: 'user', content: 'x' }], idleTimeoutMs: 300 },
      (d) => trickleChunks.push(d)
    );
    trickleOk = r.content === 'Раз два три четыре' && trickleChunks.length === 4;
  } catch (e) {
    trickleErr = String(e.message);
  }
  check('openai: медленный стрим (чанки каждые 120 мс) завершается без ложного таймаута', trickleOk, trickleErr || 'контент/чанки не совпали');

  // ==========================================================================
  // 3. Обратная совместимость (обёртки OpenRouter не сломаны)
  // ==========================================================================
  const compatModels = await providers.listOpenRouterModels({ baseUrl: `${mockUrl}/openrouter-compat` });
  check('openrouter: список моделей без ключа по-прежнему работает', compatModels.length === 1 && compatModels[0].id === 'compat/model');

  let noKeyGuard = false;
  try {
    await providers.openRouterChatStream({ baseUrl: `${mockUrl}/v1`, model: 'm', messages: [] }, () => {});
  } catch (e) {
    noKeyGuard = /ключ OpenRouter/i.test(String(e.message));
  }
  check('openrouter: стрим без ключа отклоняется обёрткой', noKeyGuard);

  // ==========================================================================
  // 4. Настройки: local_base_url и провайдер 'openai'
  // ==========================================================================
  dbMod.init(tmpDir);
  log('БД: инициализирована');
  aiSettings.configure({ db: dbMod.handle() });
  chatRepo.configure({ db: dbMod.handle() });
  contextRepo.configure({ db: dbMod.handle() });
  rag.configure({ db: dbMod.handle() });
  ai.configure({ db: dbMod.handle(), ollamaBaseUrl: mockUrl });
  library.configure({ db: dbMod.handle(), assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbMod.handle(), onSceneSaved: ai.onSceneSaved, onSceneDeleted: ai.onSceneDeleted });
  log('модули: настроены');

  const defCfg = aiSettings.get();
  check('настройки: local_base_url по умолчанию NULL', defCfg.local_base_url === null);

  aiSettings.save({ provider: 'openai', local_base_url: 'http://127.0.0.1:9/v1///' });
  const savedCfg = aiSettings.get();
  check('настройки: адрес сохранён и нормализован', savedCfg.provider === 'openai' && savedCfg.local_base_url === 'http://127.0.0.1:9/v1', savedCfg.local_base_url || '');

  let badUrlRejected = false;
  try {
    aiSettings.save({ local_base_url: 'ftp://сервер' });
  } catch {
    badUrlRejected = true;
  }
  check('настройки: не-HTTP адрес отклонён', badUrlRejected);

  let badProviderRejected = false;
  try {
    aiSettings.save({ provider: 'grok' });
  } catch {
    badProviderRejected = true;
  }
  check('настройки: недопустимый провайдер отклонён', badProviderRejected);

  // ==========================================================================
  // 5. Миграция v1→v2: бэкап, пересборка таблиц, сохранность данных
  // ==========================================================================
  log('миграция: создание БД-фикстуры версии 1');
  const migDir = path.join(tmpDir, 'mig');
  fs.mkdirSync(migDir, { recursive: true });
  const migPath = path.join(migDir, 'library.db');
  const migdb = new (require('better-sqlite3'))(migPath);
  migdb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '1');
    CREATE TABLE book (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);
    INSERT INTO book (id, title) VALUES (1, 'Старая книга');
    CREATE TABLE backup (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'manual' CHECK (kind IN ('auto', 'manual')),
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE model_config (
      id              INTEGER PRIMARY KEY CHECK (id = 1),
      text_model      TEXT NOT NULL DEFAULT 'auto',
      image_model     TEXT,
      router_model    TEXT,
      context_model   TEXT,
      fallback_model  TEXT,
      reasoning_level TEXT NOT NULL DEFAULT 'medium'
                      CHECK (reasoning_level IN ('low', 'medium', 'high')),
      provider        TEXT NOT NULL DEFAULT 'openrouter'
                      CHECK (provider IN ('openrouter', 'ollama', 'mixed')),
      price_tier      TEXT NOT NULL DEFAULT 'standard'
                      CHECK (price_tier IN ('budget', 'standard', 'premium')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO model_config (id, text_model, router_model, reasoning_level, provider, price_tier)
      VALUES (1, 'custom/model', 'router/x', 'high', 'mixed', 'budget');
    CREATE TABLE ai_usage (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
      subsystem         TEXT NOT NULL
                        CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                             'context_search', 'style_analysis',
                                             'smart_edit', 'sync')),
      provider          TEXT NOT NULL
                        CHECK (provider IN ('openrouter', 'ollama')),
      model             TEXT NOT NULL,
      prompt_tokens     INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      ok                INTEGER NOT NULL DEFAULT 1,
      created_at        TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens)
      VALUES (1, 'chat', 'ollama', 'llama3', 5, 7);
    PRAGMA user_version = 1;
  `);

  backups.configure({ db: migdb, userDataDir: migDir });
  let backupCalled = null;
  const migRes = migrations.runMigrations(migdb, {
    toVersion: 2,
    beforeMigration: (from, to) => {
      backupCalled = { from, to };
      backups.createMigrationBackup(from, to);
    }
  });
  check('миграция: выполнена 1→2', migRes.migrated === true && migRes.from === 1 && migRes.to === 2);
  check('миграция: бэкап создан до миграции', backupCalled && backupCalled.from === 1 && backupCalled.to === 2);
  check('миграция: user_version = 2', migdb.pragma('user_version', { simple: true }) === 2);
  check('миграция: meta.schema_version = 2', migdb.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value === '2');

  const migCols = migdb.prepare('PRAGMA table_info(model_config)').all().map((c) => c.name);
  check('миграция: колонка local_base_url добавлена', migCols.includes('local_base_url'));

  const migCfg = migdb.prepare('SELECT * FROM model_config WHERE id = 1').get();
  check(
    'миграция: данные model_config сохранены',
    migCfg.text_model === 'custom/model' && migCfg.provider === 'mixed' && migCfg.reasoning_level === 'high' && migCfg.price_tier === 'budget',
    `provider=${migCfg.provider}`
  );
  const migUsage = migdb.prepare('SELECT * FROM ai_usage WHERE id = 1').get();
  check('миграция: запись расхода сохранена', migUsage && migUsage.provider === 'ollama' && migUsage.prompt_tokens === 5);

  // CHECK-ограничения расширены: 'openai' принимается, 'grok' — нет.
  let openaiAccepted = true;
  try {
    migdb.prepare("UPDATE model_config SET provider = 'openai' WHERE id = 1").run();
    migdb.prepare("INSERT INTO ai_usage (book_id, subsystem, provider, model) VALUES (1, 'chat', 'openai', 'local-model')").run();
  } catch {
    openaiAccepted = false;
  }
  check('миграция: провайдер «openai» принимается обеими таблицами', openaiAccepted);

  let grokRejected = false;
  try {
    migdb.prepare("UPDATE model_config SET provider = 'grok' WHERE id = 1").run();
  } catch {
    grokRejected = true;
  }
  check('миграция: несуществующий провайдер по-прежнему отклоняется', grokRejected);

  // Бэкап-каталог с копией БД и запись в таблице backup.
  const backupRows = migdb.prepare("SELECT * FROM backup WHERE kind = 'auto'").all();
  const backupOk = backupRows.length === 1 && fs.existsSync(path.join(backupRows[0].path, 'library.db'));
  check('миграция: файл бэкапа на месте, запись в backup создана', backupOk, backupRows[0]?.path || '');

  const repeat = migrations.runMigrations(migdb, { toVersion: 2 });
  check('миграция: повторный запуск идемпотентен', repeat.migrated === false);
  migdb.close();

  // ==========================================================================
  // 6. Оркестратор: resolveChatProvider / resolveEmbedder / handleSend
  // ==========================================================================
  aiSettings.save({ provider: 'openai', text_model: 'local-model', local_base_url: `${mockUrl}/v1` });

  const rp = ai.resolveChatProvider();
  check(
    'resolveChatProvider: провайдер openai с адресом и моделью',
    rp.provider === 'openai' && rp.model === 'local-model' && rp.apiKey === MOCK_KEY && rp.baseUrl === `${mockUrl}/v1`
  );

  // Без явной модели 'openai' не работает (в отличие от «Авто» у облака).
  aiSettings.save({ text_model: 'auto' });
  let autoRejected = false;
  try {
    ai.resolveChatProvider();
  } catch (e) {
    autoRejected = /Модель для локального сервера/.test(String(e.message));
  }
  check('resolveChatProvider: «Авто» для локального сервера отклонён', autoRejected);

  aiSettings.save({ text_model: 'local-model', local_base_url: null });
  let noAddrRejected = false;
  try {
    ai.resolveChatProvider();
  } catch (e) {
    noAddrRejected = /Адрес локального сервера/.test(String(e.message));
  }
  check('resolveChatProvider: без адреса — понятная ошибка', noAddrRejected);
  aiSettings.save({ local_base_url: `${mockUrl}/v1` });

  const embedder = await ai.resolveEmbedder();
  check('resolveEmbedder: приоритет локальному серверу', embedder && embedder.provider === 'openai', embedder?.provider || 'null');

  // Fallback: у локального сервера нет /embeddings — цепочка переходит на Ollama.
  aiSettings.save({ local_base_url: `${mock2Url}/v1` });
  const fallback = await ai.resolveEmbedder();
  check('resolveEmbedder: откат на Ollama, если /embeddings недоступен', fallback && fallback.provider === 'ollama', fallback?.provider || 'null');
  aiSettings.save({ local_base_url: `${mockUrl}/v1` });

  log('поток: отправка сообщения через локальный сервер');
  const book = library.createBook({ title: 'Книга для локального сервера', seriesId: null });
  const chat = chatRepo.createChat(book.id);
  const sendRes = await ai.handleSend(null, { bookId: book.id, chatId: chat.id, text: 'Что умеет локальный сервер?' });
  log('поток: отправка завершена');
  check('handleSend: запрос начат', sendRes.started === true && !!sendRes.messageId);

  const msgs = chatRepo.listMessages(chat.id);
  check(
    'handleSend: ответ локального сервера сохранён',
    msgs.length === 2 && msgs[1].role === 'assistant' && msgs[1].content === 'Локально тоже ответило',
    msgs[1]?.content
  );
  check('handleSend: модель записана в сообщение', msgs[1].model === 'local-model');
  check('handleSend: системный промпт ушёл серверу', lastRequests.chat && lastRequests.chat.messages[0].role === 'system');
  check('handleSend: ключ ушёл в Authorization', lastChatHeaders.authorization === `Bearer ${MOCK_KEY}`);

  const usage = aiSettings.usageSummary(book.id);
  check('handleSend: расход записан с провайдером openai', usage.requests >= 1 && usage.ok_count >= 1, `запросов: ${usage.requests}`);
  const usageProvider = dbMod
    .handle()
    .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE book_id = ? AND provider = 'openai'")
    .get(book.id).c;
  check('handleSend: в журнале расхода provider = openai', usageProvider >= 1);

  // Индексация RAG через локальный сервер: сцена синхронизируется эмбеддингами /v1.
  const doc = (text) => JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const pl = structure.createPlotline(book.id, 'Линия');
  const act = structure.createAct(pl.id, 'Акт');
  const ch = structure.createChapter(act.id, 'Глава');
  const sc = structure.createScene(ch.id, 'Сцена');
  structure.saveScene(sc.id, doc('Локальный сервер отвечает быстро и точно.'), 'Локальный сервер отвечает быстро и точно.');
  const sendRes2 = await ai.handleSend(null, { bookId: book.id, chatId: chat.id, text: 'А что ещё умеет?' });
  const ragStatus = rag.status();
  check(
    'handleSend: RAG-синхронизация через локальный сервер',
    sendRes2.started === true && ragStatus.available === true && ragStatus.chunks >= 1,
    `чанков: ${ragStatus.chunks}`
  );
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  server.close();
  server2.close();
  if (dbMod && dbMod.handle) {
    try {
      dbMod.handle().close();
    } catch {
      /* уже закрыта */
    }
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* временная папка — не страшно */
  }
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
  if (!r.ok) failed++;
}
console.log(
  failed === 0
    ? `\nВсе проверки пройдены (${results.length}).`
    : `\nПровалено ${failed} из ${results.length} проверок.`
);
process.exit(failed === 0 ? 0 : 1);