'use strict';
// ============================================================================
// Репозиторий «Персонажи и связи» — WP4 (ТЗ 5.1.4, план фаза 1).
//
// Персонажи (character): имя, роль в истории, описание (bio), портрет
// (фаза 1 — загрузка файла; image_asset kind='portrait').
// Атрибуты (attribute): именованные текстовые блоки («Детство», «Характер»,
// «Внешность»…) с чекбоксом «включать в контекст ИИ» и статусом
// «Черновик»/«Готово».
// Связи (relationship): одна строка = одно ребро A→B; граф двусторонний на
// уровне отображения (решение схемы №1): дубли в обе стороны запрещены
// триггером trg_relationship_no_reverse и уникальным индексом
// ux_relationship_dir. Цвет — ключ палитры (neutral, blue, indigo, violet,
// rose, scarlet, orange, amber; произвольные значения допустимы).
//
// Удаление персонажа каскадно снимает его атрибуты и все его связи
// (FK ON DELETE CASCADE); файл портрета удаляется явно.
// Голос озвучки (WP16 фазы 3): character.voice_id → voice; выбор и маппинг —
// в voices.js, здесь только имя голоса в выборке (voice_name).
//
// Модуль не требует electron на уровне импорта — usable из тестовых скриптов
// (scripts/smoke-world.mjs).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_NAME = 200; // имена персонажей, названия атрибутов
const MAX_TEXT = 20000; // описания и тела атрибутов
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 МБ — разумный предел портрета

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp'
};

// Палитра цветов связей (ТЗ 5.1.4; см. примечание к таблице relationship).
const RELATION_COLORS = [
  'neutral',
  'blue',
  'indigo',
  'violet',
  'rose',
  'scarlet',
  'orange',
  'amber'
];

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** Папка ассетов: <userData>\assets (ТЗ 4.4). */
let assetsDir = null;

function configure({ db, assets }) {
  dbh = db;
  assetsDir = assets;
}

function requireReady() {
  if (!dbh || !assetsDir) throw new Error('Персонажи ещё не настроены (characters.configure)');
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
  return t;
}

function requireBook(id) {
  const b = dbh.prepare('SELECT id FROM book WHERE id = ?').get(Number(id));
  if (!b) throw new Error('Книга не найдена');
  return b.id;
}

// '[v9] Серийная база знаний': проверка серии (серийные сущности живут в
// той же таблице character, но с series_id вместо book_id).
function requireSeries(id) {
  const s = dbh.prepare('SELECT id FROM series WHERE id = ?').get(Number(id));
  if (!s) throw new Error('Серия не найдена');
  return s.id;
}

function touchBook(bookId) {
  if (!bookId) return;
  // Триггер trg_book_touch сам обновит updated_at при любом UPDATE книги.
  dbh.prepare('UPDATE book SET title = title WHERE id = ?').run(bookId);
}

// '[v10] Копирование карточек (решение №30)': нормализация имени для проверки
// дублей в области и затенения (реестр, Ё→Е, пробелы — как import.normName).
function normKey(value) {
  return String(value ?? '')
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function unlinkAsset(relPath) {
  if (!relPath) return;
  try {
    const abs = path.resolve(assetsDir, relPath);
    // Защита от выхода за пределы папки ассетов.
    if (abs.startsWith(path.resolve(assetsDir)) && fs.existsSync(abs)) fs.unlinkSync(abs);
  } catch {
    // Файл уже удалён или недоступен — не критично для целостности БД.
  }
}

function toDataUrl(absPath) {
  const ext = path.extname(absPath).slice(1).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  return `data:${mime};base64,${fs.readFileSync(absPath).toString('base64')}`;
}

/** Удаляет запись изображения и файл (если запись существует). */
function dropImageAsset(imageId) {
  if (!imageId) return;
  const row = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(imageId);
  if (!row) return;
  dbh.prepare('DELETE FROM image_asset WHERE id = ?').run(imageId);
  unlinkAsset(row.path);
}

// --- Персонажи (ТЗ 5.1.4) ------------------------------------------------------

const CHARACTER_SELECT = `
  SELECT c.id, c.book_id, c.series_id, c.name, c.role, c.bio, c.portrait_image_id, c.voice_id,
         COALESCE(v.name, '') AS voice_name,
         c.sort_order,
         c.created_at, c.updated_at,
         (SELECT COUNT(*) FROM attribute a WHERE a.character_id = c.id) AS attribute_count,
         (SELECT COUNT(*) FROM relationship r
           WHERE r.from_char_id = c.id OR r.to_char_id = c.id) AS relationship_count
    FROM character c
    LEFT JOIN voice v ON v.id = c.voice_id`;

function characterView(row) {
  return row ? { ...row } : null;
}

function getCharacter(id) {
  const row = dbh.prepare(`${CHARACTER_SELECT} WHERE c.id = ?`).get(Number(id));
  return characterView(row);
}

/** Список персонажей книги со счётчиками (для вкладки и списка с счётчиком). */
function listCharacters(bookId) {
  requireReady();
  return dbh
    .prepare(`${CHARACTER_SELECT} WHERE c.book_id = ? ORDER BY c.sort_order ASC, c.id ASC`)
    .all(bookId)
    .map(characterView);
}

/** '[v9]' Список ПЕРСОНАЖЕЙ СЕРИИ (series_id) — для вкладки в режиме «Серия». */
function listSeriesCharacters(seriesId) {
  requireReady();
  const sid = requireSeries(seriesId);
  return dbh
    .prepare(`${CHARACTER_SELECT} WHERE c.series_id = ? ORDER BY c.sort_order ASC, c.id ASC`)
    .all(sid)
    .map(characterView);
}

/**
 * '[v9]' Персонажи, доступные книге: её собственные + персонажи её серии
 * (книжные первыми). Для чипов участников сцены, автодополнения #персонаж
 * и списков выбора. book_id/series_id позволяют отличить область.
 * '[v10] Решение №30': книжная карточка затеняет серийную с тем же
 * нормализованным именем — персонаж показывается один раз (книжная версия).
 */
function listCharactersForBook(bookId) {
  requireReady();
  const bid = requireBook(bookId);
  const rows = dbh
    .prepare(
      `${CHARACTER_SELECT}
        WHERE c.book_id = ?
           OR (c.series_id = (SELECT series_id FROM book WHERE id = ?)
               AND (SELECT series_id FROM book WHERE id = ?) IS NOT NULL)
        ORDER BY (c.book_id IS NOT NULL) DESC, c.sort_order ASC, c.id ASC`
    )
    .all(bid, bid, bid);
  const bookNames = new Set();
  for (const r of rows) if (r.book_id != null) bookNames.add(normKey(r.name));
  return rows
    .filter((r) => r.book_id != null || !bookNames.has(normKey(r.name)))
    .map(characterView);
}

/** Новый персонаж: имя по умолчанию «Персонаж N» (автонумерация, как WP3). */
function createCharacter(bookId, name) {
  requireReady();
  const id = requireBook(bookId);
  const n = name !== undefined && name !== null && String(name).trim() !== ''
    ? cleanName(name, 'Имя персонажа')
    : null;
  const count = dbh.prepare('SELECT COUNT(*) AS n FROM character WHERE book_id = ?').get(id).n;
  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM character WHERE book_id = ?')
    .get(id).n;
  const newId = dbh
    .prepare('INSERT INTO character (book_id, name, sort_order) VALUES (?, ?, ?)')
    .run(id, n ?? `Персонаж ${count + 1}`, nextOrder).lastInsertRowid;
  touchBook(id);
  return getCharacter(newId);
}

/** '[v9]' Новый персонаж СЕРИИ (виден во всех книгах серии). */
function createSeriesCharacter(seriesId, name) {
  requireReady();
  const sid = requireSeries(seriesId);
  const n = name !== undefined && name !== null && String(name).trim() !== ''
    ? cleanName(name, 'Имя персонажа')
    : null;
  const count = dbh.prepare('SELECT COUNT(*) AS n FROM character WHERE series_id = ?').get(sid).n;
  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM character WHERE series_id = ?')
    .get(sid).n;
  const newId = dbh
    .prepare('INSERT INTO character (series_id, name, sort_order) VALUES (?, ?, ?)')
    .run(sid, n ?? `Персонаж ${count + 1}`, nextOrder).lastInsertRowid;
  return getCharacter(newId);
}

/** Частичное обновление: name/role/bio. */
function updateCharacter(id, data) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Персонаж не найден');

  const updates = {};
  if (data.name !== undefined) updates.name = cleanName(data.name, 'Имя персонажа');
  if (data.role !== undefined) updates.role = optionalName(data.role, 'Роль в истории');
  if (data.bio !== undefined) updates.bio = cleanText(data.bio, 'Описание персонажа');

  if (Object.keys(updates).length > 0) {
    const sets = Object.keys(updates).map((k) => `${k} = ?`);
    dbh
      .prepare(`UPDATE character SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`)
      .run(...Object.values(updates), row.id);
  }
  touchBook(row.book_id);
  return getCharacter(row.id);
}

/** Удаление персонажа: атрибуты и связи снимаются каскадом БД; портрет — явно. */
function deleteCharacter(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(id));
  if (!row) return;
  const tx = dbh.transaction(() => {
    dropImageAsset(row.portrait_image_id);
    dbh.prepare('DELETE FROM character WHERE id = ?').run(row.id);
  });
  tx();
  touchBook(row.book_id);
}

// --- Портрет (фаза 1 — загрузка файла; ТЗ 5.1.4) --------------------------------

/**
 * Диалог выбора файла → копия в <assets>\portraits → image_asset
 * (kind='portrait') + character.portrait_image_id. Старый портрет заменяется.
 * Возвращает { imageId, dataUrl } или null при отмене выбора.
 */
async function pickPortrait(characterId) {
  requireReady();
  // electron подключается лениво: вне Electron (тесты) функция не вызывается.
  const { dialog, BrowserWindow } = require('electron');
  const chr = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(characterId));
  if (!chr) throw new Error('Персонаж не найден');

  const win = BrowserWindow.getAllWindows()[0] ?? null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите портрет персонажа',
    defaultPath: assetsDir,
    filters: [{ name: 'Изображения', extensions: IMAGE_EXTS }],
    properties: ['openFile']
  });
  if (res.canceled || res.filePaths.length === 0) return null;

  const src = res.filePaths[0];
  const ext = path.extname(src).slice(1).toLowerCase();
  if (!IMAGE_EXTS.includes(ext)) throw new Error('Неподдерживаемый формат изображения');
  const data = fs.readFileSync(src);
  if (data.length > MAX_IMAGE_BYTES) {
    throw new Error(`Файл слишком большой (максимум ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} МБ)`);
  }

  const portraitsDir = path.join(assetsDir, 'portraits');
  fs.mkdirSync(portraitsDir, { recursive: true });
  const relPath = path.posix.join(
    'portraits',
    `portrait-${chr.id}-${crypto.randomBytes(6).toString('hex')}.${ext}`
  );
  fs.writeFileSync(path.join(assetsDir, relPath), data);

  const apply = dbh.transaction(() => {
    const info = dbh
      .prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (?, 'portrait', ?)")
      .run(chr.book_id, relPath);
    dbh.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(
      info.lastInsertRowid,
      chr.id
    );
    dropImageAsset(chr.portrait_image_id); // старый портрет заменяется
    return info.lastInsertRowid;
  });
  const imageId = apply();
  touchBook(chr.book_id);
  return { imageId, dataUrl: toDataUrl(path.join(assetsDir, relPath)) };
}

function removePortrait(characterId) {
  requireReady();
  const chr = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(characterId));
  if (!chr) throw new Error('Персонаж не найден');
  if (!chr.portrait_image_id) return getCharacter(chr.id);
  const tx = dbh.transaction(() => {
    dbh.prepare('UPDATE character SET portrait_image_id = NULL WHERE id = ?').run(chr.id);
    dropImageAsset(chr.portrait_image_id);
  });
  tx();
  touchBook(chr.book_id);
  return getCharacter(chr.id);
}

// --- Копирование карточек между областями (решение №30, 26.12.2026) ----------
// Копия — НЕЗАВИСИМАЯ карточка в целевой области: имя/роль/био, все атрибуты
// и портрет (файл дублируется). Связи НЕ копируются (создаются вручную в
// своей области). Копирование — только между книгой и ЕЁ серией; карточка с
// тем же нормализованным именем в целевой области — ошибка (дубли в одной
// области не плодим — используйте обновление). Исходник остаётся на месте.

/**
 * Копия ассета изображения (запись + файл) для копии карточки.
 * @param {number|null} imageId старый image_asset.id
 * @param {number|null} bookId книга-владелец нового ассета (NULL для серии)
 * @returns {number|null} новый image_asset.id или NULL, если файла нет
 */
function copyImageAsset(imageId, bookId) {
  if (!imageId) return null;
  const row = dbh.prepare('SELECT kind, path FROM image_asset WHERE id = ?').get(imageId);
  if (!row) return null;
  const abs = path.resolve(assetsDir, row.path);
  if (!abs.startsWith(path.resolve(assetsDir)) || !fs.existsSync(abs)) return null;
  const ext = path.extname(abs) || '.bin';
  const dir = path.posix.dirname(String(row.path).replace(/\\/g, '/'));
  const rel = path.posix.join(
    dir === '.' ? '' : dir,
    `${row.kind}-copy-${crypto.randomBytes(6).toString('hex')}${ext}`
  );
  const dest = path.join(assetsDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(abs, dest);
  const info = dbh
    .prepare('INSERT INTO image_asset (book_id, kind, path) VALUES (?, ?, ?)')
    .run(bookId ?? null, row.kind, rel);
  return Number(info.lastInsertRowid);
}

/** Копия атрибутов персонажа на нового персонажа. */
function copyAttributes(fromCharacterId, toCharacterId) {
  for (const a of dbh
    .prepare('SELECT * FROM attribute WHERE character_id = ? ORDER BY sort_order, id')
    .all(fromCharacterId)) {
    dbh
      .prepare(
        'INSERT INTO attribute (character_id, title, body, enabled, is_draft, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(toCharacterId, a.title, a.body, a.enabled, a.is_draft, a.sort_order);
  }
}

/** Книжный персонаж → копия в серию (сквозной персонаж цикла). */
function copyCharacterToSeries(characterId) {
  requireReady();
  const chr = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(characterId));
  if (!chr) throw new Error('Персонаж не найден');
  if (chr.series_id != null) throw new Error('Персонаж уже относится к циклу');
  const book = dbh.prepare('SELECT id, series_id FROM book WHERE id = ?').get(chr.book_id);
  if (!book || book.series_id == null) throw new Error('Книга не входит в цикл');
  const dup = dbh
    .prepare('SELECT id, name FROM character WHERE series_id = ?')
    .all(book.series_id)
    .find((r) => normKey(r.name) === normKey(chr.name));
  if (dup) throw new Error(`В цикле уже есть персонаж «${chr.name}»`);

  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM character WHERE series_id = ?')
    .get(book.series_id).n;
  const tx = dbh.transaction(() => {
    const newId = Number(
      dbh
        .prepare('INSERT INTO character (series_id, name, role, bio, sort_order) VALUES (?, ?, ?, ?, ?)')
        .run(book.series_id, chr.name, chr.role, chr.bio, nextOrder).lastInsertRowid
    );
    copyAttributes(chr.id, newId);
    const portraitId = copyImageAsset(chr.portrait_image_id, null);
    if (portraitId) dbh.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(portraitId, newId);
    return newId;
  });
  return getCharacter(tx());
}

/** Серийный персонаж → копия в книгу цикла. */
function copySeriesCharacterToBook(characterId, bookId) {
  requireReady();
  const chr = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(characterId));
  if (!chr) throw new Error('Персонаж не найден');
  if (chr.series_id == null) throw new Error('Персонаж уже относится к книге');
  const book = dbh.prepare('SELECT id, series_id FROM book WHERE id = ?').get(Number(bookId));
  if (!book) throw new Error('Книга не найдена');
  if (book.series_id !== chr.series_id) throw new Error('Книга не входит в цикл этого персонажа');
  const dup = dbh
    .prepare('SELECT id, name FROM character WHERE book_id = ?')
    .all(book.id)
    .find((r) => normKey(r.name) === normKey(chr.name));
  if (dup) throw new Error(`В книге уже есть персонаж «${chr.name}»`);

  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM character WHERE book_id = ?')
    .get(book.id).n;
  const tx = dbh.transaction(() => {
    const newId = Number(
      dbh
        .prepare('INSERT INTO character (book_id, name, role, bio, sort_order) VALUES (?, ?, ?, ?, ?)')
        .run(book.id, chr.name, chr.role, chr.bio, nextOrder).lastInsertRowid
    );
    copyAttributes(chr.id, newId);
    const portraitId = copyImageAsset(chr.portrait_image_id, book.id);
    if (portraitId) dbh.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(portraitId, newId);
    return newId;
  });
  const newId = tx();
  touchBook(book.id);
  return getCharacter(newId);
}

// --- Атрибуты персонажа (ТЗ 5.1.4) ----------------------------------------------

function attributeView(row) {
  return { ...row, enabled: !!row.enabled, is_draft: !!row.is_draft };
}

function getAttribute(id) {
  const row = dbh.prepare('SELECT * FROM attribute WHERE id = ?').get(Number(id));
  return row ? attributeView(row) : null;
}

function listAttributes(characterId) {
  requireReady();
  return dbh
    .prepare('SELECT * FROM attribute WHERE character_id = ? ORDER BY sort_order ASC, id ASC')
    .all(Number(characterId))
    .map(attributeView);
}

/** Новый атрибут: имя по умолчанию «Атрибут N» (в пределах персонажа). */
function createAttribute(characterId, title) {
  requireReady();
  const chr = dbh.prepare('SELECT * FROM character WHERE id = ?').get(Number(characterId));
  if (!chr) throw new Error('Персонаж не найден');
  const t = title !== undefined && title !== null && String(title).trim() !== ''
    ? cleanName(title, 'Название атрибута')
    : null;
  const count = dbh
    .prepare('SELECT COUNT(*) AS n FROM attribute WHERE character_id = ?')
    .get(chr.id).n;
  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM attribute WHERE character_id = ?')
    .get(chr.id).n;
  const newId = dbh
    .prepare('INSERT INTO attribute (character_id, title, sort_order) VALUES (?, ?, ?)')
    .run(chr.id, t ?? `Атрибут ${count + 1}`, nextOrder).lastInsertRowid;
  touchBook(chr.book_id);
  return getAttribute(newId);
}

/** Частичное обновление атрибута: title/body/enabled/is_draft. */
function updateAttribute(id, data) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM attribute WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Атрибут не найден');

  const updates = {};
  if (data.title !== undefined) updates.title = optionalName(data.title, 'Название атрибута');
  if (data.body !== undefined) updates.body = cleanText(data.body, 'Текст атрибута');
  if (data.enabled !== undefined) updates.enabled = data.enabled ? 1 : 0;
  if (data.is_draft !== undefined) updates.is_draft = data.is_draft ? 1 : 0;

  if (Object.keys(updates).length > 0) {
    const sets = Object.keys(updates).map((k) => `${k} = ?`);
    dbh.prepare(`UPDATE attribute SET ${sets.join(', ')} WHERE id = ?`).run(...Object.values(updates), row.id);
  }
  const chr = dbh.prepare('SELECT book_id FROM character WHERE id = ?').get(row.character_id);
  if (chr) touchBook(chr.book_id);
  return getAttribute(row.id);
}

function deleteAttribute(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM attribute WHERE id = ?').get(Number(id));
  if (!row) return;
  dbh.prepare('DELETE FROM attribute WHERE id = ?').run(row.id);
  const chr = dbh.prepare('SELECT book_id FROM character WHERE id = ?').get(row.character_id);
  if (chr) touchBook(chr.book_id);
}

// --- Связи персонажей (ТЗ 5.1.4) -------------------------------------------------

const RELATION_SELECT = `
  SELECT r.id, r.book_id, r.series_id, r.from_char_id, r.to_char_id,
         cf.name AS from_name, ct.name AS to_name,
         r.type, r.label, r.color, r.created_at
    FROM relationship r
    JOIN character cf ON cf.id = r.from_char_id
    JOIN character ct ON ct.id = r.to_char_id`;

function relationshipView(row) {
  return row ? { ...row } : null;
}

/** Все связи книги (для списка у персонажей и карты связей). */
function listRelationships(bookId) {
  requireReady();
  return dbh
    .prepare(`${RELATION_SELECT} WHERE r.book_id = ? ORDER BY r.id ASC`)
    .all(bookId)
    .map(relationshipView);
}

/** '[v9]' Все связи СЕРИИ (для списка у серийных персонажей). */
function listSeriesRelationships(seriesId) {
  requireReady();
  const sid = requireSeries(seriesId);
  return dbh
    .prepare(`${RELATION_SELECT} WHERE r.series_id = ? ORDER BY r.id ASC`)
    .all(sid)
    .map(relationshipView);
}

/** Связи персонажа (в обе стороны), с именем «другой» стороны. */
function listCharacterRelationships(characterId) {
  requireReady();
  const chr = dbh
    .prepare('SELECT id, book_id, series_id FROM character WHERE id = ?')
    .get(Number(characterId));
  if (!chr) throw new Error('Персонаж не найден');
  // '[v9]' Область персонажа: книжные связи — по book_id, серийные — по series_id.
  const rows =
    chr.series_id != null
      ? dbh
          .prepare(
            `${RELATION_SELECT}
              WHERE r.series_id = ? AND (r.from_char_id = ? OR r.to_char_id = ?)
              ORDER BY r.id ASC`
          )
          .all(chr.series_id, chr.id, chr.id)
      : dbh
          .prepare(
            `${RELATION_SELECT}
              WHERE r.book_id = ? AND (r.from_char_id = ? OR r.to_char_id = ?)
              ORDER BY r.id ASC`
          )
          .all(chr.book_id, chr.id, chr.id);
  return rows.map((r) => ({
    ...r,
    other_name: r.from_char_id === chr.id ? r.to_name : r.from_name,
    direction: r.from_char_id === chr.id ? 'out' : 'in' // «исходящая»/«входящая» связь
  }));
}

/**
 * Новая связь A→B. Проверки до записи в БД (триггер — страховка):
 * персонажи существуют и принадлежат области (книге ИЛИ серии), это разные
 * персонажи, связи между ними ещё нет (в любую сторону).
 * '[v9]' Область задаётся bookId или seriesId (ровно одно). Смешанные связи
 * (книга↔серия) вне MVP: оба персонажа должны быть из одной области.
 */
function createRelationship({ bookId = null, seriesId = null, fromId, toId, color = 'neutral', type = '', label = '' }) {
  requireReady();
  const from = Number(fromId);
  const to = Number(toId);
  if (!from || !to) throw new Error('Выберите оба персонажа');
  if (from === to) throw new Error('Персонаж не может быть связан сам с собой');

  let scopeCol, scopeId, scopeName;
  if (bookId != null && seriesId != null) {
    throw new Error('Связь не может относиться и к книге, и к серии одновременно');
  } else if (bookId != null) {
    scopeCol = 'book_id';
    scopeId = requireBook(bookId);
    scopeName = 'книге';
  } else if (seriesId != null) {
    scopeCol = 'series_id';
    scopeId = requireSeries(seriesId);
    scopeName = 'серии';
  } else {
    throw new Error('Не задана область связи (книга или серия)');
  }

  const a = dbh.prepare(`SELECT id FROM character WHERE id = ? AND ${scopeCol} = ?`).get(from, scopeId);
  const b = dbh.prepare(`SELECT id FROM character WHERE id = ? AND ${scopeCol} = ?`).get(to, scopeId);
  if (!a || !b) throw new Error(`Персонаж не найден в этой ${scopeName}`);

  const existing = dbh
    .prepare(
      `SELECT id FROM relationship WHERE ${scopeCol} = ? AND ((from_char_id = ? AND to_char_id = ?) OR (from_char_id = ? AND to_char_id = ?))`
    )
    .get(scopeId, from, to, to, from);
  if (existing) throw new Error('Связь между этими персонажами уже существует');

  const colorKey = String(color ?? '').trim() || 'neutral';
  if (colorKey.length > 32) throw new Error('Слишком длинное значение цвета');

  const newId = dbh
    .prepare(
      `INSERT INTO relationship (${scopeCol}, from_char_id, to_char_id, type, label, color) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(scopeId, from, to, optionalName(type, 'Тип связи'), optionalName(label, 'Подпись связи'), colorKey).lastInsertRowid;
  if (bookId != null) touchBook(scopeId);
  return dbh.prepare(`${RELATION_SELECT} WHERE r.id = ?`).get(newId);
}

/** Удаление связи (отражается у обоих персонажей — строка одна на ребро). */
function deleteRelationship(id) {
  requireReady();
  const row = dbh.prepare('SELECT id, book_id FROM relationship WHERE id = ?').get(Number(id));
  if (!row) return;
  dbh.prepare('DELETE FROM relationship WHERE id = ?').run(row.id);
  touchBook(row.book_id);
}

// --- IPC ----------------------------------------------------------------------

function registerIpc(ipcMain) {
  // Персонажи (ТЗ 5.1.4)
  ipcMain.handle('char:list', (_e, bookId) => listCharacters(bookId));
  ipcMain.handle('char:create', (_e, bookId, name) => createCharacter(bookId, name));
  ipcMain.handle('char:update', (_e, id, data) => updateCharacter(id, data));
  ipcMain.handle('char:delete', (_e, id) => deleteCharacter(id));
  ipcMain.handle('char:pick-portrait', (_e, characterId) => pickPortrait(characterId));
  ipcMain.handle('char:remove-portrait', (_e, characterId) => removePortrait(characterId));
  // '[v9] Серийная база знаний'
  ipcMain.handle('char:list-series', (_e, seriesId) => listSeriesCharacters(seriesId));
  ipcMain.handle('char:create-series', (_e, seriesId, name) => createSeriesCharacter(seriesId, name));
  ipcMain.handle('char:list-for-book', (_e, bookId) => listCharactersForBook(bookId));
  // '[v10] Копирование карточек (решение №30)'
  ipcMain.handle('char:copy-to-series', (_e, characterId) => copyCharacterToSeries(characterId));
  ipcMain.handle('char:copy-series-to-book', (_e, characterId, bookId) =>
    copySeriesCharacterToBook(characterId, bookId)
  );

  // Атрибуты
  ipcMain.handle('attr:list', (_e, characterId) => listAttributes(characterId));
  ipcMain.handle('attr:create', (_e, characterId, title) => createAttribute(characterId, title));
  ipcMain.handle('attr:update', (_e, id, data) => updateAttribute(id, data));
  ipcMain.handle('attr:delete', (_e, id) => deleteAttribute(id));

  // Связи
  ipcMain.handle('rel:list', (_e, bookId) => listRelationships(bookId));
  ipcMain.handle('rel:list-series', (_e, seriesId) => listSeriesRelationships(seriesId));
  ipcMain.handle('rel:for-character', (_e, characterId) => listCharacterRelationships(characterId));
  ipcMain.handle('rel:create', (_e, data) => createRelationship(data));
  ipcMain.handle('rel:delete', (_e, id) => deleteRelationship(id));
}

module.exports = {
  configure,
  registerIpc,
  RELATION_COLORS,
  listCharacters,
  listSeriesCharacters,
  listCharactersForBook,
  getCharacter,
  createCharacter,
  createSeriesCharacter,
  updateCharacter,
  deleteCharacter,
  pickPortrait,
  removePortrait,
  copyCharacterToSeries,
  copySeriesCharacterToBook,
  listAttributes,
  getAttribute,
  createAttribute,
  updateAttribute,
  deleteAttribute,
  listRelationships,
  listSeriesRelationships,
  listCharacterRelationships,
  createRelationship,
  deleteRelationship
};