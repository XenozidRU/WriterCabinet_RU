// ============================================================================
// Самопроверка мастера подготовки озвучки (WP17, план фазы 3 §3, ТЗ 5.3).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/narration.js, src/main/prompts.js)
// на временной БД и ЛОКАЛЬНОМ мок-сервере Ollama (NDJSON). Сеть наружу не нужна.
//
// Покрыто: реестр промптов ('narration_tag', группа «Озвучка», плейсхолдеры,
// отсутствие CJK в теле по умолчанию), чанкинг длинных глав (splitIntoChunks),
// нормализация ответа модели (неизвестный тип/говорящий/персонаж → предупреждения),
// слияние соседних сегментов, Шаг 1 (выбор персонажей, валидация чужих id),
// Шаг 2 (нарезка: прогресс, черновик в meta, запись в audio_segment ТОЛЬКО после
// подтверждения — решение №15; частичное применение, повторное применение,
// очистка; пустая глава; неразборчивый ответ → повторная попытка → ошибка;
// повторная попытка с корректным ответом; Concurrent-запуск одной главы;
// остановка пользователем), несколько фрагментов для длинной главы,
// Шаг 3 (группировка под лимит: несколько групп, oversized-сегмент, границы глав,
// клампинг лимита, неизвестные главы), журнал шагов, расход в ai_usage
// (subsystem 'narration', схема v6).
//
// Запуск: npm run smoke-narration
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-narration-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

/** Возвращает сообщение ошибки, если fn бросает, иначе null. */
const grabError = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return String((e && e.message) || e);
  }
};

// --- Мок-сервер Ollama (NDJSON) ----------------------------------------------
// Ответ «по умолчанию» — корректный JSON с сегментами для фикстур ниже.
// mockCtl.queue — заранее подготовленные ответы (массивы чанков или 'slow');
// опустошается по одному запросу.
const VALID_RESPONSE = {
  segments: [
    { kind: 'narration', text: 'Алиса вышла на набережную.', character: null },
    { kind: 'dialogue', text: 'Привет, Кай!', character: 'Алиса' },
    { kind: 'dialogue', text: 'Привет.', character: 'Кай' },
    { kind: 'dialogue', text: 'Как дела?', character: null },
    { kind: 'verse', text: 'Странная строка из старой песни.', character: null },
    { kind: 'dialogue', text: 'А кто ты такой?', character: 'Циклоп' }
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
      // Задание нарезки распознаётся по тексту промпта во всей переписке: при
      // повторной попытке задание остаётся в истории сообщений.
      const allContent = msgs.map((m) => String(m.content || '')).join('\n');
      if (!allContent.includes('редактор аудиокниг')) {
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
  const narrationMod = require(path.join(root, 'src', 'main', 'narration.js'));

  // ==========================================================================
  // 1. Подготовка БД и модулей
  // ==========================================================================
  dbMod.init(tmpDir);
  log('БД: инициализирована');
  const dbh = dbMod.handle();
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbh });
  promptsMod.configure({ db: dbh });
  ai.configure({ db: dbh, ollamaBaseUrl: mockUrl });
  library.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbh });
  charactersRepo.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  narrationMod.configure({ db: dbh, windowGetter: () => fakeWin, ollamaBaseUrl: mockUrl });
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });
  log('модули: настроены');

  // ==========================================================================
  // 2. Реестр промптов: 'narration_tag'
  // ==========================================================================
  const defNarr = promptsMod.PROMPT_DEFS.find((d) => d.key === 'narration_tag');
  check('промпты: narration_tag в реестре', !!defNarr);
  check('промпты: группа «Озвучка»', defNarr && defNarr.group === 'Озвучка');
  check(
    'промпты: плейсхолдеры текст главы и персонажи',
    defNarr &&
      defNarr.placeholders.includes('текст главы') &&
      defNarr.placeholders.includes('персонажи') &&
      defNarr.required.length === 1 &&
      defNarr.required[0] === 'текст главы'
  );
  check(
    'промпты: в теле по умолчанию нет CJK-иероглифов',
    defNarr && !/[\u4E00-\u9FFF]/.test(defNarr.defaults)
  );
  let saveOk = true;
  try {
    promptsMod.save('narration_tag', defNarr.defaults);
  } catch (e) {
    saveOk = false;
    log(`save narration_tag: ${e.message}`);
  }
  check('промпты: сохранение тела с JSON-примером проходит валидацию', saveOk);
  const narrRendered = promptsMod.render('narration_tag', {
    'текст главы': 'ГЛАВНЫЙ ТЕКСТ',
    персонажи: 'СПИСОК ГЕРОЕВ'
  });
  check(
    'промпты: render подставляет текст главы и персонажей',
    narrRendered.includes('ГЛАВНЫЙ ТЕКСТ') && narrRendered.includes('СПИСОК ГЕРОЕВ')
  );
  check(
    'промпты: секция персонажей идёт до текста главы',
    narrRendered.indexOf('== Персонажи книги ==') < narrRendered.indexOf('== Текст главы ==')
  );

  // ==========================================================================
  // 3. Юнит-проверки: чанкинг, нормализация, слияние
  // ==========================================================================
  check('чанкинг: пустой список → пусто', narrationMod.splitIntoChunks([], 40000).length === 0);
  check(
    'чанкинг: короткий текст → один фрагмент',
    narrationMod.splitIntoChunks(['маленький текст'], 40000).length === 1
  );
  const chunksTwo = narrationMod.splitIntoChunks(['а'.repeat(30000), 'б'.repeat(30000)], 40000);
  check(
    'чанкинг: две длинные сцены → два фрагмента по границам сцен',
    chunksTwo.length === 2 && chunksTwo[0] === 'а'.repeat(30000) && chunksTwo[1] === 'б'.repeat(30000)
  );
  const chunksHard = narrationMod.splitIntoChunks(['x'.repeat(100)], 50);
  check(
    'чанкинг: сцена длиннее лимита режется жёстко',
    chunksHard.length === 2 && chunksHard.every((c) => c.length <= 50)
  );
  check(
    'чанкинг: все фрагменты не длиннее лимита',
    narrationMod
      .splitIntoChunks(['с'.repeat(95000)], 40000)
      .every((c) => c.length <= 40000)
  );

  // ==========================================================================
  // 4. Фикстуры
  // ==========================================================================
  const doc = (text) =>
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

  const book = library.createBook({ title: 'Книга для озвучки', seriesId: null });
  const book2 = library.createBook({ title: 'Другая книга', seriesId: null });
  const pl = structure.createPlotline(book.id, 'Линия');
  const act = structure.createAct(pl.id, 'Акт');

  const ch1 = structure.createChapter(act.id, 'Глава первая');
  const sc1 = structure.createScene(ch1.id, 'Сцена встречи');
  const CH1_TEXT =
    'Алиса вышла на набережную. Ветер пах солью и свободой.\n\n' +
    '— Привет, Кай! — сказала Алиса.\n\n' +
    '— Привет, — ответил Кай.';
  structure.saveScene(sc1.id, doc(CH1_TEXT), CH1_TEXT);

  const ch2 = structure.createChapter(act.id, 'Глава пустая'); // без сцен

  const ch3 = structure.createChapter(act.id, 'Глава третья');
  const sc3 = structure.createScene(ch3.id, 'Сцена у воды');
  const CH3_TEXT =
    'Кай стоял у воды и думал о море.\n\n— Уйдёшь? — спросил он.\n\n— Уйду, — ответила Алиса.';
  structure.saveScene(sc3.id, doc(CH3_TEXT), CH3_TEXT);

  const ch4 = structure.createChapter(act.id, 'Глава четвёртая'); // без сцен, для группировки

  const ch5 = structure.createChapter(act.id, 'Глава пятая');
  const sc5a = structure.createScene(ch5.id, 'Сцена большая');
  structure.saveScene(sc5a.id, doc('а'.repeat(30000)), 'а'.repeat(30000));
  const sc5b = structure.createScene(ch5.id, 'Сцена средняя');
  structure.saveScene(sc5b.id, doc('б'.repeat(15000)), 'б'.repeat(15000));

  const alice = charactersRepo.createCharacter(book.id, 'Алиса');
  charactersRepo.updateCharacter(alice.id, { role: 'героиня' });
  const kai = charactersRepo.createCharacter(book.id, 'Кай');
  charactersRepo.updateCharacter(kai.id, { role: 'спасатель' });
  const char2 = charactersRepo.createCharacter(book2.id, 'Чужак'); // для проверки чужого id

  // Голос Алисы (как на вкладке «Персонажи и связи», WP16).
  const voiceAlice = Number(
    dbh
      .prepare("INSERT INTO voice (book_id, name, description, source, is_custom) VALUES (?, 'Мягкий женский', 'тестовый голос WP17', 'cloud', 0)")
      .run(book.id).lastInsertRowid
  );
  dbh.prepare('UPDATE character SET voice_id = ? WHERE id = ?').run(voiceAlice, alice.id);

  const charMap = new Map(
    charactersRepo.listCharacters(book.id).map((c) => [String(c.name).trim().toLowerCase(), c])
  );
  log('фикстуры: созданы');

  // ==========================================================================
  // 5. Группировка до записи сегментов — ошибка
  // ==========================================================================
  const errGroupsEmpty = grabError(() => narrationMod.buildGroups(null, book.id, null, null));
  check(
    'группировка: без записанных сегментов — ошибка',
    !!errGroupsEmpty && errGroupsEmpty.includes('нет записанных сегментов')
  );

  // ==========================================================================
  // 6. Шаг 1: выбор персонажей
  // ==========================================================================
  const selBoth = narrationMod.setCharacters(null, book.id, [alice.id, kai.id]);
  check('шаг 1: выбрано два персонажа', selBoth.count === 2 && selBoth.ids.length === 2);
  const errForeign = grabError(() => narrationMod.setCharacters(null, book.id, [char2.id]));
  check(
    'шаг 1: чужой персонаж отклоняется',
    !!errForeign && errForeign.includes('не принадлежащие книге')
  );
  narrationMod.setCharacters(null, book.id, []);
  const stateAfterClear = narrationMod.getState(null, book.id);
  check('шаг 1: пустой выбор сохранён', stateAfterClear.selectedCharacterIds.length === 0);
  narrationMod.setCharacters(null, book.id, [alice.id]); // только Алиса — для проверки списка в промпте

  const state1 = narrationMod.getState(null, book.id);
  check(
    'состояние: персонажи с голосами (голос Алисы виден, у Кая нет)',
    state1.characters.find((c) => c.id === alice.id)?.voice_name === 'Мягкий женский' &&
      state1.characters.find((c) => c.id === kai.id)?.voice_name === ''
  );
  check(
    'состояние: лимиты мастера',
    state1.limits.groupDefault === 10000 &&
      state1.limits.groupMin === 1000 &&
      state1.limits.groupMax === 100000 &&
      state1.limits.chunkMax === 40000
  );

  // ==========================================================================
  // 7. Шаг 2: основная нарезка главы (глава 1)
  // ==========================================================================
  const errForeignCh = grabError(() => narrationMod.startTag(null, book2.id, ch1.id));
  check(
    'нарезка: глава чужой книги отклоняется',
    !!errForeignCh && errForeignCh.includes('не принадлежит книге')
  );
  const errEmptyCh = grabError(() => narrationMod.startTag(null, book.id, ch2.id));
  check('нарезка: пустая глава отклоняется', !!errEmptyCh && errEmptyCh.includes('Глава пуста'));

  const chatBefore = mockCtl.chatCount;
  const run1 = narrationMod.startTag(null, book.id, ch1.id);
  check('нарезка: запуск возвращает requestId', !!run1.requestId && run1.started === true);
  const prog1 = await waitEvent(
    'narration:progress',
    (p) => p.requestId === run1.requestId && p.bookId === book.id && p.chapterId === ch1.id
  );
  check(
    'нарезка: прогресс (один фрагмент)',
    prog1.total === 1 && prog1.phase === 'chunk' && prog1.current === 1
  );
  const tagged1 = await waitEvent('narration:tagged', (p) => p.requestId === run1.requestId);
  check('нарезка: событие tagged с 6 сегментами', tagged1.segments.length === 6);
  check('нарезка: 3 предупреждения (тип, говорящий, неизвестный персонаж)', tagged1.warnings.length === 3);

  // Список персонажей в промпте — только выбранные (Алиса), Кай не попадает.
  const taskContent = lastRequests.chat.messages[0].content;
  const beforeText = taskContent.split('== Текст главы ==')[0];
  check(
    'нарезка: в промпт попал только выбранный персонаж',
    beforeText.includes('Алиса') && !beforeText.includes('Кай')
  );
  check('нарезка: в промпт попал текст главы', taskContent.includes('Привет, Кай!'));
  check('нарезка: запрос ушёл к модели', mockCtl.chatCount === chatBefore + 1);

  // Решение №15: до подтверждения в audio_segment ничего нет.
  const segCountBefore = dbh
    .prepare('SELECT COUNT(*) AS c FROM audio_segment WHERE chapter_id = ?')
    .get(ch1.id).c;
  check('решение №15: до применения сегментов в базе нет', segCountBefore === 0);

  const draft1 = narrationMod.getDraft(null, book.id, ch1.id);
  check(
    'черновик: структура (сегменты, предупреждения, AppliedAt=null)',
    draft1 &&
      draft1.segments.length === 6 &&
      draft1.warnings.length === 3 &&
      draft1.appliedAt === null &&
      draft1.chunks === 1 &&
      draft1.sourceChars === CH1_TEXT.length
  );
  const s1 = draft1.segments;
  check(
    'черновик: Алиса распознана с голосом, Кай без голоса, Циклоп без персонажа',
    s1[1].characterId === alice.id &&
      s1[1].voiceId === voiceAlice &&
      s1[2].characterId === kai.id &&
      s1[2].voiceId === null &&
      s1[5].character === 'Циклоп' &&
      s1[5].characterId === null &&
      s1[4].kind === 'narration'
  );
  check('черновик главы 2 отсутствует', narrationMod.getDraft(null, book.id, ch2.id) === null);

  // Полное применение.
  const applyAll = narrationMod.applyTags(null, book.id, ch1.id, null);
  check('применение: записано 6 сегментов, заменено 0', applyAll.applied === 6 && applyAll.replaced === 0);
  const rows1 = dbh
    .prepare('SELECT * FROM audio_segment WHERE chapter_id = ? ORDER BY sort_order')
    .all(ch1.id);
  check(
    'применение: строки записаны с персонажами, голосами и статусом draft',
    rows1.length === 6 &&
      rows1[0].kind === 'narration' &&
      rows1[0].character_id === null &&
      rows1[1].kind === 'dialogue' &&
      rows1[1].character_id === alice.id &&
      rows1[1].voice_id === voiceAlice &&
      rows1[2].voice_id === null &&
      rows1[5].character_id === null &&
      rows1.every((r) => r.status === 'draft')
  );
  const stateAfterApply = narrationMod.getState(null, book.id);
  check(
    'применение: черновик помечен appliedAt в состоянии',
    !!stateAfterApply.chapters.find((c) => c.id === ch1.id)?.draft?.appliedAt
  );

  // Частичное применение (заменяет прежние сегменты главы).
  const applyPart = narrationMod.applyTags(null, book.id, ch1.id, [1, 2]);
  check('частичное применение: записано 2, заменено 6', applyPart.applied === 2 && applyPart.replaced === 6);
  const rowsPart = dbh
    .prepare('SELECT * FROM audio_segment WHERE chapter_id = ? ORDER BY sort_order')
    .all(ch1.id);
  check(
    'частичное применение: остались только выбранные сегменты',
    rowsPart.length === 2 &&
      rowsPart[0].character_id === alice.id &&
      rowsPart[1].character_id === kai.id
  );

  // Пустой список ids = записать все (семантика API).
  const applyEmptyIds = narrationMod.applyTags(null, book.id, ch1.id, []);
  check('применение: пустой список ids = все сегменты', applyEmptyIds.applied === 6 && applyEmptyIds.replaced === 2);

  const errNoSel = grabError(() => narrationMod.applyTags(null, book.id, ch1.id, [999]));
  check(
    'применение: все ids вне черновика — ошибка',
    !!errNoSel && errNoSel.includes('Не выбрано ни одного сегмента')
  );

  const cleared = narrationMod.clearSegments(null, book.id, ch1.id);
  check('очистка: удалено 6 сегментов', cleared.deleted === 6);
  const segCountAfterClear = dbh
    .prepare('SELECT COUNT(*) AS c FROM audio_segment WHERE chapter_id = ?')
    .get(ch1.id).c;
  check('очистка: сегментов главы больше нет', segCountAfterClear === 0);

  const errNoDraft = grabError(() => narrationMod.applyTags(null, book.id, ch2.id, null));
  check(
    'применение: без черновика — ошибка',
    !!errNoDraft && errNoDraft.includes('Черновик нарезки не найден')
  );

  // ==========================================================================
  // 8. Шаг 2: неразборчивый ответ → повторная попытка → ошибка (глава 3)
  // ==========================================================================
  mockCtl.queue = [
    ['совсем не JSON — модель ответила обычным текстом'],
    ['тоже не JSON, попробуйте позже']
  ];
  const chatBeforeBad = mockCtl.chatCount;
  const runBad = narrationMod.startTag(null, book.id, ch3.id);
  const errBad = await waitEvent(
    'narration:error',
    (p) => p.requestId === runBad.requestId && p.stopped !== true
  );
  check(
    'ошибка: модель не вернула JSON — событие ошибки',
    !!errBad && errBad.error.includes('корректный JSON-ответ')
  );
  check('ошибка: две попытки запроса к модели', mockCtl.chatCount === chatBeforeBad + 2);

  // ==========================================================================
  // 9. Шаг 2: повторная попытка с корректным ответом (глава 3)
  // ==========================================================================
  mockCtl.queue = [['снова не JSON'], validDeltas];
  const runRetry = narrationMod.startTag(null, book.id, ch3.id);
  const tagged3 = await waitEvent('narration:tagged', (p) => p.requestId === runRetry.requestId);
  check('повтор: вторая попытка дала черновик', tagged3.segments.length === 6);
  check('черновик главы 3 сохранён', !!narrationMod.getDraft(null, book.id, ch3.id));

  // ==========================================================================
  // 10. Шаг 2: Concurrent-запуск одной главы и остановка
  // ==========================================================================
  mockCtl.queue = ['slow'];
  const chatBeforeStop = mockCtl.chatCount;
  const runStop = narrationMod.startTag(null, book.id, ch3.id);
  const errDup = grabError(() => narrationMod.startTag(null, book.id, ch3.id));
  check(
    'остановка: повторный запуск той же главы запрещён',
    !!errDup && errDup.includes('уже выполняется')
  );
  // Прерываем посреди стрима: дожидаемся, пока запрос уйдёт к модели (мок
  // потребит 'slow' и пришлёт первый чанк). Иначе abort случится до отправки,
  // 'slow' осядет в очереди и его «съест» первый запрос следующей главы.
  let stopWaited = 0;
  while (mockCtl.chatCount === chatBeforeStop && stopWaited < 5000) {
    await new Promise((r) => setTimeout(r, 5));
    stopWaited += 5;
  }
  check(
    'остановка: запрос ушёл к модели до прерывания',
    mockCtl.chatCount === chatBeforeStop + 1
  );
  check('остановка: stopTag → stopped=true', narrationMod.stopTag(runStop.requestId).stopped === true);
  const errStop = await waitEvent(
    'narration:error',
    (p) => p.requestId === runStop.requestId && p.stopped === true
  );
  check('остановка: событие narration:error со stopped=true', !!errStop);
  check(
    'остановка: неизвестный requestId → stopped=false',
    narrationMod.stopTag('нет-такого').stopped === false
  );

  // ==========================================================================
  // 11. Шаг 2: длинная глава → несколько фрагментов (глава 5)
  // ==========================================================================
  const run5 = narrationMod.startTag(null, book.id, ch5.id);
  const prog5a = await waitEvent(
    'narration:progress',
    (p) => p.requestId === run5.requestId && p.current === 1
  );
  check(
    'чанкинг: прогресс по фрагментам (1 из 2)',
    prog5a.total === 2 && prog5a.message.includes('1 из 2')
  );
  const prog5b = await waitEvent(
    'narration:progress',
    (p) => p.requestId === run5.requestId && p.current === 2
  );
  check('чанкинг: прогресс (2 из 2)', prog5b.total === 2);
  const tagged5 = await waitEvent('narration:tagged', (p) => p.requestId === run5.requestId);
  check(
    'чанкинг: черновик из двух фрагментов (12 сегментов)',
    tagged5.segments.length === 12
  );
  const draft5 = narrationMod.getDraft(null, book.id, ch5.id);
  check(
    'чанкинг: черновик помнит число фрагментов и объём исходника',
    draft5.chunks === 2 && draft5.sourceChars === 30000 + 15000 + 2
  );
  check('чанкинг: предупреждения не дублируются между фрагментами', draft5.warnings.length === 3);

  // ==========================================================================
  // 12. Шаг 3: группировка сегментов под лимит
  // ==========================================================================
  // Записываем сегменты глав 3 и 5 (для группировки по всем главам).
  narrationMod.applyTags(null, book.id, ch3.id, null);
  narrationMod.applyTags(null, book.id, ch5.id, null);

  // Синтетические сегменты главы 4: три коротких и один длиннее лимита.
  const insSeg = dbh.prepare(
    "INSERT INTO audio_segment (book_id, chapter_id, sort_order, kind, text, status) VALUES (?, ?, ?, 'narration', ?, 'draft')"
  );
  for (let i = 0; i < 3; i++) insSeg.run(book.id, ch4.id, i, 'с'.repeat(600));
  insSeg.run(book.id, ch4.id, 3, 'д'.repeat(2000));

  const groups4 = narrationMod.buildGroups(null, book.id, [ch4.id], 1000);
  check(
    'группировка: 4 группы (три по 600 и oversized 2000)',
    groups4.limit === 1000 &&
      groups4.groups.length === 4 &&
      groups4.groups[0].chars === 600 &&
      groups4.groups[3].chars === 2000 &&
      groups4.groups[3].oversized === true &&
      groups4.groups.every((g, i) => g.index === i + 1)
  );
  check(
    'группировка: предупреждение об oversized-сегменте',
    groups4.warnings.length === 1 && groups4.warnings[0].includes('длиннее лимита')
  );

  const errMissCh = grabError(() => narrationMod.buildGroups(null, book.id, [999999], 1000));
  check(
    'группировка: неизвестная глава — ошибка',
    !!errMissCh && errMissCh.includes('Некоторые главы не найдены в книге')
  );
  // Пустой список (или null) = все главы, а не ошибка. Ошибка «Не выбрана ни
  // одна глава» — когда список непустой, но в нём нет корректных номеров.
  const errNoCh = grabError(() => narrationMod.buildGroups(null, book.id, ['abc'], null));
  check(
    'группировка: список без корректных номеров глав — ошибка',
    !!errNoCh && errNoCh.includes('Не выбрана ни одна глава')
  );

  // Все главы: группы не пересекают границу глав; лимит 500 клампится до 1000.
  const groupsAll = narrationMod.buildGroups(null, book.id, null, 500);
  check('группировка: лимит меньше минимума клампится до 1000', groupsAll.limit === 1000);
  check(
    'группировка: по всем главам — 6 групп (гл3:1, гл4:4, гл5:1)',
    groupsAll.groups.length === 6 &&
      groupsAll.groups[0].chapterId === ch3.id &&
      groupsAll.groups.slice(1, 5).every((g) => g.chapterId === ch4.id) &&
      groupsAll.groups[5].chapterId === ch5.id
  );
  check(
    'группировка: предупреждения сохранены',
    groupsAll.warnings.length === 1
  );

  const stateGroups = narrationMod.getState(null, book.id);
  check(
    'состояние: группы и их лимит сохранены в meta',
    stateGroups.groups &&
      stateGroups.groups.limit === 1000 &&
      stateGroups.groups.groups.length === 6
  );
  const ch1State = stateGroups.chapters.find((c) => c.id === ch1.id);
  check(
    'состояние: статистика глав (сцены, знаки, сегменты)',
    ch1State.scene_count === 1 &&
      ch1State.char_count === CH1_TEXT.length &&
      ch1State.segment_count === 0
  );

  // ==========================================================================
  // 13. Журнал шагов и расход запросов
  // ==========================================================================
  const journal = stateGroups.journal;
  check('журнал: есть записи', journal.length > 5);
  check(
    'журнал: Шаги 1, 2 и 3 присутствуют',
    journal.some((j) => j.text.startsWith('Шаг 1')) &&
      journal.some((j) => j.text.startsWith('Шаг 2')) &&
      journal.some((j) => j.text.startsWith('Шаг 3'))
  );
  check(
    'журнал: ошибка нарезки — уровень error, остановка — warn',
    journal.some((j) => j.text.includes('ошибка нарезки') && j.level === 'error') &&
      journal.some((j) => j.text.includes('остановлена') && j.level === 'warn')
  );

  const usage = dbh
    .prepare("SELECT ok, COUNT(*) AS n, SUM(prompt_tokens) AS pt FROM ai_usage WHERE subsystem = 'narration' GROUP BY ok")
    .all();
  const okRows = usage.find((u) => u.ok === 1);
  const badRows = usage.find((u) => u.ok === 0);
  // Ожидаемый расход (мок всегда шлёт prompt_eval_count=60, fallback остановки — 0):
  //   ok=1: гл1 (1) + повтор гл3 (1) + fallback остановки (1, pt=0) + гл5 (2) = 5 строк, pt=240
  //   ok=0: неразборчивые гл3 (2) + первая попытка повтора гл3 (1)            = 3 строки, pt=180
  check(
    'расход: успешные запросы записаны (включая остановку)',
    !!okRows && okRows.n === 5 && okRows.pt === 240,
    JSON.stringify(usage)
  );
  check(
    'расход: неразборчивые ответы записаны как ok=0',
    !!badRows && badRows.n === 3 && badRows.pt === 180,
    JSON.stringify(usage)
  );
  const usageSub = dbh
    .prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE subsystem = 'narration' AND provider = 'ollama' AND model = 'mock-model'")
    .get().n;
  check('расход: провайдер и модель записаны корректно', usageSub === (okRows ? okRows.n : 0) + (badRows ? badRows.n : 0));

  log('мастер озвучки: завершён');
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