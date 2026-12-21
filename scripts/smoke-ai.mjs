// ============================================================================
// Самопроверка слоя ИИ (WP5, ТЗ 4.3, 5.1.10).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/ai/*, chat.js, context.js, rag.js)
// на временной БД и ЛОКАЛЬНОМ мок-сервере, эмулирующем OpenRouter (SSE) и
// Ollama (NDJSON, /api/tags, /api/version, /api/embed). Сеть наружу не нужна.
//
// Покрыто: провайдеры (стриминг, эмбеддинги, проверки ключей, отмена,
// повтор без reasoning), настройки и журнал расхода, репозиторий чатов
// (история, память 10–50, автозаголовок, очистка), сборка контекста книги
// (упоминания @сцена/#персонаж, RAG-фрагменты), полный поток отправки
// сообщения с RAG-индексацией (sqlite-vec в обычном Node), вставка в сцену
// со снимком версии, хуки переиндексации при удалении сцены.
//
// Запуск: npm run smoke-ai
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-ai-smoke-'));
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

// --- Мок-сервер: OpenRouter (SSE) + Ollama (NDJSON) ---------------------------
const lastRequests = { chat: null, embed: null, orChat: null, orEmbed: null };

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

    // --- Ollama ---------------------------------------------------------------
    if (url === '/api/tags' && req.method === 'GET') {
      return sendJson(200, { models: [{ name: 'mock-model', size: 1234 }] });
    }
    if (url === '/api/version' && req.method === 'GET') {
      return sendJson(200, { version: '0.9.9-mock' });
    }
    if (url === '/api/embed' && req.method === 'POST') {
      lastRequests.embed = json;
      const texts = Array.isArray(json.input) ? json.input : [json.input];
      return sendJson(200, { embeddings: texts.map((t) => emb(String(t))) });
    }
    if (url === '/api/chat' && req.method === 'POST') {
      lastRequests.chat = json;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const chunks = ['Привет ', 'писатель', '!'];
      const delay = json.model === 'slow-model' ? 1500 : 5; // slow-model — для теста отмены
      let i = 0;
      const timer = setInterval(() => {
        if (i < chunks.length) {
          res.write(JSON.stringify({ message: { role: 'assistant', content: chunks[i] }, done: false }) + '\n');
          i++;
        } else {
          clearInterval(timer);
          res.write(
            JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 12, eval_count: 3 }) + '\n'
          );
          res.end();
        }
      }, delay);
      // Отмена по обрыву соединения: у запроса «close» приходит сразу после тела,
      // поэтому слушаем ответ — он закрывается и при штатном завершении, и при обрыве.
      res.on('close', () => { if (!res.writableEnded) clearInterval(timer); });
      return;
    }

    // --- OpenRouter -----------------------------------------------------------
    if (url === '/api/v1/models' && req.method === 'GET') {
      return sendJson(200, {
        data: [
          { id: 'mock/model', name: 'Mock Model', context_length: 8192, pricing: { prompt: '0.000001', completion: '0.000002' } }
        ]
      });
    }
    if (url === '/api/v1/key' && req.method === 'GET') {
      if ((req.headers.authorization || '') !== 'Bearer test-key-123') return sendJson(401, { error: 'Key not found' });
      return sendJson(200, { data: { label: 'sk-***…test', usage: 1.25 } });
    }
    if (url === '/api/v1/embeddings' && req.method === 'POST') {
      lastRequests.orEmbed = json;
      const texts = Array.isArray(json.input) ? json.input : [json.input];
      return sendJson(200, { data: texts.map((t, index) => ({ index, embedding: emb(String(t)) })) });
    }
    if (url === '/api/v1/chat/completions' && req.method === 'POST') {
      lastRequests.orChat = json;
      // Модель «no-reasoning» отказывает в reasoning — проверка повтора без него.
      if (json.model === 'no-reasoning' && json.reasoning) {
        return sendJson(400, { error: { message: 'reasoning effort is not supported' } });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const deltas = ['Облако ', 'тоже ', 'ответило'];
      let i = 0;
      const timer = setInterval(() => {
        if (i < deltas.length) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: deltas[i] } }] })}\n\n`);
          i++;
        } else {
          clearInterval(timer);
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 21, completion_tokens: 3 } })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 5);
      res.on('close', () => { if (!res.writableEnded) clearInterval(timer); });
      return;
    }

    sendJson(404, { error: 'not found' });
  });
});

let dbMod = null;
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${server.address().port}`;
  log(`мок-сервер: ${mockUrl}`);

  const providers = require(path.join(root, 'src', 'main', 'ai', 'providers.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const ai = require(path.join(root, 'src', 'main', 'ai', 'index.js'));
  const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));
  const chatRepo = require(path.join(root, 'src', 'main', 'chat.js'));
  const contextRepo = require(path.join(root, 'src', 'main', 'context.js'));
  const rag = require(path.join(root, 'src', 'main', 'rag.js'));
  dbMod = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));

  // ==========================================================================
  // 1. Провайдеры: Ollama
  // ==========================================================================
  const tags = await providers.listOllamaModels({ baseUrl: mockUrl });
  log('ollama: список моделей');
  check('Ollama: список моделей получен', tags.length === 1 && (tags[0].id === 'mock-model' || tags[0].name === 'mock-model'), JSON.stringify(tags[0]));

  const ollamaCheck = await providers.checkOllama({ baseUrl: mockUrl });
  check('Ollama: проверка доступности', ollamaCheck.ok === true, ollamaCheck.version || '');

  let ollamaChunks = [];
  const ollamaRes = await providers.chatStream(
    { provider: 'ollama', baseUrl: mockUrl, model: 'mock-model', messages: [{ role: 'user', content: 'Привет' }] },
    (d) => ollamaChunks.push(d)
  );
  log('ollama: стрим завершён');
  check(
    'Ollama: стриминг собран из чанков',
    ollamaRes.content === 'Привет писатель!' && ollamaChunks.length === 3,
    `content="${ollamaRes.content}", чанков: ${ollamaChunks.length}`
  );
  check('Ollama: токены из NDJSON', ollamaRes.promptTokens === 12 && ollamaRes.completionTokens === 3);

  const embRes = await providers.ollamaEmbed({ baseUrl: mockUrl, model: 'nomic-embed-text', texts: ['текст один', 'текст два'] });
  check(
    'Ollama: эмбеддинги получены',
    Array.isArray(embRes) && embRes.length === 2 && embRes[0].length === EMB_DIM,
    `dim=${embRes[0]?.length}`
  );
  const embSame1 = await providers.ollamaEmbed({ baseUrl: mockUrl, model: 'm', texts: ['одинаковый текст'] });
  const embSame2 = await providers.ollamaEmbed({ baseUrl: mockUrl, model: 'm', texts: ['одинаковый текст'] });
  check(
    'Ollama: эмбеддинги детерминированы',
    JSON.stringify(embSame1[0]) === JSON.stringify(embSame2[0])
  );

  // Отмена стрима (slow-model молчит 1.5 с; прерываем через 150 мс).
  {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 150);
    let aborted = false;
    try {
      await providers.chatStream(
        { provider: 'ollama', baseUrl: mockUrl, model: 'slow-model', messages: [{ role: 'user', content: 'x' }], signal: ctrl.signal },
        () => {}
      );
    } catch (e) {
      aborted = /abort/i.test(String(e.message)) || e.name === 'AbortError';
    }
    check('Ollama: стрим прерывается сигналом отмены', aborted);
    log('ollama: тест отмены завершён');
  }

  // ==========================================================================
  // 2. Провайдеры: OpenRouter
  // ==========================================================================
  const orModels = await providers.listOpenRouterModels({ baseUrl: `${mockUrl}/api/v1` });
  check('OpenRouter: список моделей получен', orModels.length === 1 && orModels[0].id === 'mock/model');

  const badKey = await providers.checkOpenRouterKey({ apiKey: 'wrong', baseUrl: `${mockUrl}/api/v1` });
  check('OpenRouter: неверный ключ отклонён', badKey.ok === false && /401|не принят/i.test(badKey.error), badKey.error);

  const goodKey = await providers.checkOpenRouterKey({ apiKey: 'test-key-123', baseUrl: `${mockUrl}/api/v1` });
  check('OpenRouter: верный ключ принят', goodKey.ok === true, goodKey.label || '');

  const orEmb = await providers.openRouterEmbed({ apiKey: 'test-key-123', baseUrl: `${mockUrl}/api/v1`, model: 'openai/text-embedding-3-small', texts: ['запрос'] });
  check('OpenRouter: эмбеддинги получены', Array.isArray(orEmb) && orEmb[0].length === EMB_DIM);

  const orRes = await providers.chatStream(
    { provider: 'openrouter', apiKey: 'test-key-123', baseUrl: `${mockUrl}/api/v1`, model: 'mock/model', messages: [{ role: 'user', content: 'Привет' }] },
    () => {}
  );
  check('OpenRouter: SSE собран', orRes.content === 'Облако тоже ответило', orRes.content);
  check('OpenRouter: usage из финального чанка', orRes.promptTokens === 21 && orRes.completionTokens === 3);

  // Повтор без reasoning при 400 (модель «no-reasoning» отказывает).
  const retryRes = await providers.chatStream(
    {
      provider: 'openrouter',
      apiKey: 'test-key-123',
      baseUrl: `${mockUrl}/api/v1`,
      model: 'no-reasoning',
      messages: [{ role: 'user', content: 'Привет' }],
      reasoningLevel: 'high'
    },
    () => {}
  );
  check(
    'OpenRouter: повтор без reasoning после 400',
    retryRes.content === 'Облако тоже ответило' && lastRequests.orChat && lastRequests.orChat.reasoning === undefined,
    retryRes.content
  );

  check('estimateTokens: оценка не пустая', providers.estimateTokens('раз два три четыре') > 0);
  // WP-C: консервативная оценка ~2.4 знака на токен (было /3).
  check('estimateTokens: ~2.4 знака на токен', providers.estimateTokens('а'.repeat(240)) === 100 && providers.estimateTokens('') === 0);
  log('openrouter: раздел провайдеров завершён');

  // ==========================================================================
  // 3. Подготовка БД и модулей
  // ==========================================================================
  dbMod.init(tmpDir);
  log('БД: инициализирована');
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbMod.handle() });
  chatRepo.configure({ db: dbMod.handle() });
  contextRepo.configure({ db: dbMod.handle() });
  rag.configure({ db: dbMod.handle() });
  ai.configure({ db: dbMod.handle(), ollamaBaseUrl: mockUrl });
  library.configure({ db: dbMod.handle(), assets: path.join(tmpDir, 'assets') });
  structure.configure({
    db: dbMod.handle(),
    onSceneSaved: ai.onSceneSaved,
    onSceneDeleted: ai.onSceneDeleted
  });
  log('модули: настроены');

  const doc = (text) =>
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

  const book = library.createBook({ title: 'Книга для чата', seriesId: null });
  const pl = structure.createPlotline(book.id, 'Главная линия');
  const act = structure.createAct(pl.id, 'Акт первый');
  const ch = structure.createChapter(act.id, 'Глава первая');
  const sc1 = structure.createScene(ch.id, 'Встреча');
  const sc2 = structure.createScene(ch.id, 'Расставание');
  structure.saveScene(sc1.id, doc('Героиня встретилась в большом городе и поняла, что всё изменилось.'), 'Героиня встретилась в большом городе и поняла, что всё изменилось.');
  structure.saveScene(sc2.id, doc('Они расстались у вокзала под дождём.'), 'Они расстались у вокзала под дождём.');

  // Концепция, мир, персонаж — напрямую SQL (репозитории проверяются в своих smoke).
  dbMod.handle()
    .prepare('INSERT INTO concept (book_id, genre, logline) VALUES (?, ?, ?)')
    .run(book.id, 'фэнтези', 'Героиня находит старый дневник.');
  dbMod.handle().prepare('INSERT INTO world_element (book_id, title, body) VALUES (?, ?, ?)').run(book.id, 'Столица', 'Город под вечным дождём.');
  const charInfo = dbMod
    .handle()
    .prepare('INSERT INTO character (book_id, name, role, bio) VALUES (?, ?, ?, ?)')
    .run(book.id, 'Алиса', 'героиня', 'Смелая и упрямая героиня.');
  const charId = Number(charInfo.lastInsertRowid);

  // ==========================================================================
  // 4. Настройки ИИ и журнал расхода
  // ==========================================================================
  const defCfg = aiSettings.get();
  check(
    'настройки: значения по умолчанию',
    defCfg.text_model === 'auto' && defCfg.provider === 'openrouter' && defCfg.reasoning_level === 'medium',
    `provider=${defCfg.provider}`
  );
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model', reasoning_level: 'high' });
  const savedCfg = aiSettings.get();
  check('настройки: сохранение и чтение', savedCfg.provider === 'ollama' && savedCfg.text_model === 'mock-model' && savedCfg.reasoning_level === 'high');
  let badProviderRejected = false;
  try {
    aiSettings.save({ provider: 'grok' });
  } catch {
    badProviderRejected = true;
  }
  check('настройки: недопустимый провайдер отклонён', badProviderRejected);

  // Адрес облачного провайдера (0.4.2, запрос заказчика): настройка в meta
  // settings.cloud_base_url — сохранение/валидация/пустое + привязка в
  // resolveChatProvider (baseUrl провайдера берётся из настройки).
  aiSettings.save({ cloud_base_url: `${mockUrl}/api/v1` });
  check('настройки: адрес облака сохранён и прочитан', aiSettings.get().cloud_base_url === `${mockUrl}/api/v1`);
  let badCloudBaseRejected = false;
  try {
    aiSettings.save({ cloud_base_url: 'ftp://bad' });
  } catch {
    badCloudBaseRejected = true;
  }
  check('настройки: невалидный адрес облака отклонён', badCloudBaseRejected);
  aiSettings.save({ cloud_base_url: '   ' });
  check('настройки: пустой адрес облака → null', aiSettings.get().cloud_base_url === null);
  // В node-контексте нет Electron safeStorage — стабим чтение ключа, чтобы
  // проверить привязку адреса облака в resolveChatProvider (текстовый путь).
  const secretsGetOrig = secrets.getSecret;
  secrets.getSecret = (n) => (n === 'openrouter' ? 'test-key-123' : secretsGetOrig(n));
  aiSettings.save({ provider: 'openrouter', allow_cloud: true, cloud_base_url: `${mockUrl}/api/v1` });
  const rpCloud = ai.resolveChatProvider();
  check(
    'адрес облака: resolveChatProvider берёт baseUrl из настройки',
    rpCloud.provider === 'openrouter' && rpCloud.baseUrl === `${mockUrl}/api/v1`,
    `baseUrl=${rpCloud.baseUrl}`
  );
  aiSettings.save({ cloud_base_url: null });
  const rpCloud2 = ai.resolveChatProvider();
  check('адрес облака: пустой адрес → undefined (дефолт OpenRouter)', rpCloud2.baseUrl === undefined);
  secrets.getSecret = secretsGetOrig;
  aiSettings.save({ provider: 'ollama', allow_cloud: false });

  aiSettings.logUsage({ bookId: book.id, subsystem: 'chat', provider: 'ollama', model: 'mock-model', promptTokens: 10, completionTokens: 5, ok: true });
  let usage = aiSettings.usageSummary(book.id);
  check('журнал расхода: запрос записан', usage.requests === 1 && usage.ok_count === 1 && usage.prompt_tokens === 10);

  // ==========================================================================
  // 5. Репозиторий чатов
  // ==========================================================================
  const chat1 = chatRepo.createChat(book.id);
  check('чат: создан с заголовком по умолчанию', chat1.title === 'Новый чат' && chat1.memoryMessages === 20);

  const m1 = chatRepo.addMessage({ chatId: chat1.id, role: 'user', content: 'Что было в сцене встречи?', mentions: [{ type: 'scene', id: sc1.id }] });
  chatRepo.addMessage({ chatId: chat1.id, role: 'assistant', content: 'Встреча в городе.', model: 'mock-model' });
  const msgs = chatRepo.listMessages(chat1.id);
  check('чат: сообщения в хронологическом порядке', msgs.length === 2 && msgs[0].role === 'user' && msgs[1].role === 'assistant');
  check('чат: упоминания распарсены', Array.isArray(msgs[0].mentions) && msgs[0].mentions[0].id === sc1.id);

  let memoryRejected = false;
  try {
    chatRepo.setMemory(chat1.id, 5);
  } catch {
    memoryRejected = true;
  }
  check('чат: память < 10 отклонена', memoryRejected);
  chatRepo.setMemory(chat1.id, 30);
  check('чат: память 30 принята', chatRepo.getChat(chat1.id).memoryMessages === 30);

  chatRepo.titleFromFirstMessage(chat1.id, 'Расскажи про сцену встречи в городе');
  check('чат: автозаголовок по первому сообщению', chatRepo.getChat(chat1.id).title.startsWith('Расскажи про сцену'));

  chatRepo.renameChat(chat1.id, 'Мой чат');
  const chats = chatRepo.listChats(book.id);
  check('чат: список книг/счётчик сообщений', chats.length === 1 && chats[0].messageCount === 2 && chats[0].title === 'Мой чат');

  const ctx = contextRepo.buildBookContext(book.id, {
    mentions: [{ type: 'scene', id: sc1.id }, { type: 'character', id: charId }],
    ragResults: [{ content: 'Фрагмент из RAG', path: 'Линия / Акт / Глава / Сцена' }]
  });
  check('контекст: системный промпт не пуст', ctx.systemPrompt.length > 100 && ctx.estimatedTokens > 0, `~${ctx.estimatedTokens} ток.`);
  check('контекст: секция концепции', ctx.systemPrompt.includes('Концепция книги'));
  check('контекст: секция мира', ctx.systemPrompt.includes('Столица'));
  check('контекст: упоминания сцены и персонажа', ctx.systemPrompt.includes('Упомянута сцена') && ctx.systemPrompt.includes('Алиса'));
  check('контекст: RAG-фрагменты', ctx.systemPrompt.includes('Фрагмент из RAG') && ctx.ragUsed === true);
  check('контекст: секции описаны', ctx.sections.length >= 4, `секций: ${ctx.sections.length}`);

  // ==========================================================================
  // 7. Полный поток отправки сообщения (оркестратор + Ollama-мок + RAG)
  // ==========================================================================
  const chat2 = chatRepo.createChat(book.id);
  log('поток: первая отправка сообщения');
  const sendRes = await ai.handleSend(null, {
    bookId: book.id,
    chatId: chat2.id,
    text: 'Что происходит в сцене встречи?',
    mentions: [{ type: 'scene', id: sc1.id }]
  });
  check('отправка: возвращён идентификатор сообщения', sendRes.started === true && !!sendRes.messageId);
  log('поток: первая отправка завершена');

  const chat2Msgs = chatRepo.listMessages(chat2.id);
  check(
    'отправка: ответ ассистента сохранён',
    chat2Msgs.length === 2 && chat2Msgs[1].role === 'assistant' && chat2Msgs[1].content === 'Привет писатель!',
    chat2Msgs[1]?.content
  );
  check('отправка: модель записана в сообщение', chat2Msgs[1].model === 'mock-model');
  check('отправка: системный промпт ушёл провайдеру', lastRequests.chat && lastRequests.chat.messages[0].role === 'system' && lastRequests.chat.messages[0].content.includes('литературный ассистент'));
  check('отправка: контекст книги в системном промпте', lastRequests.chat.messages[0].content.includes('Героиня находит старый дневник'));

  const ragStatus = rag.status();
  check('RAG: индекс доступен (sqlite-vec)', ragStatus.available === true, ragStatus.error || '');
  check('RAG: сцены доиндексированы при отправке', ragStatus.scenes >= 2 && ragStatus.chunks >= 2, `сцен: ${ragStatus.scenes}, чанков: ${ragStatus.chunks}`);

  usage = aiSettings.usageSummary(book.id);
  check('журнал расхода: запрос чата засчитан', usage.requests >= 2 && usage.ok_count >= 2);

  // Второе сообщение: индекс не меняется (хеши совпадают).
  const chunksBefore = rag.status().chunks;
  log('поток: вторая отправка (без изменений индекса)');
  await ai.handleSend(null, { bookId: book.id, chatId: chat2.id, text: 'А что дальше?' });
  log('поток: вторая отправка завершена');
  check(
    'отправка: повторный синк без изменений (хеши)',
    rag.status().chunks === chunksBefore && chatRepo.listMessages(chat2.id).length === 4
  );

  // ==========================================================================
  // 8. Вставка результата в сцену
  // ==========================================================================
  log('вставка: begin');
  const inserted = ai.insertIntoScene(sc2.id, 'И это был не конец. Они ещё встретятся.');
  log('вставка: завершена');
  check(
    'вставка: текст дописан в сцену',
    inserted.content_text.includes('Они расстались у вокзала') && inserted.content_text.includes('И это был не конец')
  );
  check('вставка: word_count пересчитан', inserted.word_count > 0, `слов: ${inserted.word_count}`);
  const versions = structure.listSceneVersions(sc2.id);
  check(
    'вставка: снимок версии origin=ai_generation создан',
    versions.some((v) => v.origin === 'ai_generation' && /Перед вставкой/.test(v.comment || '')),
    `версий: ${versions.length}`
  );
  const tipTap = ai.textToTipTapJson('Строка 1\nСтрока 2');
  check('вставка: TipTap JSON — абзацы по строкам', JSON.parse(tipTap).content.length === 2);

  // ==========================================================================
  // 9. Хуки: удаление сцены чистит RAG
  // ==========================================================================
  const chunksBeforeDel = rag.status().chunks;
  log('хук удаления: begin');
  structure.deleteScene(sc2.id);
  log('хук удаления: завершён');
  const ragAfterDel = rag.status();
  check(
    'хук onSceneDeleted: чанки удалённой сцены убраны из индекса',
    ragAfterDel.chunks < chunksBeforeDel,
    `было ${chunksBeforeDel}, стало ${ragAfterDel.chunks}`
  );

  // ==========================================================================
  // 10. Очистка истории книги
  // ==========================================================================
  log('очистка истории: begin');
  const cleared = chatRepo.clearBookHistory(book.id);
  log('очистка истории: завершена');
  check('очистка истории: чаты удалены', cleared.deletedChats >= 2 && chatRepo.listChats(book.id).length === 0);
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  server.close();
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