'use strict';
// ============================================================================
// Репозиторий «Концепция и основы мира» — WP4 (ТЗ 5.1.2, 5.1.3, план фаза 1).
//
// Концепция книги (таблица concept, 1:1 к книге): 8 полей; готовность
// («N из 8, X%») вычисляется приложением по непустым полям (примечание к
// схеме: заполнение хранит приложение). Строка концепции создаётся лениво —
// при первом сохранении.
//
// Основы мира: категории (world_category) и элементы (world_element).
// У элемента: заголовок (инлайн-переименование), описание, категория
// (NULL = «Нет»), чекбокс «включать в контекст ИИ» (enabled), изображение
// (фаза 1 — загрузка файла; image_asset kind='illustration'), статус
// «Черновик»/«Готово» (is_draft), drag-сортировка (sort_order).
//
// Изменения «трогают» book.updated_at (явный touchBook), чтобы сортировка
// библиотеки и «Продолжить» работали. Модуль не требует electron на уровне
// импорта — usable из тестовых скриптов (scripts/smoke-world.mjs).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_NAME = 200; // названия категорий и заголовки элементов
const MAX_TEXT = 20000; // описания элементов и поля концепции
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 МБ — разумный предел изображения

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp'
};

// 8 полей концепции (ТЗ 5.1.2) — порядок важен для интерфейса.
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

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** Папка ассетов: <userData>\assets (ТЗ 4.4). */
let assetsDir = null;

function configure({ db, assets }) {
  dbh = db;
  assetsDir = assets;
}

function requireReady() {
  if (!dbh || !assetsDir) throw new Error('Мир ещё не настроен (world.configure)');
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

// '[v9] Серийная база знаний': проверка серии.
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

// '[v10] Копирование карточек (решение №30)': нормализация заголовка/имени для
// проверки дублей в области (реестр, Ё→Е, пробелы — как import.normName).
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

// --- Концепция книги (ТЗ 5.1.2) ----------------------------------------------

function conceptView(bookId) {
  const row = dbh.prepare('SELECT * FROM concept WHERE book_id = ?').get(bookId);
  const fields = {};
  let filled = 0;
  for (const f of CONCEPT_FIELDS) {
    const v = row ? String(row[f] ?? '') : '';
    fields[f] = v;
    if (v.trim()) filled++;
  }
  const total = CONCEPT_FIELDS.length;
  return {
    book_id: bookId,
    fields,
    filled,
    total,
    percent: Math.round((filled / total) * 100),
    ready: filled === total,
    updated_at: row ? row.updated_at : null
  };
}

function getConcept(bookId) {
  requireReady();
  return conceptView(requireBook(bookId));
}

/** Сохранение концепции (частичное или полное); строка создаётся лениво. */
function saveConcept(bookId, data) {
  requireReady();
  const id = requireBook(bookId);
  const existing = dbh.prepare('SELECT book_id FROM concept WHERE book_id = ?').get(id);

  const updates = {};
  for (const f of CONCEPT_FIELDS) {
    if (data && data[f] !== undefined) updates[f] = cleanText(data[f], `Поле «${f}» концепции`);
  }

  if (!existing) {
    const cols = [...CONCEPT_FIELDS.filter((f) => updates[f] !== undefined), 'book_id'];
    const vals = cols.map((c) => (c === 'book_id' ? id : updates[c]));
    dbh
      .prepare(`INSERT INTO concept (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...vals);
  } else if (Object.keys(updates).length > 0) {
    const sets = Object.keys(updates).map((f) => `${f} = ?`);
    dbh
      .prepare(`UPDATE concept SET ${sets.join(', ')}, updated_at = datetime('now') WHERE book_id = ?`)
      .run(...Object.values(updates), id);
  }

  touchBook(id);
  return conceptView(id);
}

// --- Основы мира: категории (ТЗ 5.1.3) ----------------------------------------

function categoryView(row) {
  return { ...row, element_count: row.element_count ?? 0 };
}

function listCategories(bookId) {
  return dbh
    .prepare(
      `SELECT c.id, c.book_id, c.series_id, c.name, c.sort_order,
              (SELECT COUNT(*) FROM world_element e WHERE e.category_id = c.id) AS element_count
         FROM world_category c
        WHERE c.book_id = ?
        ORDER BY c.sort_order ASC, c.name ASC`
    )
    .all(bookId)
    .map(categoryView);
}

/** '[v9]' Категории СЕРИИ. */
function listSeriesCategories(seriesId) {
  const sid = requireSeries(seriesId);
  return dbh
    .prepare(
      `SELECT c.id, c.book_id, c.series_id, c.name, c.sort_order,
              (SELECT COUNT(*) FROM world_element e WHERE e.category_id = c.id) AS element_count
         FROM world_category c
        WHERE c.series_id = ?
        ORDER BY c.sort_order ASC, c.name ASC`
    )
    .all(sid)
    .map(categoryView);
}

function createCategory(bookId, name) {
  requireReady();
  const id = requireBook(bookId);
  const n = cleanName(name, 'Категория');
  const next = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_category WHERE book_id = ?')
    .get(id).n;
  const newId = dbh
    .prepare('INSERT INTO world_category (book_id, name, sort_order) VALUES (?, ?, ?)')
    .run(id, n, next).lastInsertRowid;
  touchBook(id);
  return listCategories(id).find((c) => c.id === newId);
}

/** '[v9]' Новая категория СЕРИИ. */
function createSeriesCategory(seriesId, name) {
  requireReady();
  const sid = requireSeries(seriesId);
  const n = cleanName(name, 'Категория');
  const next = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_category WHERE series_id = ?')
    .get(sid).n;
  const newId = dbh
    .prepare('INSERT INTO world_category (series_id, name, sort_order) VALUES (?, ?, ?)')
    .run(sid, n, next).lastInsertRowid;
  return listSeriesCategories(sid).find((c) => c.id === newId);
}

function renameCategory(id, name) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM world_category WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Категория не найдена');
  const n = cleanName(name, 'Категория');
  dbh.prepare('UPDATE world_category SET name = ? WHERE id = ?').run(n, row.id);
  touchBook(row.book_id);
  return categoryView(
    dbh.prepare(
      `SELECT c.id, c.book_id, c.series_id, c.name, c.sort_order,
              (SELECT COUNT(*) FROM world_element e WHERE e.category_id = c.id) AS element_count
         FROM world_category c WHERE c.id = ?`
    ).get(row.id)
  );
}

// Удаление категории: элементы сохраняются, их category_id → NULL (FK SET NULL).
function deleteCategory(id) {
  requireReady();
  const row = dbh.prepare('SELECT id, book_id FROM world_category WHERE id = ?').get(Number(id));
  if (!row) return;
  dbh.prepare('DELETE FROM world_category WHERE id = ?').run(row.id);
  touchBook(row.book_id);
}

// --- Основы мира: элементы (ТЗ 5.1.3) -----------------------------------------

const ELEMENT_SELECT = `
  SELECT e.id, e.book_id, e.series_id, e.category_id, c.name AS category_name, e.title, e.body,
         e.enabled, e.image_asset_id, e.is_draft, e.sort_order, e.created_at, e.updated_at
    FROM world_element e
    LEFT JOIN world_category c ON c.id = e.category_id`;

function elementView(row) {
  return {
    ...row,
    enabled: !!row.enabled,
    is_draft: !!row.is_draft
  };
}

function getElement(id) {
  const row = dbh.prepare(`${ELEMENT_SELECT} WHERE e.id = ?`).get(Number(id));
  return row ? elementView(row) : null;
}

function listElements(bookId, categoryId = null) {
  let sql = `${ELEMENT_SELECT} WHERE e.book_id = ?`;
  const params = [bookId];
  if (categoryId != null) {
    sql += ' AND e.category_id = ?';
    params.push(categoryId);
  }
  sql += ' ORDER BY e.sort_order ASC, e.id ASC';
  return dbh.prepare(sql).all(...params).map(elementView);
}

/** '[v9]' Элементы СЕРИИ (опционально — фильтр по серийной категории). */
function listSeriesElements(seriesId, categoryId = null) {
  const sid = requireSeries(seriesId);
  let sql = `${ELEMENT_SELECT} WHERE e.series_id = ?`;
  const params = [sid];
  if (categoryId != null) {
    sql += ' AND e.category_id = ?';
    params.push(categoryId);
  }
  sql += ' ORDER BY e.sort_order ASC, e.id ASC';
  return dbh.prepare(sql).all(...params).map(elementView);
}

/** Полный снимок вкладки «Основы мира»: категории + все элементы. */
function getWorld(bookId) {
  requireReady();
  const id = requireBook(bookId);
  return {
    categories: listCategories(id),
    elements: listElements(id)
  };
}

/** '[v9]' Снимок «Основы мира» СЕРИИ. */
function getSeriesWorld(seriesId) {
  requireReady();
  const sid = requireSeries(seriesId);
  return {
    categories: listSeriesCategories(sid),
    elements: listSeriesElements(sid)
  };
}

/** Новый элемент: заголовок по умолчанию «Элемент N» (автонумерация, как WP3). */
function createElement(bookId, categoryId = null) {
  requireReady();
  const id = requireBook(bookId);
  if (categoryId != null) {
    const cat = dbh
      .prepare('SELECT id FROM world_category WHERE id = ? AND book_id = ?')
      .get(Number(categoryId), id);
    if (!cat) throw new Error('Выбранная категория не найдена');
  }
  const count = dbh.prepare('SELECT COUNT(*) AS n FROM world_element WHERE book_id = ?').get(id).n;
  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_element WHERE book_id = ?')
    .get(id).n;
  const newId = dbh
    .prepare('INSERT INTO world_element (book_id, category_id, title, sort_order) VALUES (?, ?, ?, ?)')
    .run(id, categoryId ?? null, `Элемент ${count + 1}`, nextOrder).lastInsertRowid;
  touchBook(id);
  return getElement(newId);
}

/** '[v9]' Новый элемент СЕРИИ. */
function createSeriesElement(seriesId, categoryId = null) {
  requireReady();
  const sid = requireSeries(seriesId);
  if (categoryId != null) {
    const cat = dbh
      .prepare('SELECT id FROM world_category WHERE id = ? AND series_id = ?')
      .get(Number(categoryId), sid);
    if (!cat) throw new Error('Выбранная категория не найдена');
  }
  const count = dbh.prepare('SELECT COUNT(*) AS n FROM world_element WHERE series_id = ?').get(sid).n;
  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_element WHERE series_id = ?')
    .get(sid).n;
  const newId = dbh
    .prepare('INSERT INTO world_element (series_id, category_id, title, sort_order) VALUES (?, ?, ?, ?)')
    .run(sid, categoryId ?? null, `Элемент ${count + 1}`, nextOrder).lastInsertRowid;
  return getElement(newId);
}

/** Частичное обновление элемента: title/body/category_id/enabled/is_draft. */
function updateElement(id, data) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM world_element WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Элемент мира не найден');

  const updates = {};
  if (data.title !== undefined) updates.title = optionalName(data.title, 'Заголовок элемента');
  if (data.body !== undefined) updates.body = cleanText(data.body, 'Описание элемента');
  if (data.category_id !== undefined) {
    if (data.category_id != null) {
      // '[v9]' Категория проверяется в пределах области элемента (книга или серия).
      const cat =
        row.series_id != null
          ? dbh
              .prepare('SELECT id FROM world_category WHERE id = ? AND series_id = ?')
              .get(Number(data.category_id), row.series_id)
          : dbh
              .prepare('SELECT id FROM world_category WHERE id = ? AND book_id = ?')
              .get(Number(data.category_id), row.book_id);
      if (!cat) throw new Error('Выбранная категория не найдена');
    }
    updates.category_id = data.category_id ?? null;
  }
  if (data.enabled !== undefined) updates.enabled = data.enabled ? 1 : 0;
  if (data.is_draft !== undefined) updates.is_draft = data.is_draft ? 1 : 0;

  if (Object.keys(updates).length > 0) {
    const sets = Object.keys(updates).map((k) => `${k} = ?`);
    dbh
      .prepare(
        `UPDATE world_element SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`
      )
      .run(...Object.values(updates), row.id);
  }
  touchBook(row.book_id);
  return getElement(row.id);
}

/** Переупорядочивание элементов внутри книги (drag-and-drop). */
function reorderElements(bookId, orderedIds) {
  requireReady();
  const id = requireBook(bookId);
  const ids = orderedIds.map(Number);
  const existing = new Set(
    dbh.prepare('SELECT id FROM world_element WHERE book_id = ?').all(id).map((r) => r.id)
  );
  if (ids.length !== existing.size || !ids.every((i) => existing.has(i))) {
    throw new Error('Список элементов не совпадает с составом книги');
  }
  const tx = dbh.transaction(() => {
    ids.forEach((elemId, index) => {
      dbh.prepare('UPDATE world_element SET sort_order = ? WHERE id = ? AND book_id = ?').run(
        index,
        elemId,
        id
      );
    });
  });
  tx();
  touchBook(id);
}

/** '[v9]' Переупорядочивание элементов СЕРИИ (drag-and-drop). */
function reorderSeriesElements(seriesId, orderedIds) {
  requireReady();
  const sid = requireSeries(seriesId);
  const ids = orderedIds.map(Number);
  const existing = new Set(
    dbh.prepare('SELECT id FROM world_element WHERE series_id = ?').all(sid).map((r) => r.id)
  );
  if (ids.length !== existing.size || !ids.every((i) => existing.has(i))) {
    throw new Error('Список элементов не совпадает с составом серии');
  }
  const tx = dbh.transaction(() => {
    ids.forEach((elemId, index) => {
      dbh.prepare('UPDATE world_element SET sort_order = ? WHERE id = ? AND series_id = ?').run(
        index,
        elemId,
        sid
      );
    });
  });
  tx();
}

function deleteElement(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM world_element WHERE id = ?').get(Number(id));
  if (!row) return;
  const tx = dbh.transaction(() => {
    dropImageAsset(row.image_asset_id); // файл и запись изображения элемента
    dbh.prepare('DELETE FROM world_element WHERE id = ?').run(row.id);
  });
  tx();
  touchBook(row.book_id);
}

// --- Изображение элемента (фаза 1 — загрузка файла; ТЗ 5.1.3) -----------------

/**
 * Диалог выбора файла → копия в <assets>\world → image_asset (kind
 * 'illustration') + element.image_asset_id. Старое изображение заменяется.
 * Возвращает { imageId, dataUrl } или null при отмене выбора.
 */
async function pickElementImage(elementId) {
  requireReady();
  // electron подключается лениво: вне Electron (тесты) функция не вызывается.
  const { dialog, BrowserWindow } = require('electron');
  const elem = dbh.prepare('SELECT * FROM world_element WHERE id = ?').get(Number(elementId));
  if (!elem) throw new Error('Элемент мира не найден');

  const win = BrowserWindow.getAllWindows()[0] ?? null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите изображение элемента',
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

  const worldDir = path.join(assetsDir, 'world');
  fs.mkdirSync(worldDir, { recursive: true });
  const relPath = path.posix.join(
    'world',
    `element-${elem.id}-${crypto.randomBytes(6).toString('hex')}.${ext}`
  );
  fs.writeFileSync(path.join(assetsDir, relPath), data);

  const apply = dbh.transaction(() => {
    const info = dbh
      .prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (?, 'illustration', ?)")
      .run(elem.book_id, relPath);
    dbh.prepare('UPDATE world_element SET image_asset_id = ? WHERE id = ?').run(
      info.lastInsertRowid,
      elem.id
    );
    dropImageAsset(elem.image_asset_id); // старое изображение заменяется
    return info.lastInsertRowid;
  });
  const imageId = apply();
  touchBook(elem.book_id);
  return { imageId, dataUrl: toDataUrl(path.join(assetsDir, relPath)) };
}

function removeElementImage(elementId) {
  requireReady();
  const elem = dbh.prepare('SELECT * FROM world_element WHERE id = ?').get(Number(elementId));
  if (!elem) throw new Error('Элемент мира не найден');
  if (!elem.image_asset_id) return getElement(elem.id);
  const tx = dbh.transaction(() => {
    dbh.prepare('UPDATE world_element SET image_asset_id = NULL WHERE id = ?').run(elem.id);
    dropImageAsset(elem.image_asset_id);
  });
  tx();
  touchBook(elem.book_id);
  return getElement(elem.id);
}

// --- Копирование карточек между областями (решение №30, 26.12.2026) ----------
// Копия элемента мира — НЕЗАВИСИМАЯ карточка в целевой области: заголовок,
// описание, флаги и изображение (файл дублируется). Категория в целевой
// области ищется по нормализованному имени, при отсутствии создаётся.
// Копирование — только между книгой и ЕЁ серией; элемент с тем же именем в
// целевой области — ошибка. Исходник остаётся на месте.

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

/**
 * '[v10]' Категория для копии: поиск по нормализованному имени в целевой
 * области (book_id или series_id), при отсутствии — создание.
 */
function ensureCategoryInScope(scopeCol, scopeId, name) {
  const rows = dbh.prepare(`SELECT id, name FROM world_category WHERE ${scopeCol} = ?`).all(scopeId);
  const found = rows.find((r) => normKey(r.name) === normKey(name));
  if (found) return found.id;
  const next = dbh
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_category WHERE ${scopeCol} = ?`)
    .get(scopeId).n;
  return Number(
    dbh.prepare(`INSERT INTO world_category (${scopeCol}, name, sort_order) VALUES (?, ?, ?)`).run(
      scopeId,
      String(name ?? '').trim() || 'Категория',
      next
    ).lastInsertRowid
  );
}

/** Книжный элемент мира → копия в серию (сквозной элемент цикла). */
function copyElementToSeries(elementId) {
  requireReady();
  const el = dbh.prepare('SELECT * FROM world_element WHERE id = ?').get(Number(elementId));
  if (!el) throw new Error('Элемент мира не найден');
  if (el.series_id != null) throw new Error('Элемент уже относится к циклу');
  const book = dbh.prepare('SELECT id, series_id FROM book WHERE id = ?').get(el.book_id);
  if (!book || book.series_id == null) throw new Error('Книга не входит в цикл');
  const dup = dbh
    .prepare('SELECT id, title FROM world_element WHERE series_id = ?')
    .all(book.series_id)
    .find((r) => normKey(r.title) === normKey(el.title));
  if (dup) throw new Error(`В цикле уже есть элемент «${el.title}»`);

  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_element WHERE series_id = ?')
    .get(book.series_id).n;
  const tx = dbh.transaction(() => {
    let targetCatId = null;
    if (el.category_id != null) {
      const cat = dbh.prepare('SELECT name FROM world_category WHERE id = ?').get(el.category_id);
      if (cat) targetCatId = ensureCategoryInScope('series_id', book.series_id, cat.name);
    }
    const newId = Number(
      dbh
        .prepare(
          `INSERT INTO world_element (series_id, category_id, title, body, enabled, image_asset_id, is_draft, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          book.series_id,
          targetCatId,
          el.title,
          el.body,
          el.enabled,
          copyImageAsset(el.image_asset_id, null),
          el.is_draft,
          nextOrder
        ).lastInsertRowid
    );
    return newId;
  });
  return getElement(tx());
}

/** Серийный элемент мира → копия в книгу цикла. */
function copySeriesElementToBook(elementId, bookId) {
  requireReady();
  const el = dbh.prepare('SELECT * FROM world_element WHERE id = ?').get(Number(elementId));
  if (!el) throw new Error('Элемент мира не найден');
  if (el.series_id == null) throw new Error('Элемент уже относится к книге');
  const book = dbh.prepare('SELECT id, series_id FROM book WHERE id = ?').get(Number(bookId));
  if (!book) throw new Error('Книга не найдена');
  if (book.series_id !== el.series_id) throw new Error('Книга не входит в цикл этого элемента');
  const dup = dbh
    .prepare('SELECT id, title FROM world_element WHERE book_id = ?')
    .all(book.id)
    .find((r) => normKey(r.title) === normKey(el.title));
  if (dup) throw new Error(`В книге уже есть элемент «${el.title}»`);

  const nextOrder = dbh
    .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM world_element WHERE book_id = ?')
    .get(book.id).n;
  const tx = dbh.transaction(() => {
    let targetCatId = null;
    if (el.category_id != null) {
      const cat = dbh.prepare('SELECT name FROM world_category WHERE id = ?').get(el.category_id);
      if (cat) targetCatId = ensureCategoryInScope('book_id', book.id, cat.name);
    }
    const newId = Number(
      dbh
        .prepare(
          `INSERT INTO world_element (book_id, category_id, title, body, enabled, image_asset_id, is_draft, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          book.id,
          targetCatId,
          el.title,
          el.body,
          el.enabled,
          copyImageAsset(el.image_asset_id, book.id),
          el.is_draft,
          nextOrder
        ).lastInsertRowid
    );
    return newId;
  });
  const newId = tx();
  touchBook(book.id);
  return getElement(newId);
}

// --- IPC ----------------------------------------------------------------------

function registerIpc(ipcMain) {
  // Концепция (ТЗ 5.1.2)
  ipcMain.handle('concept:get', (_e, bookId) => getConcept(bookId));
  ipcMain.handle('concept:save', (_e, bookId, data) => saveConcept(bookId, data));

  // Основы мира (ТЗ 5.1.3)
  ipcMain.handle('world:get', (_e, bookId) => getWorld(bookId));
  ipcMain.handle('category:create', (_e, bookId, name) => createCategory(bookId, name));
  ipcMain.handle('category:rename', (_e, id, name) => renameCategory(id, name));
  ipcMain.handle('category:delete', (_e, id) => deleteCategory(id));
  ipcMain.handle('element:create', (_e, bookId, categoryId) => createElement(bookId, categoryId));
  ipcMain.handle('element:update', (_e, id, data) => updateElement(id, data));
  ipcMain.handle('element:reorder', (_e, bookId, orderedIds) => reorderElements(bookId, orderedIds));
  ipcMain.handle('element:delete', (_e, id) => deleteElement(id));
  ipcMain.handle('element:pick-image', (_e, elementId) => pickElementImage(elementId));
  ipcMain.handle('element:remove-image', (_e, elementId) => removeElementImage(elementId));

  // '[v9] Серийная база знаний'
  ipcMain.handle('world:get-series', (_e, seriesId) => getSeriesWorld(seriesId));
  ipcMain.handle('category:create-series', (_e, seriesId, name) => createSeriesCategory(seriesId, name));
  ipcMain.handle('element:create-series', (_e, seriesId, categoryId) => createSeriesElement(seriesId, categoryId));
  ipcMain.handle('element:reorder-series', (_e, seriesId, orderedIds) => reorderSeriesElements(seriesId, orderedIds));
  // '[v10] Копирование карточек (решение №30)'
  ipcMain.handle('element:copy-to-series', (_e, elementId) => copyElementToSeries(elementId));
  ipcMain.handle('element:copy-series-to-book', (_e, elementId, bookId) =>
    copySeriesElementToBook(elementId, bookId)
  );
}

module.exports = {
  configure,
  registerIpc,
  CONCEPT_FIELDS,
  getConcept,
  saveConcept,
  getWorld,
  getSeriesWorld,
  listCategories,
  listSeriesCategories,
  createCategory,
  createSeriesCategory,
  renameCategory,
  deleteCategory,
  listElements,
  listSeriesElements,
  getElement,
  createElement,
  createSeriesElement,
  updateElement,
  reorderElements,
  reorderSeriesElements,
  deleteElement,
  pickElementImage,
  removeElementImage,
  copyElementToSeries,
  copySeriesElementToBook
};