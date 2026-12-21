// ============================================================================
// Самопроверка мастера импорта книги (WP11, ТЗ 5.2, 7.3, §6).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/import.js, prompts.js, structure.js,
// world.js, characters.js, library.js) на временной БД и ЛОКАЛЬНОМ мок-сервере
// Ollama (NDJSON). Сеть наружу не нужна; живые LLM-прогоны не требуются.
//
// Покрыто: определение кодировки (UTF-8/Windows-1251), собственный парсер DOCX
// (zip через node:zlib, без зависимостей — О3), чанкинг, единицы анализа по
// главам (WP-B: buildAnalysisUnits, фолбэк chunkText, дорезка больших глав),
// map-reduce анализ (индикатор прогресса по главам, повторная попытка при
// неразборчивом JSON, чекпоинты и продолжение шага 2), черновики
// в meta (решение О7), применение черновика через репозитории только после
// подтверждения, статусы import_job, регулярки заголовков и разбиение на главы,
// счётчики слов сцен, замена структуры с бэкапом в meta (сюжетные линии
// при замене СОХРАНЯЮТСЯ — фикс п.24), разбивка на сцены
// (распределение текста по границам startText), повтор шагов, отмена,
// обновление существующих сущностей при применении черновика (21.12.2026:
// режимы fill/replace, нормализация имён, дубли не создаются, лимиты слияния).
//
// Запуск: npm run smoke-import
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-import-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Кодировка Windows-1251 для фикстур ---------------------------------------
// Кириллица U+0410–U+042F -> 0xC0+(c-0x0410), U+0430–U+044F -> 0xE0+(c-0x0430).
// В фикстурах НЕ используем ё/Ё/«»/— (в этих диапазонах их нет).
function toCp1251(str) {
  const bytes = [];
  for (const ch of str) {
    const c = ch.codePointAt(0);
    if (c < 0x80) bytes.push(c);
    else if (c >= 0x0410 && c <= 0x042f) bytes.push(0xc0 + (c - 0x0410));
    else if (c >= 0x0430 && c <= 0x044f) bytes.push(0xe0 + (c - 0x0430));
    else bytes.push(0x3f); // '?' — в фикстурах не встречается
  }
  return Buffer.from(bytes);
}

// --- Минимальный DOCX: zip ([Content_Types].xml + word/document.xml) ----------
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const comp = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x2821, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x2821, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += local.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '</Types>';

// document.xml: абзацы <w:p>, <w:br/> внутри абзаца, пустой абзац <w:p/>,
// XML-сущности (&amp;, &lt;, &gt;).
const DOCX_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t>Глава 1. Дорога</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Алиса шла по дороге и думала о письме, которое хранилось в сундуке уже три года.</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Путь петлял между ёлками и соснами, а ветер пах снегом и чем-то горьким.</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Часть первая</w:t><w:br/><w:t>часть вторая</w:t></w:r></w:p>' +
  '<w:p/>' +
  '<w:p><w:r><w:t>A &amp; B &lt;тест&gt;</w:t></w:r></w:p>' +
  '</w:body></w:document>';

const docxBuf = buildZip([
  { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES, 'utf8'), method: 0 },
  { name: 'word/document.xml', data: Buffer.from(DOCX_XML, 'utf8'), method: 8 }
]);

// --- Ответы мок-сервера --------------------------------------------------------
const CHUNK_ANSWER = {
  concept: {
    genre: 'фэнтези',
    audience: '',
    logline: 'Юная героиня спасает королевство',
    theme: '',
    mood: 'тёплый',
    setting: '',
    protagonist: '',
    conflict: ''
  },
  categories: [],
  characters: [{ name: 'Алиса', role: 'героиня', bio: 'Юная героиня из захолустного городка' }],
  plotlines: [{ name: 'Путь героя', description: 'Линия взросления Алисы' }]
};

const REDUCE_ANSWER = {
  concept: {
    genre: 'фэнтези',
    audience: 'подростки',
    logline: 'Юная героиня спасает королевство',
    theme: '',
    mood: 'тёплый',
    setting: 'Королевство Ветлуга',
    protagonist: 'Алиса',
    conflict: ''
  },
  categories: [
    {
      name: 'Место',
      elements: [
        { title: 'Древний лес', body: 'Лес на границе королевства' },
        { title: 'Река Тихая', body: 'Река, отделяющая королевства' }
      ]
    }
  ],
  characters: [
    { name: 'Алиса', role: 'героиня', bio: 'Юная героиня' },
    { name: 'Борис', role: 'спутник', bio: 'Странствующий лекарь' }
  ],
  plotlines: [{ name: 'Путь героя', description: 'Линия взросления Алисы' }]
};

/** Ответ на шаг 4: текст главы режется на 3 сцены; граница 3-й сцены — ложь. */
function buildSceneAnswer(taskText) {
  const m = taskText.match(/== Текст главы ==\n([\s\S]*?)\n\n== Сюжетные линии книги ==/);
  const text = m ? m[1] : 'Текст главы для разбивки на сцены.';
  const mid = Math.floor(text.length / 2);
  const startText = text.slice(mid, mid + 40).trim();
  return {
    scenes: [
      { title: 'Сцена первая', synopsis: 'Завязка сцены.', plotline: '', startText: '' },
      { title: 'Сцена вторая', synopsis: 'Развитие действия.', plotline: 'Путь героя', startText },
      { title: 'Сцена третья', synopsis: 'Финал сцены.', plotline: '', startText: 'ЭТОГО ТЕКСТА В ГЛАВЕ НЕТ' }
    ]
  };
}

// --- Мок-сервер Ollama (NDJSON) --------------------------------------------------
const mockState = {
  chunkCalls: 0,
  reduceCalls: 0,
  sceneCalls: 0,
  badResponses: 0, // ответы не-JSON (для теста повторной попытки)
  failFirstChunk: false,
  // WP-B (тест чекпоинтов): провалить все ответы (и повтор) для единицы
  // анализа с этим заголовком — анализ должен упасть и продолжиться позже.
  failUnitTitle: null,
  // WP-C (тест многослойного слияния): вместо обычного — крупный ответ map-фазы
  // с bio персонажей, повторённым N раз (размер результата ∝ N).
  bigChunkRepeats: null,
  // WP-E (тест фолбэка слияния): провалить N запросов слияния (включая повторы)
  // мусорным ответом — импорт должен выжить за счёт деления группы пополам.
  failReduceCount: 0,
  // WP-E.1 (фолбэк слияния при ошибке провайдера): разорвать соединение
  // посреди стрима у N запросов слияния (провайдер «упал», инцидент 21.12).
  failReduceThrowsCount: 0,
  // WP-E.1 (устойчивость контроля полноты): разорвать соединение у N запросов
  // проверки — группа пропускается, шаг 2 не падает.
  failCheckThrowsCount: 0,
  lastReduceOptions: null, // options последнего запроса слияния (num_predict)
  lastMapOptions: null, // options последнего map-запроса (должно быть без num_predict)
  lastSceneAnswer: null,
  // WP-D (тесты контроля полноты): ответ на запрос проверки (дополнения);
  // null — пустой ответ («ничего не упущено»).
  completenessAnswer: null,
  checkCalls: 0,
  lastCheckOptions: null, // options последнего запроса проверки полноты (num_predict)
  lastReduceTask: null // текст последнего запроса слияния (проверка дополнений)
};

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
      return sendJson(200, { models: [{ name: 'mock-model', size: 1234 }, { name: 'slow-model', size: 9 }] });
    }
    if (url === '/api/chat' && req.method === 'POST') {
      const messages = Array.isArray(json.messages) ? json.messages : [];
      const task = messages.length ? String(messages[messages.length - 1].content || '') : '';
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const write = (obj) => res.write(JSON.stringify(obj) + '\n');
      const finish = () => {
        write({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 40, eval_count: 8 });
        res.end();
      };
      const streamAnswer = (answerObj) => {
        const s = JSON.stringify(answerObj);
        const mid = Math.ceil(s.length / 2);
        write({ message: { role: 'assistant', content: s.slice(0, mid) }, done: false });
        write({ message: { role: 'assistant', content: s.slice(mid) }, done: false });
        finish();
      };

      // slow-model: первый чанк сразу, затем долгие паузы — для теста отмены.
      if (json.model === 'slow-model') {
        write({ message: { role: 'assistant', content: 'Долгий ответ' }, done: false });
        const timer = setTimeout(() => {
          write({ message: { role: 'assistant', content: ' который длится' }, done: false });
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

      // WP-B (тест чекпоинтов): провалить все ответы (и повторную попытку) для
      // единицы анализа с этим заголовком — анализ должен упасть и продолжиться
      // позже. Проверяем весь диалог: в повторе исходная задача — messages[0].
      if (mockState.failUnitTitle) {
        const allTextFail = messages.map((m) => String(m.content || '')).join('\n');
        if (allTextFail.includes(mockState.failUnitTitle)) {
          mockState.badResponses++;
          write({ message: { role: 'assistant', content: 'Не JSON, а просто текст.' }, done: false });
          return finish();
        }
      }

      // WP-E.1 (ошибка провайдера при слиянии): заголовки и один чанк отправлены,
      // затем сокет разорван посреди стрима — движок «умер» (инцидент 21.12:
      // зависание и обрыв Strata). Ошибка обязана считаться фолбэком неудачной
      // попыткой (деление пополам / последний рубеж), а не ронять шаг 2.
      if (mockState.failReduceThrowsCount > 0) {
        const allTextThrow = messages.map((m) => String(m.content || '')).join('\n');
        if (allTextThrow.includes('== Результаты анализа фрагментов ==')) {
          mockState.failReduceThrowsCount--;
          write({ message: { role: 'assistant', content: 'Начало ответа' }, done: false });
          res.destroy(); // разрыв посреди стрима — исключение провайдера
          return;
        }
      }
      // WP-E.1 (ошибка провайдера при проверке полноты): сокет разорван —
      // проверка группы должна быть пропущена, шаг 2 завершиться.
      if (mockState.failCheckThrowsCount > 0) {
        const allTextCheckThrow = messages.map((m) => String(m.content || '')).join('\n');
        if (allTextCheckThrow.includes('== Черновик ==')) {
          mockState.failCheckThrowsCount--;
          write({ message: { role: 'assistant', content: 'Начало ответа' }, done: false });
          res.destroy();
          return;
        }
      }

      // WP-E (тест фолбэка слияния): провалить N запросов слияния (исходный и
      // повтор) мусором — слияние группы обязано выжить через деление пополам.
      // Повтор узнаётся по исходной задаче в messages[0] (см. failUnitTitle).
      if (mockState.failReduceCount > 0) {
        const allTextReduce = messages.map((m) => String(m.content || '')).join('\n');
        if (allTextReduce.includes('== Результаты анализа фрагментов ==')) {
          mockState.failReduceCount--;
          mockState.badResponses++;
          write({ message: { role: 'assistant', content: 'Не JSON, а просто текст.' }, done: false });
          return finish();
        }
      }

      // Маркеры задач импорта (см. промпты import_concept_chunk/reduce/scenes_task).
      if (task.includes('== Фрагмент книги ==')) {
        mockState.chunkCalls++;
        mockState.lastMapOptions = json.options || null;
        if (mockState.failFirstChunk) {
          mockState.failFirstChunk = false; // провал ровно один раз — повтор проходит
          mockState.badResponses++;
          write({ message: { role: 'assistant', content: 'Не JSON, а просто текст.' }, done: false });
          return finish();
        }
        if (mockState.bigChunkRepeats) {
          const reps = mockState.bigChunkRepeats;
          return streamAnswer({
            concept: { genre: 'фэнтези', audience: '', logline: 'Л', theme: '', mood: '', setting: '', protagonist: '', conflict: '' },
            categories: [],
            characters: Array.from({ length: 60 }, (_, i) => ({ name: `Персонаж ${i}`, role: 'герой', bio: 'Описание персонажа '.repeat(reps) })),
            plotlines: []
          });
        }
        return streamAnswer(CHUNK_ANSWER);
      }
      // WP-D: контроль полноты (промпт import_completeness_check): черновик +
      // группа сырых результатов → упущенные сущности (или пустой ответ).
      if (task.includes('== Черновик ==')) {
        mockState.checkCalls++;
        mockState.lastCheckOptions = json.options || null;
        return streamAnswer(
          mockState.completenessAnswer || { concept: {}, categories: [], characters: [], plotlines: [] }
        );
      }
      if (task.includes('== Результаты анализа фрагментов ==')) {
        mockState.reduceCalls++;
        mockState.lastReduceOptions = json.options || null;
        mockState.lastReduceTask = task;
        return streamAnswer(REDUCE_ANSWER);
      }
      if (task.includes('== Текст главы ==')) {
        mockState.sceneCalls++;
        const answer = buildSceneAnswer(task);
        mockState.lastSceneAnswer = answer;
        return streamAnswer(answer);
      }
      // Повторные попытки (RETRY_HINT_ANALYSIS / RETRY_HINT_SCENES).
      if (task.includes('ключами concept')) {
        return streamAnswer(CHUNK_ANSWER);
      }
      if (task.includes('ключом scenes')) {
        return streamAnswer(mockState.lastSceneAnswer || { scenes: [] });
      }
      write({ message: { role: 'assistant', content: '{}' }, done: false });
      return finish();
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

  // ==========================================================================
  // 1. Подготовка БД, модулей, книг и фикстур
  // ==========================================================================
  const dbMod_ = require(path.join(root, 'src', 'main', 'db.js'));
  dbMod = dbMod_;
  const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const ai = require(path.join(root, 'src', 'main', 'ai', 'index.js'));
  const prompts = require(path.join(root, 'src', 'main', 'prompts.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const world = require(path.join(root, 'src', 'main', 'world.js'));
  const characters = require(path.join(root, 'src', 'main', 'characters.js'));
  const imp = require(path.join(root, 'src', 'main', 'import.js'));

  dbMod.init(tmpDir);
  const dbh = dbMod.handle();
  log('БД: инициализирована');
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbh });
  prompts.configure({ db: dbh });
  ai.configure({ db: dbh, ollamaBaseUrl: mockUrl });
  library.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbh });
  world.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  characters.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });

  let lastDialogOpts = null;
  imp.configure({
    db: dbh,
    windowGetter: () => fakeWin,
    ollamaBaseUrl: mockUrl,
    dialog: async (opts) => {
      lastDialogOpts = opts;
      return { canceled: false, filePaths: [path.join(tmpDir, 'book-a.txt')] };
    }
  });
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });
  log('модули: настроены');

  const bookA = library.createBook({ title: 'Импорт UTF-8', seriesId: null });
  const bookB = library.createBook({ title: 'Импорт CP1251', seriesId: null });
  const bookC = library.createBook({ title: 'Импорт DOCX', seriesId: null });
  const bookD = library.createBook({ title: 'Импорт MD', seriesId: null });
  const bookE = library.createBook({ title: 'Импорт — ошибки', seriesId: null });

  const txtPath = path.join(tmpDir, 'book-a.txt');
  const cpPath = path.join(tmpDir, 'book-b.txt');
  const docxPath = path.join(tmpDir, 'book-c.docx');
  const mdPath = path.join(tmpDir, 'book-d.md');

  const txtUtf8 = [
    'Пролог',
    '',
    'В старом королевстве говорили, что лес помнит всё. Алиса поверила в это только однажды, когда ночью услышала, как за окном шепчут деревья её имя. С тех пор она знала: дорога к башне начнётся именно с этого шёпота.',
    '',
    'Глава 1. Дорога',
    '',
    'Утром Алиса собрала дорожный мешок и вышла за ворота. Небо обещало дождь, но она шла вперёд, сжимая в кармане письмо незнакомца.'
  ].join('\n');
  fs.writeFileSync(txtPath, txtUtf8, 'utf8');

  // CP1251-фикстура: без ё/Ё/«»/— (только ASCII и диапазоны а-яА-Я).
  const cpText = [
    'Пролог',
    '',
    'В старом королевстве говорили, что лес помнит все. Алиса поверила в это только однажды, когда ночью услышала, как за окном шепчут деревья ее имя. С тех пор она знала: дорога к башне начнется именно с этого шепота.',
    '',
    'Глава 1. Дорога',
    '',
    'Утром Алиса собрала дорожный мешок и вышла за ворота. Небо обещало дождь, но она шла вперед, сжимая в кармане письмо незнакомца.'
  ].join('\n');
  fs.writeFileSync(cpPath, toCp1251(cpText));

  fs.writeFileSync(docxPath, docxBuf);

  const mdText = [
    '# Прибытие',
    '',
    'Поезд медленно подходил к вокзалу. За окном мелькали заснеженные поля и редкие огни станций. Алиса достала письмо и ещё раз прочитала строки о встрече, которой так долго ожидала.',
    '',
    '## Вокзал',
    '',
    'На перроне её ждал Борис. Он держал старый чемодан и улыбался так, будто они расстались всего на день. Вокзал гудел, но Алиса не замечала ничего вокруг.'
  ].join('\n');
  fs.writeFileSync(mdPath, mdText, 'utf8');
  log('фикстуры: записаны');

  // ==========================================================================
  // 2. Кодировки, парсеры, утилиты (юнит-проверки)
  // ==========================================================================
  log('кодировки и парсеры');
  check('константы: CHUNK_SIZE=50000, REDUCE_MAX_JSON=50000, лимиты текста', imp.CHUNK_SIZE === 50000 && imp.MIN_TEXT_CHARS === 200 && imp.MAX_TEXT_CHARS === 3000000 && imp.REDUCE_MAX_JSON === 50000);

  check('кодировка: UTF-8 без BOM', imp.detectEncoding(Buffer.from('Привет, мир! Текст на русском.', 'utf8')) === 'utf-8');
  check('кодировка: UTF-8 с BOM', imp.detectEncoding(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Текст', 'utf8')])) === 'utf-8');
  check('кодировка: Windows-1251', imp.detectEncoding(toCp1251('Привет, мир! Это длинный текст на русском языке для проверки кодировки.')) === 'windows-1251');

  const rUtf = imp.readTextFile(txtPath);
  check('чтение: TXT UTF-8', rUtf.encoding === 'utf-8' && rUtf.text.includes('Пролог') && rUtf.text.includes('Алиса'));
  const rCp = imp.readTextFile(cpPath);
  check('чтение: TXT Windows-1251 декодирован верно', rCp.encoding === 'windows-1251' && rCp.text.includes('Пролог') && rCp.text.includes('Алиса') && rCp.text.includes('незнакомца'));

  check('zip: чтение записи', imp.unzipEntry(docxBuf, 'word/document.xml') !== null);
  check('zip: отсутствующая запись → null', imp.unzipEntry(docxBuf, 'word/missing.xml') === null);
  check('zip: короткий буфер → null', imp.unzipEntry(Buffer.from('мало'), 'word/document.xml') === null);

  const docxText = imp.parseDocx(docxBuf);
  check('docx: текст абзацев', docxText.includes('Алиса шла по дороге') && docxText.includes('Путь петлял'));
  check('docx: <w:br/> → перевод строки', docxText.includes('Часть первая\nчасть вторая'));
  check('docx: XML-сущности раскрыты', docxText.includes('A & B <тест>'));
  let notDocxErr = '';
  try {
    imp.parseDocx(Buffer.from('это не zip вообще'));
  } catch (e) {
    notDocxErr = e.message;
  }
  check('docx: не-DOCX → понятная ошибка', /не DOCX/.test(notDocxErr), notDocxErr);

  // Чанкинг.
  const longText = Array.from(
    { length: 600 },
    (_, i) => `Строка номер ${i} с достаточным количеством слов для теста чанкинга.`
  ).join('\n');
  const chunks = imp.chunkText(longText, 10000);
  check('чанкинг: текст разбит на несколько чанков', chunks.length >= 4 && chunks.length <= 6, `чанков: ${chunks.length}`);
  check('чанкинг: размер чанка в пределах + строка', chunks.every((c) => c.length <= 10100));
  check('чанкинг: все строки сохранены', longText.split('\n').every((l) => chunks.some((c) => c.includes(l))));
  check('чанкинг: пустой текст → []', imp.chunkText('   ').length === 0);
  check('чанкинг: короткий текст → 1 чанк', imp.chunkText('абзац'.repeat(50)).length === 1);

  // quoteToRegex / distributeText.
  check('quoteToRegex: гибкие пробелы', imp.quoteToRegex('раз два\tтри') !== null && imp.quoteToRegex('раз два\tтри').test('раз\n  два три'));
  check('quoteToRegex: спецсимволы экранированы', imp.quoteToRegex('a.b(c)').test('a.b(c)') && !imp.quoteToRegex('a.b(c)').test('axb(c)'));

  const w1 = [];
  const t1 = imp.distributeText(
    'Первая часть текста. Вторая часть текста здесь.',
    [
      { title: 'А', startText: '' },
      { title: 'Б', startText: 'Вторая часть' }
    ],
    w1,
    'Тест'
  );
  check('distribute: текст разложен по границам', t1.length === 2 && t1[0] === 'Первая часть текста.' && t1[1] === 'Вторая часть текста здесь.' && w1.length === 0, JSON.stringify(t1));

  const w2 = [];
  const t2 = imp.distributeText('Короткий текст главы.', [
    { title: 'А', startText: '' },
    { title: 'Б', startText: 'ОТСУТСТВУЕТ' }
  ], w2, 'Тест');
  check('distribute: граница не найдена → пустая сцена + предупреждение', t2[1] === '' && w2.length === 1 && /не найдено/.test(w2[0]));

  const w3 = [];
  imp.distributeText('Текст.', [
    { title: 'А', startText: '' },
    { title: 'Б', startText: '   ' }
  ], w3, 'Т');
  check('distribute: пустой startText → предупреждение', w3.length === 1 && /нет распознанного/.test(w3[0]));

  // normalizeAnalysis / normalizeSceneList.
  const na = imp.normalizeAnalysis({
    concept: { genre: 'а'.repeat(3000) },
    characters: [null, { name: '' }, { name: 'Герой', role: 'р'.repeat(500) }],
    plotlines: [{ name: 'Линия', description: 'д'.repeat(2000) }],
    categories: 'не массив'
  });
  check('normalize: поле концепции обрезано до 2000', na.concept.genre.length === 2000);
  check('normalize: персонажи отфильтрованы и обрезаны', na.characters.length === 1 && na.characters[0].role.length === 300);
  check('normalize: описание линии обрезано до 1200', na.plotlines[0].description.length === 1200);
  check('normalize: categories не массив → []', na.categories.length === 0);

  const manyScenes = { scenes: Array.from({ length: 70 }, (_, i) => ({ title: `Сцена ${i}`, synopsis: 's' })) };
  check('список сцен: лимит 60 сцен', imp.normalizeSceneList(manyScenes).length === 60);
  const clipped = imp.normalizeSceneList({
    scenes: [{ title: 'ы'.repeat(500), synopsis: 'ы'.repeat(5000), plotline: 'ы'.repeat(500), startText: 'ы'.repeat(500) }]
  })[0];
  check('список сцен: лимиты полей', clipped.title.length === 200 && clipped.synopsis.length === 2000 && clipped.plotline.length === 200 && clipped.startText.length === 200);
  check('список сцен: пустой объект → []', imp.normalizeSceneList({}).length === 0);

  // Регулярки заголовков (детектор).
  const headingCases = [
    ['Глава 1', 'Глава 1'],
    ['Глава 1. Начало', 'Глава 1. Начало'],
    ['Глава XII', 'Глава XII'],
    ['Chapter 3', 'Chapter 3'],
    ['Пролог', 'Пролог'],
    ['Эпилог', 'Эпилог'],
    ['Эпилог. Прощание', 'Эпилог. Прощание'],
    ['# Заголовок', 'Заголовок'],
    ['## Подзаголовок', 'Подзаголовок'],
    ['3. Опасная тропа', '3. Опасная тропа'],
    ['КОРОТКИЙ ЗАГОЛОВОК', 'КОРОТКИЙ ЗАГОЛОВОК'],
    ['Главная', null],
    ['Глава 1 уже прочитана', null],
    ['Пролог о том, как всё начиналось', null],
    ['3. маленькими буквами', null],
    ['обычный текст предложения.', null],
    ['Алиса вышла во двор.', null],
    ['слово '.repeat(40), null]
  ];
  let headingBad = '';
  for (const [line, expected] of headingCases) {
    const got = imp.detectChapterHeading(line);
    if (got !== expected) {
      headingBad += `«${line.slice(0, 30)}» → ${JSON.stringify(got)}, ожидалось ${JSON.stringify(expected)}; `;
    }
  }
  check('детектор заголовков: матрица случаев', headingBad === '', headingBad);

  const withPreamble = imp.splitChapters('Вступительный абзац до первой главы.\n\nГлава 1\n\nТекст главы.');
  check('split: текст до заголовка → глава «Начало»', withPreamble.length === 2 && withPreamble[0].title === 'Начало' && withPreamble[1].title === 'Глава 1');
  check('split: без заголовков → []', imp.splitChapters('Просто текст.'.repeat(30)).length === 0);

  // WP-B: единицы анализа (решение «одна глава = один чанк»).
  const unitsA = imp.buildAnalysisUnits(txtUtf8);
  check('units: главы → единицы анализа с заголовками', unitsA.length === 2 && unitsA[0].title === 'Пролог' && unitsA[1].title === 'Глава 1. Дорога', JSON.stringify(unitsA.map((u) => u.title)));
  check('units: текст единицы — тело главы без заголовка', unitsA[0].text.includes('лес помнит всё') && !unitsA[0].text.includes('Пролог'));
  const unitsNoHead = imp.buildAnalysisUnits('Просто текст. '.repeat(5000)); // без заголовков, > CHUNK_SIZE
  check('units: без заголовков → фолбэк chunkText («Часть N»)', unitsNoHead.length === 2 && unitsNoHead[0].title === 'Часть 1' && unitsNoHead[1].title === 'Часть 2', JSON.stringify(unitsNoHead.map((u) => u.title)));
  const bigBody = Array.from(
    { length: 1200 },
    (_, i) => `Строка ${i} достаточно длинная для теста дорезки большой главы по частям.`
  ).join('\n');
  const unitsBig = imp.buildAnalysisUnits(`Глава 7. Большая\n\n${bigBody}`);
  check('units: глава > CHUNK_SIZE → части с суффиксом «(часть N)»', unitsBig.length === 2 && unitsBig[0].title === 'Глава 7. Большая (часть 1)' && unitsBig[1].title === 'Глава 7. Большая (часть 2)', JSON.stringify(unitsBig.map((u) => u.title)));
  check('units: пустой текст → []', imp.buildAnalysisUnits('   ').length === 0);
  check('units: отпечаток текста различает разный текст', imp.textFingerprint('абв') !== imp.textFingerprint('абг') && imp.textFingerprint('абв') === imp.textFingerprint('абв'));

  // WP-C: упаковка результатов слияния в группы ≤ REDUCE_MAX_JSON.
  const mkItem = (kb) => ({ concept: {}, categories: [], characters: [{ name: 'А', role: '', bio: 'x'.repeat(kb * 1000) }], plotlines: [] });
  const pack1 = imp.packIntoGroups([mkItem(5), mkItem(5), mkItem(5)], 12000);
  check('pack: упаковка в группы ≤ лимита, порядок сохранён', pack1.length === 2 && pack1[0].length === 2 && pack1[1].length === 1, JSON.stringify(pack1.map((g) => g.length)));
  const pack2 = imp.packIntoGroups([mkItem(20)], 5000);
  check('pack: oversized-результат — своя группа', pack2.length === 1 && pack2[0].length === 1);
  check('pack: пустой список → []', imp.packIntoGroups([], 5000).length === 0);
  const pack3 = imp.packIntoGroups([mkItem(5), mkItem(5), mkItem(5)], 100000);
  check('pack: всё влезает → одна группа', pack3.length === 1 && pack3[0].length === 3);

  // ==========================================================================
  // 3. Шаг 1: импорт текста (TXT/CP1251/DOCX/MD + ошибки)
  // ==========================================================================
  log('шаг 1: импорт текста');
  const rA = imp.importText(bookA.id, txtPath);
  check('шаг 1: TXT UTF-8 импортирован', rA.encoding === 'utf-8' && rA.chars >= 200 && rA.chunks === 1 && rA.sourcePath === txtPath, JSON.stringify(rA));

  const rB = imp.importText(bookB.id, cpPath);
  check('шаг 1: TXT Windows-1251 импортирован', rB.encoding === 'windows-1251' && rB.chars >= 200);

  const rC = imp.importText(bookC.id, docxPath);
  check('шаг 1: DOCX импортирован (свой парсер)', rC.encoding === 'utf-8' && rC.chars >= 200);
  check('шаг 1: текст DOCX содержит абзацы', imp.getImportedText(bookC.id).includes('A & B <тест>') && imp.getImportedText(bookC.id).includes('Часть первая\nчасть вторая'));

  const rD = imp.importText(bookD.id, mdPath);
  check('шаг 1: MD импортирован', rD.encoding === 'utf-8' && rD.chars >= 200);

  // Отладка №5: пустая книга заполняется сразу на шаге 1 — главы создаются
  // по разметке текста файла (заголовки «Пролог»/«Глава N»/markdown-заголовки).
  check('№5: пустая книга заполняется (TXT: «Пролог» + «Глава 1» → 2 главы)', rA.chaptersCreated === 2 && rA.scenesCreated === 2, JSON.stringify(rA));
  check('№5: CP1251-книга заполнена (2 главы)', rB.chaptersCreated === 2 && rB.scenesCreated === 2, JSON.stringify(rB));
  check('№5: DOCX-книга заполнена («Глава 1. Дорога» → 1 глава)', rC.chaptersCreated === 1 && rC.scenesCreated === 1, JSON.stringify(rC));
  check('№5: MD-книга заполнена (2 главы по markdown-заголовкам)', rD.chaptersCreated === 2 && rD.scenesCreated === 2, JSON.stringify(rD));
  const chA1 = dbh.prepare('SELECT COUNT(*) AS n FROM chapter WHERE book_id = ?').get(bookA.id).n;
  check('№5: главы созданы в БД (книга A — 2)', chA1 === 2, `n=${chA1}`);

  const stA = imp.getState(bookA.id);
  check('шаг 1: info в meta (путь, кодировка)', stA.info && stA.info.encoding === 'utf-8' && stA.info.sourcePath === txtPath && stA.hasText === true);

  // Ошибки шага 1 (отдельная книга — чтобы не пачкать журнал остальных).
  fs.writeFileSync(path.join(tmpDir, 'bad.rtf'), 'RTF content', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'empty.txt'), '', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'small.txt'), 'малыш', 'utf8');
  const errCases = [
    [path.join(tmpDir, 'bad.rtf'), /TXT, MD и DOCX/],
    [path.join(tmpDir, 'empty.txt'), /Файл пуст/],
    [path.join(tmpDir, 'small.txt'), /слишком мал/],
    [path.join(tmpDir, 'нет-такого.txt'), /Файл не найден/]
  ];
  let errBad = '';
  for (const [p, re] of errCases) {
    try {
      imp.importText(bookE.id, p);
      errBad += `ожидалась ошибка для ${path.basename(p)}; `;
    } catch (e) {
      if (!re.test(e.message)) errBad += `${path.basename(p)}: «${e.message}»; `;
    }
  }
  check('шаг 1: ошибки понятные на русском', errBad === '', errBad);
  const jobsErr = dbh.prepare('SELECT COUNT(*) AS n FROM import_job WHERE book_id = ? AND status = ?').get(bookE.id, 'error');
  check('шаг 1: журнал ошибок (4 error-записи)', jobsErr.n === 4, `n=${jobsErr.n}`);

  // Повтор шага 1 разрешён.
  const rA2 = imp.importText(bookA.id, txtPath);
  const jobsA1 = dbh.prepare('SELECT status FROM import_job WHERE book_id = ? AND step = 1').all(bookA.id).map((r) => r.status);
  check('повтор шага 1: новый job в журнале', jobsA1.length === 2 && jobsA1.every((s) => s === 'done') && rA2.chars === rA.chars, JSON.stringify(jobsA1));
  // Отладка №5: повторный импорт НЕ дублирует главы — книга уже имеет структуру.
  const chA2 = dbh.prepare('SELECT COUNT(*) AS n FROM chapter WHERE book_id = ?').get(bookA.id).n;
  check('№5: повторный импорт не трогает структуру', rA2.chaptersCreated === 0 && chA2 === 2, `chaptersCreated=${rA2.chaptersCreated}, n=${chA2}`);

  // Диалог выбора файла (внедрённый).
  const pick = await imp.pickImportFile();
  check('диалог: файл выбран', pick.path === txtPath);
  check('диалог: фильтры включают docx', lastDialogOpts && Array.isArray(lastDialogOpts.filters) && lastDialogOpts.filters.some((f) => f.extensions.includes('docx')));
  imp.configure({
    db: dbh,
    windowGetter: () => fakeWin,
    ollamaBaseUrl: mockUrl,
    dialog: async () => ({ canceled: true, filePaths: [] })
  });
  const pick2 = await imp.pickImportFile();
  check('диалог: отмена', pick2.cancelled === true);
  imp.configure({
    db: dbh,
    windowGetter: () => fakeWin,
    ollamaBaseUrl: mockUrl,
    dialog: async (opts) => {
      lastDialogOpts = opts;
      return { canceled: false, filePaths: [txtPath] };
    }
  });

  // ==========================================================================
  // 4. Шаг 2: map-reduce анализ (оценка, чанки, черновик в meta, повтор)
  // ==========================================================================
  log('шаг 2: анализ');
  const est = imp.estimateAnalysis(bookA.id);
  check('шаг 2: оценка токенов до старта', est.chunks === 2 && est.chars > 0 && est.estimatedPromptTokens > 0 && est.estimatedCompletionTokens > 0, JSON.stringify(est));

  const summaryA = await imp.analyzeBook(bookA.id);
  check('шаг 2: сводка анализа', summaryA && summaryA.conceptFields === 6 && summaryA.categories === 1 && summaryA.elements === 2 && summaryA.characters === 2 && summaryA.plotlines === 1, JSON.stringify(summaryA));

  const progChunk = events.find((e) => e.ch === 'import:progress' && e.payload.bookId === bookA.id && e.payload.step === 2 && e.payload.phase === 'chunk');
  check('шаг 2: индикатор прогресса по главам (событие)', !!progChunk && progChunk.payload.current === 1 && progChunk.payload.total === 2 && progChunk.payload.unit === 'Пролог', JSON.stringify(progChunk && progChunk.payload));
  const doneA = events.find((e) => e.ch === 'import:done' && e.payload.bookId === bookA.id && e.payload.step === 2);
  check('шаг 2: событие import:done', !!doneA && !!doneA.payload.summary);

  const draft = imp.getDraft(bookA.id);
  check('шаг 2: черновик в meta (import.draft), appliedAt=null', draft && Array.isArray(draft.characters) && draft.appliedAt === null && draft.concept.genre === 'фэнтези');
  const draftMeta = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.draft.${bookA.id}`);
  check('шаг 2: черновик лежит в meta (решение О7)', !!draftMeta && JSON.parse(draftMeta.value).characters.length === 2);
  const stA2 = imp.getState(bookA.id);
  check('шаг 2: состояние — hasDraft и сводка', stA2.hasDraft === true && stA2.draft && stA2.draft.characters === 2 && stA2.draftAppliedAt === null, JSON.stringify(stA2.draft));
  const job2A = dbh.prepare('SELECT status FROM import_job WHERE book_id = ? AND step = 2 ORDER BY id DESC LIMIT 1').get(bookA.id);
  check('шаг 2: import_job done', job2A && job2A.status === 'done');

  // Повторная попытка при неразборчивом JSON + защита от параллельного запуска.
  mockState.failFirstChunk = true;
  const started = imp.startAnalysis(bookB.id);
  check('шаг 2: startAnalysis без ожидания', started.started === true && started.chunks === 2, JSON.stringify(started));
  let guardErr = '';
  try {
    imp.startAnalysis(bookB.id);
  } catch (e) {
    guardErr = e.message;
  }
  check('шаг 2: параллельный запуск заблокирован', /уже выполняется/.test(guardErr), guardErr);
  await waitEvent('import:done', (p) => p.bookId === bookB.id && p.step === 2, 20000);
  mockState.failFirstChunk = false;
  check('шаг 2: повторная попытка при не-JSON (1 плохой ответ)', mockState.badResponses === 1, `badResponses=${mockState.badResponses}`);
  check('шаг 2: CP1251-книга проанализирована после повтора', !!imp.getDraft(bookB.id));

  // Учёт расхода (ai_usage, subsystem=import).
  const usageA = dbh.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE subsystem = 'import' AND ok = 1 AND book_id = ?").get(bookA.id);
  check('шаг 2: учёт расхода (ai_usage)', usageA.n >= 2, `n=${usageA.n}`);

  // ==========================================================================
  // 4b. WP-B: чекпоинт map-фазы и продолжение шага 2
  // ==========================================================================
  log('шаг 2: чекпоинт и продолжение');
  const bookCp = library.createBook({ title: 'Импорт — чекпоинт', seriesId: null });
  const fText = [
    'Глава 1. Дорога',
    '',
    'Утром Алиса собрала дорожный мешок и вышла за ворота — дорога к башне начиналась именно с этого шёпота леса, который помнил всё.',
    '',
    'Глава 2. Встреча',
    '',
    'На перроне вокзала её ждал Борис со старым чемоданом, и вокзал гудел, но Алиса не замечала ничего вокруг.',
    '',
    'Глава 3. Возвращение',
    '',
    'Домой они вернулись поздно вечером, и письмо незнакомца легло на стол рядом с дорожным мешком.'
  ].join('\n');
  const fPath = path.join(tmpDir, 'book-cp.txt');
  fs.writeFileSync(fPath, fText, 'utf8');
  imp.importText(bookCp.id, fPath);
  const unitsF = imp.buildAnalysisUnits(fText);
  check('чекпоинт: фикстура — 3 главы', unitsF.length === 3, JSON.stringify(unitsF.map((u) => u.title)));

  // Сбой на второй главе: первая сохраняется в чекпоинт, анализ падает.
  mockState.failUnitTitle = 'Глава 2';
  let fErr = '';
  try {
    await imp.analyzeBook(bookCp.id);
  } catch (e) {
    fErr = e.message;
  }
  check('чекпоинт: сбой на второй главе — ошибка указывает фрагмент', /Глава 2/.test(fErr) && /JSON/.test(fErr), fErr);
  const cpRaw = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.mapProgress.${bookCp.id}`);
  let cpResults = [];
  try {
    cpResults = JSON.parse(cpRaw.value).results;
  } catch {
    /* чекпоинта нет */
  }
  check('чекпоинт: результаты первой главы сохранены', !!cpRaw && cpResults.length === 1 && cpResults[0].concept.genre === 'фэнтези', `n=${cpResults.length}`);
  // WP-C: сырые ответы при сбое разбора сохранены в журнал диагностики.
  const diagRaw = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.diag.${bookCp.id}`);
  let diagEntries = [];
  try {
    diagEntries = JSON.parse(diagRaw.value);
  } catch {
    /* журнала нет */
  }
  check('диагностика: сырой ответ при сбое сохранён (2 неудачи × повтор)', diagEntries.length === 2 && diagEntries.every((e) => e.kind === 'map' && /Не JSON/.test(e.raw)), `n=${diagEntries.length}`);

  // Продолжение: готовая глава не повторяется, достраиваются только хвост.
  mockState.failUnitTitle = null;
  const callsBefore = mockState.chunkCalls;
  const summaryF = await imp.analyzeBook(bookCp.id);
  check('чекпоинт: повторный анализ завершён (черновик готов)', !!summaryF && !!imp.getDraft(bookCp.id));
  check('чекпоинт: продолжение без повтора готовой главы (2 вызова map)', mockState.chunkCalls - callsBefore === 2, `вызовов: ${mockState.chunkCalls - callsBefore}`);
  const cpGone = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.mapProgress.${bookCp.id}`);
  check('чекпоинт: после успеха чекпоинт удалён', !cpGone);
  // Чекпоинт становится недействительным при изменении текста.
  const f2Path = path.join(tmpDir, 'book-cp2.txt');
  fs.writeFileSync(f2Path, fText.replace('Встреча', 'Встреча на вокзале'), 'utf8');
  imp.importText(bookCp.id, f2Path);
  const callsBefore2 = mockState.chunkCalls;
  dbh.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    `import.mapProgress.${bookCp.id}`,
    JSON.stringify({ v: 1, fingerprint: imp.textFingerprint(fText), results: [{}] })
  );
  const summaryF2 = await imp.analyzeBook(bookCp.id);
  check('чекпоинт: текст изменился → анализ заново (3 вызова map)', !!summaryF2 && mockState.chunkCalls - callsBefore2 === 3, `вызовов: ${mockState.chunkCalls - callsBefore2}`);

  // ==========================================================================
  // 4c. WP-C: слияние упаковкой в группы (крупные результаты map-фазы)
  // ==========================================================================
  log('шаг 2: слияние в группы');
  const grText = [
    'Глава 1. Первая',
    '',
    'Первый фрагмент текста для теста многослойного слияния результатов анализа.',
    '',
    'Глава 2. Вторая',
    '',
    'Второй фрагмент текста для теста многослойного слияния результатов анализа.',
    '',
    'Глава 3. Третья',
    '',
    'Третий фрагмент текста для теста многослойного слияния результатов анализа.'
  ].join('\n');
  const grPath = path.join(tmpDir, 'book-gr.txt');
  fs.writeFileSync(grPath, grText, 'utf8');

  // Сценарий A: результаты ~22 КЗ — двое влезают в REDUCE_MAX_JSON (50 КЗ),
  // втроём нет: группа [1+2] сливается одним вызовом, результат 3 проходит без
  // вызова; затем финальное слияние. Итого 2 вызова reduce.
  const bookGr = library.createBook({ title: 'Импорт — слияние групп', seriesId: null });
  imp.importText(bookGr.id, grPath);
  mockState.bigChunkRepeats = 17;
  const grCallsBefore = mockState.reduceCalls;
  const summaryGr = await imp.analyzeBook(bookGr.id);
  check('слияние: многослойное слияние завершено (черновик готов)', !!summaryGr && !!imp.getDraft(bookGr.id));
  check('слияние: группа из 2 результатов + финальное = 2 вызова reduce', mockState.reduceCalls - grCallsBefore === 2, `вызовов: ${mockState.reduceCalls - grCallsBefore}`);
  check('слияние: запрос слияния ушёл с лимитом num_predict', !!mockState.lastReduceOptions && mockState.lastReduceOptions.num_predict === imp.REDUCE_MAX_TOKENS, JSON.stringify(mockState.lastReduceOptions));
  check('слияние: map-запросы без num_predict', !mockState.lastMapOptions || !mockState.lastMapOptions.num_predict, JSON.stringify(mockState.lastMapOptions));

  // Сценарий B: результаты ~35 КЗ — попарно НЕ влезают в лимит: все группы
  // одиночные, каждый результат сжимается отдельным вызовом (3) + финальное.
  // Итого 4 вызова reduce. (Раньше такой расклад зацикливал слияние.)
  const bookGr2 = library.createBook({ title: 'Импорт — сжатие oversized', seriesId: null });
  const gr2Path = path.join(tmpDir, 'book-gr2.txt');
  fs.writeFileSync(gr2Path, grText, 'utf8');
  imp.importText(bookGr2.id, gr2Path);
  mockState.bigChunkRepeats = 28;
  const gr2CallsBefore = mockState.reduceCalls;
  const summaryGr2 = await imp.analyzeBook(bookGr2.id);
  check('слияние: oversized-сжатие завершено (черновик готов)', !!summaryGr2 && !!imp.getDraft(bookGr2.id));
  check('слияние: 3 сжатия + финальное = 4 вызова reduce', mockState.reduceCalls - gr2CallsBefore === 4, `вызовов: ${mockState.reduceCalls - gr2CallsBefore}`);
  mockState.bigChunkRepeats = null;

  // Сценарий C (WP-E): слияние группы падает дважды (исходный запрос + повтор) —
  // фолбэк делит группу пополам. Провальные запросы ловит мок-хук до диспетча
  // маркеров (reduceCalls не растут); успешные reduce-вызовы: сжатия половин (2) +
  // слияние половин (1) + финальное (1) = 4. Импорт завершается, событие
  // фолбэка — в diag-журнале.
  const bookGr3 = library.createBook({ title: 'Импорт — фолбэк слияния', seriesId: null });
  const gr3Path = path.join(tmpDir, 'book-gr3.txt');
  fs.writeFileSync(gr3Path, grText, 'utf8');
  imp.importText(bookGr3.id, gr3Path);
  mockState.bigChunkRepeats = 17;
  mockState.failReduceCount = 2;
  const gr3CallsBefore = mockState.reduceCalls;
  const summaryGr3 = await imp.analyzeBook(bookGr3.id);
  check('фолбэк: импорт завершился без сбоя (черновик готов)', !!summaryGr3 && !!imp.getDraft(bookGr3.id));
  check(
    'фолбэк: половины + слияние половин + финальное = 4 вызова reduce',
    mockState.reduceCalls - gr3CallsBefore === 4,
    `вызовов: ${mockState.reduceCalls - gr3CallsBefore}`
  );
  const diagRawGr3 = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.diag.${bookGr3.id}`);
  check(
    'фолбэк: событие деления пополам в диагностике',
    !!diagRawGr3 && /делю пополам/.test(diagRawGr3.value)
  );
  mockState.bigChunkRepeats = null;
  mockState.failReduceCount = 0;

  // Сценарий D1 (WP-E.1): ошибка провайдера при слиянии — сокет разорван
  // посреди стрима (инцидент 21.12: зависший движок Strata). Ошибка считается
  // фолбэком неудачной попыткой: группа делится пополам. Успешные reduce-вызовы:
  // сжатия половин (2) + слияние половин (1) + финальное (1) = 4 — как в C.
  const bookGr4 = library.createBook({ title: 'Импорт — сбой провайдера при слиянии', seriesId: null });
  const gr4Path = path.join(tmpDir, 'book-gr4.txt');
  fs.writeFileSync(gr4Path, grText, 'utf8');
  imp.importText(bookGr4.id, gr4Path);
  mockState.bigChunkRepeats = 17;
  mockState.failReduceThrowsCount = 1;
  const gr4CallsBefore = mockState.reduceCalls;
  const summaryGr4 = await imp.analyzeBook(bookGr4.id);
  check('сбой провайдера: импорт завершился (черновик готов)', !!summaryGr4 && !!imp.getDraft(bookGr4.id));
  check(
    'сбой провайдера: половины + слияние половин + финальное = 4 вызова reduce',
    mockState.reduceCalls - gr4CallsBefore === 4,
    `вызовов: ${mockState.reduceCalls - gr4CallsBefore}`
  );
  const diagRawGr4 = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.diag.${bookGr4.id}`);
  check(
    'сбой провайдера: ошибка вызова и деление пополам в диагностике',
    !!diagRawGr4 && /вызов слияния не удался/.test(diagRawGr4.value) && /делю пополам/.test(diagRawGr4.value)
  );
  mockState.bigChunkRepeats = null;
  mockState.failReduceThrowsCount = 0;

  // Сценарий D2 (WP-E.1): провайдер «мёртв» для всех вызовов слияния — срабатывает
  // последний рубеж: импорт завершается сырыми результатами map-фазы. Разорванные
  // запросы не засчитываются (reduceCalls не растёт — мок ловит их до диспетча).
  const bookGr5 = library.createBook({ title: 'Импорт — провайдер мёртв весь reduce', seriesId: null });
  const gr5Path = path.join(tmpDir, 'book-gr5.txt');
  fs.writeFileSync(gr5Path, grText, 'utf8');
  imp.importText(bookGr5.id, gr5Path);
  mockState.bigChunkRepeats = 17;
  mockState.failReduceThrowsCount = 99;
  const gr5CallsBefore = mockState.reduceCalls;
  const summaryGr5 = await imp.analyzeBook(bookGr5.id);
  check('провайдер мёртв: импорт завершился (черновик готов)', !!summaryGr5 && !!imp.getDraft(bookGr5.id));
  check(
    'провайдер мёртв: ни один вызов слияния не засчитан',
    mockState.reduceCalls - gr5CallsBefore === 0,
    `вызовов: ${mockState.reduceCalls - gr5CallsBefore}`
  );
  const diagRawGr5 = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.diag.${bookGr5.id}`);
  check('провайдер мёртв: последний рубеж в диагностике', !!diagRawGr5 && /последний рубеж/.test(diagRawGr5.value));
  let charsGr5 = [];
  try {
    charsGr5 = imp.getDraft(bookGr5.id).characters || [];
  } catch {
    /* черновик отсутствует или не разобран */
  }
  check('провайдер мёртв: черновик — персонажи первого результата map', charsGr5.length === 60, `персонажей: ${charsGr5.length}`);
  mockState.bigChunkRepeats = null;
  mockState.failReduceThrowsCount = 0;

  // ==========================================================================
  // 4d. WP-D: контроль полноты (сверка черновика с сырыми результатами)
  // ==========================================================================
  log('шаг 2: контроль полноты');
  // Фикстура: книга > 150 КЗ (25 глав) — проверка включена по умолчанию.
  const bigPara = 'Абзац текста для теста контроля полноты. '.repeat(150);
  const bigParts = [];
  for (let n = 1; n <= 25; n++) bigParts.push(`Глава ${n}. Свидание`, '', bigPara, '');
  const bigText = bigParts.join('\n');
  check('полнота: фикстура больше 150 КЗ', bigText.length > imp.COMPLETENESS_MIN_CHARS, `${bigText.length} > ${imp.COMPLETENESS_MIN_CHARS}`);
  const bigPath = path.join(tmpDir, 'book-big.txt');
  fs.writeFileSync(bigPath, bigText, 'utf8');
  const bookBig = library.createBook({ title: 'Импорт — контроль полноты', seriesId: null });
  imp.importText(bookBig.id, bigPath);

  // По умолчанию: крупная книга → проверка выполняется (25 мелких результатов
  // упаковываются в одну группу ≤ REDUCE_MAX_JSON → один вызов проверки).
  const ckCallsBefore = mockState.checkCalls;
  const summaryBig = await imp.analyzeBook(bookBig.id);
  check('полнота: крупная книга — проверка выполняется по умолчанию', mockState.checkCalls - ckCallsBefore === 1, `вызовов: ${mockState.checkCalls - ckCallsBefore}`);
  check('полнота: отчёт в summary (batches=1, пропусков нет)', !!summaryBig.completeness && summaryBig.completeness.batches === 1 && summaryBig.completeness.supplemented === false, JSON.stringify(summaryBig.completeness));
  const ckDoneBig = events.filter((e) => e.ch === 'import:done' && e.payload.bookId === bookBig.id && e.payload.step === 2).pop();
  check('полнота: отчёт в событии import:done', !!ckDoneBig && !!ckDoneBig.payload.completeness && ckDoneBig.payload.completeness.batches === 1, JSON.stringify(ckDoneBig && ckDoneBig.payload.completeness));
  const ckProgBig = events.find((e) => e.ch === 'import:progress' && e.payload.bookId === bookBig.id && e.payload.phase === 'check');
  check('полнота: прогресс phase=check', !!ckProgBig && ckProgBig.payload.current === 1 && ckProgBig.payload.total === 1, JSON.stringify(ckProgBig && ckProgBig.payload));
  check('полнота: запрос проверки ушёл с лимитом num_predict', !!mockState.lastCheckOptions && mockState.lastCheckOptions.num_predict === imp.REDUCE_MAX_TOKENS, JSON.stringify(mockState.lastCheckOptions));
  const repBigRaw = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.completeness.${bookBig.id}`);
  let repBig = null;
  try {
    repBig = JSON.parse(repBigRaw.value);
  } catch {
    /* отчёта нет */
  }
  check('полнота: отчёт сохранён в meta (import.completeness)', !!repBig && repBig.batches === 1 && repBig.supplemented === false && !!repBig.at, JSON.stringify(repBig));

  // Сценарий E (WP-E.1): ошибка провайдера при проверке полноты — сокет разорван
  // посреди стрима. Группа пропускается, шаг 2 завершается готовым черновиком;
  // событие пропуска — в diag-журнале, batches=0.
  const ePara = 'Абзац текста для теста сбоя проверки. '.repeat(170);
  const eParts = [];
  for (let n = 1; n <= 25; n++) eParts.push(`Глава ${n}. Свидание`, '', ePara, '');
  const eText = eParts.join('\n');
  check('сбой проверки: фикстура больше 150 КЗ', eText.length > imp.COMPLETENESS_MIN_CHARS, `${eText.length}`);
  const ePath = path.join(tmpDir, 'book-ckfail.txt');
  fs.writeFileSync(ePath, eText, 'utf8');
  const bookCkFail = library.createBook({ title: 'Импорт — сбой проверки полноты', seriesId: null });
  imp.importText(bookCkFail.id, ePath);
  const ckCallsBeforeE = mockState.checkCalls;
  mockState.failCheckThrowsCount = 1;
  const summaryE = await imp.analyzeBook(bookCkFail.id);
  check('сбой проверки: шаг 2 завершился (черновик готов)', !!summaryE && !!imp.getDraft(bookCkFail.id));
  check(
    'сбой проверки: batches=0 — группа пропущена',
    !!summaryE.completeness && summaryE.completeness.batches === 0 && summaryE.completeness.supplemented === false,
    JSON.stringify(summaryE.completeness)
  );
  check('сбой проверки: упавшая проверка не засчитана', mockState.checkCalls - ckCallsBeforeE === 0, `вызовов: ${mockState.checkCalls - ckCallsBeforeE}`);
  const diagRawE = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.diag.${bookCkFail.id}`);
  check('сбой проверки: событие пропуска в диагностике', !!diagRawE && /проверка группы не удалась/.test(diagRawE.value));
  mockState.failCheckThrowsCount = 0;

  // Малая книга без opts — проверка по умолчанию НЕ выполняется.
  const bookSm = library.createBook({ title: 'Импорт — полнота: малая книга', seriesId: null });
  const smPath = path.join(tmpDir, 'book-sm.txt');
  fs.writeFileSync(smPath, grText, 'utf8');
  imp.importText(bookSm.id, smPath);
  const ckCallsBefore2 = mockState.checkCalls;
  const summarySm = await imp.analyzeBook(bookSm.id);
  check('полнота: малая книга — проверка по умолчанию не выполняется', mockState.checkCalls - ckCallsBefore2 === 0, `вызовов: ${mockState.checkCalls - ckCallsBefore2}`);
  check('полнота: малая книга — в summary нет отчёта', !summarySm.completeness);

  // Явное включение для малой книги + найденное дополнение: проверка →
  // финальное слияние дополняет черновик (сводка + дополнение = 2 вызова reduce).
  mockState.completenessAnswer = {
    concept: {},
    categories: [],
    characters: [{ name: 'Упущенный персонаж', role: 'наблюдатель', bio: 'Есть в результатах, но не попал в черновик' }],
    plotlines: []
  };
  const ckCallsBefore3 = mockState.checkCalls;
  const redCallsBefore3 = mockState.reduceCalls;
  const summarySup = await imp.analyzeBook(bookSm.id, { completeness: true });
  check('полнота: явное включение для малой книги — проверка выполнена', mockState.checkCalls - ckCallsBefore3 === 1, `вызовов: ${mockState.checkCalls - ckCallsBefore3}`);
  check('полнота: дополнение → финальное слияние (2 вызова reduce)', mockState.reduceCalls - redCallsBefore3 === 2, `вызовов: ${mockState.reduceCalls - redCallsBefore3}`);
  check('полнота: отчёт — supplemented=true, персонажей 1', !!summarySup.completeness && summarySup.completeness.supplemented === true && summarySup.completeness.characters === 1 && summarySup.completeness.batches === 1, JSON.stringify(summarySup.completeness));
  check('полнота: дополнение попало в запрос финального слияния', /Упущенный персонаж/.test(mockState.lastReduceTask || ''));
  check('полнота: после дополнения черновик записан', !!imp.getDraft(bookSm.id));

  // Явное отключение для крупной книги — проверка не выполняется.
  const ckCallsBefore4 = mockState.checkCalls;
  const summaryBigOff = await imp.analyzeBook(bookBig.id, { completeness: false });
  check('полнота: явное отключение — проверки нет даже для крупной книги', mockState.checkCalls - ckCallsBefore4 === 0, `вызовов: ${mockState.checkCalls - ckCallsBefore4}`);
  check('полнота: явное отключение — в summary нет отчёта', !summaryBigOff.completeness);
  mockState.completenessAnswer = null;

  // ==========================================================================
  // 5. Отмена активной операции (slow-model)
  // ==========================================================================
  log('отмена');
  aiSettings.save({ provider: 'ollama', text_model: 'slow-model' });
  const cancelPromise = imp.analyzeBook(bookC.id);
  await sleep(300);
  const cancelRes = imp.cancelRun(bookC.id);
  check('отмена: cancelRun вернул stopped', cancelRes.stopped === true);
  let cancelErr = '';
  try {
    await cancelPromise;
  } catch (e) {
    cancelErr = e.message;
  }
  check('отмена: analyzeBook завершился с «Анализ остановлен»', /Анализ остановлен/.test(cancelErr), cancelErr);
  const errEv = events.find((e) => e.ch === 'import:error' && e.payload.bookId === bookC.id && e.payload.stopped === true);
  check('отмена: событие import:error (stopped)', !!errEv);
  const jobC = dbh.prepare('SELECT status FROM import_job WHERE book_id = ? AND step = 2 ORDER BY id DESC LIMIT 1').get(bookC.id);
  check('отмена: import_job → pending (не error)', jobC && jobC.status === 'pending', jobC && jobC.status);
  const cancelIdle = imp.cancelRun(bookC.id);
  check('отмена: повторный cancelRun — stopped=false', cancelIdle.stopped === false);
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });

  // ==========================================================================
  // 6. Применение черновика — только через репозитории, с дедупликацией
  // ==========================================================================
  log('применение черновика');
  const applied = imp.applyDraft(bookA.id, { concept: true, world: true, characters: true, plotlines: true });
  check('применение: концепция — 6 заполненных полей', applied.concept === 6, JSON.stringify(applied));
  check('применение: 1 категория, 2 элемента', applied.categories === 1 && applied.elements === 2);
  check('применение: 2 персонажа, 1 линия', applied.characters === 2 && applied.plotlines === 1);
  check('применение: без пропусков', applied.skipped.length === 0, JSON.stringify(applied.skipped));

  const concept = world.getConcept(bookA.id);
  check('применение: концепция в БД', concept && concept.filled === 6 && concept.fields.genre === 'фэнтези' && concept.fields.logline === 'Юная героиня спасает королевство', JSON.stringify(concept && concept.filled));
  const cats = world.listCategories(bookA.id);
  check('применение: категория «Место» создана', cats.some((c) => c.name === 'Место'));
  const catRow = cats.find((c) => c.name === 'Место');
  const els = world.listElements(bookA.id, catRow.id);
  check('применение: элементы категории', els.length === 2 && els.some((e) => e.title === 'Древний лес' && e.body === 'Лес на границе королевства'));
  const charsA = characters.listCharacters(bookA.id);
  check('применение: персонажи в БД', charsA.some((c) => c.name === 'Алиса' && c.role === 'героиня') && charsA.some((c) => c.name === 'Борис'));
  const plsA = dbh.prepare('SELECT name FROM plotline WHERE book_id = ?').all(bookA.id);
  check('применение: сюжетная линия в БД', plsA.some((p) => p.name === 'Путь героя'));
  const stA3 = imp.getState(bookA.id);
  check('применение: draftAppliedAt установлен', !!stA3.draftAppliedAt && stA3.hasDraft === true);

  // Повторное применение (режим fill по умолчанию): дубли не создаются, данные
  // не меняются (весь текст черновика уже содержится — дописывать нечего).
  const applied2 = imp.applyDraft(bookA.id, { concept: true, world: true, characters: true, plotlines: true });
  check(
    'применение: повтор не создаёт дубли и ничего не меняет (идемпотентность)',
    applied2.concept === 0 &&
      applied2.categories === 0 &&
      applied2.elements === 0 &&
      applied2.characters === 0 &&
      applied2.plotlines === 0 &&
      applied2.updated.concept === 0 &&
      applied2.updated.elements === 0 &&
      applied2.updated.characters === 0 &&
      applied2.updated.plotlines === 0 &&
      applied2.skipped.length === 0,
    JSON.stringify(applied2)
  );

  let noDraftErr = '';
  try {
    imp.applyDraft(bookE.id, {});
  } catch (e) {
    noDraftErr = e.message;
  }
  check('применение: без черновика — ошибка', /Черновик анализа отсутствует/.test(noDraftErr), noDraftErr);

  // ==========================================================================
  // 6b. Обновление существующих сущностей при применении черновика
  // (замечание заказчика 21.12.2026, HANDOFF §11 «Планы на будущее»).
  // Черновик инъектируется прямо в meta — applyDraft читает его оттуда.
  // ==========================================================================
  log('обновление существующих элементов');

  /** Книжная фикстура: данные пересекаются с черновиком (регистр/Ё/пробелы,
   * элемент в другой категории, пустые поля, авторские тексты). */
  function setupBookUp(title) {
    const bk = library.createBook({ title, seriesId: null });
    world.saveConcept(bk.id, { genre: 'научная фантастика' });
    const catPlace = world.createCategory(bk.id, 'Место');
    const el1 = world.createElement(bk.id, catPlace.id);
    world.updateElement(el1.id, { title: 'Древний лес', body: 'Лес на границе королевства' });
    const catNature = world.createCategory(bk.id, 'Природа');
    const elRiver = world.createElement(bk.id, catNature.id);
    world.updateElement(elRiver.id, { title: 'Река Тихая', body: 'Быстрая река' });
    const chAlice = characters.createCharacter(bk.id, 'Алиса');
    characters.updateCharacter(chAlice.id, { role: 'героиня', bio: 'Юная героиня из захолустного городка' });
    characters.createCharacter(bk.id, 'ПЁТР'); // роль/био пустые — Ё в имени
    const chBoris = characters.createCharacter(bk.id, 'Борис');
    characters.updateCharacter(chBoris.id, { bio: 'Авторская биография Бориса' });
    const plHero = structure.createPlotline(bk.id, 'Путь героя', 'Линия взросления Алисы');
    const draft = {
      concept: {
        genre: 'фэнтези',
        audience: '',
        logline: 'Логлайн черновика',
        theme: '',
        mood: '',
        setting: '',
        protagonist: '',
        conflict: ''
      },
      categories: [
        {
          name: 'Место',
          elements: [
            { title: 'Древний лес', body: 'Лес на границе королевства' }, // уже содержится — без изменений
            { title: 'Река Тихая', body: 'Река, отделяющая королевства' } // есть в другой категории — обновление на месте
          ]
        },
        {
          name: 'Природа',
          elements: [{ title: 'Замок Гвоздь', body: 'Цитадель на скале' }] // новый — в существующую категорию
        }
      ],
      characters: [
        { name: 'Алиса', role: 'протагонист', bio: 'Она отправляется в путь' },
        { name: '  пЁтр  ', role: 'спутник', bio: 'Странствующий лекарь и мудрец' }, // нормализация имени
        { name: 'Виктор', role: 'враг', bio: 'Антагонист' }, // новый персонаж
        { name: 'Борис', role: 'спутник', bio: '' } // пустое значение черновика не должно стирать авторское
      ],
      plotlines: [
        { name: 'Путь героя', description: 'Линия взросления Алисы. Испытание героя.' }, // суперсет — замена
        { name: 'Любовная линия', description: 'Вторая линия черновика' } // новая
      ]
    };
    dbh
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`import.draft.${bk.id}`, JSON.stringify(draft));
    return { bk, el1, elRiver, catNature, chAlice, chBoris, plHero };
  }

  // --- Режим fill (дефолт): заполнить пустое, дописать новое, ничего не стереть ---
  const up = setupBookUp('Импорт — обновление сущностей');
  const appliedUp = imp.applyDraft(up.bk.id, { concept: true, world: true, characters: true, plotlines: true });
  check(
    'обновление fill: концепция — 1 поле заполнено, 0 перезаписано',
    appliedUp.concept === 1 && appliedUp.updated.concept === 0,
    JSON.stringify(appliedUp)
  );
  check(
    'обновление fill: 0 категорий, 1 элемент создан',
    appliedUp.categories === 0 && appliedUp.elements === 1,
    JSON.stringify(appliedUp)
  );
  check(
    'обновление fill: 1 персонаж создан, 3 обновлено',
    appliedUp.characters === 1 && appliedUp.updated.characters === 3,
    JSON.stringify(appliedUp)
  );
  check(
    'обновление fill: 1 линия создана, 1 обновлена',
    appliedUp.plotlines === 1 && appliedUp.updated.plotlines === 1,
    JSON.stringify(appliedUp)
  );
  check('обновление fill: без пропусков', appliedUp.skipped.length === 0, JSON.stringify(appliedUp.skipped));

  const conceptUp = world.getConcept(up.bk.id);
  check(
    'обновление fill: жанр концепции НЕ перезаписан, логлайн заполнен',
    conceptUp.fields.genre === 'научная фантастика' && conceptUp.fields.logline === 'Логлайн черновика',
    JSON.stringify(conceptUp.fields)
  );
  const riverUp = world.listElements(up.bk.id).find((e) => e.title === 'Река Тихая');
  check(
    'обновление fill: элемент из другой категории обновлён на месте (дописан), категория не тронута',
    riverUp &&
      riverUp.body === 'Быстрая река\n\nРека, отделяющая королевства' &&
      riverUp.category_id === up.catNature.id,
    riverUp && JSON.stringify({ body: riverUp.body, cat: riverUp.category_id })
  );
  const el1Up = world.listElements(up.bk.id).find((e) => e.title === 'Древний лес');
  check('обновление fill: идентичный текст не дописан', el1Up && el1Up.body === 'Лес на границе королевства', el1Up && el1Up.body);
  const castleUp = world.listElements(up.bk.id, up.catNature.id).find((e) => e.title === 'Замок Гвоздь');
  check('обновление fill: новый элемент создан в существующей категории', !!castleUp && castleUp.body === 'Цитадель на скале');
  const aliceUp = characters.getCharacter(up.chAlice.id);
  check(
    'обновление fill: Алиса — роль не перезаписана, биография дописана',
    aliceUp.role === 'героиня' && aliceUp.bio === 'Юная героиня из захолустного городка\n\nОна отправляется в путь',
    JSON.stringify({ role: aliceUp.role, bio: aliceUp.bio })
  );
  const petrUp = characters.listCharacters(up.bk.id).find((c) => c.name === 'ПЁТР');
  check(
    'обновление fill: ПЁТР сопоставлен с «пЁтр» (нормализация), роль и био заполнены',
    petrUp && petrUp.role === 'спутник' && petrUp.bio === 'Странствующий лекарь и мудрец',
    petrUp && JSON.stringify({ role: petrUp.role, bio: petrUp.bio })
  );
  const borisUp = characters.listCharacters(up.bk.id).find((c) => c.name === 'Борис');
  check(
    'обновление fill: Борис — роль заполнена, авторская биография не стёрта пустым значением черновика',
    borisUp && borisUp.role === 'спутник' && borisUp.bio === 'Авторская биография Бориса',
    borisUp && JSON.stringify({ role: borisUp.role, bio: borisUp.bio })
  );
  const viktorUp = characters.listCharacters(up.bk.id).find((c) => c.name === 'Виктор');
  check('обновление fill: новый персонаж создан', !!viktorUp && viktorUp.role === 'враг');
  const plHeroUp = dbh.prepare('SELECT description FROM plotline WHERE id = ?').get(up.plHero.id);
  check(
    'обновление fill: линия-суперсет заменена черновиком (ничего не потеряно)',
    plHeroUp.description === 'Линия взросления Алисы. Испытание героя.',
    plHeroUp.description
  );
  check(
    'обновление fill: дубли не созданы (4 персонажа, 2 линии, 3 элемента)',
    characters.listCharacters(up.bk.id).length === 4 &&
      dbh.prepare('SELECT COUNT(*) AS n FROM plotline WHERE book_id = ?').get(up.bk.id).n === 2 &&
      world.listElements(up.bk.id).length === 3
  );

  // Идемпотентность: повторный fill ничего не меняет.
  const upRepeat = imp.applyDraft(up.bk.id, { concept: true, world: true, characters: true, plotlines: true });
  check(
    'обновление fill: повтор — идемпотентен (ничего не создано/изменено, без пропусков)',
    upRepeat.concept === 0 &&
      upRepeat.elements === 0 &&
      upRepeat.characters === 0 &&
      upRepeat.plotlines === 0 &&
      upRepeat.updated.concept === 0 &&
      upRepeat.updated.elements === 0 &&
      upRepeat.updated.characters === 0 &&
      upRepeat.updated.plotlines === 0 &&
      upRepeat.skipped.length === 0,
    JSON.stringify(upRepeat)
  );
  const aliceUp2 = characters.getCharacter(up.chAlice.id);
  check(
    'обновление fill: повтор — биография не дописана дважды',
    aliceUp2.bio === 'Юная героиня из захолустного городка\n\nОна отправляется в путь',
    aliceUp2.bio
  );

  // --- Режим replace: перезапись непустыми значениями черновика ---------------
  const up2 = setupBookUp('Импорт — обновление сущностей (replace)');
  const appliedUp2 = imp.applyDraft(up2.bk.id, {
    concept: true,
    world: true,
    characters: true,
    plotlines: true,
    updateMode: 'replace'
  });
  check(
    'обновление replace: концепция — 1 поле заполнено + 1 перезаписано',
    appliedUp2.concept === 1 && appliedUp2.updated.concept === 1,
    JSON.stringify(appliedUp2)
  );
  check(
    'обновление replace: 1 элемент обновлён (перезаписан), 1 создан',
    appliedUp2.elements === 1 && appliedUp2.updated.elements === 1,
    JSON.stringify(appliedUp2)
  );
  check(
    'обновление replace: 3 персонажа обновлено, 1 создан',
    appliedUp2.characters === 1 && appliedUp2.updated.characters === 3,
    JSON.stringify(appliedUp2)
  );
  check(
    'обновление replace: 1 линия создана, 1 обновлена',
    appliedUp2.plotlines === 1 && appliedUp2.updated.plotlines === 1,
    JSON.stringify(appliedUp2)
  );
  const conceptUp2 = world.getConcept(up2.bk.id);
  check('обновление replace: жанр концепции перезаписан', conceptUp2.fields.genre === 'фэнтези', conceptUp2.fields.genre);
  const aliceUpR = characters.getCharacter(up2.chAlice.id);
  check(
    'обновление replace: Алиса — роль и биография перезаписаны (не дописаны)',
    aliceUpR.role === 'протагонист' && aliceUpR.bio === 'Она отправляется в путь',
    JSON.stringify({ role: aliceUpR.role, bio: aliceUpR.bio })
  );
  const riverUpR = world.listElements(up2.bk.id).find((e) => e.title === 'Река Тихая');
  check(
    'обновление replace: описание элемента перезаписано',
    riverUpR && riverUpR.body === 'Река, отделяющая королевства',
    riverUpR && riverUpR.body
  );
  const borisUpR = characters.listCharacters(up2.bk.id).find((c) => c.name === 'Борис');
  check(
    'обновление replace: пустое значение черновика не стирает — биография Бориса сохранена',
    borisUpR && borisUpR.bio === 'Авторская биография Бориса' && borisUpR.role === 'спутник',
    borisUpR && JSON.stringify({ role: borisUpR.role, bio: borisUpR.bio })
  );

  // --- Лимиты слияния: не влезший текст не дописывается, пометка в skipped ----
  const up3 = library.createBook({ title: 'Импорт — лимит слияния', seriesId: null });
  const chLong = characters.createCharacter(up3.id, 'Длинный');
  characters.updateCharacter(chLong.id, { bio: 'а'.repeat(19995) });
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(
      `import.draft.${up3.id}`,
      JSON.stringify({
        concept: {},
        categories: [],
        plotlines: [],
        characters: [{ name: 'Длинный', role: '', bio: 'добавка' }]
      })
    );
  const appliedUp3 = imp.applyDraft(up3.id, { concept: true, world: true, characters: true, plotlines: true });
  const longBio = characters.getCharacter(chLong.id).bio;
  check(
    'обновление fill: текст сверх лимита не дописан, пометка в skipped',
    appliedUp3.updated.characters === 0 &&
      appliedUp3.skipped.length === 1 &&
      /превышен лимит 20000/.test(appliedUp3.skipped[0]) &&
      longBio === 'а'.repeat(19995),
    JSON.stringify({ skipped: appliedUp3.skipped, len: longBio.length })
  );

  // ==========================================================================
  // 7. Шаг 3: разбиение на главы, предпросмотр, замена с бэкапом
  // ==========================================================================
  log('шаг 3: главы');
  const preview = imp.splitForPreview(bookD.id);
  check('шаг 3: предпросмотр — 2 главы по markdown-заголовкам', preview.length === 2 && preview[0].title === 'Прибытие' && preview[1].title === 'Вокзал', JSON.stringify(preview.map((p) => p.title)));
  check('шаг 3: счётчики слов и знаков', preview.every((p) => p.words === structure.countWords(p.text) && p.chars === p.text.trim().length && p.preview.length > 0));

  // Отладка №5: книга D была пуста — структура уже создана на шаге 1 импорта
  // (главы по markdown-заголовкам). applyChapters без замены здесь больше не
  // вызывается; путь «первое создание» проверяется книгой F (фикс п.24 ниже).
  const chDTitles = dbh
    .prepare('SELECT title FROM chapter WHERE book_id = ? ORDER BY sort_order, id')
    .all(bookD.id)
    .map((r) => r.title);
  check('№5: главы автосозданы по разметке («Прибытие», «Вокзал»)', chDTitles.length === 2 && chDTitles[0] === 'Прибытие' && chDTitles[1] === 'Вокзал', JSON.stringify(chDTitles));
  const countsD = imp.getState(bookD.id).counts;
  check('№5: структура на шаге 1 (1 линия, 1 акт, 2 главы, 2 сцены)', countsD.plotlines === 1 && countsD.acts === 1 && countsD.chapters === 2 && countsD.scenes === 2, JSON.stringify(countsD));

  const sceneRows = dbh
    .prepare('SELECT s.content_text, s.word_count FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ? ORDER BY s.id')
    .all(bookD.id);
  check('шаг 3: word_count сцен = countWords текста', sceneRows.length === 2 && sceneRows.every((r) => r.word_count === structure.countWords(r.content_text) && r.word_count > 0), JSON.stringify(sceneRows.map((r) => r.word_count)));
  check('шаг 3: каждой главе — одна сцена (saveScene)', sceneRows.every((r) => r.content_text.trim().length > 100));

  // Повтор шага 3 без подтверждения → ошибка.
  let repeatErr = '';
  try {
    imp.applyChapters(bookD.id, preview.map((c) => ({ title: c.title, text: c.text })), false);
  } catch (e) {
    repeatErr = e.message;
  }
  check('шаг 3: повтор без подтверждения отклонён', /уже есть структура/.test(repeatErr), repeatErr);

  // Замена с бэкапом в meta.
  const replaced = imp.applyChapters(bookD.id, [{ title: 'Новая глава', text: 'Совершенно другой текст новой главы для проверки замены структуры и бэкапа сцен в meta.' }], true);
  check('шаг 3: замена структуры (1 глава)', replaced.replaced === true && replaced.chapters === 1 && replaced.scenes === 1, JSON.stringify(replaced));
  const backupRaw = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.backup.${bookD.id}`);
  check('шаг 3: бэкап сцен в meta (2 сцены)', !!backupRaw && Array.isArray(JSON.parse(backupRaw.value).scenes) && JSON.parse(backupRaw.value).scenes.length === 2);

  // Возвращаем исходные главы для шага 4 (повтор шага 3 с заменой).
  const backAgain = imp.applyChapters(bookD.id, preview.map((c) => ({ title: c.title, text: c.text })), true);
  check('шаг 3: повторный шаг 3 с заменой', backAgain.replaced === true && backAgain.chapters === 2);

  let emptyErr = '';
  try {
    imp.applyChapters(bookD.id, [], true);
  } catch (e) {
    emptyErr = e.message;
  }
  check('шаг 3: пустой список глав отклонён', /Список глав пуст/.test(emptyErr), emptyErr);

  // ==========================================================================
  // 7.5. Фикс п.24: замена структуры шага 3 СОХРАНЯЕТ сюжетные линии
  // (черновики шага 2 и авторские линии — сущности базы знаний, не структура глав)
  // ==========================================================================
  log('шаг 3: сохранение линий при замене (п.24)');
  const bookF = library.createBook({ title: 'Импорт — сохранение линий', seriesId: null });
  const plHero = structure.createPlotline(bookF.id, 'Путь героя', 'Черновик шага 2');
  const plLove = structure.createPlotline(bookF.id, 'Любовная линия', 'Черновик шага 2');
  check('п.24: фикстура — 2 черновые линии создана', plHero.id > 0 && plLove.id > 0);

  // Линии есть, глав нет — применение глав НЕ требует подтверждения замены.
  const fChapters = [
    { title: 'Глава первая', text: 'Текст первой главы книги для проверки сохранения сюжетных линий при импорте. Здесь достаточно слов, чтобы сцена получилась непустой.' },
    { title: 'Глава вторая', text: 'Текст второй главы книги для проверки сохранения сюжетных линий при импорте. Здесь достаточно слов, чтобы сцена получилась непустой.' }
  ];
  const fFirst = imp.applyChapters(bookF.id, fChapters, false);
  check('п.24: линии без глав — применение без замены прошло', fFirst.replaced === false && fFirst.plotlines === 2 && fFirst.chapters === 2 && fFirst.scenes === 2, JSON.stringify(fFirst));
  const fNames1 = dbh.prepare('SELECT name FROM plotline WHERE book_id = ? ORDER BY id').all(bookF.id).map((r) => r.name);
  check(
    'п.24: черновые линии сохранены, добавлена «Основная линия»',
    fNames1.includes('Путь героя') && fNames1.includes('Любовная линия') && fNames1.includes('Основная линия') && fNames1.length === 3,
    JSON.stringify(fNames1)
  );

  // Замена структуры: главы/акты удаляются, линии остаются.
  const fReplace = imp.applyChapters(
    bookF.id,
    [{ title: 'Новая глава', text: 'Совершенно другой текст новой главы для проверки замены структуры при сохранении линий.' }],
    true
  );
  check('п.24: замена прошла, отчёт о сохранённых линиях', fReplace.replaced === true && fReplace.chapters === 1 && fReplace.scenes === 1 && fReplace.plotlines === 3, JSON.stringify(fReplace));
  const fCounts = imp.getState(bookF.id).counts;
  check('п.24: после замены — 3 линии, 1 акт, 1 глава, 1 сцена', fCounts.plotlines === 3 && fCounts.acts === 1 && fCounts.chapters === 1 && fCounts.scenes === 1, JSON.stringify(fCounts));
  const fMainCount = dbh.prepare("SELECT COUNT(*) AS c FROM plotline WHERE book_id = ? AND name = 'Основная линия'").get(bookF.id).c;
  check('п.24: «Основная линия» одна, дублей нет', fMainCount === 1, `count=${fMainCount}`);
  const fBackup = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.backup.${bookF.id}`);
  check('п.24: бэкап удалённых сцен в meta (2 сцены)', !!fBackup && Array.isArray(JSON.parse(fBackup.value).scenes) && JSON.parse(fBackup.value).scenes.length === 2);

  // Повторная замена — линии и «Основная линия» без дублей, главы заменены.
  const fAgain = imp.applyChapters(
    bookF.id,
    [{ title: 'Ещё одна глава', text: 'Текст главы для повторной замены структуры при сохранении сюжетных линий.' }],
    true
  );
  const fNames2 = dbh.prepare('SELECT name FROM plotline WHERE book_id = ? ORDER BY id').all(bookF.id).map((r) => r.name);
  const fMainCount2 = dbh.prepare("SELECT COUNT(*) AS c FROM plotline WHERE book_id = ? AND name = 'Основная линия'").get(bookF.id).c;
  const fChNames = dbh.prepare('SELECT title FROM chapter WHERE book_id = ? ORDER BY id').all(bookF.id).map((r) => r.title);
  check(
    'п.24: повторная замена — 3 линии без дублей, только новая глава',
    fAgain.replaced === true && fAgain.plotlines === 3 && fNames2.length === 3 && fMainCount2 === 1 && fChNames.length === 1 && fChNames[0] === 'Ещё одна глава',
    JSON.stringify({ fNames2, fMainCount2, fChNames })
  );

  // ==========================================================================
  // 8. Шаг 4: разбивка глав на сцены (предложение → применение → распределение)
  // ==========================================================================
  log('шаг 4: сцены');
  const chRows = dbh.prepare('SELECT id FROM chapter WHERE book_id = ? ORDER BY sort_order, id').all(bookD.id);
  const step4 = await imp.runStep4(bookD.id, chRows.map((r) => r.id));
  check('шаг 4: предложения по обеим главам', step4.proposals.length === 2 && step4.proposals.every((p) => p.scenes.length === 3), JSON.stringify(step4.proposals.map((p) => p.scenes.length)));
  check('шаг 4: в предпросмотре нет предупреждений', step4.warnings.length === 0, JSON.stringify(step4.warnings));
  const prog4 = events.find((e) => e.ch === 'import:progress' && e.payload.bookId === bookD.id && e.payload.step === 4 && e.payload.phase === 'chapter');
  check('шаг 4: событие прогресса по главам', !!prog4);
  check('шаг 4: запросов к модели — по одному на главу', mockState.sceneCalls === 2, `sceneCalls=${mockState.sceneCalls}`);

  let emptySelErr = '';
  try {
    imp.applyScenes(bookD.id, []);
  } catch (e) {
    emptySelErr = e.message;
  }
  check('шаг 4: пустой список отклонён', /Нечего применять/.test(emptySelErr), emptySelErr);

  const appliedSc = imp.applyScenes(bookD.id, step4.proposals);
  check('шаг 4: сцены созданы (2 главы, 6 сцен)', appliedSc.chapters === 2 && appliedSc.scenes === 6, JSON.stringify(appliedSc));
  check('шаг 4: предупреждения о ненайденных границах (по одному на главу)', appliedSc.warnings.length === 2 && appliedSc.warnings.every((w) => /не найдено/.test(w)), JSON.stringify(appliedSc.warnings));

  // Распределение текста по границам startText (глава «Вокзал» — вторая).
  const secondAnswer = mockState.lastSceneAnswer;
  const allScenes = dbh
    .prepare('SELECT s.title, s.content_text, s.word_count FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ? ORDER BY s.id')
    .all(bookD.id);
  const secondChapterScenes = allScenes.slice(3);
  check('шаг 4: сцены второй главы созданы', secondChapterScenes.length === 3);
  check('шаг 4: текст второй сцены начинается с её startText', secondChapterScenes[1].content_text.trim().startsWith(secondAnswer.scenes[1].startText), secondChapterScenes[1].content_text.slice(0, 60));
  check('шаг 4: первая сцена — текст от начала главы', secondChapterScenes[0].content_text.trim().length > 50);
  check('шаг 4: ненайденная граница → пустая сцена', secondChapterScenes[2].content_text.trim() === '');
  check('шаг 4: word_count сцен пересчитан', allScenes.every((r) => r.word_count === structure.countWords(r.content_text)));
  check('шаг 4: маркер scenesAppliedAt', !!imp.getState(bookD.id).scenesAppliedAt);
  const job4 = dbh.prepare('SELECT status FROM import_job WHERE book_id = ? AND step = 4 ORDER BY id DESC LIMIT 1').get(bookD.id);
  check('шаг 4: import_job done', job4 && job4.status === 'done');

  // Повтор шага 4 (только предложение, без применения).
  const step4b = await imp.runStep4(bookD.id, [chRows[0].id]);
  check('шаг 4: повторный запуск одной главы', step4b.proposals.length === 1 && step4b.proposals[0].scenes.length === 3);

  let noChapterErr = '';
  try {
    await imp.runStep4(bookE.id, [1]);
  } catch (e) {
    noChapterErr = e.message;
  }
  check('шаг 4: без глав — ошибка «выполните шаг 3»', /нет глав/.test(noChapterErr), noChapterErr);

  // ==========================================================================
  // 9. Журнал и состояние
  // ==========================================================================
  log('журнал и состояние');
  const jobsOf = (bid, step) => dbh.prepare('SELECT status FROM import_job WHERE book_id = ? AND step = ?').all(bid, step).map((r) => r.status);
  check('журнал: книга A — 2×done (шаг 1) + done (шаг 2)', jobsOf(bookA.id, 1).length === 2 && jobsOf(bookA.id, 1).every((s) => s === 'done') && jobsOf(bookA.id, 2).includes('done'));
  check('журнал: книга C — шаг 2 pending после отмены', jobsOf(bookC.id, 2).includes('pending'));
  check('журнал: книга D — шаг 3: 3×done + error (повтор без подтверждения)', jobsOf(bookD.id, 3).filter((s) => s === 'done').length === 3 && jobsOf(bookD.id, 3).includes('error'));
  check('журнал: книга D — шаг 4 done', jobsOf(bookD.id, 4).includes('done'));
  check('журнал: getState возвращает jobs', Array.isArray(imp.getState(bookD.id).jobs) && imp.getState(bookD.id).jobs.length >= 5);

  log('завершён');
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