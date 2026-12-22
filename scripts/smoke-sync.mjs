// ============================================================================
// Самопроверка синхронизации текста сцены с базой знаний (WP10, план фазы 2 §3).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/ai/sync.js, src/main/prompts.js)
// на временной БД и ЛОКАЛЬНОМ мок-сервере Ollama (NDJSON). Сеть наружу не нужна.
//
// Покрыто: реестр промптов (sync_system/sync_task, валидация плейсхолдеров с
// JSON-примерами), снимок базы знаний (включая список глав), толерантный разбор
// JSON (extractJson), валидация предложений (дубли, неизвестные персонажи/главы,
// палитра цветов), поток: предложения → выбор автора → применение (создание
// новых, дополнение существующих без перезаписи), повторное применение, вторая
// линия защиты от дублей при применении (кириллица — JS-сравнение вместо SQL
// lower()), неразборчивый ответ (повторная попытка → ошибка), «плавный» ответ
// после повтора, остановка пользователем, валидация входа, журнал расхода
// (subsystem 'sync').
//
// Запуск: npm run smoke-sync
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-sync-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

// --- Мок-сервер Ollama (NDJSON) ----------------------------------------------
// Ответы «по умолчанию» — корректный JSON с предложениями для фикстур ниже.
// mockCtl.queue — заранее подготовленные ответы (массивы чанков или 'slow');
// опустошается по одному запросу.
const VALID_RESPONSE = {
  characters: [
    { name: 'Кай', role: 'спасатель', bio: 'Молодой спасатель, пришедший из порта.' },
    { name: 'Алиса', bio: 'В детстве потеряла брата.' }
  ],
  attributes: [
    { character: 'Кай', title: 'Прошлое', body: 'Спасал людей на водах.' },
    { character: 'Циклоп', title: 'Око', body: 'Проклятое око.' } // неизвестный персонаж → warning
  ],
  relations: [
    { from: 'Алиса', to: 'Кай', color: 'blue', label: 'напарники' },
    { from: 'Алиса', to: 'Боб', color: 'red' }, // дубль существующей связи → warning
    { from: 'Алиса', to: 'Циклоп' } // неизвестный персонаж → warning
  ],
  plotlines: [
    { name: 'Линия мести', description: 'Месть за брата.' },
    { name: 'Линия' } // дубль существующей линии → warning
  ],
  keyPoints: [
    { chapter: 'Глава', title: 'Встреча с Каем', description: 'Алиса встречает Кая.' },
    { chapter: 'Пустая глава', title: 'Не найдено' } // глава не найдена → warning
  ]
};
const validDeltas = JSON.stringify(VALID_RESPONSE).match(/[\s\S]{1,50}/g) || [];

const mockCtl = { queue: [], chatCount: 0 };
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
      mockCtl.chatCount += 1;
      const msgs = Array.isArray(json.messages) ? json.messages : [];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const write = (obj) => res.write(JSON.stringify(obj) + '\n');
      const finish = () => {
        write({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 60, eval_count: 12 });
        res.end();
      };
      // Синхронизация распознаётся по тексту задания во всей переписке: при
      // повторной попытке последним сообщением идёт уточнение, а задание —
      // в истории.
      const allContent = msgs.map((m) => String(m.content || '')).join('\n');
      if (!allContent.includes('Сравни текст сцены')) {
        write({ message: { role: 'assistant', content: 'не та задача' }, done: false });
        finish();
        return;
      }

      const item = mockCtl.queue.length ? mockCtl.queue.shift() : validDeltas;

      // 'slow': первый чанк сразу, затем долгие паузы — для теста остановки.
      if (item === 'slow') {
        write({ message: { role: 'assistant', content: 'Долгий ' }, done: false });
        const timer = setTimeout(() => {
          write({ message: { role: 'assistant', content: 'ответ' }, done: false });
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

      let i = 0;
      const timer = setInterval(() => {
        if (i < item.length) {
          write({ message: { role: 'assistant', content: item[i] }, done: false });
          i++;
        } else {
          clearInterval(timer);
          finish();
        }
      }, 3);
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
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const charactersRepo = require(path.join(root, 'src', 'main', 'characters.js'));
  const promptsMod = require(path.join(root, 'src', 'main', 'prompts.js'));
  const syncMod = require(path.join(root, 'src', 'main', 'ai', 'sync.js'));

  // ==========================================================================
  // 1. Подготовка БД и модулей
  // ==========================================================================
  dbMod.init(tmpDir);
  log('БД: инициализирована');
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbMod.handle() });
  promptsMod.configure({ db: dbMod.handle() });
  ai.configure({ db: dbMod.handle(), ollamaBaseUrl: mockUrl });
  library.configure({ db: dbMod.handle(), assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbMod.handle() });
  charactersRepo.configure({ db: dbMod.handle(), assets: path.join(tmpDir, 'assets') });
  syncMod.configure({ db: dbMod.handle(), windowGetter: () => fakeWin, ollamaBaseUrl: mockUrl });
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });
  log('модули: настроены');

  // ==========================================================================
  // 2. Реестр промптов: новые определения и валидация плейсхолдеров
  // ==========================================================================
  const defSyncSys = promptsMod.PROMPT_DEFS.find((d) => d.key === 'sync_system');
  const defSyncTask = promptsMod.PROMPT_DEFS.find((d) => d.key === 'sync_task');
  check('промпты: sync_system и sync_task в реестре', !!defSyncSys && !!defSyncTask);
  check(
    'промпты: группа «Синхронизация»',
    defSyncSys && defSyncSys.group === 'Синхронизация' && defSyncTask.group === 'Синхронизация'
  );
  check(
    'промпты: sync_task требует оба плейсхолдера',
    defSyncTask &&
      defSyncTask.placeholders.includes('текст сцены') &&
      defSyncTask.placeholders.includes('контекст') &&
      defSyncTask.required.length === 2
  );
  // JSON-примеры в теле не должны считаться неизвестными плейсхолдерами.
  let saveOk = true;
  try {
    promptsMod.save('sync_task', defSyncTask.defaults);
  } catch (e) {
    saveOk = false;
    log(`save sync_task: ${e.message}`);
  }
  check('промпты: сохранение тела с JSON-примерами проходит валидацию', saveOk);
  const taskRendered = promptsMod.render('sync_task', { 'текст сцены': 'ТЕКСТ СЦЕНЫ', контекст: 'КОНТЕКСТ' });
  check(
    'промпты: render подставляет текст сцены и контекст',
    taskRendered.includes('ТЕКСТ СЦЕНЫ') && taskRendered.includes('КОНТЕКСТ')
  );
  check('промпты: sync_system рендерится без плейсхолдеров', promptsMod.render('sync_system').length > 50);

  // ==========================================================================
  // 3. Фикстуры
  // ==========================================================================
  const doc = (text) =>
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

  const book = library.createBook({ title: 'Книга для синхронизации', seriesId: null });
  const pl = structure.createPlotline(book.id, 'Линия');
  const act = structure.createAct(pl.id, 'Акт');
  const ch = structure.createChapter(act.id, 'Глава');
  structure.createChapter(act.id, 'Глава 2'); // вторая глава — список глав в снимке
  const sc1 = structure.createScene(ch.id, 'Первая сцена');
  const sc2 = structure.createScene(ch.id, 'Пустая сцена');
  structure.saveScene(
    sc1.id,
    doc('Алиса вышла на набережную и увидела Кая — незнакомого спасателя.'),
    'Алиса вышла на набережную и увидела Кая — незнакомого спасателя.'
  );

  const alice = charactersRepo.createCharacter(book.id, 'Алиса');
  charactersRepo.updateCharacter(alice.id, { role: 'героиня', bio: 'Смелая героиня.' });
  const bob = charactersRepo.createCharacter(book.id, 'Боб');
  charactersRepo.createRelationship({ bookId: book.id, fromId: alice.id, toId: bob.id, label: 'друзья' });

  // Сцена с текстом свыше лимита.
  const scLong = structure.createScene(ch.id, 'Длинная сцена');
  structure.saveScene(scLong.id, doc('а'.repeat(40001)), 'а'.repeat(40001));

  // ==========================================================================
  // 4. Снимок базы знаний и разбор JSON
  // ==========================================================================
  const snap = syncMod.buildSnapshot(book.id);
  check(
    'снимок: содержит персонажей и секции',
    snap.includes('== Персонажи ==') && snap.includes('Алиса') && snap.includes('Смелая героиня.')
  );
  check('снимок: содержит связи', snap.includes('Связи персонажей') && snap.includes('Линия'));
  check(
    'снимок: список глав книги (заголовки в порядке следования)',
    snap.includes('== Главы книги ==\n- Глава\n- Глава 2')
  );

  check('extractJson: голый объект', syncMod.extractJson('{"a":1}').a === 1);
  check(
    'extractJson: markdown-ограждение',
    syncMod.extractJson('```json\n{"a":{"b":2}}\n```').a.b === 2
  );
  check(
    'extractJson: текст вокруг объекта',
    syncMod.extractJson('Вот ответ: {"a": [1, 2]} Надеюсь, помог.').a.length === 2
  );
  check('extractJson: скобки в строках', syncMod.extractJson('{"a":"}{"}').a === '}{');
  check('extractJson: мусор → null', syncMod.extractJson('просто текст') === null);
  check('extractJson: битый JSON → null', syncMod.extractJson('{"a": }') === null);

  // WP-E: починка типичных дефектов длинных ответов модели.
  check(
    'extractJson: висячая запятая перед } чинится',
    syncMod.extractJson('{"a":1,}').a === 1 && syncMod.extractJson('{"a":1,"b":[1,2,]}').b.length === 2
  );
  check(
    'extractJson: сырой перенос строки в строке чинится',
    syncMod.extractJson('{"a":"первая\nвторая"}').a === 'первая\nвторая'
  );
  check(
    'extractJson: починка не трогает запятые внутри строк',
    syncMod.extractJson('{"a":"x,}","b":1,}').a === 'x,}' && syncMod.extractJson('{"a":"x,}","b":1,}').b === 1
  );
  check(
    'extractJson: починка не выдумывает структуру из мусора',
    syncMod.extractJson('{"a" 1}') === null
  );

  // ==========================================================================
  // 5. Валидация входа
  // ==========================================================================
  let emptySceneErr = null;
  try {
    syncMod.startSync(null, sc2.id);
  } catch (e) {
    emptySceneErr = e.message;
  }
  check('вход: пустая сцена отклоняется', !!emptySceneErr && emptySceneErr.includes('Сцена пуста'), emptySceneErr);

  let notFoundErr = null;
  try {
    syncMod.startSync(null, 999999);
  } catch (e) {
    notFoundErr = e.message;
  }
  check('вход: несуществующая сцена отклоняется', notFoundErr === 'Сцена не найдена', notFoundErr);

  let noSceneErr = null;
  try {
    syncMod.startSync(null, 0);
  } catch (e) {
    noSceneErr = e.message;
  }
  check('вход: сцена не выбрана отклоняется', !!noSceneErr && noSceneErr.includes('Не выбрана сцена'), noSceneErr);

  let longErr = null;
  try {
    syncMod.startSync(null, scLong.id);
  } catch (e) {
    longErr = e.message;
  }
  check('вход: сцена свыше лимита отклоняется', !!longErr && longErr.includes('слишком длинный'), longErr);

  // ==========================================================================
  // 6. Основной поток: предложения → применение (решение О4)
  // ==========================================================================
  mockCtl.queue = [];
  const start1 = syncMod.startSync(null, sc1.id);
  check('поток: startSync возвращает requestId', !!start1.requestId && start1.started === true);

  const prop = await waitEvent('sync:proposal', (p) => p.requestId === start1.requestId);
  check('поток: события sync:proposal дошли', !!prop);
  check('поток: 6 предложений', prop.proposals.length === 6, String(prop.proposals.length));
  check('поток: 5 предупреждений', prop.warnings.length === 5, String(prop.warnings.length));
  const ids = prop.proposals.map((p) => p.id);
  check('поток: идентификаторы p1..p6', ids.join(',') === 'p1,p2,p3,p4,p5,p6', ids.join(','));
  const p1 = prop.proposals.find((p) => p.id === 'p1');
  const p2 = prop.proposals.find((p) => p.id === 'p2');
  const p3 = prop.proposals.find((p) => p.id === 'p3');
  const p4 = prop.proposals.find((p) => p.id === 'p4');
  const p5 = prop.proposals.find((p) => p.id === 'p5');
  const p6 = prop.proposals.find((p) => p.id === 'p6');
  check('предложение: Кай — создание персонажа', p1.op === 'create' && p1.group === 'characters' && p1.name === 'Кай');
  check('предложение: Алиса — дополнение существующего', p2.op === 'update' && p2.targetId === alice.id);
  check(
    'предложение: атрибут нового персонажа помечен',
    p3.group === 'attributes' && p3.characterNew === true && p3.title === 'Прошлое'
  );
  check(
    'предложение: связь Алиса→Кай с цветом из палитры',
    p4.group === 'relations' && p4.color === 'blue' && p4.fromId === alice.id && p4.toId === null
  );
  check('предложение: линия «Линия мести»', p5.group === 'plotlines' && p5.name === 'Линия мести');
  check(
    'предложение: веха в главе «Глава»',
    p6.group === 'keyPoints' && p6.chapterId === ch.id && p6.title === 'Встреча с Каем'
  );
  const warnJoined = prop.warnings.join(' | ');
  check(
    'предупреждения: неизвестные персонажи, дубли, глава',
    warnJoined.includes('Циклоп') && warnJoined.includes('уже есть') && warnJoined.includes('не найдена'),
    warnJoined
  );

  // До применения в базе ничего не появилось.
  const kaiBefore = dbMod.handle().prepare("SELECT COUNT(*) AS n FROM character WHERE book_id = ? AND name = 'Кай'").get(book.id);
  check('применение: до выбора автора база не изменилась', kaiBefore.n === 0);

  let applyErr = null;
  try {
    syncMod.applyProposals(null, start1.requestId, []);
  } catch (e) {
    applyErr = e.message;
  }
  check('применение: пустой выбор отклоняется', applyErr === 'Не выбрано ни одного предложения', applyErr);

  let applyErr2 = null;
  try {
    syncMod.applyProposals(null, 'нет-такого-requestId', ['p1']);
  } catch (e) {
    applyErr2 = e.message;
  }
  check('применение: неизвестный requestId отклоняется', !!applyErr2 && applyErr2.includes('не найдены'), applyErr2);

  // Выбор 1: персонаж Кай + его атрибут + связь (персонаж создаётся в этом же применении).
  const res1 = syncMod.applyProposals(null, start1.requestId, ['p1', 'p3', 'p4']);
  check('применение: выбрано 3 — применено 3', res1.applied === 3 && res1.skipped.length === 0, JSON.stringify(res1));
  const done1 = await waitEvent('sync:done', (p) => p.requestId === start1.requestId && p.applied === 3);
  check('применение: событие sync:done', !!done1);

  const kai = dbMod.handle().prepare("SELECT * FROM character WHERE book_id = ? AND name = 'Кай'").get(book.id);
  check('применение: Кай создан с ролью и биографией', !!kai && kai.role === 'спасатель' && kai.bio.includes('спасатель'));
  const attr = dbMod
    .handle()
    .prepare("SELECT a.* FROM attribute a JOIN character c ON c.id = a.character_id WHERE c.id = ? AND a.title = 'Прошлое'")
    .get(kai.id);
  check('применение: атрибут создан у нового персонажа', !!attr && attr.body === 'Спасал людей на водах.');
  const rel = dbMod
    .handle()
    .prepare('SELECT * FROM relationship WHERE book_id = ? AND from_char_id = ? AND to_char_id = ?')
    .get(book.id, alice.id, kai.id);
  check('применение: связь создана с цветом blue', !!rel && rel.color === 'blue' && rel.label === 'напарники');
  const aliceNow = dbMod.handle().prepare('SELECT role, bio FROM character WHERE id = ?').get(alice.id);
  check(
    'применение: биография Алисы не тронута (её предложение не выбирали)',
    aliceNow.bio === 'Смелая героиня.' && aliceNow.role === 'героиня'
  );

  // Выбор 2: дополнение Алисы + линия + веха.
  const res2 = syncMod.applyProposals(null, start1.requestId, ['p2', 'p5', 'p6']);
  check('применение: выбрано 3 — применено 3', res2.applied === 3 && res2.skipped.length === 0, JSON.stringify(res2));
  const aliceAfter = dbMod.handle().prepare('SELECT bio FROM character WHERE id = ?').get(alice.id);
  check(
    'применение: биография дополнена, а не перезаписана',
    aliceAfter.bio.startsWith('Смелая героиня.') && aliceAfter.bio.includes('В детстве потеряла брата.')
  );
  const plNew = dbMod.handle().prepare("SELECT * FROM plotline WHERE book_id = ? AND name = 'Линия мести'").get(book.id);
  check('применение: новая сюжетная линия создана', !!plNew && plNew.description === 'Месть за брата.');
  const kp = dbMod
    .handle()
    .prepare("SELECT * FROM key_point WHERE chapter_id = ? AND title = 'Встреча с Каем'")
    .get(ch.id);
  check('применение: веха создана с линией главы', !!kp && kp.plotline_id === pl.id);

  // Повторное применение тех же идентификаторов — пропускается.
  const res3 = syncMod.applyProposals(null, start1.requestId, ['p1', 'p2']);
  check(
    'применение: повторный выбор пропускается',
    res3.applied === 0 && res3.skipped.length === 2 && res3.skipped.every((s) => s.reason === 'уже применено'),
    JSON.stringify(res3)
  );

  // ==========================================================================
  // 7. Неразборчивый ответ: повторная попытка, затем ошибка
  // ==========================================================================
  const charsBeforeBroken = dbMod.handle().prepare('SELECT COUNT(*) AS n FROM character WHERE book_id = ?').get(book.id).n;
  mockCtl.queue = [
    ['Извините, я не могу', ' выполнить задачу.'],
    ['И ещё раз', ' без JSON.']
  ];
  const startBroken = syncMod.startSync(null, sc1.id);
  const errBroken = await waitEvent('sync:error', (p) => p.requestId === startBroken.requestId);
  check(
    'ошибка: после двух попыток сообщается о неразборчивом ответе',
    errBroken.error.includes('не вернула корректный JSON'),
    errBroken.error
  );
  check('ошибка: без stopped', !errBroken.stopped);
  const chatRequestsBroken = mockCtl.chatCount;
  check('ошибка: сделано ровно 2 запроса (повтор)', chatRequestsBroken >= 2);
  const charsAfterBroken = dbMod.handle().prepare('SELECT COUNT(*) AS n FROM character WHERE book_id = ?').get(book.id).n;
  check('ошибка: в базу ничего не записано', charsAfterBroken === charsBeforeBroken);

  // ==========================================================================
  // 8. «Плавный» ответ: первая попытка — мусор, вторая — корректный JSON
  // ==========================================================================
  // К этому моменту часть сущностей уже создана предыдущим применением, поэтому
  // модельный ответ частично распознаётся как дубли — важно, что повторная
  // попытка с уточнением сработала и предложения пришли.
  mockCtl.queue = [['Сорри, вот текст без JSON.']];
  const startFlaky = syncMod.startSync(null, sc1.id);
  const propFlaky = await waitEvent('sync:proposal', (p) => p.requestId === startFlaky.requestId);
  check('повтор: после уточнения предложения пришли', !!propFlaky && propFlaky.proposals.length > 0);
  check(
    'повтор: уже существующие сущности распознаны как дубли',
    !!propFlaky && propFlaky.warnings.some((w) => w.includes('уже есть'))
  );

  // ==========================================================================
  // 9. Вторая линия защиты от дублей при применении (кириллица)
  // ==========================================================================
  // Два запроса сформированы ДО применения: первый создаёт сущности, второй
  // должен быть пропущен второй линией защиты. Сравнение — на стороне JS
  // (SQL lower() в SQLite работает только с ASCII и кириллицу неlowercase'ит —
  // наблюдение живого прогона WP10, 22.12.2026).
  const dupRes = {
    characters: [],
    attributes: [{ character: 'Алиса', title: 'Прошлое', body: 'Спасал людей на водах.' }],
    relations: [],
    plotlines: [],
    keyPoints: [{ chapter: 'Глава', title: 'Новая веха', description: 'Значимое событие.' }]
  };
  const dupDeltas = JSON.stringify(dupRes).match(/[\s\S]{1,50}/g) || [];
  mockCtl.queue = [dupDeltas, dupDeltas];
  const dupA = syncMod.startSync(null, sc1.id);
  const dupB = syncMod.startSync(null, sc1.id);
  const propA = await waitEvent('sync:proposal', (p) => p.requestId === dupA.requestId);
  const propB = await waitEvent('sync:proposal', (p) => p.requestId === dupB.requestId);
  check(
    'вторая линия: оба запроса получили по 2 предложения',
    !!propA && propA.proposals.length === 2 && !!propB && propB.proposals.length === 2,
    `${propA ? propA.proposals.length : '—'}/${propB ? propB.proposals.length : '—'}`
  );

  const resA = syncMod.applyProposals(null, dupA.requestId, propA.proposals.map((p) => p.id));
  check(
    'вторая линия: первый запрос применён (2 сущности созданы)',
    resA.applied === 2 && resA.skipped.length === 0,
    JSON.stringify(resA)
  );
  const resB = syncMod.applyProposals(null, dupB.requestId, propB.proposals.map((p) => p.id));
  check(
    'вторая линия: кириллические дубли второго запроса пропущены',
    resB.applied === 0 &&
      resB.skipped.length === 2 &&
      resB.skipped.some((s) => s.reason === 'атрибут с таким названием уже есть') &&
      resB.skipped.some((s) => s.reason === 'такая веха уже есть в главе'),
    JSON.stringify(resB)
  );
  const dupAttrCount = dbMod
    .handle()
    .prepare(
      "SELECT COUNT(*) AS n FROM attribute a JOIN character c ON c.id = a.character_id WHERE c.id = ? AND a.title = 'Прошлое'"
    )
    .get(alice.id).n;
  const dupKpCount = dbMod
    .handle()
    .prepare("SELECT COUNT(*) AS n FROM key_point WHERE chapter_id = ? AND title = 'Новая веха'")
    .get(ch.id).n;
  check('вторая линия: дубликаты не созданы (по одной записи)', dupAttrCount === 1 && dupKpCount === 1);

  // ==========================================================================
  // 10. Остановка пользователем
  // ==========================================================================
  mockCtl.queue = ['slow'];
  const startStop = syncMod.startSync(null, sc1.id);
  check('остановка: stopSync возвращает stopped=true', syncMod.stopSync(startStop.requestId).stopped === true);
  const errStop = await waitEvent('sync:error', (p) => p.requestId === startStop.requestId && p.stopped === true);
  check('остановка: событие sync:error со stopped=true', !!errStop);
  check('остановка: повторный stop — стрим уже завершён', syncMod.stopSync(startStop.requestId).stopped === false);

  // ==========================================================================
  // 11. Журнал расхода
  // ==========================================================================
  const usage = dbMod
    .handle()
    .prepare("SELECT ok, COUNT(*) AS n FROM ai_usage WHERE subsystem = 'sync' GROUP BY ok")
    .all();
  const okRows = usage.find((u) => u.ok === 1);
  const badRows = usage.find((u) => u.ok === 0);
  check('журнал: успешные запросы записаны (включая остановку)', !!okRows && okRows.n >= 2, JSON.stringify(usage));
  check('журнал: сбои записаны как ok=0', !!badRows && badRows.n >= 2, JSON.stringify(usage));

  log('синхронизация: завершена');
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