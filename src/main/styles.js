'use strict';
// ============================================================================
// Библиотека авторских стилей — WP6 (ТЗ 5.1.7).
//
// Репозиторий: CRUD стилей книги (style), drag-перестановка (sort_order),
// отрывки для ИИ-анализа стиля (style_sample, лимит 40 000 знаков).
//
// Стиль — подробный промпт (роль ИИ, голос, синтаксис, тон, лексика), который
// подмешивается в системный промпт при генерации сцены (ai/generate.js).
// Модуль не зависит от Electron: работает с better-sqlite3-обёрткой (db.handle()).
// ============================================================================

/** Лимит отрывка для анализа стиля (ТЗ 5.1.7). */
const SAMPLE_MAX_CHARS = 40000;

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;

function configure({ db }) {
  dbh = db;
}

function requireReady() {
  if (!dbh) throw new Error('Стили ещё не настроены (styles.configure)');
}

function bookOrThrow(bookId) {
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || bid <= 0) throw new Error('Некорректный идентификатор книги');
  const book = dbh.prepare('SELECT id FROM book WHERE id = ?').get(bid);
  if (!book) throw new Error('Книга не найдена');
  return bid;
}

function cleanName(value) {
  const name = String(value ?? '').trim();
  if (!name) throw new Error('Название стиля не может быть пустым');
  if (name.length > 200) throw new Error('Название стиля слишком длинное (до 200 знаков)');
  return name;
}

// --- Чтение -----------------------------------------------------------------

function listStyles(bookId) {
  requireReady();
  return dbh
    .prepare(
      `SELECT id, book_id, name, prompt_body, source_sample_id, sort_order,
              created_at, updated_at
       FROM style WHERE book_id = ?
       ORDER BY sort_order, id`
    )
    .all(bookOrThrow(bookId));
}

function getStyle(id) {
  requireReady();
  const sid = Number(id);
  const row = dbh
    .prepare(
      `SELECT id, book_id, name, prompt_body, source_sample_id, sort_order,
              created_at, updated_at
       FROM style WHERE id = ?`
    )
    .get(sid);
  if (!row) throw new Error('Стиль не найден');
  return row;
}

/** book_id стиля (для проверки принадлежности в генераторе). */
function styleBookId(id) {
  requireReady();
  const row = dbh.prepare('SELECT book_id FROM style WHERE id = ?').get(Number(id));
  return row ? row.book_id : null;
}

// --- Запись -----------------------------------------------------------------

/**
 * Новый стиль. Название пусто → «Стиль N» (N — текущее число стилей книги + 1,
 * с добором при коллизиях). opts: {promptBody?, sourceSampleId?}.
 */
function createStyle(bookId, name, opts = {}) {
  requireReady();
  const bid = bookOrThrow(bookId);
  let title = String(name ?? '').trim();
  if (!title) {
    const count = dbh.prepare('SELECT COUNT(*) AS n FROM style WHERE book_id = ?').get(bid).n;
    let n = count + 1;
    while (dbh.prepare('SELECT 1 FROM style WHERE book_id = ? AND name = ?').get(bid, `Стиль ${n}`)) n++;
    title = `Стиль ${n}`;
  }
  const promptBody = String(opts.promptBody ?? '');
  const sourceSampleId = opts.sourceSampleId ? Number(opts.sourceSampleId) : null;
  if (sourceSampleId != null) {
    const s = dbh.prepare('SELECT id FROM style_sample WHERE id = ?').get(sourceSampleId);
    if (!s) throw new Error('Отрывок для анализа стиля не найден');
  }
  const nextSort =
    dbh.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM style WHERE book_id = ?').get(bid).m + 1;
  const info = dbh
    .prepare(
      `INSERT INTO style (book_id, name, prompt_body, source_sample_id, sort_order)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(bid, title, promptBody, sourceSampleId, nextSort);
  return getStyle(info.lastInsertRowid);
}

/** Обновление названия и/или промпта стиля. */
function updateStyle(id, data = {}) {
  requireReady();
  const style = getStyle(id);
  const sets = [];
  const params = [];
  if (data.name !== undefined) {
    sets.push('name = ?');
    params.push(cleanName(data.name));
  }
  if (data.promptBody !== undefined) {
    sets.push('prompt_body = ?');
    params.push(String(data.promptBody ?? ''));
  }
  if (!sets.length) return style;
  params.push(style.id);
  dbh.prepare(`UPDATE style SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return getStyle(style.id);
}

function deleteStyle(id) {
  requireReady();
  const style = getStyle(id);
  // Отрывок (style_sample) сохраняем: он принадлежит книге и может пригодиться
  // для повторного анализа; style.source_sample_id → SET NULL отработает сам.
  dbh.prepare('DELETE FROM style WHERE id = ?').run(style.id);
}

/** Перестановка стилей (drag): ids — полный порядок стилей книги. */
function reorderStyles(bookId, orderedIds) {
  requireReady();
  const bid = bookOrThrow(bookId);
  const ids = Array.isArray(orderedIds) ? orderedIds.map(Number) : [];
  if (!ids.length) throw new Error('Пустой порядок стилей');
  const actual = dbh.prepare('SELECT id FROM style WHERE book_id = ?').all(bid).map((r) => r.id);
  if (ids.length !== actual.length || ids.some((i) => !actual.includes(i))) {
    throw new Error('Некорректный порядок стилей');
  }
  const upd = dbh.prepare('UPDATE style SET sort_order = ? WHERE id = ?');
  dbh.transaction(() => {
    ids.forEach((styleId, idx) => upd.run(idx, styleId));
  })();
  return listStyles(bid);
}

// --- Отрывки для анализа стиля ----------------------------------------------

/** Сохранить отрывок (≤ SAMPLE_MAX_CHARS). Возвращает {id, created_at}. */
function addSample(bookId, text) {
  requireReady();
  const bid = bookOrThrow(bookId);
  const body = String(text ?? '').trim();
  if (!body) throw new Error('Отрывок пуст');
  if (body.length > SAMPLE_MAX_CHARS) {
    throw new Error(`Отрывок слишком длинный: ${body.length} знаков (лимит ${SAMPLE_MAX_CHARS})`);
  }
  const info = dbh.prepare('INSERT INTO style_sample (book_id, text) VALUES (?, ?)').run(bid, body);
  return { id: Number(info.lastInsertRowid), created_at: new Date().toISOString() };
}

// --- IPC ----------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('styles:list', (_e, bookId) => listStyles(bookId));
  ipcMain.handle('styles:create', (_e, bookId, name, opts) => createStyle(bookId, name, opts));
  ipcMain.handle('styles:update', (_e, id, data) => updateStyle(id, data));
  ipcMain.handle('styles:delete', (_e, id) => deleteStyle(id));
  ipcMain.handle('styles:reorder', (_e, bookId, orderedIds) => reorderStyles(bookId, orderedIds));
}

module.exports = {
  configure,
  registerIpc,
  listStyles,
  getStyle,
  styleBookId,
  createStyle,
  updateStyle,
  deleteStyle,
  reorderStyles,
  addSample,
  SAMPLE_MAX_CHARS
};