// ============================================================================
// Самопроверка генерации сцены и библиотеки стилей (WP6, ТЗ 5.1.6, 5.1.7).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/styles.js, src/main/ai/generate.js)
// на временной БД и ЛОКАЛЬНОМ мок-сервере Ollama (NDJSON). Сеть наружу не нужна.
//
// Покрыто: CRUD и перестановка стилей, лимит отрывка 40 000, сцены-референсы
// (валидация: себе, чужая книга), персонажи сцены, предпросмотр контекста,
// полный поток генерации (стриминг → сохранение в сцену → версии → usage),
// фаза «очеловечить», остановка с частичным сохранением, лимит комментария,
// анализ стиля по отрывку (создание стиля, имя по умолчанию, валидация).
//
// Запуск: npm run smoke-gen
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-gen-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

// --- Мок-сервер Ollama (NDJSON) ----------------------------------------------
const lastRequests = { chat: null };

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

    if (url === '/api/tags' && req.method === 'GET') {
      return sendJson(200, { models: [{ name: 'mock-model', size: 1234 }] });
    }
    if (url === '/api/chat' && req.method === 'POST') {
      lastRequests.chat = json;
      const msgs = Array.isArray(json.messages) ? json.messages : [];
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      const content = String((lastUser && lastUser.content) || '');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const write = (obj) => res.write(JSON.stringify(obj) + '\n');
      const finish = () => {
        write({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 40, eval_count: 8 });
        res.end();
      };

      // slow-model: первый чанк сразу, затем долгие паузы — для теста отмены.
      if (json.model === 'slow-model') {
        write({ message: { role: 'assistant', content: 'Долгий ' }, done: false });
        const timer = setTimeout(() => {
          write({ message: { role: 'assistant', content: 'текст' }, done: false });
          const t2 = setTimeout(finish, 1500);
          res.on('close', () => {
            if (!res.writableEnded) clearTimeout(t2);
          });
        }, 1500);
        res.on('close', () => {
          if (!res.writableEnded) clearTimeout(timer);
        });
        return;
      }

      let deltas;
      if (content.includes('Отредактируй текст сцены')) {
        deltas = ['Отредактировано ', 'живо']; // фаза «очеловечить»
      } else if (content.includes('Проанализируй стиль отрывка')) {
        deltas = ['Голос автора: ', 'лаконичный и точный.']; // анализ стиля
      } else {
        deltas = ['Черновик ', 'сцены ', 'готов']; // генерация сцены
      }
      let i = 0;
      const timer = setInterval(() => {
        if (i < deltas.length) {
          write({ message: { role: 'assistant', content: deltas[i] }, done: false });
          i++;
        } else {
          clearInterval(timer);
          finish();
        }
      }, 5);
      res.on('close', () => {
        if (!res.writableEnded) clearInterval(timer);
      });
      return;
    }

    sendJson(404, { error: 'not found' });
  });
});

// --- Перехват событий окна -----------------------------------------------------
const events = [];
const fakeWin = {
  isDestroyed: () => false,
  webContents: {
    send: (channel, payload) => {
      events.push({ ch: channel, payload });
    }
  }
};

function waitEvent(ch, pred, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      const ev = events.find((e) => e.ch === ch && pred(e.payload));
      if (ev) {
        clearInterval(iv);
        clearTimeout(t);
        resolve(ev.payload);
      }
    }, 20);
    const t = setTimeout(() => {
      clearInterval(iv);
      reject(new Error(`таймаут ожидания события ${ch}`));
    }, timeoutMs);
  });
}

let dbMod = null;
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${server.address().port}`;
  log(`мок-сервер: ${mockUrl}`);

  const dbMod_ = require(path.join(root, 'src', 'main', 'db.js'));
  dbMod = dbMod_;
  const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const ai = require(path.join(root, 'src', 'main', 'ai', 'index.js'));
  const contextRepo = require(path.join(root, 'src', 'main', 'context.js'));
  const rag = require(path.join(root, 'src', 'main', 'rag.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const stylesMod = require(path.join(root, 'src', 'main', 'styles.js'));
  const genMod = require(path.join(root, 'src', 'main', 'ai', 'generate.js'));
  const promptsMod = require(path.join(root, 'src', 'main', 'prompts.js'));
  const smarteditMod = require(path.join(root, 'src', 'main', 'ai', 'smartedit.js'));

  // ==========================================================================
  // 1. Подготовка БД и модулей
  // ==========================================================================
  dbMod.init(tmpDir);
  log('БД: инициализирована');
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbMod.handle() });
  promptsMod.configure({ db: dbMod.handle() }); // WP7: до контекста — его системный промпт берётся отсюда
  contextRepo.configure({ db: dbMod.handle() });
  rag.configure({ db: dbMod.handle() });
  ai.configure({ db: dbMod.handle(), ollamaBaseUrl: mockUrl });
  library.configure({ db: dbMod.handle(), assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbMod.handle() });
  stylesMod.configure({ db: dbMod.handle() });
  genMod.configure({ db: dbMod.handle(), windowGetter: () => fakeWin, ollamaBaseUrl: mockUrl });
  smarteditMod.configure({ db: dbMod.handle(), windowGetter: () => fakeWin, ollamaBaseUrl: mockUrl });
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });
  log('модули: настроены');

  // Фикстуры: две книги, сцена с текстом, пустая сцена, персонажи.
  const doc = (text) =>
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

  const book = library.createBook({ title: 'Книга для генерации', seriesId: null });
  const book2 = library.createBook({ title: 'Другая книга', seriesId: null });
  const pl = structure.createPlotline(book.id, 'Линия');
  const act = structure.createAct(pl.id, 'Акт');
  const ch = structure.createChapter(act.id, 'Глава');
  const sc1 = structure.createScene(ch.id, 'Первая сцена');
  const sc2 = structure.createScene(ch.id, 'Пустая сцена');
  const sc3 = structure.createScene(ch.id, 'Сцена со старым текстом');
  structure.saveScene(
    sc1.id,
    doc('Текст первой сцены о встрече в большом городе.'),
    'Текст первой сцены о встрече в большом городе.'
  );
  structure.saveScene(
    sc3.id,
    doc('Старый текст сцены, который будет заменён.'),
    'Старый текст сцены, который будет заменён.'
  );

  const pl2 = structure.createPlotline(book2.id, 'Линия 2');
  const act2 = structure.createAct(pl2.id, 'Акт 2');
  const ch2 = structure.createChapter(act2.id, 'Глава 2');
  const scX = structure.createScene(ch2.id, 'Чужая сцена');

  const charId = Number(
    dbMod
      .handle()
      .prepare('INSERT INTO character (book_id, name, role, bio) VALUES (?, ?, ?, ?)')
      .run(book.id, 'Алиса', 'героиня', 'Смелая героиня.')
      .lastInsertRowid
  );
  const charId2 = Number(
    dbMod.handle().prepare('INSERT INTO character (book_id, name) VALUES (?, ?)').run(book2.id, 'Боб')
      .lastInsertRowid
  );

  // ==========================================================================
  // 2. Библиотека стилей: CRUD, перестановка, лимиты
  // ==========================================================================
  check('стили: список пуст', stylesMod.listStyles(book.id).length === 0);
  const sA = stylesMod.createStyle(book.id);
  check('стили: автоним «Стиль 1»', sA.name === 'Стиль 1', sA.name);
  const sB = stylesMod.createStyle(book.id, 'Мой стиль', { promptBody: 'Коротко и ёмко.' });
  check('стили: создание с именем и промптом', sB.name === 'Мой стиль' && sB.prompt_body === 'Коротко и ёмко.');
  const sUpd = stylesMod.updateStyle(sB.id, { promptBody: 'Рваный синтаксис.' });
  check('стили: обновление промпта', sUpd.prompt_body === 'Рваный синтаксис.');
  const sRen = stylesMod.updateStyle(sB.id, { name: 'Новое имя' });
  check('стили: переименование', sRen.name === 'Новое имя');
  const reordered = stylesMod.reorderStyles(book.id, [sB.id, sA.id]);
  check(
    'стили: перестановка порядка',
    reordered.map((s) => s.id).join(',') === `${sB.id},${sA.id}`
  );
  let badReorder = false;
  try {
    stylesMod.reorderStyles(book.id, [sA.id]);
  } catch {
    badReorder = true;
  }
  check('стили: неполный набор при перестановке отклонён', badReorder);
  let sampleTooLong = false;
  try {
    stylesMod.addSample(book.id, 'а'.repeat(stylesMod.SAMPLE_MAX_CHARS + 1));
  } catch {
    sampleTooLong = true;
  }
  check('стили: отрывок свыше 40 000 знаков отклонён', sampleTooLong);
  const sample = stylesMod.addSample(book.id, 'Живой отрывок авторской прозы.');
  check('стили: отрывок сохранён', sample.id > 0);

  // ==========================================================================
  // 3. Референсы и персонажи сцены (валидация)
  // ==========================================================================
  const refs = genMod.setReferenceScenes(sc2.id, [sc1.id]);
  check(
    'референсы: сохранены с выдержкой',
    refs.length === 1 && refs[0].id === sc1.id && refs[0].excerpt.includes('первой сцены'),
    JSON.stringify(refs)
  );
  let selfRef = false;
  try {
    genMod.setReferenceScenes(sc2.id, [sc2.id]);
  } catch {
    selfRef = true;
  }
  check('референсы: сцена не может быть референсом самой себе', selfRef);
  let crossRef = false;
  try {
    genMod.setReferenceScenes(sc2.id, [scX.id]);
  } catch {
    crossRef = true;
  }
  check('референсы: сцена другой книги отклонена', crossRef);
  genMod.setReferenceScenes(sc2.id, [sc1.id]);

  const chars = genMod.setSceneCharacters(sc2.id, [charId]);
  check('персонажи сцены: сохранены', chars.length === 1 && chars[0].name === 'Алиса');
  let badChar = false;
  try {
    genMod.setSceneCharacters(sc2.id, [charId2]);
  } catch {
    badChar = true;
  }
  check('персонажи сцены: персонаж чужой книги отклонён', badChar);
  genMod.setSceneCharacters(sc2.id, [charId]);

  // ==========================================================================
  // 4. «Определить контекст»
  // ==========================================================================
  const prev = genMod.contextPreview(sc2.id);
  check(
    'контекст: предпросмотр (референсы, персонажи, секции, токены)',
    prev.references.length === 1 &&
      prev.characters.length === 1 &&
      prev.context.sections.length > 0 &&
      prev.context.estimatedTokens > 0,
    `секций: ${prev.context.sections.length}, ~${prev.context.estimatedTokens} ток.`
  );

  // ==========================================================================
  // 5. Генерация сцены: стриминг → сохранение → usage
  // ==========================================================================
  log('генерация: запуск на пустую сцену');
  const startRes = genMod.startGeneration(null, { sceneId: sc2.id, styleId: sB.id, comment: 'Добавь дождь' });
  check('генерация: запущена с requestId', startRes.started === true && /^gen-/.test(startRes.requestId));
  const done = await waitEvent('gen:done', (p) => p.requestId === startRes.requestId && p.kind === 'scene_generation');
  check('генерация: текст собран из стрима', done.text === 'Черновик сцены готов', done.text);
  check('генерация: сохранена, не остановлена', done.saved === true && done.stopped === false);
  const sceneAfter = structure.getScene(sc2.id);
  check(
    'генерация: сцена обновлена (текст и счётчик)',
    sceneAfter.content_text === 'Черновик сцены готов' && sceneAfter.word_count > 0,
    `слов: ${sceneAfter.word_count}`
  );
  const phases = events
    .filter((e) => e.ch === 'gen:phase' && e.payload.requestId === startRes.requestId)
    .map((e) => e.payload.phase);
  check('генерация: событие фазы generate', phases[0] === 'generate', phases.join(','));
  const chunks = events.filter((e) => e.ch === 'gen:chunk' && e.payload.requestId === startRes.requestId);
  check('генерация: чанки стрима отправлены', chunks.length === 3, `чанков: ${chunks.length}`);
  check(
    'генерация: стиль добавлен в системный промпт',
    lastRequests.chat.messages[0].content.includes('## Стиль написания') &&
      lastRequests.chat.messages[0].content.includes('Рваный синтаксис.')
  );
  check(
    'генерация: комментарий автора в задании',
    lastRequests.chat.messages[1].content.includes('Пожелания автора') &&
      lastRequests.chat.messages[1].content.includes('Добавь дождь')
  );
  const usageGen = dbMod
    .handle()
    .prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE book_id = ? AND subsystem = 'scene_generation' AND ok = 1")
    .get(book.id);
  check('журнал расхода: scene_generation записан', usageGen.n >= 1);

  // ==========================================================================
  // 6. Версии: снимок старого текста перед генерацией
  // ==========================================================================
  log('генерация: замена существующего текста');
  const startRes2 = genMod.startGeneration(null, { sceneId: sc3.id });
  const done2 = await waitEvent('gen:done', (p) => p.requestId === startRes2.requestId && p.kind === 'scene_generation');
  check('генерация: повторный запуск успешен', done2.saved === true);
  const versions = dbMod
    .handle()
    .prepare('SELECT origin, comment FROM scene_version WHERE scene_id = ? ORDER BY id')
    .all(sc3.id);
  check(
    'версии: снимок «Перед генерацией сцены (ИИ)» + результат',
    versions.some((v) => v.origin === 'manual' && /Перед генерацией/.test(v.comment || '')) &&
      versions.some((v) => v.origin === 'ai_generation'),
    `версий: ${versions.length}`
  );
  check('генерация: старый текст заменён', structure.getScene(sc3.id).content_text === 'Черновик сцены готов');

  // ==========================================================================
  // 7. Фаза «очеловечить»
  // ==========================================================================
  log('генерация: с включённым «очеловечить»');
  const startRes3 = genMod.startGeneration(null, { sceneId: sc3.id, humanize: true });
  const done3 = await waitEvent('gen:done', (p) => p.requestId === startRes3.requestId && p.kind === 'scene_generation');
  const phases3 = events
    .filter((e) => e.ch === 'gen:phase' && e.payload.requestId === startRes3.requestId)
    .map((e) => e.payload.phase);
  check('очеловечивание: fase generate → humanize', phases3.join(',') === 'generate,humanize', phases3.join(','));
  check('очеловечивание: сохранён отредактированный текст', done3.text === 'Отредактировано живо', done3.text);

  // ==========================================================================
  // 8. Остановка: частичный текст сохраняется
  // ==========================================================================
  aiSettings.save({ provider: 'ollama', text_model: 'slow-model' });
  log('остановка: запуск и прерывание через 400 мс');
  const startRes4 = genMod.startGeneration(null, { sceneId: sc2.id });
  await new Promise((r) => setTimeout(r, 400));
  const stopRes = genMod.stopGeneration(startRes4.requestId);
  check('остановка: стрим прерван', stopRes.stopped === true);
  const done4 = await waitEvent('gen:done', (p) => p.requestId === startRes4.requestId);
  check(
    'остановка: частичный текст сохранён',
    done4.stopped === true && done4.saved === true && done4.text.startsWith('Долгий'),
    JSON.stringify({ text: done4.text, saved: done4.saved })
  );
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });

  // ==========================================================================
  // 9. Валидация входа генерации
  // ==========================================================================
  let commentTooLong = false;
  try {
    genMod.startGeneration(null, { sceneId: sc2.id, comment: 'я'.repeat(1001) });
  } catch {
    commentTooLong = true;
  }
  check('генерация: комментарий свыше 1000 знаков отклонён', commentTooLong);

  const startRes5 = genMod.startGeneration(null, { sceneId: 999999 });
  const err5 = await waitEvent('gen:error', (p) => p.requestId === startRes5.requestId);
  check('генерация: несуществующая сцена → gen:error', !!err5.error, err5.error);

  // ==========================================================================
  // 10. Анализ стиля по отрывку
  // ==========================================================================
  log('анализ стиля: begin');
  const startRes6 = genMod.startStyleAnalysis(null, { bookId: book.id, text: 'Отрывок авторской прозы.', name: 'Мой анализ' });
  const done6 = await waitEvent('gen:done', (p) => p.requestId === startRes6.requestId && p.kind === 'style_analysis');
  check('анализ стиля: стиль создан с текстом', done6.styleId > 0 && done6.text.startsWith('Голос автора'));
  const created = stylesMod.getStyle(done6.styleId);
  const sampleRow = dbMod
    .handle()
    .prepare('SELECT text FROM style_sample WHERE id = ?')
    .get(created.source_sample_id);
  check(
    'анализ стиля: имя, промпт и ссылка на отрывок',
    created.name === 'Мой анализ' &&
      created.prompt_body === 'Голос автора: лаконичный и точный.' &&
      created.source_sample_id > 0 &&
      sampleRow.text === 'Отрывок авторской прозы.',
    created.name
  );
  const startRes7 = genMod.startStyleAnalysis(null, { bookId: book.id, text: 'Ещё один отрывок.' });
  const done7 = await waitEvent('gen:done', (p) => p.requestId === startRes7.requestId && p.kind === 'style_analysis');
  const autoName = stylesMod.getStyle(done7.styleId).name;
  check('анализ стиля: имя по умолчанию «Анализ стиля N»', /^Анализ стиля \d+$/.test(autoName), autoName);
  let emptySample = false;
  try {
    genMod.startStyleAnalysis(null, { bookId: book.id, text: '   ' });
  } catch {
    emptySample = true;
  }
  check('анализ стиля: пустой отрывок отклонён', emptySample);
  let longSample = false;
  try {
    genMod.startStyleAnalysis(null, { bookId: book.id, text: 'а'.repeat(40001) });
  } catch {
    longSample = true;
  }
  check('анализ стиля: отрывок свыше лимита отклонён', longSample);
  const usageStyle = dbMod
    .handle()
    .prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE subsystem = 'style_analysis' AND ok = 1")
    .get();
  check('журнал расхода: style_analysis записан', usageStyle.n >= 2);

  // Удаление стиля не трогает отрывок-образец.
  const samplesBefore = dbMod.handle().prepare('SELECT COUNT(*) AS n FROM style_sample').get().n;
  stylesMod.deleteStyle(sA.id);
  const samplesAfter = dbMod.handle().prepare('SELECT COUNT(*) AS n FROM style_sample').get().n;
  check('стили: удаление стиля оставляет отрывок', samplesAfter === samplesBefore && !stylesMod.listStyles(book.id).some((s) => s.id === sA.id));
  log('анализ стиля: завершён');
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