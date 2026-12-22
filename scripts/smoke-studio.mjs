// ============================================================================
// Самопроверка арт-студии и модели изображений (WP12, план фаза 2 §3).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/ai/images.js, ai/settings.js,
// ai/providers.js, prompts.js, migrations.js) на временной БД и ЛОКАЛЬНОМ
// мок-сервере OpenRouter/RouterAI. Сеть наружу не нужна.
//
// Покрыто: клиентская фильтрация image-моделей и цены; путь А (/images,
// b64_json и http-ссылка); путь Б (chat/completions + modalities, data-URI и
// http-ссылка); пропорция параметром запроса, а не текстом; стилевые пресеты
// (суффикс и «Без стиля»); подпапки assets (covers/portraits/illustrations);
// запись image_asset и журнал ai_usage (subsystem='image_generation');
// оркестрация студии (своё описание / по сцене / улучшение описания);
// персонажи-референсы (портрет-файл при поддержке входа моделью, иначе текст);
// галерея (список, фильтр, загрузка своего файла, удаление со снятием связей);
// установка обложки/сброс, портрет персонажа, изображение элемента мира;
// ошибки (нет ключа, только текст, 401/402/400-фильтр/429 с повторами,
// отмена, локальный источник — заглушка); реестр промптов (cover_task,
// cover_improve_task); миграция схемы 3→4 (идемпотентность).
//
// Живые прогоны с реальной моделью НЕ выполняются (решение заказчика).
// Запуск: npm run smoke-studio
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-studio-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

/** Ожидание ошибки с сообщением, соответствующим регулярному выражению. */
const expectError = async (fn, re, name) => {
  try {
    await fn();
    check(name, false, 'ошибки не возникло');
  } catch (e) {
    const msg = String((e && e.message) || e);
    check(name, re.test(msg), msg.slice(0, 140));
  }
};

// --- Миниатюрный валидный PNG (1×1, «магические» байты 89 50 4E 47) ----------
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BUF = Buffer.from(PNG_B64, 'base64');

// --- Мок-сервер OpenRouter/RouterAI -------------------------------------------
// Эндпоинты: /api/v1/models (список с модальностями и ценами),
// /api/v1/images (путь А), /api/v1/chat/completions (путь Б и улучшение
// описания), /fake.png (скачивание по http-ссылке).
let mockUrl = '';
const lastRequests = { imagesA: null, chatB: null };
let attempts429 = 0; // счётчик попыток для модели-«перегруженного» сервиса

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

    // Список моделей: image-модели (img-a — без входных изображений, img-b и
    // img-b2 — с ними) и текстовая модель (должна отфильтроваться клиентом).
    if (url === '/api/v1/models' && req.method === 'GET') {
      return sendJson(200, {
        data: [
          {
            id: 'img-a',
            name: 'Image A',
            architecture: { input_modalities: ['text'], output_modalities: ['image'] },
            pricing: { prompt: '0.0001', completion: '0.0002', image: '0.01' }
          },
          {
            id: 'img-b',
            name: 'Image B',
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] },
            pricing: { prompt: '0.0002', completion: '0.0004' }
          },
          {
            id: 'img-b2',
            name: 'Image B2',
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] },
            pricing: { prompt: '0.0002', completion: '0.0004' }
          },
          {
            id: 'txt-only',
            name: 'Text Only',
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            pricing: { prompt: '0.00001', completion: '0.00002' }
          }
        ]
      });
    }

    // Файл для проверки скачивания по http-ссылке (путь А и путь Б).
    if (url === '/fake.png' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(PNG_BUF);
    }

    // Путь А: POST /api/v1/images.
    if (url === '/api/v1/images' && req.method === 'POST') {
      lastRequests.imagesA = json;
      const model = String(json.model || '');
      if (model === 'fail-402') {
        return sendJson(402, { error: { message: 'Insufficient balance' } });
      }
      if (model === 'fail-400-safety') {
        return sendJson(400, { error: { message: 'Request blocked by content safety filter' } });
      }
      if (model === 'fail-429') {
        attempts429 += 1;
        if (attempts429 <= 2) return sendJson(429, { error: { message: 'Rate limit exceeded' } });
        return sendJson(200, {
          data: [{ b64_json: PNG_B64 }],
          usage: { prompt_tokens: 9, completion_tokens: 5 }
        });
      }
      if (model === 'img-a-url') {
        return sendJson(200, { data: [{ url: `${mockUrl}/fake.png` }] });
      }
      return sendJson(200, {
        data: [{ b64_json: PNG_B64 }],
        usage: { prompt_tokens: 11, completion_tokens: 7 }
      });
    }

    // Путь Б и улучшение описания: POST /api/v1/chat/completions.
    if (url === '/api/v1/chat/completions' && req.method === 'POST') {
      lastRequests.chatB = json;
      const model = String(json.model || '');

      // Текстовая модель улучшения описания (SSE-стрим как у OpenRouter).
      if (model === 'deepseek/deepseek-chat') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Улучшенное ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'описание.' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      if (model === 'img-b-text') {
        // Модель вернула только текст (отказ) — мягкая ошибка.
        return sendJson(200, {
          choices: [{ message: { content: 'Извините, я не могу создать такое изображение.' } }]
        });
      }
      if (model === 'img-b-402') {
        return sendJson(402, { error: { message: 'Insufficient balance' } });
      }
      if (model === 'img-b2') {
        // Путь Б с http-ссылкой вместо data-URI.
        return sendJson(200, {
          choices: [{ message: { content: '', images: [{ image_url: { url: `${mockUrl}/fake.png` } }] } }],
          usage: { prompt_tokens: 6, completion_tokens: 2 }
        });
      }
      // По умолчанию (img-b): путь Б с data-URI.
      return sendJson(200, {
        choices: [
          { message: { content: '', images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3 }
      });
    }

    sendJson(404, { error: 'not found' });
  });
});

let dbMod = null;
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  mockUrl = `http://127.0.0.1:${server.address().port}`;
  log(`мок-сервер: ${mockUrl}`);

  const Database = require('better-sqlite3');
  dbMod = require(path.join(root, 'src', 'main', 'db.js'));
  const migrations = require(path.join(root, 'src', 'main', 'migrations.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const promptsMod = require(path.join(root, 'src', 'main', 'prompts.js'));
  const images = require(path.join(root, 'src', 'main', 'ai', 'images.js'));

  // ==========================================================================
  // 0. Схема БД и миграция 3→4
  // ==========================================================================
  dbMod.init(tmpDir);
  const db = dbMod.handle();
  const assetsDir = path.join(tmpDir, 'assets');
  log('БД: инициализирована');

  check(
    'Схема: user_version = 8',
    db.pragma('user_version', { simple: true }) === 8,
    `user_version=${db.pragma('user_version', { simple: true })}`
  );
  const usageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get().sql;
  check("Схема: ai_usage содержит 'image_generation'", /'image_generation'/.test(usageSql));

  // Миграция 3→4 на синтетической БД старой схемы (идемпотентность).
  {
    const migDb = new Database(path.join(tmpDir, 'mig-v3.db'));
    migDb.exec(`CREATE TABLE book (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);`);
    migDb.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    migDb.exec(`INSERT INTO meta (key, value) VALUES ('schema_version', '3');`);
    migDb.exec(`
      CREATE TABLE ai_usage (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
        subsystem         TEXT NOT NULL
                          CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                               'context_search', 'style_analysis',
                                               'smart_edit', 'sync', 'import')),
        provider          TEXT NOT NULL CHECK (provider IN ('openrouter', 'ollama', 'openai')),
        model             TEXT NOT NULL,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        ok                INTEGER NOT NULL DEFAULT 1,
        created_at        TEXT NOT NULL DEFAULT (datetime('now'))
      );`);
    migDb.prepare(`INSERT INTO ai_usage (subsystem, provider, model, ok) VALUES ('chat', 'openrouter', 'm1', 1)`).run();
    migDb.pragma('user_version = 3');

    migrations.migrateV3toV4(migDb);
    const sqlAfter = migDb
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
      .get().sql;
    const rowAfter = migDb.prepare(`SELECT subsystem, model FROM ai_usage WHERE model = 'm1'`).get();
    check('Миграция 3→4: данные сохранены', !!rowAfter && rowAfter.subsystem === 'chat');
    check("Миграция 3→4: CHECK обновлён", /'image_generation'/.test(sqlAfter));
    check('Миграция 3→4: user_version = 4', migDb.pragma('user_version', { simple: true }) === 4);
    check(
      'Миграция 3→4: meta.schema_version = 4',
      migDb.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get().value === '4'
    );
    // Повторный запуск — идемпотентность (предыдущая попытка могла прерваться).
    migrations.migrateV3toV4(migDb);
    check(
      'Миграция 3→4: повторный запуск безопасен',
      migDb.prepare('SELECT COUNT(*) AS c FROM ai_usage').get().c === 1
    );
    // Новая подсистема теперь принимается.
    migDb.prepare(`INSERT INTO ai_usage (subsystem, provider, model) VALUES ('image_generation', 'openrouter', 'img-a')`).run();
    check(
      'Миграция 3→4: image_generation принимается',
      migDb.prepare(`SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem = 'image_generation'`).get().c === 1
    );
    migDb.close();
  }

  // ==========================================================================
  // 1. Настройка модулей и тестовые данные
  // ==========================================================================
  aiSettings.configure({ db });
  promptsMod.configure({ db });
  let secretKey = 'test-key-123';
  let pickFileResult = null;
  images.configure({
    db,
    assets: assetsDir,
    windowGetter: () => null,
    secrets: { getSecret: () => secretKey },
    orBaseUrl: () => `${mockUrl}/api/v1`,
    pickImageFile: async () => pickFileResult
  });
  aiSettings.save({ provider: 'openrouter', image_model: 'img-a' });

  const ins = (sql, ...params) => Number(db.prepare(sql).run(...params).lastInsertRowid);
  const bookId = ins('INSERT INTO book (title) VALUES (?)', 'Книга для студии');
  const otherBookId = ins('INSERT INTO book (title) VALUES (?)', 'Другая книга');
  const charId = ins(
    'INSERT INTO character (book_id, name, role, bio) VALUES (?, ?, ?, ?)',
    bookId,
    'Ася',
    'героиня',
    'рыжеволосая девушка с моря'
  );
  const plotlineId = ins('INSERT INTO plotline (book_id, name) VALUES (?, ?)', bookId, 'Линия первая');
  const actId = ins('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)', bookId, plotlineId, 'Акт 1');
  const chapterId = ins('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)', bookId, actId, 'Глава 1');
  const sceneId = ins(
    'INSERT INTO scene (chapter_id, title, synopsis) VALUES (?, ?, ?)',
    chapterId,
    'Сцена 1',
    'Синопсис сцены про маяк на скале'
  );
  const emptySceneId = ins('INSERT INTO scene (chapter_id, title, synopsis) VALUES (?, ?, ?)', chapterId, '', '');
  const catId = ins('INSERT INTO world_category (book_id, name) VALUES (?, ?)', bookId, 'Локации');
  const elementId = ins(
    'INSERT INTO world_element (book_id, category_id, title) VALUES (?, ?, ?)',
    bookId,
    catId,
    'Маяк'
  );
  log('тестовые данные: книга, персонаж, сцена, элемент мира созданы');

  // Явное подключение OpenRouter для прямых вызовов фасада.
  const connOr = { provider: 'openrouter', apiKey: 'test-key-123', baseUrl: `${mockUrl}/api/v1` };
  const infoTextOnly = { inputModalities: ['text'] };
  const infoWithImages = { inputModalities: ['text', 'image'] };

  // ==========================================================================
  // 2. Пресеты, пропорции, список image-моделей
  // ==========================================================================
  check(
    'Пропорции: 1:1, 3:2, 2:3',
    JSON.stringify(images.RATIOS) === JSON.stringify(['1:1', '3:2', '2:3']),
    images.RATIOS.join(',')
  );
  check(
    'Пресеты: 14 шт., первый — «Без стиля»',
    images.STYLE_PRESETS.length === 14 &&
      images.STYLE_PRESETS[0].id === 'none' &&
      images.STYLE_PRESETS[0].label === 'Без стиля' &&
      images.STYLE_PRESETS[0].suffix === '',
    `пресетов: ${images.STYLE_PRESETS.length}`
  );

  const imageModels = await images.listImageModels({ provider: 'openrouter', apiKey: 'test-key-123', baseUrl: `${mockUrl}/api/v1` });
  check(
    'Модели: txt-only отфильтрован, image-модели на месте',
    JSON.stringify(imageModels.map((m) => m.id).sort()) === JSON.stringify(['img-a', 'img-b', 'img-b2']),
    imageModels.map((m) => m.id).join(',')
  );
  const modelA = imageModels.find((m) => m.id === 'img-a');
  check('Модели: цены прайсинга проходят без пересчёта', modelA && modelA.pricing && modelA.pricing.image === '0.01');
  const modelB = imageModels.find((m) => m.id === 'img-b');
  check(
    'Модели: inputModalities видны (выбор пути Б и референсов)',
    modelB && Array.isArray(modelB.inputModalities) && modelB.inputModalities.includes('image')
  );

  aiSettings.save({ image_model: 'img-b' });
  check('Настройки: image_model сохраняется', aiSettings.get().image_model === 'img-b');
  aiSettings.save({ image_model: null });
  check('Настройки: image_model сбрасывается в null', aiSettings.get().image_model === null);
  aiSettings.save({ image_model: 'img-a' });

  // ==========================================================================
  // 3. Путь А: /images с b64_json
  // ==========================================================================
  const resA = await images.generateImage({
    source: 'openrouter',
    model: 'img-a',
    prompt: 'Закат над пустым портом',
    ratio: '3:2',
    stylePreset: 'cinematic',
    modelInfo: infoTextOnly,
    bookId,
    kind: 'illustration',
    ...connOr
  });
  log('путь А: генерация завершена');
  check('Путь А: apiPath = A и imageId присвоен', resA.apiPath === 'A' && resA.imageId > 0, `imageId=${resA.imageId}`);
  check(
    'Путь А: пропорция ушла параметром запроса, а не текстом',
    lastRequests.imagesA && lastRequests.imagesA.aspect_ratio === '3:2' && !String(lastRequests.imagesA.prompt).includes('3:2'),
    `aspect_ratio=${lastRequests.imagesA && lastRequests.imagesA.aspect_ratio}`
  );
  check('Путь А: файл сохранён в illustrations/', resA.path.startsWith('illustrations/') && fs.existsSync(resA.absPath), resA.path);
  check('Путь А: расширение .png по «магическим» байтам', resA.absPath.endsWith('.png') && resA.mediaType === 'image/png');

  const rowA = db.prepare('SELECT kind, prompt, style, ratio, path FROM image_asset WHERE id = ?').get(resA.imageId);
  check(
    'Путь А: запись image_asset (kind, style, ratio)',
    rowA && rowA.kind === 'illustration' && rowA.style === 'Кинематографичный' && rowA.ratio === '3:2'
  );
  check(
    'Путь А: промпт = база + суффикс стиля',
    rowA && rowA.prompt.includes('Закат над пустым портом') && rowA.prompt.includes('Стиль: кинематографичный')
  );
  check('Путь А: dataUrl для предпросмотра', typeof resA.dataUrl === 'string' && resA.dataUrl.startsWith('data:image/png;base64,'));

  const usageA = db
    .prepare(`SELECT subsystem, provider, model, prompt_tokens, completion_tokens, ok, book_id FROM ai_usage WHERE id = (SELECT MAX(id) FROM ai_usage)`)
    .get();
  check(
    'Журнал: subsystem=image_generation, токены из ответа',
    usageA &&
      usageA.subsystem === 'image_generation' &&
      usageA.provider === 'openrouter' &&
      usageA.model === 'img-a' &&
      usageA.prompt_tokens === 11 &&
      usageA.completion_tokens === 7 &&
      usageA.ok === 1 &&
      usageA.book_id === bookId,
    usageA ? `${usageA.subsystem}/${usageA.model}/${usageA.prompt_tokens}+${usageA.completion_tokens}` : 'нет записи'
  );

  // «Без стиля» — без суффикса; kind → свои подпапки.
  const resNone = await images.generateImage({
    model: 'img-a',
    prompt: 'Тихая комната',
    ratio: '1:1',
    stylePreset: 'none',
    modelInfo: infoTextOnly,
    bookId,
    kind: 'cover',
    ...connOr
  });
  const rowNone = db.prepare('SELECT prompt, style, path FROM image_asset WHERE id = ?').get(resNone.imageId);
  check('Пресет «Без стиля»: промпт без суффикса, style = null', !rowNone.prompt.includes('Стиль:') && rowNone.style === null);
  check('Подпапка covers/ для обложек', resNone.path.startsWith('covers/') && fs.existsSync(resNone.absPath), resNone.path);

  const resPortrait = await images.generateImage({
    model: 'img-a',
    prompt: 'Портрет Аси',
    ratio: '2:3',
    stylePreset: 'none',
    modelInfo: infoTextOnly,
    bookId,
    kind: 'portrait',
    ...connOr
  });
  check('Подпапка portraits/ для портретов', resPortrait.path.startsWith('portraits/') && fs.existsSync(resPortrait.absPath), resPortrait.path);

  // Путь А с http-ссылкой вместо b64_json.
  const resUrl = await images.generateImage({
    model: 'img-a-url',
    prompt: 'Корабль у горизонта',
    ratio: '1:1',
    stylePreset: 'none',
    modelInfo: infoTextOnly,
    bookId,
    kind: 'illustration',
    ...connOr
  });
  check('Путь А: http-ссылка скачана и сохранена', resUrl.apiPath === 'A' && fs.existsSync(resUrl.absPath), resUrl.path);
  log('путь А: все проверки завершены');

  // ==========================================================================
  // 4. Путь Б: chat/completions + modalities (data-URI и http-ссылка)
  // ==========================================================================
  const resB = await images.generateImage({
    model: 'img-b',
    prompt: 'Дракон над городом',
    ratio: '2:3',
    stylePreset: 'fantasy',
    modelInfo: infoWithImages,
    bookId,
    kind: 'illustration',
    ...connOr
  });
  log('путь Б: генерация завершена');
  check('Путь Б: apiPath = B', resB.apiPath === 'B');
  check(
    'Путь Б: modalities и image_config.aspect_ratio в запросе',
    lastRequests.chatB &&
      JSON.stringify(lastRequests.chatB.modalities) === JSON.stringify(['image', 'text']) &&
      lastRequests.chatB.image_config &&
      lastRequests.chatB.image_config.aspect_ratio === '2:3',
    lastRequests.chatB ? JSON.stringify(lastRequests.chatB.image_config) : 'нет запроса'
  );
  check(
    'Путь Б: пропорция не передана текстом промпта',
    lastRequests.chatB && !JSON.stringify(lastRequests.chatB.messages).includes('2:3')
  );
  check('Путь Б: data-URI разобран, файл сохранён', fs.existsSync(resB.absPath) && resB.path.startsWith('illustrations/'));
  check('Путь Б: usage из ответа (5/3)', resB.usage.promptTokens === 5 && resB.usage.completionTokens === 3);
  const rowB = db.prepare('SELECT style FROM image_asset WHERE id = ?').get(resB.imageId);
  check('Путь Б: стилевой пресет записан', rowB && rowB.style === 'Фэнтези');

  const resB2 = await images.generateImage({
    model: 'img-b2',
    prompt: 'Маяк в тумане',
    ratio: '3:2',
    stylePreset: 'none',
    modelInfo: infoWithImages,
    bookId,
    kind: 'illustration',
    ...connOr
  });
  check('Путь Б: http-ссылка скачана и сохранена', resB2.apiPath === 'B' && fs.existsSync(resB2.absPath), resB2.path);
  log('путь Б: все проверки завершены');

  // ==========================================================================
  // 5. Ошибки генерации
  // ==========================================================================
  // Локальный источник (ComfyUI, 22.12.2026 — бэклог §11 п.3): при выключенном
  // сервере — понятная ошибка. Адрес — заведомо «мёртвый» порт, чтобы тест не
  // зависел от того, запущен ли ComfyUI на машине. Промпт на английском:
  // перевод описания (22.12.2026) здесь не проверяется — его сценарии покрыты
  // в smoke-comfyui, а этот тест изолирует именно ошибку «сервер недоступен».
  aiSettings.save({ image_source: 'local', image_local_url: 'http://127.0.0.1:59999' });
  await expectError(
    () => images.generateImage({ source: 'local', prompt: 'test prompt', stylePreset: 'none' }),
    /недоступен/,
    'Локальный источник: ошибка при выключенном сервере ComfyUI'
  );
  aiSettings.save({ image_source: 'cloud', image_local_url: null });

  await expectError(
    () => images.generateImage({ model: 'img-a', prompt: '', modelInfo: infoTextOnly, bookId, ...connOr }),
    /Пустое описание/,
    'Пустой промпт: ошибка на русском'
  );

  // Нет ключа (секретное хранилище пусто) — генерация без явного подключения.
  secretKey = null;
  await expectError(
    () => images.generateImage({ model: 'img-a', prompt: 'тест', modelInfo: infoTextOnly, bookId }),
    /Не задан ключ OpenRouter/,
    'Нет ключа OpenRouter: понятная ошибка'
  );
  secretKey = 'test-key-123';

  // Модель не выбрана.
  aiSettings.save({ image_model: null });
  await expectError(
    () => images.generateImage({ prompt: 'тест' }),
    /Модель изображений не выбрана/,
    'Модель изображений не выбрана: ошибка с подсказкой'
  );
  aiSettings.save({ image_model: 'img-a' });

  await expectError(
    () => images.generateImage({ model: 'fail-402', prompt: 'тест', modelInfo: infoTextOnly, bookId, ...connOr }),
    /Пополните баланс RouterAI/,
    'Ошибка 402: «Пополните баланс RouterAI»'
  );
  await expectError(
    () => images.generateImage({ model: 'fail-400-safety', prompt: 'тест', modelInfo: infoTextOnly, bookId, ...connOr }),
    /фильтр контента/,
    'Ошибка 400 (фильтр контента): понятная ошибка'
  );

  // 429 — повтор с backoff: две неудачи, третья попытка успешна.
  attempts429 = 0;
  const res429 = await images.generateImage({
    model: 'fail-429',
    prompt: 'Проверка повторов',
    ratio: '1:1',
    stylePreset: 'none',
    modelInfo: infoTextOnly,
    bookId,
    kind: 'illustration',
    ...connOr
  });
  check('Ошибка 429: повтор до успеха (3 попытки)', attempts429 === 3 && res429.imageId > 0, `попыток: ${attempts429}`);

  // Отмена до начала запроса.
  {
    const ctrl = new AbortController();
    ctrl.abort();
    await expectError(
      () => images.generateImage({ model: 'img-a', prompt: 'тест', modelInfo: infoTextOnly, bookId, signal: ctrl.signal, ...connOr }),
      /Генерация отменена/,
      'Отмена: сигнал abort до запроса'
    );
  }

  // Путь Б: модель вернула только текст (отказ).
  await expectError(
    () => images.generateImage({ model: 'img-b-text', prompt: 'тест', modelInfo: infoWithImages, bookId, ...connOr }),
    /Модель не вернула изображение[\s\S]*Извините/,
    'Путь Б: только текст в ответе — мягкая ошибка с цитатой'
  );
  log('ошибки: все проверки завершены');

  // ==========================================================================
  // 6. Оркестрация студии: своё описание / по сцене / улучшение
  // ==========================================================================
  await expectError(
    () => images.studioGenerate({ sourceMode: 'custom', description: 'без книги' }),
    /Не выбрана книга/,
    'Студия: нет книги — ошибка'
  );
  await expectError(
    () => images.studioGenerate({ bookId, sourceMode: 'custom', description: '   ' }),
    /Пустое описание/,
    'Студия: пустое описание — ошибка'
  );
  await expectError(
    () => images.studioGenerate({ bookId, sourceMode: 'scene', sceneId: 999999 }),
    /Сцена не найдена/,
    'Студия: сцена не найдена — ошибка'
  );
  await expectError(
    () => images.studioGenerate({ bookId, sourceMode: 'scene', sceneId: emptySceneId }),
    /нет ни синопсиса, ни названия/,
    'Студия: пустая сцена — ошибка'
  );

  const resStudio = await images.studioGenerate({
    bookId,
    sourceMode: 'custom',
    description: 'Деревянный дом на холме под дождём',
    ratio: '2:3',
    stylePreset: 'oil',
    kind: 'cover'
  });
  log('студия: своё описание — сгенерировано');
  const rowStudio = db.prepare('SELECT prompt, style, ratio, path, kind FROM image_asset WHERE id = ?').get(resStudio.imageId);
  check(
    'Студия: промпт собран из cover_task (описание подставлено)',
    rowStudio.prompt.includes('Деревянный дом на холме под дождём') &&
      rowStudio.prompt.includes('Создай изображение по описанию'),
    rowStudio.prompt.slice(0, 80)
  );
  check('Студия: style и ratio записаны', rowStudio.style === 'Масляная живопись' && rowStudio.ratio === '2:3');
  check('Студия: kind=cover → папка covers/', rowStudio.path.startsWith('covers/') && fs.existsSync(path.join(assetsDir, rowStudio.path)));

  const resScene = await images.studioGenerate({ bookId, sourceMode: 'scene', sceneId });
  const rowScene = db.prepare('SELECT prompt FROM image_asset WHERE id = ?').get(resScene.imageId);
  check('Студия: режим «по сцене» — синопсис в промпте', rowScene.prompt.includes('Синопсис сцены про маяк на скале'));

  const resImprove = await images.studioGenerate({ bookId, sourceMode: 'scene', sceneId, improve: true });
  const rowImprove = db.prepare('SELECT prompt FROM image_asset WHERE id = ?').get(resImprove.imageId);
  check(
    'Студия: улучшение описания — текстовая модель вызвана, результат в промпте',
    lastRequests.chatB &&
      lastRequests.chatB.model === 'deepseek/deepseek-chat' &&
      rowImprove.prompt.includes('Улучшенное описание.'),
    rowImprove.prompt.slice(0, 100)
  );
  const usageImprove = db
    .prepare(`SELECT subsystem, model, ok FROM ai_usage WHERE subsystem = 'scene_generation' ORDER BY id DESC LIMIT 1`)
    .get();
  check(
    'Улучшение описания: журнал scene_generation',
    usageImprove && usageImprove.model === 'deepseek/deepseek-chat' && usageImprove.ok === 1
  );
  log('студия: оркестрация завершена');

  // ==========================================================================
  // 7. Персонажи-референсы: портрет-файл или текст в промпт
  // ==========================================================================
  // Модель с поддержкой входных изображений (img-b) → портрет уходит файлом.
  db.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(resPortrait.imageId, charId);
  aiSettings.save({ image_model: 'img-b' });
  const resRef = await images.studioGenerate({
    bookId,
    sourceMode: 'custom',
    description: 'Ася у моря на закате',
    characterIds: [charId]
  });
  const refContent = (lastRequests.chatB && lastRequests.chatB.messages[0].content) || [];
  const imageParts = refContent.filter((p) => p && p.type === 'image_url');
  check('Референс: портрет приложен image_url-частью', imageParts.length === 1, `image_url-частей: ${imageParts.length}`);
  check(
    'Референс: описание в текстовой части промпта',
    refContent.some((p) => p && p.type === 'text' && String(p.text).includes('Ася у моря на закате'))
  );
  check('Референс: генерация successful (path B)', resRef.apiPath === 'B' && fs.existsSync(resRef.absPath));

  // Модель без поддержки входа (img-a) → персонаж уходит текстом в промпт.
  aiSettings.save({ image_model: 'img-a' });
  const resNoRef = await images.studioGenerate({
    bookId,
    sourceMode: 'custom',
    description: 'Сцена без референсов',
    characterIds: [charId]
  });
  const rowNoRef = db.prepare('SELECT prompt FROM image_asset WHERE id = ?').get(resNoRef.imageId);
  check(
    'Референс без входа у модели: персонаж текстом в промпте',
    rowNoRef.prompt.includes('Ася — героиня') && rowNoRef.prompt.includes('рыжеволосая девушка с моря'),
    rowNoRef.prompt.slice(-120)
  );
  log('референсы: завершено');

  // ==========================================================================
  // 8. Галерея: список, фильтр, загрузка, удаление
  // ==========================================================================
  const allAssets = images.listAssets(bookId);
  check(
    'Галерея: список с dataUrl',
    allAssets.length >= 10 && allAssets.every((a) => typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image')),
    `ассетов: ${allAssets.length}`
  );
  const coverOnly = images.listAssets(bookId, 'cover');
  check('Галерея: фильтр kind=cover', coverOnly.length >= 2 && coverOnly.every((a) => a.kind === 'cover'));
  check('Галерея: чужая книга не видна', images.listAssets(otherBookId).length === 0);

  // Загрузка своего файла.
  const uploadSrc = path.join(tmpDir, 'upload-src.png');
  fs.writeFileSync(uploadSrc, PNG_BUF);
  pickFileResult = uploadSrc;
  const uploaded = await images.uploadAsset({ bookId, kind: 'illustration' });
  check(
    'Галерея: загрузка своего файла (копия + запись)',
    uploaded &&
      uploaded.id > 0 &&
      uploaded.kind === 'illustration' &&
      uploaded.path.startsWith('illustrations/') &&
      fs.existsSync(path.join(assetsDir, uploaded.path)) &&
      uploaded.dataUrl.startsWith('data:image/png;base64,')
  );

  // Отмена диалога.
  pickFileResult = null;
  const canceled = await images.uploadAsset({ bookId });
  check('Галерея: отмена диалога возвращает null', canceled === null);

  // Не-изображение.
  const notImage = path.join(tmpDir, 'not-image.png');
  fs.writeFileSync(notImage, 'это просто текст, а не картинка');
  pickFileResult = notImage;
  await expectError(
    () => images.uploadAsset({ bookId }),
    /не является изображением/,
    'Галерея: не-изображение отклоняется'
  );
  pickFileResult = null;

  // Связи: обложка, сброс, портрет, элемент мира.
  try {
    const coverAssetId = resNone.imageId; // обложка из папки covers/
    images.setBookCover({ bookId, assetId: coverAssetId });
    check(
      'Обложка: cover_image_id установлен',
      db.prepare('SELECT cover_image_id FROM book WHERE id = ?').get(bookId).cover_image_id === coverAssetId
    );
    const info1 = images.coverInfo(bookId);
    check('Обложка: coverInfo с dataUrl', info1.coverImageId === coverAssetId && String(info1.dataUrl).startsWith('data:image'));

    images.resetBookCover(bookId);
    check(
      'Обложка: сброс — cover_image_id = NULL, файл остаётся',
      db.prepare('SELECT cover_image_id FROM book WHERE id = ?').get(bookId).cover_image_id === null &&
        fs.existsSync(resNone.absPath)
    );
    check('Обложка: coverInfo после сброса — без картинки', images.coverInfo(bookId).coverImageId === null);

    images.setCharacterPortrait({ characterId: charId, assetId: resPortrait.imageId });
    check(
      'Портрет: character.portrait_image_id установлен',
      db.prepare('SELECT portrait_image_id FROM character WHERE id = ?').get(charId).portrait_image_id === resPortrait.imageId
    );

    images.setWorldImage({ elementId, assetId: resUrl.imageId });
    check(
      'Элемент мира: image_asset_id установлен',
      db.prepare('SELECT image_asset_id FROM world_element WHERE id = ?').get(elementId).image_asset_id === resUrl.imageId
    );

    // Удаление: запись + файл + снятие связей (FK ON DELETE SET NULL).
    images.deleteAsset(resPortrait.imageId);
    check(
      'Удаление: портрет — запись и файл удалены, связь обнулена',
      !db.prepare('SELECT id FROM image_asset WHERE id = ?').get(resPortrait.imageId) &&
        !fs.existsSync(resPortrait.absPath) &&
        db.prepare('SELECT portrait_image_id FROM character WHERE id = ?').get(charId).portrait_image_id === null
    );
    images.deleteAsset(resUrl.imageId);
    check(
      'Удаление: элемент мира — связь обнулена',
      db.prepare('SELECT image_asset_id FROM world_element WHERE id = ?').get(elementId).image_asset_id === null
    );
  } catch (diag) {
    // Диагностика: какой именно вызов упал и что в БД.
    console.error('[diag] сбой:', diag && diag.message);
    console.error('[diag] stack:', diag && diag.stack);
    const show = (label, v) => {
      try {
        console.error(`[diag] ${label}:`, JSON.stringify(v));
      } catch {
        /* диагностика не важна */
      }
    };
    show('bookId/otherBookId', { bookId, otherBookId });
    show('resNone', db.prepare('SELECT id, book_id, kind FROM image_asset WHERE id = ?').get(resNone.imageId));
    show('resPortrait', db.prepare('SELECT id, book_id, kind FROM image_asset WHERE id = ?').get(resPortrait.imageId));
    show('resUrl', db.prepare('SELECT id, book_id, kind FROM image_asset WHERE id = ?').get(resUrl.imageId));
    show('character', db.prepare('SELECT id, book_id FROM character WHERE id = ?').get(charId));
    show('world_element', db.prepare('SELECT id, book_id FROM world_element WHERE id = ?').get(elementId));
    show('book', db.prepare('SELECT id, title, cover_image_id FROM book WHERE id = ?').get(bookId));
    throw diag;
  }

  // Чужой ассет для книги.
  const otherAssetId = ins(
    'INSERT INTO image_asset (book_id, kind, path) VALUES (?, ?, ?)',
    otherBookId,
    'cover',
    'covers/other.png'
  );
  await (async () => {
    try {
      images.setBookCover({ bookId, assetId: otherAssetId });
      check('Установка обложки чужим ассетом отклонена', false, 'ошибки не было');
    } catch (e) {
      check('Установка обложки чужим ассетом отклонена', /другой книге/.test(String(e.message)), String(e.message));
    }
  })();
  log('галерея: завершена');

  // ==========================================================================
  // 9. Реестр промптов: cover_task и cover_improve_task
  // ==========================================================================
  const promptList = promptsMod.list();
  const coverTask = promptList.find((p) => p.key === 'cover_task');
  const improveTask = promptList.find((p) => p.key === 'cover_improve_task');
  check(
    'Реестр: cover_task и cover_improve_task в группе «Арт-студия»',
    !!coverTask &&
      coverTask.group === 'Арт-студия' &&
      !!improveTask &&
      improveTask.group === 'Арт-студия',
    coverTask ? coverTask.group : 'cover_task не найден'
  );
  check(
    'Реестр: cover_task рендерится с подстановкой',
    promptsMod.render('cover_task', { описание: 'МОЙ ДРАКОН', персонажи: '' }).includes('МОЙ ДРАКОН')
  );
  check(
    'Реестр: cover_improve_task рендерится с подстановкой',
    promptsMod.render('cover_improve_task', { описание: 'старый текст' }).includes('старый текст')
  );

  // Журнал расхода: все успешные генерации студии — image_generation.
  const usageCount = db
    .prepare(`SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem = 'image_generation' AND ok = 1`)
    .get().c;
  check('Журнал: успешные генерации записаны как image_generation', usageCount >= 10, `записей: ${usageCount}`);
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