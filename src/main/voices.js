'use strict';
// ============================================================================
// Репозиторий «Голоса» — WP16 фазы 3 (ТЗ 5.3, план фазы 3 §3).
//
// voice — голос озвучки аудиокниги: имя, описание тембра/характера/манеры
// речи (для промпт-моделей TTS описание уходит в запрос — решение О5),
// источник ('cloud' — облачный TTS; 'local' — заготовка под будущий локальный
// TTS, решение О4), is_custom («создать свой голос» — запись с описанием).
//
// Область действия: голос книги (book_id) и ГЛОБАЛЬНЫЙ голос (book_id IS NULL
// — виден и доступен всем книгам). Дубли имён запрещены в пределах одной
// области (книга отдельно от глобальных).
//
// Маппинг «персонаж → голос»: character.voice_id (FK ON DELETE SET NULL —
// при удалении голоса персонажи просто остаются без голоса). Глобальный голос
// можно назначить любому персонажу; голос другой книги — нельзя.
//
// Модуль не требует electron на уровне импорта — usable из тестовых скриптов
// (scripts/smoke-audio.mjs).
// ============================================================================

const MAX_NAME = 200; // имена голосов
const MAX_TEXT = 20000; // описания тембра/характера/манеры

const SOURCES = ['cloud', 'local'];

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;

function configure({ db }) {
  dbh = db;
}

function requireReady() {
  if (!dbh) throw new Error('Голоса ещё не настроены (voices.configure)');
}

// --- Вспомогательные ---------------------------------------------------------

function cleanName(value) {
  const t = String(value ?? '').trim();
  if (!t) throw new Error('Голос: укажите название');
  if (t.length > MAX_NAME) throw new Error(`Голос: название длиннее ${MAX_NAME} символов`);
  return t;
}

function cleanText(value) {
  const t = String(value ?? '');
  if (t.length > MAX_TEXT) throw new Error(`Голос: описание длиннее ${MAX_TEXT} символов`);
  return t;
}

function cleanSource(value) {
  const s = String(value ?? 'cloud');
  if (!SOURCES.includes(s)) throw new Error(`Голос: источник должен быть одним из ${SOURCES.join(', ')}`);
  return s;
}

function requireBook(id) {
  const b = dbh.prepare('SELECT id FROM book WHERE id = ?').get(Number(id));
  if (!b) throw new Error('Книга не найдена');
  return b.id;
}

function touchBook(bookId) {
  if (!bookId) return;
  // Триггер trg_book_touch сам обновит updated_at при любом UPDATE книги.
  dbh.prepare('UPDATE book SET title = title WHERE id = ?').run(bookId);
}

/** Голос существует и доступен книге (своя книга или глобальный). */
function requireVoiceForBook(voiceId, bookId) {
  const v = dbh.prepare('SELECT * FROM voice WHERE id = ?').get(Number(voiceId));
  if (!v) throw new Error('Голос не найден');
  if (v.book_id !== null && Number(v.book_id) !== Number(bookId)) {
    throw new Error('Этот голос относится к другой книге');
  }
  return v;
}

/** Дубли имён в пределах одной области (одна книга или глобальные). */
function assertNameUnique(name, bookId, excludeId = null) {
  const q =
    'SELECT id FROM voice WHERE name = ? AND book_id IS ?' +
    (excludeId != null ? ' AND id != ?' : '');
  const args = excludeId != null ? [name, bookId ?? null, excludeId] : [name, bookId ?? null];
  const dup = dbh.prepare(q).get(...args);
  if (dup) throw new Error(`Голос «${name}» уже существует — выберите другое название`);
}

function rowToView(row) {
  return {
    id: row.id,
    book_id: row.book_id,
    name: row.name,
    description: row.description,
    source: row.source,
    is_custom: !!row.is_custom,
    character_count: row.character_count ?? 0,
    created_at: row.created_at
  };
}

const LIST_SQL = `
  SELECT v.*,
         (SELECT COUNT(*) FROM character c WHERE c.voice_id = v.id) AS character_count
  FROM voice v`;

// --- Публичный API ------------------------------------------------------------

/**
 * Голосы книги: её собственные + глобальные (book_id IS NULL).
 * Свои первыми, затем глобальные; внутри группы — по имени.
 */
function listVoices(bookId) {
  requireReady();
  const id = requireBook(bookId);
  const rows = dbh
    .prepare(`${LIST_SQL} WHERE v.book_id = ? OR v.book_id IS NULL ORDER BY (v.book_id IS NULL), v.name`)
    .all(id);
  return rows.map(rowToView);
}

function getVoice(id) {
  requireReady();
  const row = dbh.prepare(`${LIST_SQL} WHERE v.id = ?`).get(Number(id));
  return row ? rowToView(row) : null;
}

/**
 * Новый голос. bookId=null — глобальный голос (виден всем книгам).
 * isCustom по умолчанию true: все голоса в БД создаёт пользователь
 * («создать свой голос» — описание уходит в запрос промпт-модели, О5).
 */
function createVoice({ bookId = null, name, description = '', source = 'cloud', isCustom = true } = {}) {
  requireReady();
  const clean = cleanName(name);
  const desc = cleanText(description);
  const src = cleanSource(source);
  let book = null;
  if (bookId !== null && bookId !== undefined) book = requireBook(bookId);
  assertNameUnique(clean, book);

  const info = dbh
    .prepare(
      'INSERT INTO voice (book_id, name, description, source, is_custom) VALUES (?, ?, ?, ?, ?)'
    )
    .run(book, clean, desc, src, isCustom ? 1 : 0);
  if (book) touchBook(book);
  return getVoice(info.lastInsertRowid);
}

/** Частичное обновление: название, описание, источник, область (bookId). */
function updateVoice(id, patch = {}) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM voice WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Голос не найден');

  const next = { ...row };
  if (patch.name !== undefined) {
    next.name = cleanName(patch.name);
    const scope = patch.bookId !== undefined ? (patch.bookId ?? null) : row.book_id;
    assertNameUnique(next.name, scope, row.id);
  }
  if (patch.description !== undefined) next.description = cleanText(patch.description);
  if (patch.source !== undefined) next.source = cleanSource(patch.source);
  if (patch.bookId !== undefined) {
    next.book_id = patch.bookId === null ? null : requireBook(patch.bookId);
    // Смена области без переименования: имя должно оставаться уникальным
    // и в новой области (иначе в неё «приедет» дубликат).
    if (patch.name === undefined && next.book_id !== row.book_id) {
      assertNameUnique(row.name, next.book_id, row.id);
    }
  }

  dbh
    .prepare('UPDATE voice SET name = ?, description = ?, source = ?, book_id = ? WHERE id = ?')
    .run(next.name, next.description, next.source, next.book_id, row.id);
  if (row.book_id) touchBook(row.book_id);
  if (next.book_id && next.book_id !== row.book_id) touchBook(next.book_id);
  return getVoice(row.id);
}

/**
 * Удаление голоса. Персонажи и ассеты/сегменты озвучки теряют привязку
 * (FK ON DELETE SET NULL) — не удаляются.
 */
function deleteVoice(id) {
  requireReady();
  const row = dbh.prepare('SELECT id, book_id FROM voice WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Голос не найден');
  dbh.prepare('DELETE FROM voice WHERE id = ?').run(row.id);
  if (row.book_id) touchBook(row.book_id);
  return { deleted: true, id: row.id };
}

/**
 * Маппинг «персонаж → голос» (character.voice_id). voiceId=null — снять
 * голос. Глобальный голос доступен любой книге; чужой книжный — нет.
 */
function setCharacterVoice(characterId, voiceId) {
  requireReady();
  const ch = dbh.prepare('SELECT id, book_id FROM character WHERE id = ?').get(Number(characterId));
  if (!ch) throw new Error('Персонаж не найден');
  let vid = null;
  if (voiceId !== null && voiceId !== undefined) {
    const v = requireVoiceForBook(voiceId, ch.book_id);
    vid = v.id;
  }
  dbh.prepare('UPDATE character SET voice_id = ? WHERE id = ?').run(vid, ch.id);
  touchBook(ch.book_id);
  return { id: ch.id, voice_id: vid };
}

/** Голос персонажа (строка voice или null) — для мастерa озвучки (WP17) и TTS (WP18). */
function resolveCharacterVoice(characterId) {
  requireReady();
  const row = dbh
    .prepare(
      `SELECT v.* FROM character c JOIN voice v ON v.id = c.voice_id WHERE c.id = ?`
    )
    .get(Number(characterId));
  return row ? rowToView(row) : null;
}

/** Регистрация IPC-каналов (вызывается из main.js). */
function registerIpc(ipcMain) {
  ipcMain.handle('voice:list', (_e, bookId) => listVoices(bookId));
  ipcMain.handle('voice:create', (_e, data) => createVoice(data));
  ipcMain.handle('voice:update', (_e, id, data) => updateVoice(id, data));
  ipcMain.handle('voice:delete', (_e, id) => deleteVoice(id));
  ipcMain.handle('voice:set-character', (_e, characterId, voiceId) =>
    setCharacterVoice(characterId, voiceId)
  );
}

module.exports = {
  configure,
  registerIpc,
  listVoices,
  getVoice,
  createVoice,
  updateVoice,
  deleteVoice,
  setCharacterVoice,
  resolveCharacterVoice
};