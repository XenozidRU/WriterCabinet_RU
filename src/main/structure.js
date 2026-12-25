'use strict';
// ============================================================================
// Репозиторий «Структура и сцены» — WP3 (ТЗ 5.1.5, 5.1.8, план фаза 1).
//
// Иерархия: сюжетная линия → акт → глава → сцена; ключевые точки («вехи»)
// привязаны к сюжетной линии и размещаются внутри главы (key_point.chapter_id).
// Текст сцены хранится двойным образом (решение схемы №5): TipTap JSON
// (content_json) + обычный текст (content_text) для поиска, счётчиков и
// будущего экспорта. word_count поддерживает приложение (решение схемы №3):
// слова сцены считаются при сохранении, word_count главы — сумма по сценам.
//
// Версионирование сцен (scene_version, ТЗ 5.1.8 / 8.2): снимок сохраняется
// явно («Сохранить версию») и автоматически перед откатом (origin='restore').
//
// Любое изменение структуры «трогает» book.updated_at (триггер trg_book_touch
// и явный touchBook), чтобы сортировка библиотеки и «Продолжить» работали.
//
// Модуль не требует electron на уровне импорта — usable из тестовых скриптов
// (scripts/smoke-structure.mjs).
// ============================================================================

const MAX_NAME = 200; // названия линий/актов/глав/сцен/вех
const MAX_TEXT = 5000; // описания и синопсисы

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** Хуки WP5: {onSceneSaved(sceneId, bookId), onSceneDeleted(sceneId, bookId)} —
 *  используются RAG-переиндексацией (ai/index.js). WP14: onChaptersDeleting
 *  ([chapterIds]) — вызывается ДО каскадного удаления глав (аудиослой чистит
 *  файлы их ассетов, пока строки audio_asset ещё читаемы). Ошибки хуков не
 *  должны ронять сохранение сцены. */
let hooks = {};

function configure({ db, onSceneSaved, onSceneDeleted, onChaptersDeleting }) {
  dbh = db;
  hooks = { onSceneSaved, onSceneDeleted, onChaptersDeleting };
}

function fireHook(name, ...args) {
  const fn = hooks[name];
  if (typeof fn !== 'function') return;
  try {
    fn(...args);
  } catch (e) {
    console.error(`structure: хук ${name} завершился ошибкой:`, e.message);
  }
}

function requireReady() {
  if (!dbh) throw new Error('Структура ещё не настроена (structure.configure)');
}

// --- Вспомогательные ---------------------------------------------------------

function cleanName(value, what) {
  const t = String(value ?? '').trim();
  if (!t) throw new Error(`${what}: укажите название`);
  if (t.length > MAX_NAME) throw new Error(`${what}: название длиннее ${MAX_NAME} символов`);
  return t;
}

function optionalName(value, what) {
  const t = String(value ?? '').trim();
  if (t.length > MAX_NAME) throw new Error(`${what}: название длиннее ${MAX_NAME} символов`);
  return t;
}

function cleanText(value, what) {
  const t = String(value ?? '');
  if (t.length > MAX_TEXT) throw new Error(`${what}: текст длиннее ${MAX_TEXT} символов`);
  return t.trim();
}

/** Слова в тексте (пробельно-разделительный подсчёт; пусто → 0). */
function countWords(text) {
  const t = String(text ?? '').trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

function getBook(id) {
  return dbh.prepare('SELECT id FROM book WHERE id = ?').get(Number(id)) ?? null;
}

// '[v9] Серийная база знаний': проверка серии.
function getSeries(id) {
  return dbh.prepare('SELECT id FROM series WHERE id = ?').get(Number(id)) ?? null;
}

function touchBook(bookId) {
  if (!bookId) return;
  // Триггер trg_book_touch сам обновит updated_at при любом UPDATE книги.
  dbh.prepare('UPDATE book SET title = title WHERE id = ?').run(bookId);
}

/** book_id для узла-родителя переупорядочивания. */
function bookIdOfParent(kind, parentId) {
  switch (kind) {
    case 'plotline':
      return Number(parentId); // родитель — сама книга
    case 'act':
      return dbh.prepare('SELECT book_id FROM plotline WHERE id = ?').get(parentId)?.book_id ?? null;
    case 'chapter':
      return dbh.prepare('SELECT book_id FROM act WHERE id = ?').get(parentId)?.book_id ?? null;
    case 'scene':
    case 'key_point':
      return dbh.prepare('SELECT book_id FROM chapter WHERE id = ?').get(parentId)?.book_id ?? null;
    default:
      return null;
  }
}

/** Пересчёт word_count главы = сумма word_count её сцен. */
function recalcChapterWords(chapterId) {
  dbh
    .prepare(
      `UPDATE chapter
          SET word_count = (SELECT COALESCE(SUM(word_count), 0) FROM scene WHERE scene.chapter_id = chapter.id)
        WHERE id = ?`
    )
    .run(chapterId);
}

function nextSortOrder(table, parentColumn, parentId) {
  const row = dbh
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM ${table} WHERE ${parentColumn} = ?`)
    .get(parentId);
  return row.next;
}

// --- Дерево структуры ----------------------------------------------------------

/**
 * Полное дерево книги для вкладки «Структура»: сюжетные линии → акты → главы
 * → сцены (+ ключевые точки внутри глав). Text сцен не отдаётся — только
 * превью (первые 80 знаков) и счётчики.
 */
function getBookStructure(bookId) {
  requireReady();
  const bid = Number(bookId);
  if (!getBook(bid)) throw new Error('Книга не найдена');

  const plotlines = dbh
    .prepare(
      `SELECT id, name, description, sort_order
         FROM plotline WHERE book_id = ?
        ORDER BY sort_order ASC, id ASC`
    )
    .all(bid);
  const acts = dbh
    .prepare(
      `SELECT id, plotline_id, name, sort_order
         FROM act WHERE book_id = ?
        ORDER BY sort_order ASC, id ASC`
    )
    .all(bid);
  const chapters = dbh
    .prepare(
      `SELECT c.id, c.act_id, c.title, c.synopsis, c.word_count, c.sort_order,
              (SELECT COUNT(*) FROM scene WHERE scene.chapter_id = c.id) AS scene_count,
              (SELECT COALESCE(SUM(LENGTH(scene.content_text)), 0) FROM scene WHERE scene.chapter_id = c.id) AS char_count
         FROM chapter c
        WHERE c.book_id = ?
        ORDER BY c.sort_order ASC, c.id ASC`
    )
    .all(bid);
  const scenes = dbh
    .prepare(
      `SELECT s.id, s.chapter_id, s.title, s.synopsis, s.word_count, s.sort_order, s.updated_at,
              LENGTH(s.content_text) AS char_count,
              TRIM(SUBSTR(s.content_text, 1, 80)) AS preview
         FROM scene s
         JOIN chapter c ON c.id = s.chapter_id
        WHERE c.book_id = ?
        ORDER BY s.sort_order ASC, s.id ASC`
    )
    .all(bid);
  const keyPoints = dbh
    .prepare(
      `SELECT kp.id, kp.chapter_id, kp.plotline_id, p.name AS plotline_name,
              kp.title, kp.description, kp.sort_order
         FROM key_point kp
         JOIN plotline p ON p.id = kp.plotline_id
        WHERE kp.book_id = ?
        ORDER BY kp.sort_order ASC, kp.id ASC`
    )
    .all(bid);

  const actsByPlotline = new Map();
  for (const a of acts) {
    if (!actsByPlotline.has(a.plotline_id)) actsByPlotline.set(a.plotline_id, []);
    actsByPlotline.get(a.plotline_id).push({ ...a, chapters: [] });
  }
  const chaptersByAct = new Map();
  for (const c of chapters) {
    if (!chaptersByAct.has(c.act_id)) chaptersByAct.set(c.act_id, []);
    chaptersByAct.get(c.act_id).push({ ...c, scenes: [], key_points: [] });
  }
  const scenesByChapter = new Map();
  for (const s of scenes) {
    if (!scenesByChapter.has(s.chapter_id)) scenesByChapter.set(s.chapter_id, []);
    scenesByChapter.get(s.chapter_id).push(s);
  }
  const keyPointsByChapter = new Map();
  for (const k of keyPoints) {
    if (!keyPointsByChapter.has(k.chapter_id)) keyPointsByChapter.set(k.chapter_id, []);
    keyPointsByChapter.get(k.chapter_id).push(k);
  }
  for (const ch of chapters) {
    const target = chaptersByAct.get(ch.act_id)?.find((x) => x.id === ch.id);
    if (target) {
      target.scenes = scenesByChapter.get(ch.id) ?? [];
      target.key_points = keyPointsByChapter.get(ch.id) ?? [];
    }
  }
  for (const a of acts) {
    const target = actsByPlotline.get(a.plotline_id)?.find((x) => x.id === a.id);
    if (target) {
      target.chapters = chaptersByAct.get(a.id) ?? [];
    }
  }
  const result = plotlines.map((p) => ({
    ...p,
    acts: actsByPlotline.get(p.id) ?? []
  }));

  return { plotlines: result };
}

// --- События (пользовательское название сущности plotline, решение №30) ------

function createPlotline(bookId, name, description) {
  requireReady();
  const bid = Number(bookId);
  if (!getBook(bid)) throw new Error('Книга не найдена');
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM plotline WHERE book_id = ?').get(bid).c;
  const title = optionalName(name, 'Событие') || `Событие ${count + 1}`;
  const desc = cleanText(description, 'Описание');
  const info = dbh
    .prepare('INSERT INTO plotline (book_id, name, description, sort_order) VALUES (?, ?, ?, ?)')
    .run(bid, title, desc, nextSortOrder('plotline', 'book_id', bid));
  touchBook(bid);
  return dbh.prepare('SELECT id, name, description, sort_order FROM plotline WHERE id = ?').get(info.lastInsertRowid);
}

function updatePlotline(id, name, description) {
  requireReady();
  const existing = dbh.prepare('SELECT * FROM plotline WHERE id = ?').get(Number(id));
  if (!existing) throw new Error('Событие не найдено');
  dbh
    .prepare('UPDATE plotline SET name = ?, description = ? WHERE id = ?')
    .run(cleanName(name, 'Событие'), cleanText(description, 'Описание'), existing.id);
  touchBook(existing.book_id);
  return dbh
    .prepare('SELECT id, name, description, sort_order FROM plotline WHERE id = ?')
    .get(existing.id);
}

function deletePlotline(id) {
  requireReady();
  const pid = Number(id);
  const row = dbh.prepare('SELECT book_id FROM plotline WHERE id = ?').get(pid);
  if (!row) throw new Error('Событие не найдено');
  // WP14: до каскада собираем главы линии — хук чистит их аудио-файлы.
  const chIds = dbh
    .prepare('SELECT c.id FROM chapter c JOIN act a ON c.act_id = a.id WHERE a.plotline_id = ?')
    .all(pid)
    .map((r) => r.id);
  fireHook('onChaptersDeleting', chIds);
  // Каскад: акты → главы → сцены → версии; ключевые точки этой линии.
  dbh.prepare('DELETE FROM plotline WHERE id = ?').run(pid);
  touchBook(row.book_id);
}

// --- '[v9] Серийная база знаний: сюжетные линии серии ------------------------------
// Серийная линия не имеет актов/глав/сцен (это сквозная линия цикла): только
// название + описание. Попадает в контекст ИИ всех книг серии.

function listSeriesPlotlines(seriesId) {
  requireReady();
  const sid = Number(seriesId);
  if (!getSeries(sid)) throw new Error('Серия не найдена');
  return dbh
    .prepare('SELECT id, series_id, name, description, sort_order FROM plotline WHERE series_id = ? ORDER BY sort_order, id')
    .all(sid);
}

function createSeriesPlotline(seriesId, name, description) {
  requireReady();
  const sid = Number(seriesId);
  if (!getSeries(sid)) throw new Error('Серия не найдена');
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM plotline WHERE series_id = ?').get(sid).c;
  const title = optionalName(name, 'Событие цикла') || `Событие ${count + 1}`;
  const desc = cleanText(description, 'Описание');
  const info = dbh
    .prepare('INSERT INTO plotline (series_id, name, description, sort_order) VALUES (?, ?, ?, ?)')
    .run(sid, title, desc, nextSortOrder('plotline', 'series_id', sid));
  return dbh
    .prepare('SELECT id, series_id, name, description, sort_order FROM plotline WHERE id = ?')
    .get(info.lastInsertRowid);
}

// --- Копирование событий между областями (решение №30, 26.12.2026) -----------
// Копия события (линии) — независимая строка в целевой области: название +
// описание. У копии в цикле актов/глав/сцен нет (серийная линия — сквозная),
// у копии в книге акты заводятся вручную. Копирование — только между книгой
// и ЕЁ серией; событие с тем же именем в целевой области — ошибка.

function normKey(value) {
  return String(value ?? '')
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Книжное событие (линия) → копия в серию (сквозное событие цикла). */
function copyPlotlineToSeries(plotlineId) {
  requireReady();
  const pl = dbh.prepare('SELECT * FROM plotline WHERE id = ?').get(Number(plotlineId));
  if (!pl) throw new Error('Событие не найдено');
  if (pl.series_id != null) throw new Error('Событие уже относится к циклу');
  const book = dbh.prepare('SELECT id, series_id FROM book WHERE id = ?').get(pl.book_id);
  if (!book || book.series_id == null) throw new Error('Книга не входит в цикл');
  const dup = dbh
    .prepare('SELECT id, name FROM plotline WHERE series_id = ?')
    .all(book.series_id)
    .find((r) => normKey(r.name) === normKey(pl.name));
  if (dup) throw new Error(`В цикле уже есть событие «${pl.name}»`);
  const info = dbh
    .prepare('INSERT INTO plotline (series_id, name, description, sort_order) VALUES (?, ?, ?, ?)')
    .run(book.series_id, pl.name, pl.description, nextSortOrder('plotline', 'series_id', book.series_id));
  return dbh
    .prepare('SELECT id, series_id, name, description, sort_order FROM plotline WHERE id = ?')
    .get(info.lastInsertRowid);
}

/** Серийное событие (линия) → копия в книгу цикла. */
function copySeriesPlotlineToBook(plotlineId, bookId) {
  requireReady();
  const pl = dbh.prepare('SELECT * FROM plotline WHERE id = ?').get(Number(plotlineId));
  if (!pl) throw new Error('Событие не найдено');
  if (pl.series_id == null) throw new Error('Событие уже относится к книге');
  const book = dbh.prepare('SELECT id, series_id FROM book WHERE id = ?').get(Number(bookId));
  if (!book) throw new Error('Книга не найдена');
  if (book.series_id !== pl.series_id) throw new Error('Книга не входит в цикл этого события');
  const dup = dbh
    .prepare('SELECT id, name FROM plotline WHERE book_id = ?')
    .all(book.id)
    .find((r) => normKey(r.name) === normKey(pl.name));
  if (dup) throw new Error(`В книге уже есть событие «${pl.name}»`);
  const info = dbh
    .prepare('INSERT INTO plotline (book_id, name, description, sort_order) VALUES (?, ?, ?, ?)')
    .run(book.id, pl.name, pl.description, nextSortOrder('plotline', 'book_id', book.id));
  touchBook(book.id);
  return dbh
    .prepare('SELECT id, name, description, sort_order FROM plotline WHERE id = ?')
    .get(info.lastInsertRowid);
}

// --- Акты ------------------------------------------------------------------------

function createAct(plotlineId, name) {
  requireReady();
  const pl = dbh.prepare('SELECT * FROM plotline WHERE id = ?').get(Number(plotlineId));
  if (!pl) throw new Error('Событие не найдено');
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM act WHERE plotline_id = ?').get(pl.id).c;
  const title = optionalName(name, 'Акт') || `Акт ${count + 1}`;
  const info = dbh
    .prepare('INSERT INTO act (book_id, plotline_id, name, sort_order) VALUES (?, ?, ?, ?)')
    .run(pl.book_id, pl.id, title, nextSortOrder('act', 'plotline_id', pl.id));
  touchBook(pl.book_id);
  return dbh.prepare('SELECT id, plotline_id, name, sort_order FROM act WHERE id = ?').get(info.lastInsertRowid);
}

function updateAct(id, name) {
  requireReady();
  const existing = dbh.prepare('SELECT * FROM act WHERE id = ?').get(Number(id));
  if (!existing) throw new Error('Акт не найден');
  dbh.prepare('UPDATE act SET name = ? WHERE id = ?').run(cleanName(name, 'Акт'), existing.id);
  touchBook(existing.book_id);
  return dbh.prepare('SELECT id, plotline_id, name, sort_order FROM act WHERE id = ?').get(existing.id);
}

function deleteAct(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM act WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Акт не найден');
  // WP14: до каскада собираем главы акта — хук чистит их аудио-файлы.
  const chIds = dbh.prepare('SELECT id FROM chapter WHERE act_id = ?').all(row.id).map((r) => r.id);
  fireHook('onChaptersDeleting', chIds);
  dbh.prepare('DELETE FROM act WHERE id = ?').run(row.id); // каскад: главы → сцены
  touchBook(row.book_id);
}

// --- Главы ------------------------------------------------------------------------

function createChapter(actId, title, synopsis) {
  requireReady();
  const act = dbh.prepare('SELECT * FROM act WHERE id = ?').get(Number(actId));
  if (!act) throw new Error('Акт не найден');
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM chapter WHERE book_id = ?').get(act.book_id).c;
  const head = optionalName(title, 'Глава') || `Глава ${count + 1}`;
  const syn = cleanText(synopsis, 'Синопсис');
  const info = dbh
    .prepare('INSERT INTO chapter (book_id, act_id, title, synopsis, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(act.book_id, act.id, head, syn, nextSortOrder('chapter', 'act_id', act.id));
  touchBook(act.book_id);
  return dbh
    .prepare('SELECT id, act_id, title, synopsis, word_count, sort_order FROM chapter WHERE id = ?')
    .get(info.lastInsertRowid);
}

function updateChapter(id, title, synopsis) {
  requireReady();
  const existing = dbh.prepare('SELECT * FROM chapter WHERE id = ?').get(Number(id));
  if (!existing) throw new Error('Глава не найдена');
  dbh
    .prepare('UPDATE chapter SET title = ?, synopsis = ? WHERE id = ?')
    .run(cleanName(title, 'Глава'), cleanText(synopsis, 'Синопсис'), existing.id);
  touchBook(existing.book_id);
  return dbh
    .prepare('SELECT id, act_id, title, synopsis, word_count, sort_order FROM chapter WHERE id = ?')
    .get(existing.id);
}

function deleteChapter(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM chapter WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Глава не найдена');
  // WP14: до каскада — хук чистит аудио-файлы главы (после DELETE строк
  // audio_asset уже не будет).
  fireHook('onChaptersDeleting', [row.id]);
  dbh.prepare('DELETE FROM chapter WHERE id = ?').run(row.id); // каскад: сцены, вехи этой главы
  touchBook(row.book_id);
}

// --- Сцены ------------------------------------------------------------------------

function createScene(chapterId, title, synopsis) {
  requireReady();
  const ch = dbh.prepare('SELECT * FROM chapter WHERE id = ?').get(Number(chapterId));
  if (!ch) throw new Error('Глава не найдена');
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM scene WHERE chapter_id = ?').get(ch.id).c;
  const head = optionalName(title, 'Сцена') || `Сцена ${count + 1}`;
  const syn = cleanText(synopsis, 'Синопсис');
  const info = dbh
    .prepare('INSERT INTO scene (chapter_id, title, synopsis, sort_order) VALUES (?, ?, ?, ?)')
    .run(ch.id, head, syn, nextSortOrder('scene', 'chapter_id', ch.id));
  touchBook(ch.book_id);
  return dbh
    .prepare(
      `SELECT id, chapter_id, title, synopsis, content_json, content_text, word_count, sort_order, created_at, updated_at
         FROM scene WHERE id = ?`
    )
    .get(info.lastInsertRowid);
}

function updateScene(id, title, synopsis) {
  requireReady();
  const existing = dbh.prepare('SELECT * FROM scene WHERE id = ?').get(Number(id));
  if (!existing) throw new Error('Сцена не найдена');
  dbh
    .prepare('UPDATE scene SET title = ?, synopsis = ? WHERE id = ?')
    .run(cleanName(title, 'Сцена'), cleanText(synopsis, 'Синопсис'), existing.id);
  touchBook(bookIdOfChapter(existing.chapter_id));
  return dbh
    .prepare(
      `SELECT id, chapter_id, title, synopsis, content_json, content_text, word_count, sort_order, created_at, updated_at
         FROM scene WHERE id = ?`
    )
    .get(existing.id);
}

function bookIdOfChapter(chapterId) {
  return dbh.prepare('SELECT book_id FROM chapter WHERE id = ?').get(chapterId)?.book_id ?? null;
}

function deleteScene(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM scene WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Сцена не найдена');
  const bookId = bookIdOfChapter(row.chapter_id);
  dbh.prepare('DELETE FROM scene WHERE id = ?').run(row.id); // каскад: scene_version, участники
  recalcChapterWords(row.chapter_id);
  touchBook(bookId);
  fireHook('onSceneDeleted', row.id, bookId);
}

/** Полный текст сцены (для редактора). */
function getScene(id) {
  requireReady();
  const row = dbh
    .prepare(
      `SELECT id, chapter_id, title, synopsis, content_json, content_text, word_count, sort_order, created_at, updated_at
         FROM scene WHERE id = ?`
    )
    .get(Number(id));
  if (!row) throw new Error('Сцена не найдена');
  return row;
}

/**
 * Автосохранение текста сцены (ТЗ 5.1.8): TipTap JSON + обычный текст.
 * Пересчитывает word_count сцены и главы, трогает книгу.
 */
function saveScene(id, contentJson, contentText) {
  requireReady();
  const sid = Number(id);
  const cj = String(contentJson ?? '');
  const ct = String(contentText ?? '');
  const words = countWords(ct);

  const tx = dbh.transaction(() => {
    const scene = dbh.prepare('SELECT id, chapter_id FROM scene WHERE id = ?').get(sid);
    if (!scene) throw new Error('Сцена не найдена');
    dbh
      .prepare('UPDATE scene SET content_json = ?, content_text = ?, word_count = ? WHERE id = ?')
      .run(cj, ct, words, sid);
    recalcChapterWords(scene.chapter_id);
    touchBook(bookIdOfChapter(scene.chapter_id));
  });
  tx();
  const savedRow = dbh.prepare('SELECT chapter_id FROM scene WHERE id = ?').get(sid);
  fireHook('onSceneSaved', sid, savedRow ? bookIdOfChapter(savedRow.chapter_id) : null);
  return getScene(sid);
}

/** Перенос сцены в другую главу («Встроить сцену в сюжет», ТЗ 5.1.5). */
function moveScene(sceneId, targetChapterId) {
  requireReady();
  const sid = Number(sceneId);
  const target = dbh.prepare('SELECT * FROM chapter WHERE id = ?').get(Number(targetChapterId));
  if (!target) throw new Error('Целевая глава не найдена');
  const scene = dbh.prepare('SELECT * FROM scene WHERE id = ?').get(sid);
  if (!scene) throw new Error('Сцена не найдена');
  if (scene.chapter_id === target.id) return getScene(sid);

  const tx = dbh.transaction(() => {
    const sort = nextSortOrder('scene', 'chapter_id', target.id);
    dbh.prepare('UPDATE scene SET chapter_id = ?, sort_order = ? WHERE id = ?').run(target.id, sort, sid);
    recalcChapterWords(scene.chapter_id);
    recalcChapterWords(target.id);
    touchBook(target.book_id);
  });
  tx();
  return getScene(sid);
}

/** Последняя обновлённая сцена книги — для «Продолжить» (ТЗ 5.1.1, WP2→WP3). */
function getLastScene(bookId) {
  requireReady();
  const row = dbh
    .prepare(
      `SELECT s.id, s.title, s.chapter_id, c.title AS chapter_title, c.act_id, a.plotline_id
         FROM scene s
         JOIN chapter c ON c.id = s.chapter_id
         JOIN act a ON a.id = c.act_id
        WHERE c.book_id = ?
        ORDER BY s.updated_at DESC, s.id DESC
        LIMIT 1`
    )
    .get(Number(bookId));
  return row ?? null;
}

// --- Переупорядочивание (drag-and-drop, sort_order) --------------------------------

const REORDERABLE = {
  plotline: { table: 'plotline', parent: 'book_id' },
  act: { table: 'act', parent: 'plotline_id' },
  chapter: { table: 'chapter', parent: 'act_id' },
  scene: { table: 'scene', parent: 'chapter_id' },
  key_point: { table: 'key_point', parent: 'chapter_id' }
};

/**
 * Присваивает sort_order = индекс по переданному списку id.
 * Список обязан в точности соответствовать текущим детям родителя
 * (защита от повреждения структуры при ошибке интерфейса).
 */
function reorderItems(kind, parentId, orderedIds) {
  requireReady();
  const spec = REORDERABLE[kind];
  if (!spec) throw new Error('Неизвестный тип перестановки');
  const pid = Number(parentId);
  const ids = (Array.isArray(orderedIds) ? orderedIds : []).map((x) => Number(x));

  const current = dbh
    .prepare(`SELECT id FROM ${spec.table} WHERE ${spec.parent} = ?`)
    .all(pid)
    .map((r) => r.id);
  if (current.length !== ids.length || current.some((id) => !ids.includes(id))) {
    throw new Error('Список порядка не совпадает с составом раздела — обновите страницу');
  }

  const tx = dbh.transaction(() => {
    const upd = dbh.prepare(`UPDATE ${spec.table} SET sort_order = ? WHERE id = ?`);
    ids.forEach((id, index) => upd.run(index, id));
  });
  tx();
  touchBook(bookIdOfParent(kind, pid));
}

// --- Ключевые точки («вехи») ----------------------------------------------------------

function createKeyPoint(chapterId, plotlineId, title, description) {
  requireReady();
  const ch = dbh.prepare('SELECT * FROM chapter WHERE id = ?').get(Number(chapterId));
  if (!ch) throw new Error('Глава не найдена');
  const pl = dbh.prepare('SELECT * FROM plotline WHERE id = ?').get(Number(plotlineId));
  if (!pl) throw new Error('Событие не найдено');
  if (pl.book_id !== ch.book_id) throw new Error('Событие принадлежит другой книге');
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM key_point WHERE chapter_id = ?').get(ch.id).c;
  const head = optionalName(title, 'Ключевая точка') || `Веха ${count + 1}`;
  const desc = cleanText(description, 'Описание');
  const info = dbh
    .prepare('INSERT INTO key_point (book_id, chapter_id, plotline_id, title, description, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ch.book_id, ch.id, pl.id, head, desc, nextSortOrder('key_point', 'chapter_id', ch.id));
  touchBook(ch.book_id);
  return dbh
    .prepare('SELECT id, chapter_id, plotline_id, title, description, sort_order FROM key_point WHERE id = ?')
    .get(info.lastInsertRowid);
}

function updateKeyPoint(id, title, description, plotlineId) {
  requireReady();
  const existing = dbh.prepare('SELECT * FROM key_point WHERE id = ?').get(Number(id));
  if (!existing) throw new Error('Ключевая точка не найдена');
  let plId = existing.plotline_id;
  if (plotlineId != null && Number(plotlineId) !== existing.plotline_id) {
    const pl = dbh.prepare('SELECT * FROM plotline WHERE id = ?').get(Number(plotlineId));
    if (!pl) throw new Error('Событие не найдено');
    if (pl.book_id !== existing.book_id) throw new Error('Событие принадлежит другой книге');
    plId = pl.id;
  }
  dbh
    .prepare('UPDATE key_point SET title = ?, description = ?, plotline_id = ? WHERE id = ?')
    .run(cleanName(title, 'Ключевая точка'), cleanText(description, 'Описание'), plId, existing.id);
  touchBook(existing.book_id);
  return dbh
    .prepare('SELECT id, chapter_id, plotline_id, title, description, sort_order FROM key_point WHERE id = ?')
    .get(existing.id);
}

/** Перенос вехи в другую главу: глава и сюжетная линия обновляются вместе. */
function moveKeyPoint(id, targetChapterId) {
  requireReady();
  const target = dbh.prepare('SELECT * FROM chapter WHERE id = ?').get(Number(targetChapterId));
  if (!target) throw new Error('Целевая глава не найдена');
  const kp = dbh.prepare('SELECT * FROM key_point WHERE id = ?').get(Number(id));
  if (!kp) throw new Error('Ключевая точка не найдена');
  if (kp.chapter_id === target.id) return kp;

  // Веха следует за главой: сюжетная линия — линия, к которой принадлежит глава.
  const act = dbh.prepare('SELECT plotline_id FROM act WHERE id = ?').get(target.act_id);
  const tx = dbh.transaction(() => {
    const sort = nextSortOrder('key_point', 'chapter_id', target.id);
    dbh
      .prepare('UPDATE key_point SET chapter_id = ?, plotline_id = ?, sort_order = ? WHERE id = ?')
      .run(target.id, act.plotline_id, sort, kp.id);
  });
  tx();
  touchBook(target.book_id);
  return dbh
    .prepare('SELECT id, chapter_id, plotline_id, title, description, sort_order FROM key_point WHERE id = ?')
    .get(kp.id);
}

function deleteKeyPoint(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM key_point WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Ключевая точка не найдена');
  dbh.prepare('DELETE FROM key_point WHERE id = ?').run(row.id);
  touchBook(row.book_id);
}

// --- Версионирование сцен (scene_version; ТЗ 5.1.8, 8.2) -------------------------------

const VERSION_ORIGINS = new Set(['manual', 'ai_generation', 'ai_edit', 'import', 'restore']);

/** Список версий сцены (без полного текста — только метаданные). */
function listSceneVersions(sceneId) {
  requireReady();
  return dbh
    .prepare(
      `SELECT id, origin, comment,
              LENGTH(content_text) AS char_count,
              created_at
         FROM scene_version
        WHERE scene_id = ?
        ORDER BY created_at DESC, id DESC`
    )
    .all(Number(sceneId));
}

/**
 * Явный снимок текущей сцены («Сохранить версию»).
 * origin (необязательно, WP7): одна из VERSION_ORIGINS — 'manual' по умолчанию;
 * ум-редактирование передаёт 'ai_edit' для снимков до/после правки.
 */
function saveSceneVersion(sceneId, comment, origin) {
  requireReady();
  const scene = dbh.prepare('SELECT * FROM scene WHERE id = ?').get(Number(sceneId));
  if (!scene) throw new Error('Сцена не найдена');
  const cmt = comment == null || String(comment).trim() === '' ? null : String(comment).trim().slice(0, 500);
  const org = VERSION_ORIGINS.has(String(origin)) ? String(origin) : 'manual';
  const info = dbh
    .prepare(
      `INSERT INTO scene_version (scene_id, content_json, content_text, origin, comment)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(scene.id, scene.content_json, scene.content_text, org, cmt);
  return dbh
    .prepare('SELECT id, origin, comment, LENGTH(content_text) AS char_count, created_at FROM scene_version WHERE id = ?')
    .get(info.lastInsertRowid);
}

/**
 * Откат сцены к версии. Перед откатом текущее содержимое сохраняется
 * как версия (origin='restore', «Перед откатом») — откат никогда не
 * уничтожает данные без следа.
 */
function restoreSceneVersion(versionId) {
  requireReady();
  const version = dbh.prepare('SELECT * FROM scene_version WHERE id = ?').get(Number(versionId));
  if (!version) throw new Error('Версия не найдена');
  if (!VERSION_ORIGINS.has(version.origin)) throw new Error('Неизвестный источник версии');

  const tx = dbh.transaction(() => {
    const scene = dbh.prepare('SELECT * FROM scene WHERE id = ?').get(version.scene_id);
    if (!scene) throw new Error('Сцена не найдена');

    // Страховочный снимок текущего состояния.
    dbh
      .prepare(
        `INSERT INTO scene_version (scene_id, content_json, content_text, origin, comment)
         VALUES (?, ?, ?, 'restore', ?)`
      )
      .run(scene.id, scene.content_json, scene.content_text, 'Перед откатом');

    const words = countWords(version.content_text);
    dbh
      .prepare('UPDATE scene SET content_json = ?, content_text = ?, word_count = ? WHERE id = ?')
      .run(version.content_json, version.content_text, words, scene.id);
    recalcChapterWords(scene.chapter_id);
    touchBook(bookIdOfChapter(scene.chapter_id));
  });
  tx();
  const restored = dbh.prepare('SELECT chapter_id FROM scene WHERE id = ?').get(version.scene_id);
  fireHook('onSceneSaved', version.scene_id, restored ? bookIdOfChapter(restored.chapter_id) : null);
  return getScene(version.scene_id);
}

// --- IPC -------------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('structure:tree', (_e, bookId) => getBookStructure(bookId));

  ipcMain.handle('plotline:create', (_e, bookId, name, description) => createPlotline(bookId, name, description));
  ipcMain.handle('plotline:update', (_e, id, name, description) => updatePlotline(id, name, description));
  ipcMain.handle('plotline:delete', (_e, id) => deletePlotline(id));
  ipcMain.handle('plotline:reorder', (_e, bookId, orderedIds) => reorderItems('plotline', bookId, orderedIds));

  // '[v9] Серийная база знаний': сюжетные линии серии.
  ipcMain.handle('plotline:list-series', (_e, seriesId) => listSeriesPlotlines(seriesId));
  ipcMain.handle('plotline:create-series', (_e, seriesId, name, description) =>
    createSeriesPlotline(seriesId, name, description)
  );
  // '[v10] Копирование карточек (решение №30)'
  ipcMain.handle('plotline:copy-to-series', (_e, plotlineId) => copyPlotlineToSeries(plotlineId));
  ipcMain.handle('plotline:copy-series-to-book', (_e, plotlineId, bookId) =>
    copySeriesPlotlineToBook(plotlineId, bookId)
  );

  ipcMain.handle('act:create', (_e, plotlineId, name) => createAct(plotlineId, name));
  ipcMain.handle('act:update', (_e, id, name) => updateAct(id, name));
  ipcMain.handle('act:delete', (_e, id) => deleteAct(id));
  ipcMain.handle('act:reorder', (_e, plotlineId, orderedIds) => reorderItems('act', plotlineId, orderedIds));

  ipcMain.handle('chapter:create', (_e, actId, title, synopsis) => createChapter(actId, title, synopsis));
  ipcMain.handle('chapter:update', (_e, id, title, synopsis) => updateChapter(id, title, synopsis));
  ipcMain.handle('chapter:delete', (_e, id) => deleteChapter(id));
  ipcMain.handle('chapter:reorder', (_e, actId, orderedIds) => reorderItems('chapter', actId, orderedIds));

  ipcMain.handle('scene:create', (_e, chapterId, title, synopsis) => createScene(chapterId, title, synopsis));
  ipcMain.handle('scene:update', (_e, id, title, synopsis) => updateScene(id, title, synopsis));
  ipcMain.handle('scene:delete', (_e, id) => deleteScene(id));
  ipcMain.handle('scene:reorder', (_e, chapterId, orderedIds) => reorderItems('scene', chapterId, orderedIds));
  ipcMain.handle('scene:move', (_e, sceneId, chapterId) => moveScene(sceneId, chapterId));
  ipcMain.handle('scene:get', (_e, id) => getScene(id));
  ipcMain.handle('scene:save', (_e, id, contentJson, contentText) => saveScene(id, contentJson, contentText));
  ipcMain.handle('scene:last', (_e, bookId) => getLastScene(bookId));

  ipcMain.handle('keypoint:create', (_e, chapterId, plotlineId, title, description) =>
    createKeyPoint(chapterId, plotlineId, title, description)
  );
  ipcMain.handle('keypoint:update', (_e, id, title, description, plotlineId) =>
    updateKeyPoint(id, title, description, plotlineId)
  );
  ipcMain.handle('keypoint:delete', (_e, id) => deleteKeyPoint(id));
  ipcMain.handle('keypoint:move', (_e, id, chapterId) => moveKeyPoint(id, chapterId));
  ipcMain.handle('keypoint:reorder', (_e, chapterId, orderedIds) => reorderItems('key_point', chapterId, orderedIds));

  ipcMain.handle('scene:versions', (_e, sceneId) => listSceneVersions(sceneId));
  ipcMain.handle('scene:save-version', (_e, sceneId, comment, origin) => saveSceneVersion(sceneId, comment, origin));
  ipcMain.handle('scene:restore-version', (_e, versionId) => restoreSceneVersion(versionId));
}

module.exports = {
  configure,
  registerIpc,
  getBookStructure,
  createPlotline,
  updatePlotline,
  deletePlotline,
  listSeriesPlotlines,
  createSeriesPlotline,
  copyPlotlineToSeries,
  copySeriesPlotlineToBook,
  createAct,
  updateAct,
  deleteAct,
  createChapter,
  updateChapter,
  deleteChapter,
  createScene,
  updateScene,
  deleteScene,
  getScene,
  saveScene,
  moveScene,
  getLastScene,
  reorderItems,
  createKeyPoint,
  updateKeyPoint,
  deleteKeyPoint,
  moveKeyPoint,
  listSceneVersions,
  saveSceneVersion,
  restoreSceneVersion,
  countWords
};