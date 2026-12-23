'use strict';
// ============================================================================
// Репозиторий «Библиотека и книги» — WP2 (ТЗ 5.1.1, план фаза 1).
// Серии и книги: создание/переименование/удаление, обложки (загрузка файла
// в папку ассетов + таблица image_asset). Удаление серии сохраняет книги
// (FK series_id → SET NULL, решение схемы №4); удаление книги каскадно
// удаляет все её данные и файлы её ассетов.
// WP13 (план фаза 2 §3): обложки серий — загрузка файла, применение
// существующего ассета (арт-студия), сброс; при удалении серии освобождается
// только «сиротская» обложка серии.
//
// Модуль не требует electron на уровне импорта (electron подключается лениво
// только в pickCover), поэтому usable из тестовых скриптов (scripts/smoke-library.mjs).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_NAME = 200; // ограничение длины названия серии/книги
const MAX_COVER_BYTES = 15 * 1024 * 1024; // 15 МБ — разумный предел обложки

const COVER_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp'
};

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** Папка ассетов: <userData>\assets (ТЗ 4.4). */
let assetsDir = null;
/** Хук WP5: onBookDeleted(bookId) — очистка RAG-индекса книги. */
let onBookDeleted = null;

function configure({ db, assets, onBookDeleted: hook }) {
  dbh = db;
  assetsDir = assets;
  onBookDeleted = typeof hook === 'function' ? hook : null;
}

function requireReady() {
  if (!dbh || !assetsDir) throw new Error('Библиотека ещё не настроена (library.configure)');
}

// --- Вспомогательные ---------------------------------------------------------

function cleanName(value, what) {
  const t = String(value ?? '').trim();
  if (!t) throw new Error(`${what}: укажите название`);
  if (t.length > MAX_NAME) throw new Error(`${what}: название длиннее ${MAX_NAME} символов`);
  return t;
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

// --- Серии -------------------------------------------------------------------

function listLibrary() {
  requireReady();
  const series = dbh
    .prepare(
      `SELECT s.id, s.name, s.sort_order, s.cover_image_id, s.created_at, s.updated_at,
              (SELECT COUNT(*) FROM book b WHERE b.series_id = s.id) AS book_count
         FROM series s
        ORDER BY s.sort_order ASC, s.name ASC`
    )
    .all();
  const books = dbh
    .prepare(
      `SELECT b.id, b.title, b.series_id, s.name AS series_name, b.cover_image_id,
              b.created_at, b.updated_at,
              (SELECT COUNT(*) FROM chapter c WHERE c.book_id = b.id) AS chapter_count,
              (SELECT COUNT(*) FROM scene sc JOIN chapter c2 ON c2.id = sc.chapter_id
                WHERE c2.book_id = b.id) AS scene_count
         FROM book b
         LEFT JOIN series s ON s.id = b.series_id
        ORDER BY b.updated_at DESC, b.id DESC`
    )
    .all();
  return { series, books };
}

function getSeries(id) {
  return (
    dbh
      .prepare(
        `SELECT s.id, s.name, s.sort_order, s.cover_image_id, s.created_at, s.updated_at,
                (SELECT COUNT(*) FROM book b WHERE b.series_id = s.id) AS book_count
           FROM series s WHERE s.id = ?`
      )
      .get(id) ?? null
  );
}

function createSeries(name) {
  requireReady();
  const n = cleanName(name, 'Серия');
  const next = dbh.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM series').get().n;
  const id = dbh.prepare('INSERT INTO series (name, sort_order) VALUES (?, ?)').run(n, next).lastInsertRowid;
  return getSeries(id);
}

function renameSeries(id, name) {
  requireReady();
  const n = cleanName(name, 'Серия');
  const info = dbh
    .prepare("UPDATE series SET name = ?, updated_at = datetime('now') WHERE id = ?")
    .run(n, id);
  if (info.changes === 0) throw new Error('Серия не найдена');
  return getSeries(id);
}

// Удаление серии: книги сохраняются, их series_id становится NULL (FK SET NULL).
// WP13: обложка серии удаляется (запись + файл), только если она «сирота» —
// book_id NULL и на неё больше никто не ссылается (обложки книг не трогаются).
// '[v9]' Серийные сущности (персонажи/категории/элементы/линии/связи) удаляются
// каскадом FK; их файлы портретов/изображений (image_asset book_id NULL) чистим
// явно до удаления серии, иначе файлы остались бы сиротами на диске.
function deleteSeries(id) {
  requireReady();
  const sid = Number(id);
  const row = dbh.prepare('SELECT cover_image_id FROM series WHERE id = ?').get(sid);
  if (!row) throw new Error('Серия не найдена');
  // '[v9]' Явная очистка файлов серийных сущностей до каскада.
  const assetIds = dbh
    .prepare(
      `SELECT portrait_image_id AS aid FROM character WHERE series_id = ? AND portrait_image_id IS NOT NULL
       UNION
       SELECT image_asset_id FROM world_element WHERE series_id = ? AND image_asset_id IS NOT NULL`
    )
    .all(sid, sid)
    .map((r) => r.aid);
  const tx = dbh.transaction(() => {
    for (const aid of assetIds) {
      const a = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(aid);
      dbh.prepare('DELETE FROM image_asset WHERE id = ?').run(aid);
      if (a) unlinkAsset(a.path);
    }
    dbh.prepare('DELETE FROM series WHERE id = ?').run(sid);
  });
  tx();
  if (row.cover_image_id != null) releaseCoverAsset(row.cover_image_id);
}

// '[v9]' Счётчики серийных сущностей — для диалога подтверждения удаления серии.
function seriesStats(id) {
  requireReady();
  const sid = Number(id);
  const s = dbh.prepare('SELECT id FROM series WHERE id = ?').get(sid);
  if (!s) throw new Error('Серия не найдена');
  const one = (sql) => dbh.prepare(sql).get(sid).c;
  return {
    characters: one('SELECT COUNT(*) AS c FROM character WHERE series_id = ?'),
    categories: one('SELECT COUNT(*) AS c FROM world_category WHERE series_id = ?'),
    elements: one('SELECT COUNT(*) AS c FROM world_element WHERE series_id = ?'),
    plotlines: one('SELECT COUNT(*) AS c FROM plotline WHERE series_id = ?'),
    relationships: one('SELECT COUNT(*) AS c FROM relationship WHERE series_id = ?')
  };
}

// WP13: освобождение ассета обложки — удаление записи и файла, если ассет
// никем больше не используется (не обложка книги/другой серии и book_id NULL).
// Если ассет относится к книге или на него ссылается книга — связь лишь
// снимается, файл и запись остаются.
function releaseCoverAsset(assetId) {
  const asset = dbh.prepare('SELECT id, book_id, path FROM image_asset WHERE id = ?').get(Number(assetId));
  if (!asset) return;
  const refs = dbh
    .prepare(
      `SELECT (SELECT COUNT(*) FROM book WHERE cover_image_id = ?)
            + (SELECT COUNT(*) FROM series WHERE cover_image_id = ?) AS n`
    )
    .get(asset.id, asset.id).n;
  if (asset.book_id != null || refs > 0) return; // используется — не удаляем
  dbh.prepare('DELETE FROM image_asset WHERE id = ?').run(asset.id);
  unlinkAsset(asset.path);
}

// --- Книги -------------------------------------------------------------------

function getBook(id) {
  return (
    dbh
      .prepare(
        `SELECT b.id, b.title, b.series_id, s.name AS series_name, b.cover_image_id,
                b.created_at, b.updated_at
           FROM book b LEFT JOIN series s ON s.id = b.series_id
          WHERE b.id = ?`
      )
      .get(id) ?? null
  );
}

function createBook({ title, seriesId }) {
  requireReady();
  const t = cleanName(title, 'Книга');
  if (seriesId != null) {
    const s = dbh.prepare('SELECT id FROM series WHERE id = ?').get(seriesId);
    if (!s) throw new Error('Выбранная серия не найдена');
  }
  const id = dbh
    .prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId ?? null, t)
    .lastInsertRowid;
  return getBook(id);
}

// Переименование: updated_at поднимает триггер trg_book_touch (schema_library.sql).
function renameBook(id, title) {
  requireReady();
  const t = cleanName(title, 'Книга');
  const info = dbh.prepare('UPDATE book SET title = ? WHERE id = ?').run(t, id);
  if (info.changes === 0) throw new Error('Книга не найдена');
  return getBook(id);
}

// Перенос книги в серию / из серии (серия может быть null).
function moveBook(id, seriesId) {
  requireReady();
  if (seriesId != null) {
    const s = dbh.prepare('SELECT id FROM series WHERE id = ?').get(seriesId);
    if (!s) throw new Error('Целевая серия не найдена');
  }
  const info = dbh.prepare('UPDATE book SET series_id = ? WHERE id = ?').run(seriesId ?? null, id);
  if (info.changes === 0) throw new Error('Книга не найдена');
  return getBook(id);
}

// Удаление книги: каскад БД чистит все её данные (решение схемы №4),
// файлы её ассетов удаляются с диска.
function deleteBook(id) {
  requireReady();
  const bid = Number(id);
  const assets = dbh.prepare('SELECT id, path FROM image_asset WHERE book_id = ?').all(bid);
  dbh.prepare('DELETE FROM book WHERE id = ?').run(bid);
  for (const a of assets) unlinkAsset(a.path);
  if (onBookDeleted) {
    try {
      onBookDeleted(bid);
    } catch (e) {
      console.error('library: хук onBookDeleted завершился ошибкой:', e.message);
    }
  }
}

// --- Обложки -----------------------------------------------------------------

function readImage(imageId) {
  requireReady();
  const row = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(imageId);
  if (!row) return null;
  const abs = path.resolve(assetsDir, row.path);
  if (!abs.startsWith(path.resolve(assetsDir)) || !fs.existsSync(abs)) return null;
  return toDataUrl(abs);
}

// Диалог выбора файла → копия в <assets>\covers → image_asset + cover_image_id книги.
// Возвращает { imageId, dataUrl } или null, если пользователь отменил выбор.
async function pickCover(bookId) {
  requireReady();
  // electron подключается лениво: вне Electron (тесты) функция не вызывается.
  const { dialog, BrowserWindow } = require('electron');
  const book = dbh.prepare('SELECT id FROM book WHERE id = ?').get(bookId);
  if (!book) throw new Error('Книга не найдена');

  const win = BrowserWindow.getAllWindows()[0] ?? null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите изображение обложки',
    defaultPath: assetsDir,
    filters: [{ name: 'Изображения', extensions: COVER_EXTS }],
    properties: ['openFile']
  });
  if (res.canceled || res.filePaths.length === 0) return null;

  const src = res.filePaths[0];
  const ext = path.extname(src).slice(1).toLowerCase();
  if (!COVER_EXTS.includes(ext)) throw new Error('Неподдерживаемый формат изображения');
  const data = fs.readFileSync(src);
  if (data.length > MAX_COVER_BYTES) {
    throw new Error(`Файл слишком большой (максимум ${Math.round(MAX_COVER_BYTES / 1024 / 1024)} МБ)`);
  }

  const coversDir = path.join(assetsDir, 'covers');
  fs.mkdirSync(coversDir, { recursive: true });
  const relPath = path.posix.join('covers', `cover-${bookId}-${crypto.randomBytes(6).toString('hex')}.${ext}`);
  fs.writeFileSync(path.join(assetsDir, relPath), data);

  const apply = dbh.transaction(() => {
    const prev = dbh.prepare('SELECT cover_image_id FROM book WHERE id = ?').get(bookId);
    const info = dbh
      .prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (?, 'cover', ?)")
      .run(bookId, relPath);
    dbh.prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(info.lastInsertRowid, bookId);
    // Старая обложка заменяется: запись и файл удаляются.
    if (prev?.cover_image_id) {
      const old = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(prev.cover_image_id);
      dbh.prepare('DELETE FROM image_asset WHERE id = ?').run(prev.cover_image_id);
      if (old) unlinkAsset(old.path);
    }
    return info.lastInsertRowid;
  });
  const imageId = apply();
  return { imageId, dataUrl: toDataUrl(path.join(assetsDir, relPath)) };
}

// --- Обложки серий (WP13, план фаза 2 §3) --------------------------------------

function requireSeries(id) {
  const sid = Number(id);
  const row = dbh.prepare('SELECT id, name, cover_image_id FROM series WHERE id = ?').get(sid);
  if (!row) throw new Error('Серия не найдена');
  return row;
}

// Применение существующего ассета как обложки серии (series.cover_image_id).
// Используется арт-студией («Сделать обложкой серии») и галереей. Старая
// обложка серии освобождается (releaseCoverAsset). Возвращает превью.
function setSeriesCover(seriesId, assetId) {
  requireReady();
  const series = requireSeries(seriesId);
  const asset = dbh.prepare('SELECT id, path FROM image_asset WHERE id = ?').get(Number(assetId));
  if (!asset) throw new Error('Изображение не найдено');
  dbh.transaction(() => {
    dbh.prepare("UPDATE series SET cover_image_id = ?, updated_at = datetime('now') WHERE id = ?").run(
      Number(asset.id),
      series.id
    );
    if (series.cover_image_id != null && Number(series.cover_image_id) !== Number(asset.id)) {
      releaseCoverAsset(series.cover_image_id);
    }
  })();
  return {
    seriesId: series.id,
    coverImageId: Number(asset.id),
    dataUrl: toDataUrl(path.join(assetsDir, asset.path))
  };
}

// Сброс обложки серии (cover_image_id = NULL). Файл и запись ассета
// остаются на диске/в БД (аналогично сбросу обложки книги в студии).
function resetSeriesCover(seriesId) {
  requireReady();
  const series = requireSeries(seriesId);
  dbh.prepare('UPDATE series SET cover_image_id = NULL WHERE id = ?').run(series.id);
  return { seriesId: series.id, coverImageId: null };
}

// Диалог выбора файла → копия в <assets>\covers → image_asset (book_id NULL,
// kind='cover') → series.cover_image_id. Аналог pickCover для книги.
// Возвращает { imageId, dataUrl } или null, если пользователь отменил выбор.
async function pickSeriesCover(seriesId) {
  requireReady();
  // electron подключается лениво: вне Electron (тесты) функция не вызывается.
  const { dialog, BrowserWindow } = require('electron');
  const series = requireSeries(seriesId);

  const win = BrowserWindow.getAllWindows()[0] ?? null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите изображение обложки серии',
    defaultPath: assetsDir,
    filters: [{ name: 'Изображения', extensions: COVER_EXTS }],
    properties: ['openFile']
  });
  if (res.canceled || res.filePaths.length === 0) return null;

  const src = res.filePaths[0];
  const ext = path.extname(src).slice(1).toLowerCase();
  if (!COVER_EXTS.includes(ext)) throw new Error('Неподдерживаемый формат изображения');
  const data = fs.readFileSync(src);
  if (data.length > MAX_COVER_BYTES) {
    throw new Error(`Файл слишком большой (максимум ${Math.round(MAX_COVER_BYTES / 1024 / 1024)} МБ)`);
  }

  const coversDir = path.join(assetsDir, 'covers');
  fs.mkdirSync(coversDir, { recursive: true });
  const relPath = path.posix.join('covers', `series-${series.id}-${crypto.randomBytes(6).toString('hex')}.${ext}`);
  fs.writeFileSync(path.join(assetsDir, relPath), data);

  const apply = dbh.transaction(() => {
    const info = dbh
      .prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (NULL, 'cover', ?)")
      .run(relPath);
    dbh.prepare("UPDATE series SET cover_image_id = ?, updated_at = datetime('now') WHERE id = ?").run(
      info.lastInsertRowid,
      series.id
    );
    if (series.cover_image_id != null && Number(series.cover_image_id) !== Number(info.lastInsertRowid)) {
      releaseCoverAsset(series.cover_image_id);
    }
    return info.lastInsertRowid;
  });
  const imageId = apply();
  return { imageId, dataUrl: toDataUrl(path.join(assetsDir, relPath)) };
}

// --- IPC ----------------------------------------------------------------------

// Регистрация каналов в белом списке (ТЗ 4.1). Вызывается из main.js.
function registerIpc(ipcMain) {
  ipcMain.handle('library:list', () => listLibrary());
  ipcMain.handle('series:create', (_e, name) => createSeries(name));
  ipcMain.handle('series:rename', (_e, id, name) => renameSeries(id, name));
  ipcMain.handle('series:delete', (_e, id) => deleteSeries(id));
  ipcMain.handle('series:stats', (_e, id) => seriesStats(id));
  // WP13: обложки серий.
  ipcMain.handle('series:pick-cover', (_e, id) => pickSeriesCover(id));
  ipcMain.handle('series:set-cover', (_e, id, assetId) => setSeriesCover(id, assetId));
  ipcMain.handle('series:reset-cover', (_e, id) => resetSeriesCover(id));
  ipcMain.handle('book:create', (_e, data) => createBook(data));
  ipcMain.handle('book:rename', (_e, id, title) => renameBook(id, title));
  ipcMain.handle('book:move', (_e, id, seriesId) => moveBook(id, seriesId));
  ipcMain.handle('book:delete', (_e, id) => deleteBook(id));
  ipcMain.handle('book:pick-cover', (_e, bookId) => pickCover(bookId));
  ipcMain.handle('asset:image', (_e, imageId) => readImage(imageId));
}

module.exports = {
  configure,
  registerIpc,
  listLibrary,
  createSeries,
  renameSeries,
  deleteSeries,
  seriesStats,
  setSeriesCover,
  resetSeriesCover,
  pickSeriesCover,
  createBook,
  renameBook,
  moveBook,
  deleteBook,
  readImage,
  pickCover
};