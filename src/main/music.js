'use strict';
// ============================================================================
// Музыка — WP19 фазы 3 «Аудиокниги» (отложенный бэклог, решение О8; план
// фазы 3 WP19 «минимум»: загрузка WAV-дорожек в книгу, привязка к главе,
// громкость, сведение в мастер).
//
// Хранилище:
//   • файлы — <userData>\assets\audio\<bookId>\music\<timestamp>_<rand>.wav;
//     в БД хранится относительный путь (та же защита от выхода из папки, что
//     в audio.js);
//   • music_track — одна дорожка: имя, привязка к главе (chapter_id NULL —
//     для всей книги), громкость 0.0…2.0 (0–200 %), длительность из RIFF-
//     заголовка;
//   • только WAV (MP3 — вне объёма WP19): формат проверяется при загрузке
//     (RIFF/WAVE + читаемый заголовок), отдельной колонки format нет;
//   • сведение в мастер главы выполняет voicegen.js buildMaster (WAV-
//     микширование в main-процессе, без внешних зависимостей — план WP19);
//   • каскады: удаление книги сносит строки по FK, файлы — audio.
//     cleanupBookFiles (вся папка audio/<bookId> вместе с music/); удаление
//     главы — файлы по хуку music.cleanupChaptersFiles (до каскада FK).
//
// Модуль не требует electron на уровне импорта — usable из тестовых скриптов
// (scripts/smoke-music.mjs).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const audio = require('./audio');

// Лимит размера WAV-дорожки: нежатый 44.1 kHz stereo ≈ 10 МБ/мин; 500 МБ
// покрывает дорожки длиннее часа с запасом.
const MAX_TRACK_BYTES = 500 * 1024 * 1024;
const VOLUME_MIN = 0;
const VOLUME_MAX = 2; // 0–200 %

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** Корень ассетов: <userData>\assets */
let assetsRoot = null;

function configure({ db, assets }) {
  dbh = db;
  assetsRoot = assets || null;
}

function isConfigured() {
  return !!(dbh && assetsRoot);
}

function requireReady() {
  if (!dbh || !assetsRoot) throw new Error('Музыка ещё не настроена (music.configure)');
}

// Относительный путь из БД → абсолютный, с проверкой, что он не выходит из
// папки ассетов (та же защита, что в audio.js).
function resolveAssetPath(relPath) {
  const root = path.resolve(assetsRoot);
  const abs = path.resolve(root, String(relPath || ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error('Музыка: недопустимый путь файла (вне папки ассетов)');
  }
  return abs;
}

function musicDirForBook(bookId) {
  return path.join(assetsRoot, 'audio', String(bookId), 'music');
}

function makeFileName() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}_${rand}.wav`;
}

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, n));
}

function getTrack(id) {
  requireReady();
  return dbh.prepare('SELECT * FROM music_track WHERE id = ?').get(Number(id)) || null;
}

function listTracks(filter = {}) {
  requireReady();
  const where = [];
  const params = [];
  if (filter.bookId != null) {
    where.push('book_id = ?');
    params.push(Number(filter.bookId));
  }
  if (filter.chapterId != null) {
    where.push('chapter_id = ?');
    params.push(Number(filter.chapterId));
  }
  const sql = `SELECT * FROM music_track${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
               ORDER BY sort_order, id`;
  return dbh.prepare(sql).all(...params);
}

// Дорожки, применимые к главе: привязанные к ней + дорожки всей книги
// (chapter_id IS NULL). Используется voicegen.buildMaster при сведении мастера.
function listForChapter(bookId, chapterId) {
  requireReady();
  return dbh
    .prepare(
      `SELECT * FROM music_track WHERE book_id = ? AND (chapter_id = ? OR chapter_id IS NULL)
       ORDER BY sort_order, id`
    )
    .all(Number(bookId), Number(chapterId));
}

function requireChapterOfBook(bookId, chapterId) {
  const ch = dbh.prepare('SELECT id, book_id FROM chapter WHERE id = ?').get(Number(chapterId));
  if (!ch) throw new Error('Музыка: глава не найдена');
  if (ch.book_id !== Number(bookId)) throw new Error('Музыка: глава не принадлежит книге');
  return ch.id;
}

/**
 * Загрузка WAV-файла в книгу: копия в assets/audio/<bookId>/music/ + строка
 * music_track. req: { bookId, filePath, chapterId?, name?, volume? }.
 * chapterId NULL — дорожка для всей книги. Только WAV (MP3 — вне объёма WP19).
 */
function createTrackFromFilePath(req = {}) {
  requireReady();
  const bookId = Number(req.bookId);
  if (!Number.isFinite(bookId) || !dbh.prepare('SELECT id FROM book WHERE id = ?').get(bookId)) {
    throw new Error('Музыка: книга не найдена');
  }
  const srcPath = String(req.filePath ?? '');
  if (!srcPath) throw new Error('Музыка: не указан файл дорожки');
  if (path.extname(srcPath).toLowerCase() !== '.wav') {
    throw new Error('Музыка: поддерживаются только WAV-файлы (MP3 — вне объёма WP19)');
  }
  let data;
  try {
    const st = fs.statSync(srcPath);
    if (!st.isFile()) throw new Error('это не файл');
    if (st.size > MAX_TRACK_BYTES) {
      throw new Error(`файл больше ${Math.round(MAX_TRACK_BYTES / 1024 / 1024)} МБ`);
    }
    data = fs.readFileSync(srcPath);
  } catch (e) {
    throw new Error(`Музыка: не удалось прочитать файл (${String((e && e.message) || e)})`);
  }
  if (!data.length) throw new Error('Музыка: файл пуст');
  // Проверка WAV: RIFF/WAVE + читаемый заголовок (иначе длительность = 0).
  const durationMs = audio.wavDurationMs(data);
  if (!durationMs) {
    throw new Error('Музыка: файл не является WAV или заголовок повреждён');
  }
  const chapterId = req.chapterId != null ? requireChapterOfBook(bookId, req.chapterId) : null;
  const name =
    String(req.name ?? '').trim().slice(0, 200) ||
    path.basename(srcPath, path.extname(srcPath)).slice(0, 200) ||
    'Дорожка';

  fs.mkdirSync(musicDirForBook(bookId), { recursive: true });
  const relPath = path.posix.join('audio', String(bookId), 'music', makeFileName());
  fs.writeFileSync(resolveAssetPath(relPath), data);

  const count = dbh.prepare('SELECT COUNT(*) AS c FROM music_track WHERE book_id = ?').get(bookId).c;
  const info = dbh
    .prepare(
      `INSERT INTO music_track (book_id, chapter_id, name, path, duration_ms, volume, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(bookId, chapterId, name, relPath, durationMs, clampVolume(req.volume), count);
  return getTrack(info.lastInsertRowid);
}

const TRACK_PATCH_COLS = {
  name: 'name',
  chapterId: 'chapter_id',
  volume: 'volume',
  sortOrder: 'sort_order'
};

function updateTrack(id, patch = {}) {
  requireReady();
  const row = getTrack(id);
  if (!row) throw new Error('Музыкальная дорожка не найдена');
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(TRACK_PATCH_COLS)) {
    if (!(key in patch)) continue;
    let value = patch[key];
    if (key === 'name') {
      value = String(value ?? '').trim().slice(0, 200);
      if (!value) throw new Error('Музыка: имя дорожки пустое');
    } else if (key === 'chapterId') {
      value = value != null ? requireChapterOfBook(row.book_id, value) : null;
    } else if (key === 'volume') {
      value = clampVolume(value);
    } else {
      value = Number.isFinite(Number(value)) ? Math.round(Number(value)) : row.sort_order;
    }
    sets.push(`${col} = ?`);
    params.push(value);
  }
  if (!sets.length) return row;
  dbh.prepare(`UPDATE music_track SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`)
    .run(...params, row.id);
  return getTrack(row.id);
}

function deleteTrack(id) {
  requireReady();
  const row = getTrack(id);
  if (!row) throw new Error('Музыкальная дорожка не найдена');
  dbh.prepare('DELETE FROM music_track WHERE id = ?').run(row.id);
  try {
    fs.unlinkSync(resolveAssetPath(row.path));
  } catch {
    // файла может уже не быть — строка удалена, это главное
  }
  return { deleted: true, id: row.id };
}

// Байты файла для воспроизведения: рендерер строит Blob и играет через <audio>
// (как audio:read).
function readTrackBytes(id) {
  requireReady();
  const row = dbh
    .prepare('SELECT id, name, path, duration_ms FROM music_track WHERE id = ?')
    .get(Number(id));
  if (!row) throw new Error('Музыкальная дорожка не найдена');
  const data = fs.readFileSync(resolveAssetPath(row.path));
  return { id: row.id, name: row.name, durationMs: row.duration_ms, data: new Uint8Array(data) };
}

// Диалог выбора WAV-файла → абсолютный путь или null (пользователь отменил).
async function pickWavFile() {
  requireReady();
  // electron подключается лениво: вне Electron (тесты) функция не вызывается.
  const { dialog, BrowserWindow } = require('electron');
  const win = BrowserWindow.getAllWindows()[0] ?? null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите музыкальную дорожку',
    filters: [{ name: 'Аудио WAV', extensions: ['wav'] }],
    properties: ['openFile']
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
}

// ---------------------------------------------------------------------------
// Очистка файлов (вызывается хуком удаления глав — строки сносит каскадом FK,
// файлы удаляем здесь). Удаление книги покрывает audio.cleanupBookFiles:
// music/ лежит внутри audio/<bookId>/.
// ---------------------------------------------------------------------------

// Удаляет файлы дорожек, привязанных к указанным главам. Вызывать ДО удаления
// глав (пока строки music_track ещё доступны для чтения путей).
function cleanupChaptersFiles(chapterIds) {
  requireReady();
  const ids = (Array.isArray(chapterIds) ? chapterIds : [chapterIds])
    .map(Number)
    .filter(Number.isFinite);
  if (!ids.length) return { cleaned: 0 };
  const placeholders = ids.map(() => '?').join(',');
  const rows = dbh
    .prepare(`SELECT id, path FROM music_track WHERE chapter_id IN (${placeholders})`)
    .all(...ids);
  let cleaned = 0;
  for (const r of rows) {
    try {
      fs.unlinkSync(resolveAssetPath(r.path));
      cleaned++;
    } catch {
      // файла может уже не быть
    }
  }
  return { cleaned };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('music:pick', () => pickWavFile());
  ipcMain.handle('music:list', (_e, filter) => listTracks(filter || {}));
  ipcMain.handle('music:get', (_e, id) => getTrack(id));
  ipcMain.handle('music:create', (_e, req) => createTrackFromFilePath(req || {}));
  ipcMain.handle('music:update', (_e, id, patch) => updateTrack(id, patch || {}));
  ipcMain.handle('music:delete', (_e, id) => deleteTrack(id));
  ipcMain.handle('music:read', (_e, id) => readTrackBytes(id));
}

module.exports = {
  configure,
  isConfigured,
  registerIpc,
  // репозиторий
  listTracks,
  listForChapter,
  getTrack,
  createTrackFromFilePath,
  updateTrack,
  deleteTrack,
  readTrackBytes,
  pickWavFile,
  // очистка
  cleanupChaptersFiles
};