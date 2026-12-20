'use strict';
// ============================================================================
// Аудиослой — WP14 фазы 3 «Аудиокниги» (план фазы 3, WP14; ТЗ v1.5 §10.2).
//
// Хранилище звуковых ассетов и сегментов озвучки:
//   • файлы — <userData>\assets\audio\<bookId>\<имя>.wav|mp3; в БД хранится
//     относительный путь (как image_asset), с защитой от выхода из папки;
//   • audio_asset — один звуковой файл (фрагмент озвучки сегмента или мастер
//     главы), аудио_segment — сегмент текста главы (начинка для будущего
//     TTS-конвейера WP15; здесь — репозиторий и порядок);
//   • длительность WAV вычисляется из RIFF-заголовка (fmt ByteRate + data
//     size) без внешних зависимостей;
//   • воспроизведение: readAssetBytes(id) → байты → рендерер делает Blob и
//     играет через <audio> (решение WP14: без кастомного протокола — для
//     объёмов фазы 3 этого достаточно; записано в журнале плана §7);
//   • каскады: удаление книги/главы сносит строки по FK; файлы чистятся
//     хуками onBookDeleted (library.js) и onChaptersDeleting (structure.js).
//
// Модуль не требует electron на уровне импорта — usable из тестовых скриптов
// (scripts/smoke-audio.mjs).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_TEXT = 100000; // текст сегмента (запас под длинную сцену)

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** Корень ассетов: <userData>\assets */
let assetsRoot = null;

function configure({ db, assets }) {
  dbh = db;
  assetsRoot = assets || null;
}

function requireReady() {
  if (!dbh || !assetsRoot) throw new Error('Аудиослой ещё не настроен (audio.configure)');
}

// ---------------------------------------------------------------------------
// WAV: длительность из RIFF-заголовка
// ---------------------------------------------------------------------------

// Возвращает длительность WAV в миллисекундах или 0, если заголовок не
// распознан. Формат: RIFF[4]sizeWAVE[4], далее чанки id[4]size[4]data.
// В чанке 'fmt ' ByteRate — смещение +16 от начала чанка (после id и size);
// в 'data' — размер PCM-данных. Длительность = dataSize / byteRate * 1000.
function wavDurationMs(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return 0;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
    let off = 12;
    let byteRate = 0;
    let dataSize = -1;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'fmt ' && size >= 16) {
        byteRate = buf.readUInt32LE(off + 16);
      } else if (id === 'data') {
        if (size === 0 || size === 0xffffffff || off + 8 + size > buf.length) {
          dataSize = buf.length - (off + 8); // усечённый/стримовый заголовок
        } else {
          dataSize = size;
        }
        break; // data — последний содержательный чанк в типовых WAV
      }
      off += 8 + size + (size % 2); // выравнивание по 2 байта
    }
    if (byteRate > 0 && dataSize > 0) return Math.round((dataSize / byteRate) * 1000);
    return 0;
  } catch (e) {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Файлы: пути, безопасность, имена
// ---------------------------------------------------------------------------

function audioDirForBook(bookId) {
  return path.join(assetsRoot, 'audio', String(bookId));
}

// Относительный путь из БД → абсолютный, с проверкой, что он не выходит из
// папки ассетов (та же защита, что в library.js/images.js).
function resolveAssetPath(relPath) {
  const root = path.resolve(assetsRoot);
  const abs = path.resolve(root, String(relPath || ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error('Аудио: недопустимый путь файла (вне папки ассетов)');
  }
  return abs;
}

function sanitizeFileName(name) {
  const t = String(name ?? '').trim();
  if (!t) return '';
  const safe = t.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return safe;
}

function makeFileName(ext) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}_${rand}.${ext}`;
}

// ---------------------------------------------------------------------------
// Ассеты (audio_asset)
// ---------------------------------------------------------------------------

const ASSET_STATUSES = ['draft', 'ready', 'failed'];
const ASSET_PROVIDERS = ['cloud', 'local'];

function getAsset(id) {
  requireReady();
  return dbh.prepare('SELECT * FROM audio_asset WHERE id = ?').get(Number(id)) || null;
}

function listAssets(filter = {}) {
  requireReady();
  const where = [];
  const params = [];
  const numCols = [
    ['bookId', 'book_id'],
    ['chapterId', 'chapter_id'],
    ['sceneId', 'scene_id'],
    ['characterId', 'character_id'],
    ['voiceId', 'voice_id']
  ];
  for (const [key, col] of numCols) {
    if (filter[key] != null) {
      where.push(`${col} = ?`);
      params.push(Number(filter[key]));
    }
  }
  if (filter.status != null) {
    where.push('status = ?');
    params.push(String(filter.status));
  }
  const sql = `SELECT * FROM audio_asset${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC`;
  return dbh.prepare(sql).all(...params);
}

// Создаёт ассет из буфера в памяти: пишет файл в assets/audio/<bookId>/ и
// добавляет строку audio_asset. fileName — произвольное безопасное имя
// (фрагменты WP15 будут называть <segmentId>_<voice>.wav); без него —
// <timestamp>_<rand>.<ext>.
function createAssetFromBuffer(req = {}) {
  requireReady();
  const buf = Buffer.isBuffer(req.buf) ? req.buf : Buffer.from(req.buf || []);
  if (!buf.length) throw new Error('Аудио: пустой файл');
  const format = req.format === 'mp3' ? 'mp3' : 'wav';
  const ext = format;
  const bookId = req.bookId != null ? Number(req.bookId) : null;
  if (bookId != null && !Number.isFinite(bookId)) throw new Error('Аудио: указана книга');
  if (bookId != null && !dbh.prepare('SELECT id FROM book WHERE id = ?').get(bookId)) {
    throw new Error('Аудио: книга не найдена');
  }
  const chapterId = req.chapterId != null ? Number(req.chapterId) : null;
  if (chapterId != null && !Number.isFinite(chapterId)) throw new Error('Аудио: указана глава');
  if (chapterId != null && !dbh.prepare('SELECT id FROM chapter WHERE id = ?').get(chapterId)) {
    throw new Error('Аудио: глава не найдена');
  }
  const status = ASSET_STATUSES.includes(req.status) ? req.status : 'draft';
  const provider = ASSET_PROVIDERS.includes(req.provider) ? req.provider : 'cloud';

  fs.mkdirSync(audioDirForBook(bookId == null ? 0 : bookId), { recursive: true });
  let fileName = sanitizeFileName(req.fileName);
  if (!fileName) fileName = makeFileName(ext);
  if (!path.extname(fileName)) fileName += `.${ext}`;
  const relPath = path.posix.join('audio', String(bookId == null ? 0 : bookId), fileName);
  fs.writeFileSync(resolveAssetPath(relPath), buf);

  const durationMs = format === 'wav' ? wavDurationMs(buf) : (Number(req.durationMs) || 0);
  const info = dbh
    .prepare(
      `INSERT INTO audio_asset
         (book_id, chapter_id, scene_id, character_id, voice_id, provider, model, voice,
          path, format, duration_ms, input_chars, cost_rub, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      bookId,
      chapterId,
      req.sceneId != null ? Number(req.sceneId) : null,
      req.characterId != null ? Number(req.characterId) : null,
      req.voiceId != null ? Number(req.voiceId) : null,
      provider,
      req.model != null ? String(req.model) : '', // NOT NULL DEFAULT '' в схеме
      req.voice != null ? String(req.voice) : '',
      relPath,
      format,
      durationMs,
      Number(req.inputChars) || 0,
      req.costRub != null && Number.isFinite(Number(req.costRub)) ? Number(req.costRub) : null,
      status
    );
  return getAsset(info.lastInsertRowid);
}

const ASSET_PATCH_COLS = {
  chapterId: 'chapter_id',
  sceneId: 'scene_id',
  characterId: 'character_id',
  voiceId: 'voice_id',
  provider: 'provider',
  model: 'model',
  voice: 'voice',
  status: 'status',
  durationMs: 'duration_ms',
  inputChars: 'input_chars',
  costRub: 'cost_rub'
};

function updateAsset(id, patch = {}) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM audio_asset WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Аудиофайл не найден');
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(ASSET_PATCH_COLS)) {
    if (!(key in patch)) continue;
    let value = patch[key];
    if (key === 'status') {
      if (!ASSET_STATUSES.includes(value)) throw new Error('Аудио: недопустимый статус');
    } else if (key === 'provider') {
      if (!ASSET_PROVIDERS.includes(value)) throw new Error('Аудио: недопустимый провайдер');
    } else if (key === 'chapterId') {
      value = value != null ? Number(value) : null;
      if (value != null && !dbh.prepare('SELECT id FROM chapter WHERE id = ?').get(value)) {
        throw new Error('Аудио: глава не найдена');
      }
    } else if (key === 'model' || key === 'voice') {
      value = value != null ? String(value) : null;
    } else {
      value = value != null ? Number(value) : null;
    }
    sets.push(`${col} = ?`);
    params.push(value);
  }
  if (!sets.length) return row;
  dbh.prepare(`UPDATE audio_asset SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`)
    .run(...params, row.id);
  return getAsset(row.id);
}

function deleteAsset(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM audio_asset WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Аудиофайл не найден');
  dbh.prepare('DELETE FROM audio_asset WHERE id = ?').run(row.id); // FK: segment.asset_id → NULL
  try {
    fs.unlinkSync(resolveAssetPath(row.path));
  } catch (e) {
    // файла может уже не быть — строка удалена, это главное
  }
  return { deleted: true, id: row.id };
}

// Байты файла для воспроизведения: рендерер строит Blob и играет через <audio>.
function readAssetBytes(id) {
  requireReady();
  const row = dbh.prepare('SELECT id, path, format FROM audio_asset WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Аудиофайл не найден');
  const data = fs.readFileSync(resolveAssetPath(row.path));
  return { id: row.id, format: row.format, data: new Uint8Array(data) };
}

// ---------------------------------------------------------------------------
// Сегменты (audio_segment)
// ---------------------------------------------------------------------------

function getSegment(id) {
  requireReady();
  return dbh.prepare('SELECT * FROM audio_segment WHERE id = ?').get(Number(id)) || null;
}

function listSegments(filter = {}) {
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
  const sql = `SELECT * FROM audio_segment${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
               ORDER BY chapter_id, sort_order, id`;
  return dbh.prepare(sql).all(...params);
}

function createSegment(req = {}) {
  requireReady();
  const bookId = Number(req.bookId);
  const chapterId = Number(req.chapterId);
  if (!Number.isFinite(bookId) || !dbh.prepare('SELECT id FROM book WHERE id = ?').get(bookId)) {
    throw new Error('Аудио: книга не найдена');
  }
  const ch = dbh.prepare('SELECT id, book_id FROM chapter WHERE id = ?').get(chapterId);
  if (!ch) throw new Error('Аудио: глава не найдена');
  if (ch.book_id !== bookId) throw new Error('Аудио: глава не принадлежит книге');
  const text = String(req.text ?? '');
  if (!text.trim()) throw new Error('Аудио: текст сегмента пуст');
  if (text.length > MAX_TEXT) throw new Error(`Аудио: текст сегмента длиннее ${MAX_TEXT} символов`);
  const kind = req.kind === 'dialogue' ? 'dialogue' : 'narration';
  const count = dbh.prepare('SELECT COUNT(*) AS c FROM audio_segment WHERE chapter_id = ?').get(chapterId).c;
  const sortOrder = req.sortOrder != null && Number.isFinite(Number(req.sortOrder))
    ? Number(req.sortOrder)
    : count;
  const info = dbh
    .prepare(
      `INSERT INTO audio_segment (book_id, chapter_id, sort_order, kind, character_id, text, voice_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')`
    )
    .run(
      bookId,
      chapterId,
      sortOrder,
      kind,
      req.characterId != null ? Number(req.characterId) : null,
      text,
      req.voiceId != null ? Number(req.voiceId) : null
    );
  return getSegment(info.lastInsertRowid);
}

const SEGMENT_PATCH_COLS = {
  text: 'text',
  kind: 'kind',
  characterId: 'character_id',
  voiceId: 'voice_id',
  assetId: 'asset_id',
  status: 'status',
  sortOrder: 'sort_order'
};

function updateSegment(id, patch = {}) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM audio_segment WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Аудиосегмент не найден');
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(SEGMENT_PATCH_COLS)) {
    if (!(key in patch)) continue;
    let value = patch[key];
    if (key === 'text') {
      const t = String(value ?? '');
      if (!t.trim()) throw new Error('Аудио: текст сегмента пуст');
      if (t.length > MAX_TEXT) throw new Error(`Аудио: текст сегмента длиннее ${MAX_TEXT} символов`);
      value = t;
    } else if (key === 'kind') {
      if (value !== 'narration' && value !== 'dialogue') throw new Error('Аудио: недопустимый тип сегмента');
    } else if (key === 'status') {
      if (!ASSET_STATUSES.includes(value)) throw new Error('Аудио: недопустимый статус');
    } else if (key === 'assetId') {
      value = value != null ? Number(value) : null;
      if (value != null && !dbh.prepare('SELECT id FROM audio_asset WHERE id = ?').get(value)) {
        throw new Error('Аудио: аудиофайл не найден');
      }
    } else if (key === 'characterId' || key === 'voiceId') {
      value = value != null ? Number(value) : null;
    } else {
      value = value != null ? Number(value) : row.sort_order;
    }
    sets.push(`${col} = ?`);
    params.push(value);
  }
  if (!sets.length) return row;
  dbh.prepare(`UPDATE audio_segment SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`)
    .run(...params, row.id);
  return getSegment(row.id);
}

function deleteSegment(id) {
  requireReady();
  const row = dbh.prepare('SELECT id FROM audio_segment WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Аудиосегмент не найден');
  dbh.prepare('DELETE FROM audio_segment WHERE id = ?').run(row.id);
  return { deleted: true, id: row.id };
}

// Перестановка порядка сегментов главы: ids — новый порядок идентификаторов.
function reorderSegments(chapterId, ids) {
  requireReady();
  const chId = Number(chapterId);
  if (!Number.isFinite(chId)) throw new Error('Аудио: не указана глава');
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite);
  const upd = dbh.prepare('UPDATE audio_segment SET sort_order = ? WHERE id = ? AND chapter_id = ?');
  const tx = dbh.transaction((rows) => {
    for (const r of rows) upd.run(r.order, r.id, chId);
  });
  tx(list.map((id, i) => ({ id, order: i })));
  return listSegments({ chapterId: chId });
}

// Привязка готового аудиофайла к сегменту (используется TTS-конвейером WP15
// и ручным подбором): segment.asset_id + status='ready'.
function attachAssetToSegment(segmentId, assetId) {
  requireReady();
  const seg = dbh.prepare('SELECT * FROM audio_segment WHERE id = ?').get(Number(segmentId));
  if (!seg) throw new Error('Аудиосегмент не найден');
  const asset = dbh.prepare('SELECT id FROM audio_asset WHERE id = ?').get(Number(assetId));
  if (!asset) throw new Error('Аудиофайл не найден');
  dbh.prepare("UPDATE audio_segment SET asset_id = ?, status = 'ready', updated_at = datetime('now') WHERE id = ?")
    .run(asset.id, seg.id);
  return getSegment(seg.id);
}

// ---------------------------------------------------------------------------
// Очистка файлов (вызывается хуками удаления книги/глав — строки уже снесены
// каскадом FK, файлы удаляем здесь).
// ---------------------------------------------------------------------------

// Удаляет папку книги assets/audio/<bookId>/ целиком (книга удалена).
function cleanupBookFiles(bookId) {
  requireReady();
  const dir = audioDirForBook(Number(bookId));
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`audio: не удалось удалить папку книги ${bookId}:`, e.message);
  }
  return { cleaned: true };
}

// Удаляет файлы ассетов указанных глав. Вызывать ДО удаления глав (пока
// строки audio_asset ещё доступны для чтения путей).
function cleanupChaptersFiles(chapterIds) {
  requireReady();
  const ids = (Array.isArray(chapterIds) ? chapterIds : [chapterIds])
    .map(Number)
    .filter(Number.isFinite);
  if (!ids.length) return { cleaned: 0 };
  const placeholders = ids.map(() => '?').join(',');
  const rows = dbh
    .prepare(`SELECT id, path FROM audio_asset WHERE chapter_id IN (${placeholders})`)
    .all(...ids);
  let cleaned = 0;
  for (const r of rows) {
    try {
      fs.unlinkSync(resolveAssetPath(r.path));
      cleaned++;
    } catch (e) {
      // файла может уже не быть
    }
  }
  return { cleaned };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc(ipcMain) {
  // --- ассеты ---
  ipcMain.handle('audio:list-assets', (_e, filter) => listAssets(filter || {}));
  ipcMain.handle('audio:get-asset', (_e, id) => getAsset(id));
  ipcMain.handle('audio:create-asset', (_e, req) => createAssetFromBuffer(req || {}));
  ipcMain.handle('audio:update-asset', (_e, id, patch) => updateAsset(id, patch || {}));
  ipcMain.handle('audio:delete-asset', (_e, id) => deleteAsset(id));
  ipcMain.handle('audio:read', (_e, id) => readAssetBytes(id)); // воспроизведение
  // --- сегменты ---
  ipcMain.handle('audio:list-segments', (_e, filter) => listSegments(filter || {}));
  ipcMain.handle('audio:create-segment', (_e, req) => createSegment(req || {}));
  ipcMain.handle('audio:update-segment', (_e, id, patch) => updateSegment(id, patch || {}));
  ipcMain.handle('audio:delete-segment', (_e, id) => deleteSegment(id));
  ipcMain.handle('audio:reorder-segments', (_e, chapterId, ids) => reorderSegments(chapterId, ids));
  ipcMain.handle('audio:attach-asset', (_e, segmentId, assetId) => attachAssetToSegment(segmentId, assetId));
}

module.exports = {
  configure,
  registerIpc,
  // WAV
  wavDurationMs,
  // ассеты
  createAssetFromBuffer,
  listAssets,
  getAsset,
  updateAsset,
  deleteAsset,
  readAssetBytes,
  // сегменты
  createSegment,
  listSegments,
  getSegment,
  updateSegment,
  deleteSegment,
  reorderSegments,
  attachAssetToSegment,
  // очистка
  cleanupBookFiles,
  cleanupChaptersFiles
};