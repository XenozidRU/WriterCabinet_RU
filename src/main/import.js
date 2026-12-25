'use strict';
// ============================================================================
// «Кабинет Кабира» — Мастер импорта книги — WP11 (ПЛАН фазы 2 §3, ТЗ 5.2, 7.3, §6)
//
// Четыре последовательных шага (вкладка «Импорт» в базе знаний книги):
//   1. Импорт текста: выбор файла TXT/MD/DOCX (диалог — в main), определение
//      кодировки (UTF-8 / Windows-1251), собственный парсер DOCX через
//      node:zlib (zip + word/document.xml, без новых зависимостей — О3),
//      валидация объёма. Текст кэшируется в meta (import.text.<bookId>),
//      запись import_job (step=1, source_path, status).
//   2. ИИ-анализ map-reduce: книга режется на чанки ~50К знаков, по каждому
//      чанку извлекаются концепция/категории мира/персонажи/сюжетные линии
//      (промпты import_concept_chunk + import_concept_reduce), затем сводка.
//      Индикатор «Чанк N/M», остановка (AbortController), оценка расхода
//      токенов до старта (providers.estimateTokens). Результат — ЧЕРНОВИК в
//      meta (import.draft.<bookId>, решение О7); в базу знаний книги пишется
//      ТОЛЬКО после подтверждения автора (applyDraft через репозитории
//      concept/world/characters/plotline).
//   3. Разбиение на главы: регулярные выражения («Глава N», «Chapter N»,
//      «Пролог/Эпилог», markdown #/##, строки ЗАГЛАВНЫМИ, нумерованные
//      заголовки) + предпросмотр с ручной доводкой. Каждой главе — одна
//      сцена (structure.saveScene, TipTap JSON + текст, счётчики слов).
//      Повтор шага: вопрос «Заменить существующую структуру?» — старые сцены
//      бэкапятся (см. backupScenes), акты/главы/сцены пересоздаются; сюжетные
//      линии СОХРАНЯЮТСЯ (фикс п.24 хэндоффа 15.12.2026: раньше замена удаляла
//      все линии, включая созданные на шаге 2, а диалог предупреждал только
//      про сцены).
//   4. Разбивка глав на сцены: мультивыбор глав → ИИ (промпт
//      import_scenes_task) возвращает сцены (название, синопсис, сюжетная
//      линия, startText — дословное начало сцены) → предпросмотр →
//      подтверждение → текст главы распределяется по сценам по границам
//      startText; каждая сцена сохраняется через structure.saveScene.
//
// import_job: строка на каждый запуск шага (step, source_path, статус
// pending/running/done/error); повтор любого шага разрешён; журнал шагов
// виден на вкладке (getState → jobs).
//
// Отступления от плана (зафиксированы в журнале ПЛАН §7):
//   • Бэкап перед заменой структуры/сцен храним в meta (import.backup.<bookId>),
//     а не только через scene_version: scene_version.scene_id имеет
//     ON DELETE CASCADE (schema_library.sql), поэтому версии исчезали бы
//     вместе с удаляемыми сценами. Снимки scene_version с origin='import'
//     при этом не создаются — они были бы заведомо удалены.
//   • Назначение сюжетной линии сцене (шаг 4) показывается в предпросмотре,
//     но в БД не сохраняется: у таблицы scene нет plotline_id, а линия
//     определяется цепочкой scene → chapter → act → plotline.
//
// Модуль не зависит от Electron (диалог файла внедряется через configure).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const providers = require('./ai/providers');
const aiSettings = require('./ai/settings');
const promptsRepo = require('./prompts');
const structure = require('./structure');
const world = require('./world');
const charactersRepo = require('./characters');
const aiCore = require('./ai/index');
const { extractJson } = require('./ai/sync');

/** Размер чанка для map-reduce анализа (знаков) — ТЗ 5.2. */
const CHUNK_SIZE = 50000;
/** Минимальный объём импортируемого текста (знаков после trim). */
const MIN_TEXT_CHARS = 200;
/** Максимальный объём импортируемого текста (знаков). */
const MAX_TEXT_CHARS = 3000000;
/** Текст главы, передаваемый модели на шаге 4 (знаков; дальше — обрезка). */
const MAX_CHAPTER_TEXT = 60000;
/** Порог размера JSON результатов чанков для упаковки в группы слияния (знаков).
 *  Вход каждого вызова слияния не превышает этот размер (WP-C: упаковка в группы
 *  вместо строгого деления пополам — меньше вызовов при том же контроле входа). */
const REDUCE_MAX_JSON = 50000;
/** Жёсткий лимит длины ответа слияния в токенах (max_tokens/num_predict).
 *  Промпт просит JSON ≤ ~40 000 знаков (~16 700 токенов при оценке /2.4);
 *  запас нужен и на обрезку, и на reasoning-модели: у Strata reasoning-токены
 *  расходуют тот же бюджет max_tokens (при малом лимите content приходит
 *  пустым). 24 576 при входе ≤ 50 000 знаков (~21 000 токенов) дают
 *  суммарно ~46 000 — уверенно влезает в контекст 128K. */
const REDUCE_MAX_TOKENS = 24576;

/** WP-D: для книг больше этого объёма (знаков) контроль полноты включён по умолчанию. */
const COMPLETENESS_MIN_CHARS = 150000;

/** Поля концепции — как в world.js (CONCEPT_FIELDS). */
const CONCEPT_FIELDS = [
  'genre',
  'audience',
  'logline',
  'theme',
  'mood',
  'setting',
  'protagonist',
  'conflict'
];

const RETRY_HINT_ANALYSIS =
  'Твой ответ не распознан как JSON. Верни СТРОГО JSON-объект с ключами concept, categories, ' +
  'characters, plotlines — без markdown-ограждения, без пояснений и без текста до или после JSON.';

const RETRY_HINT_SCENES =
  'Твой ответ не распознан как JSON. Верни СТРОГО JSON-объект с ключом scenes — без ' +
  'markdown-ограждения, без пояснений и без текста до или после JSON.';

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** () => BrowserWindow | null */
let getWindow = null;
/** Адрес Ollama (переопределяется в тестах). */
let ollamaBaseUrl = null;
/** (options) => Promise<{ canceled, filePaths }> — диалог выбора файла (внедряется в main). */
let dialogApi = null;
/** Активные ИИ-операции: bookId -> { ctrl, step }. */
const activeRuns = new Map();

function configure({ db, windowGetter, ollamaBaseUrl: baseUrl, dialog }) {
  dbh = db;
  getWindow = windowGetter || null;
  ollamaBaseUrl = baseUrl || null;
  dialogApi = typeof dialog === 'function' ? dialog : null;
}

function requireReady() {
  if (!dbh) throw new Error('Импорт ещё не настроен (import.configure)');
}

function requireBook(id) {
  const row = dbh.prepare('SELECT id FROM book WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Книга не найдена');
  return row.id;
}

function sendToWindow(channel, payload) {
  try {
    const win = getWindow ? getWindow() : null;
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  } catch {
    /* окно могло закрыться — не критично */
  }
}

function abortError(message = 'Операция импорта остановлена') {
  const e = new Error(message);
  e.aborted = true;
  return e;
}

function isAbort(ctrl, e) {
  return !!(ctrl && ctrl.signal.aborted) || !!(e && e.aborted) || /abort/i.test(String((e && e.message) || ''));
}

function normStr(v, max = 2000) {
  const s = String(v ?? '').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function clip(text, max) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

// --- meta и import_job --------------------------------------------------------------

const textKey = (bid) => `import.text.${bid}`;
const infoKey = (bid) => `import.info.${bid}`;
const draftKey = (bid) => `import.draft.${bid}`;
const backupKey = (bid) => `import.backup.${bid}`;
const scenesAppliedKey = (bid) => `import.scenesApplied.${bid}`;
/** WP-B: чекпоинт map-фазы анализа (продолжение шага 2 после сбоя/остановки). */
const mapProgressKey = (bid) => `import.mapProgress.${bid}`;
/** WP-D: отчёт контроля полноты черновика (диагностика для пользователя). */
const completenessKey = (bid) => `import.completeness.${bid}`;

function metaGet(key) {
  const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function metaSet(key, value) {
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function metaDel(key) {
  dbh.prepare('DELETE FROM meta WHERE key = ?').run(key);
}

function getJobs(bookId, limit = 20) {
  return dbh
    .prepare(
      'SELECT id, book_id, step, source_path, status, created_at FROM import_job WHERE book_id = ? ORDER BY id DESC LIMIT ?'
    )
    .all(Number(bookId), limit);
}

function startJob(bookId, step, sourcePath) {
  const info = dbh
    .prepare('INSERT INTO import_job (book_id, step, source_path, status) VALUES (?, ?, ?, ?)')
    .run(Number(bookId), step, sourcePath || null, 'running');
  return dbh
    .prepare('SELECT id, book_id, step, source_path, status, created_at FROM import_job WHERE id = ?')
    .get(info.lastInsertRowid);
}

function finishJob(jobId, status) {
  dbh.prepare('UPDATE import_job SET status = ? WHERE id = ?').run(status, Number(jobId));
}

function structureCounts(bid) {
  const row = dbh
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM plotline WHERE book_id = ?) AS plotlines,
         (SELECT COUNT(*) FROM act WHERE book_id = ?) AS acts,
         (SELECT COUNT(*) FROM chapter WHERE book_id = ?) AS chapters,
         (SELECT COUNT(*) FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ?) AS scenes`
    )
    .get(bid, bid, bid, bid);
  return { plotlines: row.plotlines, acts: row.acts, chapters: row.chapters, scenes: row.scenes };
}

// --- Шаг 1: чтение файлов (TXT/MD/DOCX) ----------------------------------------------

/**
 * Определение кодировки: UTF-8 (в т.ч. с BOM) либо Windows-1251.
 * Строгая проверка UTF-8 (fatal): байты CP1251 с кириллицей почти всегда
 * дают невалидную последовательность → falls back на 1251.
 * @param {Buffer} buf
 * @returns {'utf-8' | 'windows-1251'}
 */
function detectEncoding(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return 'utf-8';
  } catch {
    return 'windows-1251';
  }
}

/** Чтение TXT/MD с определением кодировки. @returns {{ text: string, encoding: string }} */
function readTextFile(filePath) {
  const buf = fs.readFileSync(filePath);
  if (!buf.length) return { text: '', encoding: 'utf-8' };
  const encoding = detectEncoding(buf);
  let text;
  if (encoding === 'utf-8') {
    text = new TextDecoder('utf-8').decode(buf); // BOM TextDecoder снимает сам
  } else {
    try {
      text = new TextDecoder('windows-1251').decode(buf);
    } catch {
      // Фолбэк без полного ICU: непрерывные диапазоны кириллицы CP1251.
      text = Array.from(buf)
        .map((b) => {
          if (b < 0x80) return String.fromCharCode(b);
          if (b >= 0xc0 && b <= 0xdf) return String.fromCharCode(0x0410 + (b - 0xc0));
          if (b >= 0xe0 && b <= 0xff) return String.fromCharCode(0x0430 + (b - 0xe0));
          if (b === 0xa0) return 'Ё';
          if (b === 0xb8) return 'ё';
          return '\uFFFD';
        })
        .join('');
    }
  }
  return { text, encoding };
}

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return _;
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(parseInt(d, 10));
      } catch {
        return _;
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Чтение одной записи zip из буфера (без зависимостей — О3).
 * Обходим центральную директорию (EOCD → central directory → local header);
 * метод 0 (stored) и 8 (deflate, inflateRaw).
 * @param {Buffer} buf
 * @param {string} entryName
 * @returns {Buffer | null}
 */
function unzipEntry(buf, entryName) {
  if (!buf || buf.length < 22) return null;
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  const minStart = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const cdCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < cdCount; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (name === entryName) {
      if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) return null;
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(dataStart, dataStart + compSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error('неизвестный метод сжатия в zip');
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** Текст абзаца <w:p>: <w:t> → текст, <w:br/> → перевод строки, <w:tab/> → пробел. */
function docxParagraphText(frag) {
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\s*\/>|<w:tab\s*\/>/g;
  let out = '';
  let m;
  while ((m = re.exec(frag)) !== null) {
    if (m[1] !== undefined) out += decodeXmlEntities(m[1]);
    else if (/^<w:br/.test(m[0])) out += '\n';
    else out += ' ';
  }
  return out;
}

/**
 * Собственный парсер DOCX: zip → word/document.xml → абзацы <w:p>.
 * Табличные ячейки содержат <w:p> и тоже извлекаются.
 * @param {Buffer} buf
 * @returns {string}
 */
function parseDocx(buf) {
  let xmlBuf;
  try {
    xmlBuf = unzipEntry(buf, 'word/document.xml');
  } catch (e) {
    throw new Error(
      `Не удалось прочитать DOCX: ${(e && e.message) || 'ошибка распаковки'}. Сохраните книгу как TXT или MD`
    );
  }
  if (!xmlBuf) {
    throw new Error('В файле нет word/document.xml — похоже, это не DOCX. Сохраните книгу как TXT или MD');
  }
  const xml = xmlBuf.toString('utf8');
  const paragraphs = [];
  const re = /<w:p\b[^>]*(?:\/>|>[\s\S]*?<\/w:p>)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const frag = m[0];
    if (frag.endsWith('/>')) {
      paragraphs.push('');
      continue;
    }
    paragraphs.push(docxParagraphText(frag));
  }
  return paragraphs.join('\n');
}

// --- Шаг 1: импорт текста ------------------------------------------------------------

/**
 * Шаг 1: чтение файла книги, валидация, кэш текста в meta, запись import_job.
 * @param {number} bookId
 * @param {string} filePath
 */
function importText(bookId, filePath) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const p = String(filePath || '').trim();
  if (!p) throw new Error('Укажите файл книги');
  const job = startJob(bid, 1, p);
  try {
    if (!fs.existsSync(p)) throw new Error('Файл не найден');
    const ext = path.extname(p).toLowerCase();
    let text;
    let encoding;
    if (ext === '.docx') {
      const buf = fs.readFileSync(p);
      if (!buf.length) throw new Error('Файл пуст — импортировать нечего');
      text = parseDocx(buf);
      encoding = 'utf-8'; // DOCX — всегда XML/UTF-8
    } else if (ext === '.txt' || ext === '.md' || ext === '.markdown') {
      const r = readTextFile(p);
      text = r.text;
      encoding = r.encoding;
    } else {
      throw new Error('Поддерживаются только TXT, MD и DOCX — сохраните книгу в одном из этих форматов');
    }
    text = String(text || '').replace(/\r\n?/g, '\n');
    const chars = text.trim().length;
    if (!chars) throw new Error('Файл пуст — импортировать нечего');
    if (chars < MIN_TEXT_CHARS) {
      throw new Error(`Файл слишком мал (${chars} знаков) — похоже, это не книга`);
    }
    if (chars > MAX_TEXT_CHARS) {
      throw new Error(`Файл слишком большой (${chars} знаков) — лимит ${MAX_TEXT_CHARS}`);
    }
    metaSet(textKey(bid), text);
    metaSet(
      infoKey(bid),
      JSON.stringify({ sourcePath: p, encoding, chars, importedAt: new Date().toISOString() })
    );
    // Отладка №5: пустая книга (нет глав/актов/сцен) заполняется сразу — текст
    // разбивается на главы по разметке файла («Глава 1», «Глава 01»,
    // «Пролог/Эпилог», markdown-заголовки и т.д.) и создаётся как структура
    // (глава = одна сцена). Заголовки не найдены — весь текст становится одной
    // главой, чтобы книга не оставалась пустой. Книга со структурой не
    // трогается: главы создаются только через шаг 3 с предпросмотром.
    let chaptersCreated = 0;
    let scenesCreated = 0;
    const counts = structureCounts(bid);
    // Условие совпадает с hasStructure в applyChapters (фикс п.24): структура —
    // это главы/акты; сюжетные линии сами по себе структурой не считаются.
    if (counts.chapters === 0 && counts.acts === 0) {
      const parts = splitChapters(text);
      const list = parts.length ? parts : [{ title: 'Глава 1', text }];
      const res = applyChapters(bid, list, false);
      chaptersCreated = res.chapters;
      scenesCreated = res.scenes;
    }
    finishJob(job.id, 'done');
    return {
      chars,
      encoding,
      sourcePath: p,
      chunks: chunkText(text).length,
      chaptersCreated,
      scenesCreated
    };
  } catch (e) {
    finishJob(job.id, 'error');
    throw e;
  }
}

function getImportedText(bid) {
  const text = metaGet(textKey(bid));
  if (!text || !String(text).trim()) {
    throw new Error('Текст книги ещё не импортирован — выполните шаг 1');
  }
  return text;
}

function getImportInfo(bid) {
  const raw = metaGet(infoKey(bid));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Выбор файла через внедрённый диалог (Electron). */
async function pickImportFile() {
  if (!dialogApi) throw new Error('Диалог выбора файла недоступен');
  const res = await dialogApi({
    title: 'Выберите файл книги',
    buttonLabel: 'Импортировать',
    filters: [
      { name: 'Книга (TXT, MD, DOCX)', extensions: ['txt', 'md', 'markdown', 'docx'] },
      { name: 'Текст (TXT)', extensions: ['txt'] },
      { name: 'Markdown (MD)', extensions: ['md', 'markdown'] },
      { name: 'Word (DOCX)', extensions: ['docx'] },
      { name: 'Все файлы', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (!res || res.canceled || !Array.isArray(res.filePaths) || !res.filePaths.length) {
    return { cancelled: true };
  }
  return { path: res.filePaths[0] };
}

// --- Чанкинг и оценка -----------------------------------------------------------------

/**
 * Разбивка текста на чанки ~CHUNK_SIZE знаков (по границам строк; очень длинные
 * строки режутся жёстко). Пустой текст → [].
 * @param {string} text
 * @param {number} size
 * @returns {string[]}
 */
function chunkText(text, size = CHUNK_SIZE) {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  if (!s.trim()) return [];
  if (s.length <= size) return [s];
  const chunks = [];
  let cur = '';
  const flush = () => {
    if (cur.trim()) chunks.push(cur);
    cur = '';
  };
  for (const line of s.split('\n')) {
    if (cur && cur.length + line.length + 1 > size && cur.length >= size * 0.5) flush();
    if (line.length > size) {
      if (cur) flush();
      for (let i = 0; i < line.length; i += size) chunks.push(line.slice(i, i + size));
      continue;
    }
    cur = cur ? `${cur}\n${line}` : line;
  }
  flush();
  return chunks;
}

/**
 * Единицы анализа шага 2 (решение «одна глава = один чанк»): разбиение на
 * главы через splitChapters; если заголовки не найдены — фолбэк на размерное
 * разбиение chunkText (прежнее поведение). Глава больше CHUNK_SIZE режется на
 * части с сохранением заголовка-контекста (суффикс «(часть N)»).
 * @param {string} text
 * @returns {{ title: string, text: string }[]}
 */
function buildAnalysisUnits(text) {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  if (!s.trim()) return [];
  const chapters = splitChapters(s);
  if (!chapters.length) {
    return chunkText(s).map((c, i) => ({ title: `Часть ${i + 1}`, text: c }));
  }
  const units = [];
  for (const ch of chapters) {
    const body = String(ch.text || '').trim();
    if (!body) continue;
    if (body.length <= CHUNK_SIZE) {
      units.push({ title: ch.title, text: body });
      continue;
    }
    const parts = chunkText(body, CHUNK_SIZE);
    parts.forEach((p, i) => units.push({ title: `${ch.title} (часть ${i + 1})`, text: p }));
  }
  return units;
}

/** Лёгкий отпечаток текста для чекпоинтов map-фазы (djb2 + длина). */
function textFingerprint(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

/** Сохранить чекпоинт map-фазы после каждой успешно обработанной единицы. */
function saveMapProgress(bid, fp, results) {
  metaSet(
    mapProgressKey(bid),
    JSON.stringify({ v: 1, fingerprint: fp, completedAt: new Date().toISOString(), results })
  );
}

/**
 * Прочитать чекпоинт map-фазы. null — нет чекпоинта или текст изменился
 * (отпечаток не совпал): анализ начинается заново.
 */
function readMapProgress(bid, fp) {
  const raw = metaGet(mapProgressKey(bid));
  if (!raw) return null;
  try {
    const cp = JSON.parse(raw);
    if (!cp || cp.v !== 1 || cp.fingerprint !== fp || !Array.isArray(cp.results)) return null;
    return cp.results;
  } catch {
    return null;
  }
}

/**
 * Оценка расхода токенов анализа до старта (ТЗ 5.2): промпты всех чанков +
 * сводка; completion — грубая оценка.
 * @param {number} bookId
 */
function estimateAnalysis(bookId) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const text = getImportedText(bid);
  const units = buildAnalysisUnits(text);
  let promptTokens = 0;
  for (const u of units) {
    promptTokens += providers.estimateTokens(
      promptsRepo.render('import_concept_chunk', { текст: u.text, 'контекст главы': u.title })
    );
  }
  const sample = {
    concept: { genre: '', audience: '', logline: '', theme: '', mood: '', setting: '', protagonist: '', conflict: '' },
    categories: [{ name: '', elements: [{ title: '', body: '' }] }],
    characters: [{ name: '', role: '', bio: '' }],
    plotlines: [{ name: '', description: '' }]
  };
  const reduceSample = JSON.stringify(Array(Math.min(units.length, 30)).fill(sample));
  promptTokens += providers.estimateTokens(
    promptsRepo.render('import_concept_reduce', { результаты: reduceSample })
  );
  const completionTokens = units.length * 1200 + 1500;
  return {
    chunks: units.length,
    chars: text.length,
    estimatedPromptTokens: promptTokens,
    estimatedCompletionTokens: completionTokens
  };
}

// --- Шаг 2: map-reduce анализ ----------------------------------------------------------

/** Модель с фолбэком Ollama (как в ум-редактировании и синхронизации). */
async function resolveModel(rp) {
  let model = rp.model;
  if (rp.provider === 'ollama' && !model) {
    const list = await providers.listOllamaModels({ baseUrl: ollamaBaseUrl });
    if (!list.length) {
      throw new Error('В Ollama нет моделей — установите, например: ollama pull llama3.2');
    }
    model = list[0].id || list[0].name;
  }
  return model;
}

function logUsage(bookId, rp, model, messages, res, ok) {
  aiSettings.logUsage({
    bookId,
    subsystem: 'import',
    provider: rp.provider,
    model,
    promptTokens: res.promptTokens ?? providers.estimateTokens(messages.map((m) => m.content).join('\n')),
    completionTokens: res.completionTokens ?? providers.estimateTokens(res.content || ''),
    ok
  });
}

/**
 * Один запрос к модели с одной повторной попыткой при неразборчивом ответе.
 * @param {function} [onBad] колбэк с сырым ответом при неудачном разборе JSON
 *   (дигностика сырых ответов — WP-C).
 * @returns {Promise<object | null>} разобранный JSON или null
 */
async function chatJsonOnce(streamOpts, task, retryHint, onLog, onBad) {
  let messages = [{ role: 'user', content: task }];
  let res = await providers.chatStream({ ...streamOpts, messages }, () => {});
  let raw = extractJson(res.content);
  onLog(messages, res, !!raw);
  if (!raw) {
    if (onBad) onBad(res.content);
    messages = [
      ...messages,
      { role: 'assistant', content: String(res.content || '').slice(0, 4000) },
      { role: 'user', content: retryHint }
    ];
    res = await providers.chatStream({ ...streamOpts, messages }, () => {});
    raw = extractJson(res.content);
    onLog(messages, res, !!raw);
    if (!raw && onBad) onBad(res.content);
  }
  return raw;
}

/**
 * Диагностика (WP-C): сырой ответ модели при ошибке разбора JSON сохраняется
 * в meta-журнал (обрезанный, с ограничением длины) — для разбора инцидентов
 * на больших книгах. Журнал не должен ронять анализ — вся запись в try/catch.
 */
function logDiag(bid, kind, raw) {
  try {
    const key = `import.diag.${bid}`;
    let entries = [];
    try {
      const parsed = JSON.parse(metaGet(key) || '[]');
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      /* повреждённый журнал — начинаем заново */
    }
    entries.push({ at: new Date().toISOString(), kind, raw: String(raw || '').slice(0, 2000) });
    if (entries.length > 20) entries = entries.slice(entries.length - 20);
    metaSet(key, JSON.stringify(entries));
  } catch {
    /* диагностика не должна мешать анализу */
  }
}

/**
 * Упаковка результатов map-фазы в группы, JSON которых не превышает maxJson
 * знаков (WP-C). Порядок сохраняется; один oversized-результат даёт группу
 * из одного элемента (такая группа не требует вызова слияния).
 */
function packIntoGroups(items, maxJson) {
  const groups = [];
  let group = [];
  let size = 2; // внешние скобки массива
  for (const item of items) {
    const s = JSON.stringify(item).length;
    if (group.length > 0 && size + s + 1 > maxJson) {
      groups.push(group);
      group = [];
      size = 2;
    }
    group.push(item);
    size += s + 1;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** Нормализация результата анализа (одного чанка или сводки): жёсткие лимиты. */
function normalizeAnalysis(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const srcConcept = src.concept && typeof src.concept === 'object' ? src.concept : {};
  const concept = {};
  for (const f of CONCEPT_FIELDS) concept[f] = normStr(srcConcept[f], 2000);
  const categories = (Array.isArray(src.categories) ? src.categories : [])
    .slice(0, 20)
    .map((c) => ({
      name: normStr(c && c.name, 200),
      elements: (Array.isArray(c && c.elements) ? c.elements : [])
        .slice(0, 25)
        .map((el) => ({
          title: normStr(el && el.title, 200),
          body: normStr(el && el.body, 1200)
        }))
        .filter((el) => el.title || el.body)
    }))
    .filter((c) => c.name || c.elements.length);
  const characters = (Array.isArray(src.characters) ? src.characters : [])
    .slice(0, 80)
    .map((c) => ({
      name: normStr(c && c.name, 200),
      role: normStr(c && c.role, 300),
      bio: normStr(c && c.bio, 1500)
    }))
    .filter((c) => c.name);
  const plotlines = (Array.isArray(src.plotlines) ? src.plotlines : [])
    .slice(0, 20)
    .map((p) => ({
      name: normStr(p && p.name, 200),
      description: normStr(p && p.description, 1200)
    }))
    .filter((p) => p.name);
  return { concept, categories, characters, plotlines };
}

function draftSummary(draft) {
  const conceptFilled = CONCEPT_FIELDS.filter((f) => String((draft.concept || {})[f] || '').trim()).length;
  const categories = Array.isArray(draft.categories) ? draft.categories : [];
  const elements = categories.reduce(
    (s, c) => s + (Array.isArray(c.elements) ? c.elements.length : 0),
    0
  );
  return {
    conceptFields: conceptFilled,
    categories: categories.length,
    elements,
    characters: Array.isArray(draft.characters) ? draft.characters.length : 0,
    plotlines: Array.isArray(draft.plotlines) ? draft.plotlines.length : 0
  };
}

/**
 * Слияние группы результатов анализа в один черновик с отказоустойчивостью (WP-E):
 * если модель дважды не вернула разборчивый JSON на группу, группа делится
 * пополам и половины сливаются рекурсивно, затем половины объединяются одним
 * вызовом. Последний рубеж — оставить первый результат группы: импорт не должен
 * умирать из-за одного неразобранного ответа. События фолбэка — в diag-журнал.
 * WP-E.1: ошибка вызова провайдера (зависание движка, обрыв соединения, 5xx)
 * приравнивается к неразобранному ответу — иначе одно исключение убивало весь
 * шаг (инцидент 21.12: движок Strata завис на 3,6 часа, сервер его убил, а
 * исключение прошло насквозь через фолбэк). Отмена пользователем не глотается.
 * @param {string} bid идентификатор книги
 * @param {{ signal: AbortSignal }} ctrl контроль отмены
 * @param {object} streamOpts параметры вызова модели
 * @param {function} logIt журнал вызовов
 * @param {object[]} group результаты группы (≥ 1)
 * @param {function} [onBad] колбэк с сырым ответом при неразобранном JSON
 * @param {number} [depth] глубина деления пополам (защита от рекурсии)
 * @returns {Promise<object>} нормализованный черновик
 */
async function mergeGroupWithFallback(bid, ctrl, streamOpts, logIt, group, onBad, depth = 0) {
  const mergeCall = async (items) => {
    const task = promptsRepo.render('import_concept_reduce', { результаты: JSON.stringify(items) });
    return chatJsonOnce(
      { ...streamOpts, maxTokens: REDUCE_MAX_TOKENS },
      task,
      RETRY_HINT_ANALYSIS,
      logIt,
      onBad
    );
  };
  // WP-E.1: попытка слияния с перехватом ошибок провайдера — неудачная попытка
  // ведёт себя как неразобранный JSON (делёем пополам / последний рубеж).
  const attempt = async (items) => {
    try {
      return await mergeCall(items);
    } catch (e) {
      if (ctrl.signal.aborted) throw e; // отмена пользователя — не сбой слияния
      logDiag(
        bid,
        'reduce-fallback',
        `вызов слияния не удался (${String((e && e.message) || e).slice(0, 300)}) — считаю неудачной попыткой`
      );
      return null;
    }
  };
  const raw = await attempt(group);
  if (raw) return normalizeAnalysis(raw);
  if (group.length > 1 && depth < 3) {
    logDiag(bid, 'reduce-fallback', `группа из ${group.length} результатов не слилась — делю пополам (уровень ${depth + 1})`);
    const mid = Math.ceil(group.length / 2);
    const left = await mergeGroupWithFallback(bid, ctrl, streamOpts, logIt, group.slice(0, mid), onBad, depth + 1);
    if (ctrl.signal.aborted) throw abortError();
    const right = await mergeGroupWithFallback(bid, ctrl, streamOpts, logIt, group.slice(mid), onBad, depth + 1);
    if (ctrl.signal.aborted) throw abortError();
    const raw2 = await attempt([left, right]);
    if (raw2) return normalizeAnalysis(raw2);
    logDiag(bid, 'reduce-fallback', 'слияние половин не разобралось — оставляю левую половину');
    return left;
  }
  logDiag(bid, 'reduce-fallback', `группа из ${group.length} результатов — последний рубеж: оставляю первый результат`);
  return normalizeAnalysis(group[0]);
}

/**
 * Сводка результатов чанков (WP-C): результаты пакуются в группы ≤ REDUCE_MAX_JSON,
 * каждая группа из ≥ 2 результатов сливается одним вызовом; группы из одного
 * результата проходят без вызова. Если все группы одиночные (результаты попарно
 * не помещаются в лимит), каждый результат сжимается отдельным вызовом — иначе
 * прогресса не будет. Повтор — пока не останется один итог, затем финальное
 * слияние. Все слияния идут через mergeGroupWithFallback: при повторяющемся
 * неразобранном ответе группа делится пополам, в крайнем случае сохраняется
 * первый результат — импорт не падает из-за одного сбойного ответа (WP-E).
 * Вход каждого вызова под контролем; вызовов меньше, чем при делении пополам.
 * MAX_LEVELS — страховка от патологического зацикливания.
 */
async function reduceResults(bid, ctrl, streamOpts, logIt, results, onBad) {
  let current = results;
  let level = 0;
  const MAX_LEVELS = 12;
  while (current.length > 1 && level < MAX_LEVELS) {
    level++;
    if (ctrl.signal.aborted) throw abortError();
    const groups = packIntoGroups(current, REDUCE_MAX_JSON);
    if (groups.length === 1) break; // всё влезает в одну группу — финальное слияние
    const merged = [];
    const mergeable = groups.some((g) => g.length > 1);
    if (!mergeable) {
      // Все группы одиночные: сжимаем каждый результат отдельным вызовом слияния.
      // При повторяющемся неразобранном ответе фолбэк оставляет результат как есть.
      for (const item of current) {
        if (ctrl.signal.aborted) throw abortError();
        merged.push(await mergeGroupWithFallback(bid, ctrl, streamOpts, logIt, [item], onBad));
        sendToWindow('import:progress', {
          bookId: bid,
          step: 2,
          phase: 'reduce',
          current: merged.length,
          total: current.length
        });
      }
      current = merged;
      continue;
    }
    for (const group of groups) {
      if (ctrl.signal.aborted) throw abortError();
      if (group.length === 1) {
        merged.push(group[0]); // одиночный результат — вызов не нужен
        continue;
      }
      merged.push(await mergeGroupWithFallback(bid, ctrl, streamOpts, logIt, group, onBad));
      sendToWindow('import:progress', {
        bookId: bid,
        step: 2,
        phase: 'reduce',
        current: merged.length,
        total: groups.length
      });
    }
    current = merged;
  }
  if (ctrl.signal.aborted) throw abortError();
  sendToWindow('import:progress', { bookId: bid, step: 2, phase: 'reduce', current: 1, total: 1 });
  return mergeGroupWithFallback(bid, ctrl, streamOpts, logIt, current, onBad);
}

/**
 * WP-D: контроль полноты. Сырые результаты map-фазы пакуются в группы
 * ≤ REDUCE_MAX_JSON; каждая группа сверяется с черновиком отдельным вызовом
 * (промпт import_completeness_check). Возвращает число проверенных групп и
 * найденные дополнения (normalized-объекты; пустые отбрасываются).
 * WP-E.1: сбойная проверка (неразобранный ответ или ошибка провайдера) не роняет
 * шаг — черновик уже готов; группа пропускается, событие — в diag-журнал.
 */
async function runCompleteness(bid, ctrl, streamOpts, logIt, draft, results, onBad) {
  const groups = packIntoGroups(results, REDUCE_MAX_JSON);
  const supplements = [];
  let done = 0;
  for (const group of groups) {
    if (ctrl.signal.aborted) throw abortError();
    const task = promptsRepo.render('import_completeness_check', {
      'черновик': JSON.stringify(draft),
      'результаты': JSON.stringify(group)
    });
    // WP-E.1: ошибка вызова (зависание движка, обрыв) — как неразобранный ответ:
    // пропускаем группу, импорт продолжается с готовым черновиком.
    let raw = null;
    try {
      raw = await chatJsonOnce(
        { ...streamOpts, maxTokens: REDUCE_MAX_TOKENS },
        task,
        RETRY_HINT_ANALYSIS,
        logIt,
        onBad
      );
    } catch (e) {
      if (ctrl.signal.aborted) throw e; // отмена пользователя — не сбой проверки
      logDiag(
        bid,
        'check-fallback',
        `проверка группы не удалась (${String((e && e.message) || e).slice(0, 300)}) — пропускаю группу`
      );
    }
    if (!raw) {
      logDiag(bid, 'check-fallback', 'модель не вернула разборчивую проверку полноты — пропускаю группу');
      continue;
    }
    done++;
    sendToWindow('import:progress', {
      bookId: bid,
      step: 2,
      phase: 'check',
      current: done,
      total: groups.length
    });
    const supp = normalizeAnalysis(raw);
    const hasContent =
      supp.characters.length > 0 ||
      supp.categories.length > 0 ||
      supp.plotlines.length > 0 ||
      CONCEPT_FIELDS.some((f) => String(supp.concept[f] || '').trim());
    if (hasContent) supplements.push(supp);
  }
  return { batches: done, supplements };
}

/** WP-D: контроль полноты включён? opts.completeness приоритетнее дефолта. */
function completenessEnabled(opts, textChars) {
  if (opts && typeof opts.completeness === 'boolean') return opts.completeness;
  return textChars > COMPLETENESS_MIN_CHARS;
}

/** Сводка отчёта контроля полноты (WP-D) — для события, summary и meta. */
function completenessReport(batches, supplements) {
  const characters = supplements.reduce((s, x) => s + x.characters.length, 0);
  const categories = supplements.reduce((s, x) => s + x.categories.length, 0);
  const elements = supplements.reduce(
    (s, x) => s + x.categories.reduce((t, c) => t + (Array.isArray(c.elements) ? c.elements.length : 0), 0),
    0
  );
  const plotlines = supplements.reduce((s, x) => s + x.plotlines.length, 0);
  const conceptFields = supplements.reduce(
    (s, x) => s + CONCEPT_FIELDS.filter((f) => String(x.concept[f] || '').trim()).length,
    0
  );
  return {
    batches,
    characters,
    categories,
    elements,
    plotlines,
    conceptFields,
    supplemented: supplements.length > 0
  };
}

/** Основная процедура шага 2 (можно ждать в тестах; в UI — через события). */
async function runStep2(bid, ctrl, units, opts = {}) {
  const job = startJob(bid, 2, (getImportInfo(bid) || {}).sourcePath || null);
  let rp = null;
  let model = '';
  let usageLogged = false;
  try {
    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);
    const streamOpts = {
      provider: rp.provider,
      apiKey: rp.apiKey,
      baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
      model,
      // WP-AB (A/B-тест ризонинга, 21.12.2026): для пайплайна анализа (map →
      // reduce → проверка полноты) — отдельная настройка импорта с дефолтом
      // 'low', а не глобальная чатная. 'off' исключён решением: полное
      // отключение ризонинга роняло надёжность разбора и тихо теряло сущности;
      // 'low' даёт ту же надёжность при ~34% меньшем расходе токенов.
      reasoningLevel: aiSettings.getImportReasoningLevel(),
      signal: ctrl.signal
    };
    const logIt = (messages, res, ok) => {
      logUsage(bid, rp, model, messages, res, ok);
      usageLogged = true;
    };

    // WP-B: чекпоинты — прерванный анализ продолжается с готовых единиц,
    // а не начинается заново (текст изменился → отпечаток не совпал → заново).
    const text = getImportedText(bid);
    const fp = textFingerprint(text);
    const saved = readMapProgress(bid, fp);
    const results = saved ? saved.slice() : [];

    for (let i = results.length; i < units.length; i++) {
      if (ctrl.signal.aborted) throw abortError();
      const unit = units[i];
      sendToWindow('import:progress', {
        bookId: bid,
        step: 2,
        phase: 'chunk',
        current: i + 1,
        total: units.length,
        unit: unit.title
      });
      const task = promptsRepo.render('import_concept_chunk', {
        текст: unit.text,
        'контекст главы': unit.title
      });
      const raw = await chatJsonOnce(streamOpts, task, RETRY_HINT_ANALYSIS, logIt, (r) => logDiag(bid, 'map', r));
      if (!raw) {
        throw new Error(
          `Модель не вернула корректный JSON-ответ на фрагменте «${unit.title}» (${i + 1}/${units.length}) — попробуй ещё раз`
        );
      }
      results.push(normalizeAnalysis(raw));
      saveMapProgress(bid, fp, results);
    }

    let draft = await reduceResults(bid, ctrl, streamOpts, logIt, results, (r) => logDiag(bid, 'reduce', r));

    // WP-D: контроль полноты — после черновика, до записи. Для книг > 150 КЗ
    // включён по умолчанию (opts.completeness переопределяет); найденное
    // дополняет черновик финальным слиянием; отчёт — в событии и meta.
    let report = null;
    if (completenessEnabled(opts, text.length)) {
      const check = await runCompleteness(
        bid,
        ctrl,
        streamOpts,
        logIt,
        draft,
        results,
        (r) => logDiag(bid, 'check', r)
      );
      let supplements = check.supplements;
      if (supplements.length) {
        const task = promptsRepo.render('import_concept_reduce', {
          результаты: JSON.stringify([draft, ...supplements])
        });
        // WP-E.1: ошибка провайдера при слиянии дополнений — как неразобранный
        // ответ: черновик остаётся как есть, импорт не падает.
        let raw = null;
        try {
          raw = await chatJsonOnce(
            { ...streamOpts, maxTokens: REDUCE_MAX_TOKENS },
            task,
            RETRY_HINT_ANALYSIS,
            logIt,
            (r) => logDiag(bid, 'reduce', r)
          );
        } catch (e) {
          if (ctrl.signal.aborted) throw e; // отмена пользователя — не сбой слияния
          logDiag(
            bid,
            'reduce-fallback',
            `слияние дополнений не удалось (${String((e && e.message) || e).slice(0, 300)}) — черновик оставлен без дополнений`
          );
        }
        if (raw) {
          draft = normalizeAnalysis(raw);
        } else {
          // WP-E: слияние дополнений не разобралось — черновик остаётся без
          // дополнений, импорт не падает; событие — в диагностике, отчёт — без них.
          logDiag(bid, 'reduce-fallback', 'слияние дополнений не разобралось — черновик оставлен без дополнений');
          supplements = [];
        }
      }
      report = completenessReport(check.batches, supplements);
      metaSet(completenessKey(bid), JSON.stringify({ at: new Date().toISOString(), ...report }));
    }

    metaSet(
      draftKey(bid),
      JSON.stringify({ ...draft, createdAt: new Date().toISOString(), appliedAt: null })
    );
    metaDel(mapProgressKey(bid));
    finishJob(job.id, 'done');
    const summary = draftSummary(draft);
    sendToWindow('import:done', { bookId: bid, step: 2, summary, completeness: report });
    return report ? { ...summary, completeness: report } : summary;
  } catch (e) {
    const aborted = isAbort(ctrl, e);
    if (!usageLogged) {
      // Остановка пользователем — не сбой учёта (как в синхронизации).
      aiSettings.logUsage({
        bookId: bid,
        subsystem: 'import',
        provider: (rp && rp.provider) || 'openrouter',
        model: model || '',
        promptTokens: 0,
        completionTokens: 0,
        ok: aborted
      });
    }
    finishJob(job.id, aborted ? 'pending' : 'error');
    if (aborted) {
      sendToWindow('import:error', { bookId: bid, step: 2, error: 'Анализ остановлен', stopped: true });
      throw abortError('Анализ остановлен');
    }
    sendToWindow('import:error', {
      bookId: bid,
      step: 2,
      error: String((e && e.message) || 'Ошибка анализа')
    });
    throw e;
  } finally {
    activeRuns.delete(bid);
  }
}

/** Валидация + запуск шага 2 без ожидания (прогресс — через события). */
function startAnalysis(bookId, opts = {}) {
  requireReady();
  const bid = requireBook(Number(bookId));
  if (activeRuns.has(bid)) {
    throw new Error('Анализ уже выполняется — дождитесь завершения или остановите его');
  }
  const text = getImportedText(bid);
  const units = buildAnalysisUnits(text);
  if (!units.length) throw new Error('Импортированный текст пуст — выполните шаг 1 заново');
  const ctrl = new AbortController();
  activeRuns.set(bid, { ctrl, step: 2 });
  runStep2(bid, ctrl, units, opts).catch(() => {
    /* ошибки уже отправлены через import:error */
  });
  return { started: true, chunks: units.length };
}

/** Полный await анализа — для smoke-тестов. */
async function analyzeBook(bookId, opts = {}) {
  requireReady();
  const bid = requireBook(Number(bookId));
  if (activeRuns.has(bid)) {
    throw new Error('Анализ уже выполняется — дождитесь завершения или остановите его');
  }
  const text = getImportedText(bid);
  const units = buildAnalysisUnits(text);
  if (!units.length) throw new Error('Импортированный текст пуст — выполните шаг 1 заново');
  const ctrl = new AbortController();
  activeRuns.set(bid, { ctrl, step: 2 });
  return runStep2(bid, ctrl, units, opts);
}

/** Остановка активной ИИ-операции книги (шаг 2 или 4). */
function cancelRun(bookId) {
  const run = activeRuns.get(Number(bookId));
  if (!run) return { stopped: false };
  run.ctrl.abort();
  return { stopped: true };
}

// --- Черновик: получение и применение ---------------------------------------------------

function getDraft(bookId) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const raw = metaGet(draftKey(bid));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// --- Применение черновика: сопоставление и обновление сущностей (замечание
// заказчика 21.12.2026 — HANDOFF §11 «Планы на будущее») ----------------------

/**
 * Нормализация имени для сопоставления существующих сущностей: регистр, Ё→Е,
 * лишние пробелы. Точное совпадение после нормализации — Known limitation:
 * переименованный элемент не сопоставится (из черновика создастся новый).
 */
function normName(s) {
  return String(s || '')
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Содержит ли haystack значение needle (без учёта регистра и пробелов). */
function textIncludes(haystack, needle) {
  const h = String(haystack || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const n = String(needle || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return !!n && h.includes(n);
}

// Лимиты текстовых полей репозиториев (держать в синхроне с world.js /
// characters.js / structure.js — MAX_TEXT/MAX_NAME). Нужны, чтобы дописанный
// текст не падал с исключением cleanText при применении черновика.
const MERGE_LIMITS = { elementBody: 20000, charBio: 20000, charRole: 200, plotlineDesc: 5000 };

/**
 * Слияние текстового поля при применении черновика (замечание заказчика
 * 21.12.2026). Режим 'replace' — перезапись непустым значением черновика;
 * режим 'fill' (дефолт) — щадящий: пустое поле заполняется; если значение
 * черновика уже содержится в существующем — не дописываем; если черновик
 * суперсет существующего — заменяем (ничего не теряется); иначе дописываем
 * (прецедент WP10: биографии ДОПОЛНЯЮЮТСЯ, а не перезаписываются).
 * Пустое значение черновика НЕ стирает данные ни в каком режиме. Если слитый
 * текст не влезает в лимит поля — поле не меняется (overflow=true).
 * @returns {{ value: string, changed: boolean, overflow?: boolean }}
 */
function mergeTextField(existing, draftValue, mode, maxLen = 0) {
  const ex = String(existing || '').trim();
  const dr = String(draftValue || '').trim();
  if (!dr) return { value: ex, changed: false };
  if (mode === 'replace') {
    if (maxLen && dr.length > maxLen) return { value: ex, changed: false, overflow: true };
    return ex === dr ? { value: ex, changed: false } : { value: dr, changed: true };
  }
  if (!ex) return { value: dr, changed: true };
  if (textIncludes(ex, dr)) return { value: ex, changed: false };
  if (textIncludes(dr, ex)) return { value: dr, changed: true };
  const merged = `${ex}\n\n${dr}`;
  if (maxLen && merged.length > maxLen) return { value: ex, changed: false, overflow: true };
  return { value: merged, changed: true };
}

/**
 * Слияние короткого поля (роль персонажа, поле концепции): дописывание
 * неуместно. 'replace' — перезапись непустым значением черновика; 'fill' —
 * только заполнение пустого. Пустое значение черновика ничего не меняет.
 */
function mergeShortField(existing, draftValue, mode, maxLen = 0) {
  const ex = String(existing || '').trim();
  const dr = String(draftValue || '').trim();
  if (!dr) return { value: ex, changed: false };
  if (maxLen && dr.length > maxLen) return { value: ex, changed: false, overflow: true };
  if (mode === 'replace' || !ex) {
    return ex === dr ? { value: ex, changed: false } : { value: dr, changed: true };
  }
  return { value: ex, changed: false };
}

/**
 * Применение черновика в базу знаний книги — ТОЛЬКО после подтверждения
 * автора (чекбоксы групп). Сущности, уже имеющиеся в книге (категории, элементы
 * мира, персонажи, сюжетные линии — сопоставляются по нормализованному имени:
 * регистр, Ё/Е, пробелы), ОБНОВЛЯЮТСЯ, а не пропускаются (замечание заказчика
 * 21.12.2026): режим 'fill' (дефолт) — заполняет пустые поля и дописывает новый
 * текст (авторские данные не стираются); режим 'replace' — перезаписывает
 * непустыми значениями черновика. Элементы мира ищутся по всей книге (не только
 * внутри категории): найденный обновляется на месте, дубли не создаются.
 * @param {number} bookId
 * @param {{ concept?: boolean, world?: boolean, characters?: boolean, plotlines?: boolean,
 *           updateMode?: 'fill' | 'replace' }} selection
 */
function applyDraft(bookId, selection = {}) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const draft = getDraft(bid);
  if (!draft) throw new Error('Черновик анализа отсутствует — выполните шаг 2');
  const sel = {
    concept: selection.concept !== false,
    world: selection.world !== false,
    characters: selection.characters !== false,
    plotlines: selection.plotlines !== false
  };
  const mode = selection.updateMode === 'replace' ? 'replace' : 'fill';
  // '[v10] Копирование карточек (решение №30)': позаказный выбор черновика.
  // items = { characters: [...], elements: [...], plotlines: [...] } по порядку
  // черновика (elements — плоский список по категориям). Для позиции:
  // write — записать в книгу; toSeries — в сквозные данные цикла (копия);
  // seriesMode ('fill' | 'replace' | 'skip') — решение по СОВПАВШЕЙ карточке
  // цикла. Без items — старый групповой выбор (всё в книгу, в цикл ничего).
  const items =
    selection.items && typeof selection.items === 'object' ? selection.items : null;
  const seriesRow = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bid);
  const seriesId = seriesRow && seriesRow.series_id != null ? seriesRow.series_id : null;
  const itemOf = (arr, i) => (items && Array.isArray(arr) ? arr[i] : null) || {};
  const writeOn = (o, groupOn) => (items ? o.write !== false : groupOn);
  const toSeriesOn = (o) => seriesId != null && !!o.toSeries;
  const seriesModeOf = (o) =>
    o.seriesMode === 'replace' ? 'replace' : o.seriesMode === 'skip' ? 'skip' : 'fill';
  const result = {
    concept: 0,
    categories: 0,
    elements: 0,
    characters: 0,
    plotlines: 0,
    updated: { concept: 0, elements: 0, characters: 0, plotlines: 0 },
    // '[v10]' Сквозные данные цикла: созданные/обновлённые серийные сущности.
    series: {
      categories: 0,
      characters: 0,
      elements: 0,
      plotlines: 0,
      updated: { characters: 0, elements: 0, plotlines: 0 }
    },
    skipped: []
  };

  if (sel.concept && draft.concept) {
    const current = world.getConcept(bid).fields || {};
    const filled = {};
    for (const f of CONCEPT_FIELDS) {
      const v = String(draft.concept[f] || '').trim();
      if (!v) continue;
      const cur = String(current[f] || '').trim();
      if (!cur) {
        // Пустое поле — заполняем (счётчик созданных).
        filled[f] = v;
        result.concept++;
      } else if (mode === 'replace' && cur !== v) {
        // 'replace' — перезаписываем существующее (короткие поля — дописывание неуместно).
        filled[f] = v;
        result.updated.concept++;
      }
      // 'fill' + непустое поле — не трогаем (авторские данные не стираются).
    }
    if (Object.keys(filled).length) world.saveConcept(bid, filled);
  }

  // '[v10] Решение №30': позаказный проход по элементам мира (в книгу и/или в цикл).
  if (items && Array.isArray(items.elements)) {
    const existingCats = new Map(world.listCategories(bid).map((c) => [normName(c.name), c]));
    const elMap = new Map();
    for (const e of world.listElements(bid)) {
      const k = normName(e.title);
      if (k && !elMap.has(k)) elMap.set(k, e);
    }
    const seriesCats = new Map();
    const seriesElMap = new Map();
    if (seriesId != null) {
      for (const c of world.listSeriesCategories(seriesId)) seriesCats.set(normName(c.name), c);
      for (const e of world.listSeriesElements(seriesId)) {
        const k = normName(e.title);
        if (k && !seriesElMap.has(k)) seriesElMap.set(k, e);
      }
    }
    let elIndex = -1;
    for (const cat of Array.isArray(draft.categories) ? draft.categories : []) {
      const catName = String((cat && cat.name) || '').trim();
      const els = Array.isArray(cat.elements) ? cat.elements : [];
      const startIdx = elIndex + 1;
      // Категория книги нужна, если хотя бы один её элемент пишется в книгу.
      const needBookCat =
        catName && els.some((_, j) => writeOn(itemOf(items.elements, startIdx + j), false));
      let catRow = catName ? existingCats.get(normName(catName)) : null;
      if (needBookCat && !catRow) {
        catRow = world.createCategory(bid, catName);
        existingCats.set(normName(catName), catRow);
        result.categories++;
      }
      for (const el of els) {
        elIndex++;
        const title = String((el && el.title) || '').trim();
        const body = String((el && el.body) || '').trim();
        if (!title && !body) continue;
        const key = normName(title);
        const o = itemOf(items.elements, elIndex);
        if (writeOn(o, false)) {
          const found = key ? elMap.get(key) : null;
          if (found) {
            const m = mergeTextField(found.body, body, mode, MERGE_LIMITS.elementBody);
            if (m.overflow) {
              result.skipped.push(`элемент мира «${clip(title, 40)}» — описание не обновлено (превышен лимит ${MERGE_LIMITS.elementBody} знаков)`);
            } else if (m.changed) {
              world.updateElement(found.id, { body: m.value });
              found.body = m.value;
              result.updated.elements++;
            }
          } else {
            const created = world.createElement(bid, catRow ? catRow.id : null);
            world.updateElement(created.id, { title: title || 'Элемент', body });
            if (key) elMap.set(key, { ...created, title: title || 'Элемент' });
            result.elements++;
          }
        }
        if (toSeriesOn(o)) {
          let sCatRow = catName ? seriesCats.get(normName(catName)) : null;
          if (catName && !sCatRow) {
            sCatRow = world.createSeriesCategory(seriesId, catName);
            seriesCats.set(normName(catName), sCatRow);
            result.series.categories++;
          }
          const sFound = key ? seriesElMap.get(key) : null;
          if (sFound) {
            const smode = seriesModeOf(o);
            if (smode !== 'skip') {
              const m = mergeTextField(sFound.body, body, smode, MERGE_LIMITS.elementBody);
              if (m.overflow) {
                result.skipped.push(`элемент мира «${clip(title, 40)}» (цикл) — описание не обновлено (превышен лимит ${MERGE_LIMITS.elementBody} знаков)`);
              } else if (m.changed) {
                world.updateElement(sFound.id, { body: m.value });
                sFound.body = m.value;
                result.series.updated.elements++;
              }
            }
          } else {
            const created = world.createSeriesElement(seriesId, sCatRow ? sCatRow.id : null);
            world.updateElement(created.id, { title: title || 'Элемент', body });
            if (key) seriesElMap.set(key, { ...created, title: title || 'Элемент' });
            result.series.elements++;
          }
        }
      }
    }
  }

  if (!items && sel.world) {
    const existingCats = new Map(world.listCategories(bid).map((c) => [normName(c.name), c]));
    // Элементы сопоставляются по всей книге по заголовку (21.12.2026): найденный
    // обновляется на месте (в своей категории), дубли в другой категории не плодим.
    const elMap = new Map();
    for (const e of world.listElements(bid)) {
      const k = normName(e.title);
      if (k && !elMap.has(k)) elMap.set(k, e);
    }
    for (const cat of Array.isArray(draft.categories) ? draft.categories : []) {
      const catName = String((cat && cat.name) || '').trim();
      if (!catName) continue;
      let catRow = existingCats.get(normName(catName));
      if (!catRow) {
        catRow = world.createCategory(bid, catName);
        existingCats.set(normName(catName), catRow);
        result.categories++;
      }
      for (const el of Array.isArray(cat.elements) ? cat.elements : []) {
        const title = String((el && el.title) || '').trim();
        const body = String((el && el.body) || '').trim();
        if (!title && !body) continue;
        const key = normName(title);
        const found = key ? elMap.get(key) : null;
        if (found) {
          const m = mergeTextField(found.body, body, mode, MERGE_LIMITS.elementBody);
          if (m.overflow) {
            result.skipped.push(`элемент мира «${clip(title, 40)}» — описание не обновлено (превышен лимит ${MERGE_LIMITS.elementBody} знаков)`);
          } else if (m.changed) {
            world.updateElement(found.id, { body: m.value });
            found.body = m.value;
            result.updated.elements++;
          }
          continue;
        }
        const created = world.createElement(bid, catRow.id);
        world.updateElement(created.id, { title: title || 'Элемент', body });
        if (key) elMap.set(key, { ...created, title: title || 'Элемент' });
        result.elements++;
      }
    }
  }

  // '[v10] Решение №30': позаказный проход по персонажам (в книгу и/или в цикл).
  if (items && Array.isArray(items.characters)) {
    const chMap = new Map(charactersRepo.listCharacters(bid).map((c) => [normName(c.name), c]));
    const seriesChMap = new Map();
    if (seriesId != null) {
      for (const c of charactersRepo.listSeriesCharacters(seriesId)) {
        const k = normName(c.name);
        if (k) seriesChMap.set(k, c);
      }
    }
    (Array.isArray(draft.characters) ? draft.characters : []).forEach((ch, i) => {
      const name = String((ch && ch.name) || '').trim();
      if (!name) return;
      const key = normName(name);
      const draftRole = String((ch && ch.role) || '').trim();
      const draftBio = String((ch && ch.bio) || '').trim();
      const o = itemOf(items.characters, i);
      if (writeOn(o, false)) {
        const found = chMap.get(key);
        if (found) {
          const mr = mergeShortField(found.role, draftRole, mode, MERGE_LIMITS.charRole);
          const mb = mergeTextField(found.bio, draftBio, mode, MERGE_LIMITS.charBio);
          if (mr.overflow) {
            result.skipped.push(`персонаж «${clip(name, 40)}» — роль не обновлена (превышен лимит ${MERGE_LIMITS.charRole} знаков)`);
          }
          if (mb.overflow) {
            result.skipped.push(`персонаж «${clip(name, 40)}» — биография не обновлена (превышен лимит ${MERGE_LIMITS.charBio} знаков)`);
          }
          if (mr.changed || mb.changed) {
            const data = {};
            if (mr.changed) data.role = mr.value;
            if (mb.changed) data.bio = mb.value;
            charactersRepo.updateCharacter(found.id, data);
            result.updated.characters++;
          }
        } else {
          const created = charactersRepo.createCharacter(bid, name);
          charactersRepo.updateCharacter(created.id, { role: draftRole, bio: draftBio });
          chMap.set(key, { ...created, role: draftRole, bio: draftBio });
          result.characters++;
        }
      }
      if (toSeriesOn(o)) {
        const sFound = seriesChMap.get(key);
        if (sFound) {
          const smode = seriesModeOf(o);
          if (smode !== 'skip') {
            const mr = mergeShortField(sFound.role, draftRole, smode, MERGE_LIMITS.charRole);
            const mb = mergeTextField(sFound.bio, draftBio, smode, MERGE_LIMITS.charBio);
            if (mr.overflow) {
              result.skipped.push(`персонаж «${clip(name, 40)}» (цикл) — роль не обновлена (превышен лимит ${MERGE_LIMITS.charRole} знаков)`);
            }
            if (mb.overflow) {
              result.skipped.push(`персонаж «${clip(name, 40)}» (цикл) — биография не обновлена (превышен лимит ${MERGE_LIMITS.charBio} знаков)`);
            }
            if (mr.changed || mb.changed) {
              const data = {};
              if (mr.changed) data.role = mr.value;
              if (mb.changed) data.bio = mb.value;
              charactersRepo.updateCharacter(sFound.id, data);
              result.series.updated.characters++;
            }
          }
        } else {
          const created = charactersRepo.createSeriesCharacter(seriesId, name);
          charactersRepo.updateCharacter(created.id, { role: draftRole, bio: draftBio });
          seriesChMap.set(key, { ...created, role: draftRole, bio: draftBio });
          result.series.characters++;
        }
      }
    });
  }

  if (!items && sel.characters) {
    const chMap = new Map(charactersRepo.listCharacters(bid).map((c) => [normName(c.name), c]));
    // '[v9] Серийная база знаний': персонаж черновика, совпавший с СЕРИЙНЫМ
    // персонажем, дополняет его (книжный дубль не создаётся). Книжные
    // персонажи приоритетнее (загружены первыми).
    const bookRow = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bid);
    if (bookRow && bookRow.series_id != null) {
      for (const c of charactersRepo.listSeriesCharacters(bookRow.series_id)) {
        const k = normName(c.name);
        if (k && !chMap.has(k)) chMap.set(k, c);
      }
    }
    for (const ch of Array.isArray(draft.characters) ? draft.characters : []) {
      const name = String((ch && ch.name) || '').trim();
      if (!name) continue;
      const key = normName(name);
      const draftRole = String((ch && ch.role) || '').trim();
      const draftBio = String((ch && ch.bio) || '').trim();
      const found = chMap.get(key);
      if (found) {
        const mr = mergeShortField(found.role, draftRole, mode, MERGE_LIMITS.charRole);
        const mb = mergeTextField(found.bio, draftBio, mode, MERGE_LIMITS.charBio);
        if (mr.overflow) {
          result.skipped.push(`персонаж «${clip(name, 40)}» — роль не обновлена (превышен лимит ${MERGE_LIMITS.charRole} знаков)`);
        }
        if (mb.overflow) {
          result.skipped.push(`персонаж «${clip(name, 40)}» — биография не обновлена (превышен лимит ${MERGE_LIMITS.charBio} знаков)`);
        }
        if (mr.changed || mb.changed) {
          const data = {};
          if (mr.changed) data.role = mr.value;
          if (mb.changed) data.bio = mb.value;
          charactersRepo.updateCharacter(found.id, data);
          if (mr.changed) found.role = mr.value;
          if (mb.changed) found.bio = mb.value;
          result.updated.characters++;
        }
        continue;
      }
      const created = charactersRepo.createCharacter(bid, name);
      charactersRepo.updateCharacter(created.id, { role: draftRole, bio: draftBio });
      chMap.set(key, { ...created, role: draftRole, bio: draftBio });
      result.characters++;
    }
  }

  // '[v10] Решение №30': позаказный проход по событиям (в книгу и/или в цикл).
  if (items && Array.isArray(items.plotlines)) {
    const plMap = new Map(
      dbh
        .prepare('SELECT id, name, description FROM plotline WHERE book_id = ?')
        .all(bid)
        .map((p) => [normName(p.name), p])
    );
    const seriesPlMap = new Map();
    if (seriesId != null) {
      for (const p of dbh
        .prepare('SELECT id, name, description FROM plotline WHERE series_id = ?')
        .all(seriesId)) {
        const k = normName(p.name);
        if (k) seriesPlMap.set(k, p);
      }
    }
    (Array.isArray(draft.plotlines) ? draft.plotlines : []).forEach((pl, i) => {
      const name = String((pl && pl.name) || '').trim();
      if (!name) return;
      const key = normName(name);
      const desc = String((pl && pl.description) || '').trim();
      const o = itemOf(items.plotlines, i);
      if (writeOn(o, false)) {
        const found = plMap.get(key);
        if (found) {
          const m = mergeTextField(found.description, desc, mode, MERGE_LIMITS.plotlineDesc);
          if (m.overflow) {
            result.skipped.push(`событие «${clip(name, 40)}» — описание не обновлено (превышен лимит ${MERGE_LIMITS.plotlineDesc} знаков)`);
          } else if (m.changed) {
            structure.updatePlotline(found.id, found.name, m.value);
            found.description = m.value;
            result.updated.plotlines++;
          }
        } else {
          const created = structure.createPlotline(bid, name, desc);
          plMap.set(key, created);
          result.plotlines++;
        }
      }
      if (toSeriesOn(o)) {
        const sFound = seriesPlMap.get(key);
        if (sFound) {
          const smode = seriesModeOf(o);
          if (smode !== 'skip') {
            const m = mergeTextField(sFound.description, desc, smode, MERGE_LIMITS.plotlineDesc);
            if (m.overflow) {
              result.skipped.push(`событие «${clip(name, 40)}» (цикл) — описание не обновлено (превышен лимит ${MERGE_LIMITS.plotlineDesc} знаков)`);
            } else if (m.changed) {
              structure.updatePlotline(sFound.id, sFound.name, m.value);
              sFound.description = m.value;
              result.series.updated.plotlines++;
            }
          }
        } else {
          const created = structure.createSeriesPlotline(seriesId, name, desc);
          if (created) seriesPlMap.set(key, created);
          result.series.plotlines++;
        }
      }
    });
  }

  if (!items && sel.plotlines) {
    const plMap = new Map(
      dbh
        .prepare('SELECT id, name, description FROM plotline WHERE book_id = ?')
        .all(bid)
        .map((p) => [normName(p.name), p])
    );
    for (const pl of Array.isArray(draft.plotlines) ? draft.plotlines : []) {
      const name = String((pl && pl.name) || '').trim();
      if (!name) continue;
      const key = normName(name);
      const desc = String((pl && pl.description) || '').trim();
      const found = plMap.get(key);
      if (found) {
        const m = mergeTextField(found.description, desc, mode, MERGE_LIMITS.plotlineDesc);
        if (m.overflow) {
          result.skipped.push(`событие «${clip(name, 40)}» — описание не обновлено (превышен лимит ${MERGE_LIMITS.plotlineDesc} знаков)`);
        } else if (m.changed) {
          structure.updatePlotline(found.id, found.name, m.value);
          found.description = m.value;
          result.updated.plotlines++;
        }
        continue;
      }
      const created = structure.createPlotline(bid, name, desc);
      plMap.set(key, created);
      result.plotlines++;
    }
  }

  draft.appliedAt = new Date().toISOString();
  metaSet(draftKey(bid), JSON.stringify(draft));
  return result;
}

/**
 * '[v10] Копирование карточек (решение №30)': сопоставление позиций черновика
 * с существующими карточками книги и цикла — для предпросмотра (чекбоксы
 * «в книгу» / «в цикл» и решение «заменить/дополнить/пропустить» по каждой
 * позиции). Плоский порядок elements — тот же, что в applyDraft (по
 * категориям черновика).
 */
function draftMatches(bookId) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const draft = getDraft(bid);
  if (!draft) return null;
  const seriesRow = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bid);
  const seriesId = seriesRow && seriesRow.series_id != null ? seriesRow.series_id : null;
  const bookCharKeys = new Set(charactersRepo.listCharacters(bid).map((c) => normName(c.name)));
  const bookElKeys = new Set(world.listElements(bid).map((e) => normName(e.title)));
  const bookPlKeys = new Set(
    dbh.prepare('SELECT name FROM plotline WHERE book_id = ?').all(bid).map((p) => normName(p.name))
  );
  const seriesCharKeys = new Set();
  const seriesElKeys = new Set();
  const seriesPlKeys = new Set();
  if (seriesId != null) {
    for (const c of charactersRepo.listSeriesCharacters(seriesId)) seriesCharKeys.add(normName(c.name));
    for (const e of world.listSeriesElements(seriesId)) seriesElKeys.add(normName(e.title));
    for (const p of dbh.prepare('SELECT name FROM plotline WHERE series_id = ?').all(seriesId)) {
      seriesPlKeys.add(normName(p.name));
    }
  }
  const elements = [];
  for (const cat of Array.isArray(draft.categories) ? draft.categories : []) {
    for (const el of Array.isArray(cat && cat.elements) ? cat.elements : []) {
      const k = normName(el && el.title);
      elements.push({
        title: String((el && el.title) || '').trim(),
        inBook: !!k && bookElKeys.has(k),
        inSeries: !!k && seriesId != null && seriesElKeys.has(k)
      });
    }
  }
  return {
    seriesId,
    characters: (Array.isArray(draft.characters) ? draft.characters : []).map((ch) => {
      const k = normName(ch && ch.name);
      return {
        name: String((ch && ch.name) || '').trim(),
        inBook: !!k && bookCharKeys.has(k),
        inSeries: !!k && seriesId != null && seriesCharKeys.has(k)
      };
    }),
    elements,
    plotlines: (Array.isArray(draft.plotlines) ? draft.plotlines : []).map((pl) => {
      const k = normName(pl && pl.name);
      return {
        name: String((pl && pl.name) || '').trim(),
        inBook: !!k && bookPlKeys.has(k),
        inSeries: !!k && seriesId != null && seriesPlKeys.has(k)
      };
    })
  };
}

// --- Шаг 3: разбиение на главы ----------------------------------------------------------

/** Заголовок главы после нормализации (пробелы, хвостовые точки, лимит 200). */
function cleanHeadingTitle(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/\.+$/, '').trim();
  if (t.length > 200) t = t.slice(0, 200);
  return t;
}

function isAllCapsLine(line) {
  if (line.length < 4 || line.length > 80) return false;
  const letters = line.match(/[А-Яа-яЁёA-Za-z]/g);
  if (!letters || letters.length < 3) return false;
  if (/[а-яёЁa-z]/.test(line)) return false; // есть строчные — это не заголовок
  if (/[!?]/.test(line)) return false; // восклицания/вопросы — скорее всего текст или диалог
  return true;
}

/**
 * Распознавание заголовка главы в строке. Возвращает очищенный заголовок
 * или null. Правила (ПЛАН §3 WP11): «Глава N»/«Chapter N» (цифры, римские
 * цифры, слова), «Пролог»/«Эпилог», markdown #/##, строки ЗАГЛАВНЫМИ,
 * нумерованные заголовки («1. Название», «2) Название»).
 * @param {string} rawLine
 * @returns {string | null}
 */
function detectChapterHeading(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || line.length > 200) return null;

  // 1) Markdown-заголовки # / ##
  let m = line.match(/^#{1,2}\s+(.+?)\s*#*$/);
  if (m && m[1].trim()) return cleanHeadingTitle(m[1]);

  // 2) «Глава N» / «Chapter N» / «Глава»
  // (?![а-яА-ЯёЁa-zA-Z]) вместо \b: в JS \b не работает с кириллицей (не ASCII-\w),
  // поэтому «Главная» не должно считаться заголовком главы.
  m = line.match(/^(?:глава|chapter)(?![а-яА-ЯёЁa-zA-Z])\s*([.:—–-]?\s*(.*))?$/i);
  if (m) {
    const rest = String(m[2] || '').trim();
    if (!rest) return cleanHeadingTitle(line);
    // После номера — только optional-разделитель и подзаголовок, больше ничего:
    // «Глава 1. Начало» — заголовок; «Глава 1 уже прочитана» — обычный текст.
    if (/^([0-9]+|[ivxlcdm]+|[а-яА-ЯёЁ]+)\s*(?:[.:—–-]\s*.*)?$/i.test(rest) && rest.length <= 160) {
      return cleanHeadingTitle(line);
    }
    return null;
  }

  // 3) «Пролог» / «Эпилог» (возможно с коротким подзаголовком без знаков
  // препинания предложения — иначе это обычное предложение, а не заголовок)
  m = line.match(/^(пролог|эпилог)(?![а-яА-ЯёЁa-zA-Z])\s*[:.—–-]?\s*(.*)$/i);
  if (m && line.length <= 120) {
    const rest = String(m[2] || '').trim();
    if (!rest) return cleanHeadingTitle(line);
    if (rest.length <= 40 && !/[,.!?;:]/.test(rest)) return cleanHeadingTitle(line);
    return null;
  }

  // 4) Нумерованные заголовки: «1. Название», «2) Название»
  m = line.match(/^(\d{1,3})[.)]\s+(\S.*)$/);
  if (m) {
    const rest = m[2].trim();
    if (rest.length <= 80 && /^[А-ЯA-ZЁЇІЄҐ«"„—–\d]/.test(rest) && !/[!?]$/.test(rest)) {
      return cleanHeadingTitle(line);
    }
    return null;
  }

  // 5) Строки ЗАГЛАВНЫМИ
  if (isAllCapsLine(line)) return cleanHeadingTitle(line);

  return null;
}

/**
 * Разбиение текста на главы по заголовкам. Текст до первого заголовка —
 * отдельная глава «Начало» (если непустой). Заголовки не найдены → [].
 * @param {string} text
 * @returns {{ title: string, text: string }[]}
 */
function splitChapters(text) {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  if (!s.trim()) return [];
  const lines = s.split('\n');
  const marks = [];
  for (let i = 0; i < lines.length; i++) {
    const t = detectChapterHeading(lines[i]);
    if (t) marks.push({ i, title: t });
  }
  if (!marks.length) return [];
  const chapters = [];
  if (marks[0].i > 0) {
    const pre = lines.slice(0, marks[0].i).join('\n').trim();
    if (pre) chapters.push({ title: 'Начало', text: pre });
  }
  for (let k = 0; k < marks.length; k++) {
    const start = marks[k].i;
    const end = k + 1 < marks.length ? marks[k + 1].i : lines.length;
    const body = lines.slice(start + 1, end).join('\n').trim();
    chapters.push({ title: marks[k].title, text: body });
  }
  return chapters;
}

/** Предпросмотр разбиения для шага 3 (с доводкой в UI). */
function splitForPreview(bookId) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const text = getImportedText(bid);
  return splitChapters(text).map((c, i) => ({
    index: i,
    title: c.title,
    text: c.text,
    chars: c.text.trim().length,
    words: structure.countWords(c.text),
    preview: clip(c.text.trim().replace(/\n+/g, ' '), 200)
  }));
}

/**
 * Бэкап сцен книги (или выбранных глав) в meta перед деструктивной заменой.
 * scene_version не используем: scene_id имеет ON DELETE CASCADE — версии
 * исчезли бы вместе с удаляемыми сценами (см. шапку модуля, отступление).
 */
function backupScenes(bid, reason, chapterIds = null) {
  let sql = `SELECT c.title AS chapter_title, s.title AS scene_title,
                    s.content_json, s.content_text
               FROM scene s JOIN chapter c ON c.id = s.chapter_id
              WHERE c.book_id = ?`;
  const args = [bid];
  if (Array.isArray(chapterIds) && chapterIds.length) {
    sql += ` AND c.id IN (${chapterIds.map(() => '?').join(',')})`;
    args.push(...chapterIds.map(Number));
  }
  sql += ' ORDER BY s.chapter_id, s.sort_order, s.id';
  const rows = dbh.prepare(sql).all(...args);
  if (!rows.length) return;
  metaSet(backupKey(bid), JSON.stringify({ savedAt: new Date().toISOString(), reason, scenes: rows }));
}

/**
 * Применение глав (шаг 3): каждая глава → одна сцена с текстом главы.
 * Глава требует act (act_id NOT NULL), act — plotline: главы кладём в
 * «Основная линия» + «Акт 1» (создаём при отсутствии, переиспользуем если
 * уже есть). При replace=true существующая структура глав сначала бэкапится,
 * затем удаляются ВСЕ АКТЫ (каскад: главы → сцены). Сюжетные линии
 * СОХРАНЯЮТСЯ: это сущности базы знаний (черновик шага 2 / работа автора),
 * а не структура глав (фикс п.24 хэндофа — ранее замена удаляла и линии).
 * @param {number} bookId
 * @param {{ title: string, text: string }[]} chaptersInput
 * @param {boolean} replace
 */
function applyChapters(bookId, chaptersInput, replace = false) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const list = Array.isArray(chaptersInput) ? chaptersInput : [];
  if (!list.length) throw new Error('Список глав пуст — вернитесь к предпросмотру и добавьте главы');
  const cleaned = list.map((c, i) => ({
    title: String((c && c.title) || '').trim() || `Глава ${i + 1}`,
    text: String((c && c.text) || '')
  }));
  const job = startJob(bid, 3, (getImportInfo(bid) || {}).sourcePath || null);
  try {
    const counts = structureCounts(bid);
    // Фикс п.24: подтверждение замены нужно только при наличии структуры ГЛАВ
    // (акты/главы). Сами по себе сюжетные линии (черновик шага 2 / авторские)
    // заменой не требуются и при замене СОХРАНЯЮТСЯ.
    const hasStructure = counts.chapters > 0 || counts.acts > 0;
    let replaced = false;
    if (hasStructure && !replace) {
      throw new Error('В книге уже есть структура — подтвердите замену существующей структуры');
    }
    if (hasStructure && replace) {
      backupScenes(bid, 'Бэкап перед заменой структуры (шаг 3 импорта)');
      // Удаляем только структуру глав (акты → главы → сцены); линии не трогаем.
      const actIds = dbh.prepare('SELECT id FROM act WHERE book_id = ?').all(bid).map((r) => r.id);
      for (const aid of actIds) structure.deleteAct(aid);
      replaced = true;
    }
    // Контейнер глав: переиспользуем «Основная линия», если она уже есть
    // (иначе повторная замена плодила бы дубли), иначе создаём.
    const mainPlot = dbh
      .prepare("SELECT id FROM plotline WHERE book_id = ? AND name = 'Основная линия' ORDER BY sort_order, id LIMIT 1")
      .get(bid);
    const plotline = mainPlot || structure.createPlotline(bid, 'Основная линия', '');
    const act = structure.createAct(plotline.id, 'Акт 1');
    let scenes = 0;
    for (const ch of cleaned) {
      const chapter = structure.createChapter(act.id, ch.title, '');
      const scene = structure.createScene(chapter.id, ch.title, '');
      structure.saveScene(scene.id, aiCore.textToTipTapJson(ch.text), ch.text);
      scenes++;
    }
    finishJob(job.id, 'done');
    // plotlines: число сюжетных линий на момент начала операции — все они
    // сохранены (фикс п.24); UI использует это для прозрачного отчёта.
    return { chapters: cleaned.length, scenes, replaced, plotlines: counts.plotlines };
  } catch (e) {
    finishJob(job.id, 'error');
    throw e;
  }
}

// --- Шаг 4: разбивка глав на сцены -------------------------------------------------------

function chapterText(chapterId) {
  const rows = dbh
    .prepare('SELECT content_text FROM scene WHERE chapter_id = ? ORDER BY sort_order, id')
    .all(Number(chapterId));
  return rows
    .map((r) => String(r.content_text || ''))
    .filter((t) => t.trim())
    .join('\n\n');
}

/** Нормализация списка сцен из ответа модели. */
function normalizeSceneList(raw) {
  const arr = Array.isArray(raw && raw.scenes) ? raw.scenes : [];
  return arr
    .slice(0, 60)
    .map((sc) => ({
      title: normStr(sc && sc.title, 200),
      synopsis: normStr(sc && sc.synopsis, 2000),
      plotline: normStr(sc && sc.plotline, 200),
      startText: normStr(sc && sc.startText, 200)
    }))
    .filter((sc) => sc.title || sc.synopsis || sc.startText);
}

/** Цитата → regex с гибкими пробелами (для поиска границ сцен). */
function quoteToRegex(q) {
  const parts = String(q || '').split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const esc = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  try {
    return new RegExp(esc.join('\\s+'), 'g');
  } catch {
    return null;
  }
}

/**
 * Распределение текста главы по сценам по границам startText.
 * Первая сцена всегда начинается с начала главы (текст главы начинается
 * с неё; возможное вступление попадает в первую сцену — текст не теряется).
 * Границы ищутся последовательно (каждая следующая — только после найденной
 * предыдущей), поэтому порядок сцен в тексте сохраняется. Найденная граница
 * тянет сцену до следующей границы или до конца текста. Граница не найдена →
 * пустая сцена + предупреждение.
 * @returns {string[]} тексты сцен (в порядке входа)
 */
function distributeText(fullText, scenes, warnings, chapterTitle) {
  const texts = new Array(scenes.length).fill('');
  const src = String(fullText || '');
  if (!src.trim() || !scenes.length) return texts;
  const found = [-1]; // found[i] — позиция начала сцены i (-1 не найдена)
  let from = 0;
  for (let i = 1; i < scenes.length; i++) {
    const q = String(scenes[i].startText || '').trim();
    const re = q ? quoteToRegex(q) : null;
    if (!re) {
      found.push(-1);
      warnings.push(
        `Глава «${chapterTitle}»: у сцены «${clip(scenes[i].title || String(i + 1), 40)}» нет распознанного начала текста`
      );
      continue;
    }
    re.lastIndex = from;
    const m = re.exec(src);
    if (m) {
      found.push(m.index);
      from = m.index + Math.min(q.length, m[0].length);
    } else {
      found.push(-1);
      warnings.push(
        `Глава «${chapterTitle}»: начало сцены «${clip(q, 40)}» не найдено в тексте главы`
      );
    }
  }
  for (let i = 0; i < scenes.length; i++) {
    if (i === 0) {
      const next = found.slice(1).find((p) => p >= 0);
      texts[0] = src.slice(0, next !== undefined ? next : src.length).trim();
    } else if (found[i] >= 0) {
      let next = -1;
      for (let j = i + 1; j < scenes.length; j++) {
        if (found[j] > found[i]) {
          next = found[j];
          break;
        }
      }
      texts[i] = src.slice(found[i], next >= 0 ? next : src.length).trim();
    }
    // found[i] < 0 → сцена остаётся пустой (предупреждение выше)
  }
  return texts;
}

/**
 * Шаг 4, фаза предпросмотра: ИИ разбивает выбранные главы на сцены.
 * Возвращает предложения (в БД ничего не пишется). Ошибка на главе →
 * предупреждение, остальные главы обрабатываются.
 * @param {number} bookId
 * @param {number[]} chapterIds
 */
async function runStep4(bookId, chapterIds) {
  requireReady();
  const bid = requireBook(Number(bookId));
  if (activeRuns.has(bid)) {
    throw new Error('Другая ИИ-операция уже выполняется — дождитесь завершения или остановите её');
  }
  const ids = (Array.isArray(chapterIds) ? chapterIds : [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) throw new Error('Выберите хотя бы одну главу');
  const counts = structureCounts(bid);
  if (!counts.chapters) throw new Error('В книге нет глав — выполните шаг 3');

  const ctrl = new AbortController();
  activeRuns.set(bid, { ctrl, step: 4 });
  const warnings = [];
  const proposals = [];
  let rp = null;
  let model = '';
  let usageLogged = false;
  try {
    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);
    const streamOpts = {
      provider: rp.provider,
      apiKey: rp.apiKey,
      baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
      model,
      reasoningLevel: rp.cfg.reasoning_level,
      signal: ctrl.signal
    };
    const plotlines = dbh
      .prepare('SELECT name FROM plotline WHERE book_id = ? ORDER BY sort_order, id')
      .all(bid);
    const linesText = plotlines.length
      ? plotlines.map((p) => `- ${p.name}`).join('\n')
      : '(событий нет — оставляйте plotline пустой)';
    const chapters = dbh
      .prepare('SELECT id, title FROM chapter WHERE book_id = ? ORDER BY sort_order, id')
      .all(bid);
    const byId = new Map(chapters.map((c) => [c.id, c]));

    let done = 0;
    for (const id of ids) {
      if (ctrl.signal.aborted) throw abortError();
      done++;
      sendToWindow('import:progress', {
        bookId: bid,
        step: 4,
        phase: 'chapter',
        current: done,
        total: ids.length
      });
      const ch = byId.get(id);
      if (!ch) {
        warnings.push(`Глава ${id} не найдена — пропущена`);
        continue;
      }
      const text = chapterText(ch.id);
      if (!text.trim()) {
        warnings.push(`Глава «${ch.title}»: нет текста — пропущена`);
        continue;
      }
      let clipped = text;
      if (text.length > MAX_CHAPTER_TEXT) {
        clipped = text.slice(0, MAX_CHAPTER_TEXT);
        warnings.push(
          `Глава «${ch.title}»: текст длиннее ${MAX_CHAPTER_TEXT} знаков — разбивался по первой части`
        );
      }
      const task = promptsRepo.render('import_scenes_task', {
        'глава': ch.title,
        'текст главы': clipped,
        'линии': linesText
      });
      const logIt = (messages, res, ok) => {
        logUsage(bid, rp, model, messages, res, ok);
        usageLogged = true;
      };
      const raw = await chatJsonOnce(streamOpts, task, RETRY_HINT_SCENES, logIt);
      if (!raw) {
        warnings.push(`Глава «${ch.title}»: модель не вернула корректный JSON — глава пропущена`);
        continue;
      }
      const scenes = normalizeSceneList(raw);
      if (!scenes.length) {
        warnings.push(`Глава «${ch.title}»: сцены не распознаны — глава пропущена`);
        continue;
      }
      proposals.push({ chapterId: ch.id, chapterTitle: ch.title, scenes });
    }
    if (ctrl.signal.aborted) throw abortError();
    return { proposals, warnings };
  } catch (e) {
    const aborted = isAbort(ctrl, e);
    if (!usageLogged) {
      aiSettings.logUsage({
        bookId: bid,
        subsystem: 'import',
        provider: (rp && rp.provider) || 'openrouter',
        model: model || '',
        promptTokens: 0,
        completionTokens: 0,
        ok: aborted
      });
    }
    if (aborted) throw new Error('Разбивка на сцены остановлена');
    throw e;
  } finally {
    activeRuns.delete(bid);
  }
}

/**
 * Шаг 4, фаза применения: создание сцен внутри глав по предложениям
 * (после подтверждения автора). Сцены глав бэкапятся и заменяются.
 * @param {number} bookId
 * @param {{ chapterId: number, scenes: object[] }[]} proposalsInput
 */
function applyScenes(bookId, proposalsInput) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const list = Array.isArray(proposalsInput) ? proposalsInput : [];
  if (!list.length) throw new Error('Нечего применять — список предложений пуст');
  const job = startJob(bid, 4, (getImportInfo(bid) || {}).sourcePath || null);
  const warnings = [];
  let chaptersApplied = 0;
  let scenesCreated = 0;
  try {
    const chapterIds = list.map((p) => Number(p && p.chapterId)).filter((n) => Number.isFinite(n) && n > 0);
    backupScenes(bid, 'Бэкап перед разбивкой на сцены (шаг 4 импорта)', chapterIds);
    for (const p of list) {
      const ch = dbh
        .prepare('SELECT id, title FROM chapter WHERE id = ? AND book_id = ?')
        .get(Number(p && p.chapterId), bid);
      if (!ch) {
        warnings.push(`Глава ${p && p.chapterId} не найдена — пропущена`);
        continue;
      }
      const scenes = normalizeSceneList(p);
      if (!scenes.length) {
        warnings.push(`Глава «${ch.title}»: сцены не распознаны — пропущена`);
        continue;
      }
      const fullText = chapterText(ch.id);
      const oldScenes = dbh
        .prepare('SELECT id FROM scene WHERE chapter_id = ? ORDER BY sort_order, id')
        .all(ch.id);
      for (const os of oldScenes) structure.deleteScene(os.id);
      const ranges = distributeText(fullText, scenes, warnings, ch.title);
      scenes.forEach((sc, i) => {
        const text = ranges[i] || '';
        const scene = structure.createScene(ch.id, sc.title || `Сцена ${i + 1}`, sc.synopsis);
        structure.saveScene(scene.id, aiCore.textToTipTapJson(text), text);
        scenesCreated++;
      });
      chaptersApplied++;
    }
    finishJob(job.id, 'done');
    metaSet(scenesAppliedKey(bid), new Date().toISOString());
    return { chapters: chaptersApplied, scenes: scenesCreated, warnings };
  } catch (e) {
    finishJob(job.id, 'error');
    throw e;
  }
}

// --- Состояние вкладки -------------------------------------------------------------------

/** Состояние мастера импорта для вкладки: журнал, черновик, счётчики. */
function getState(bookId) {
  requireReady();
  const bid = requireBook(Number(bookId));
  const textMeta = metaGet(textKey(bid));
  const info = getImportInfo(bid);
  const draft = getDraft(bid);
  let draftSummaryData = null;
  if (draft) {
    try {
      draftSummaryData = draftSummary(draft);
    } catch {
      draftSummaryData = null;
    }
  }
  let counts = { plotlines: 0, acts: 0, chapters: 0, scenes: 0 };
  try {
    counts = structureCounts(bid);
  } catch {
    /* книга могла быть удалена */
  }
  return {
    bookId: bid,
    jobs: getJobs(bid),
    hasText: !!(textMeta && String(textMeta).trim()),
    chars: textMeta ? String(textMeta).length : 0,
    info: info || null,
    hasDraft: !!draft,
    draft: draftSummaryData,
    draftAppliedAt: draft ? draft.appliedAt || null : null,
    scenesAppliedAt: metaGet(scenesAppliedKey(bid)) || null,
    counts
  };
}

// --- IPC -----------------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('import:pick-file', () => pickImportFile());
  ipcMain.handle('import:import-text', (_e, bookId, filePath) => importText(bookId, filePath));
  ipcMain.handle('import:get-state', (_e, bookId) => getState(bookId));
  ipcMain.handle('import:estimate', (_e, bookId) => estimateAnalysis(bookId));
  // WP-A: какой провайдер будет выполнять задачи анализа (для отображения
  // во вкладке импорта до запуска).
  ipcMain.handle('import:task-provider', () => aiCore.taskProviderInfo());
  ipcMain.handle('import:analyze', (_e, bookId, opts) => startAnalysis(bookId, opts));
  ipcMain.handle('import:cancel', (_e, bookId) => cancelRun(bookId));
  ipcMain.handle('import:get-draft', (_e, bookId) => getDraft(bookId));
  // '[v10] Копирование карточек (решение №30)': сопоставление черновика с книгой/циклом.
  ipcMain.handle('import:draft-matches', (_e, bookId) => draftMatches(bookId));
  ipcMain.handle('import:apply-draft', (_e, bookId, selection) => applyDraft(bookId, selection));
  ipcMain.handle('import:split-chapters', (_e, bookId) => splitForPreview(bookId));
  ipcMain.handle('import:apply-chapters', (_e, bookId, chapters, replace) =>
    applyChapters(bookId, chapters, replace)
  );
  ipcMain.handle('import:propose-scenes', (_e, bookId, chapterIds) => runStep4(bookId, chapterIds));
  ipcMain.handle('import:apply-scenes', (_e, bookId, proposals) => applyScenes(bookId, proposals));
}

module.exports = {
  configure,
  registerIpc,
  // Шаг 1
  importText,
  pickImportFile,
  // Шаг 2
  estimateAnalysis,
  startAnalysis,
  analyzeBook,
  cancelRun,
  // Черновик
  getDraft,
  draftMatches,
  applyDraft,
  // Шаг 3
  splitChapters,
  splitForPreview,
  applyChapters,
  detectChapterHeading,
  // Шаг 4
  runStep4,
  applyScenes,
  // Состояние
  getState,
  getImportedText,
  // Парсеры и утилиты (для smoke-тестов)
  detectEncoding,
  readTextFile,
  parseDocx,
  unzipEntry,
  chunkText,
  buildAnalysisUnits,
  textFingerprint,
  packIntoGroups,
  distributeText,
  quoteToRegex,
  normalizeAnalysis,
  normalizeSceneList,
  CHUNK_SIZE,
  MIN_TEXT_CHARS,
  MAX_TEXT_CHARS,
  REDUCE_MAX_JSON,
  REDUCE_MAX_TOKENS,
  COMPLETENESS_MIN_CHARS
};