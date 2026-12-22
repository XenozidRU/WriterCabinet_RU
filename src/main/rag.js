'use strict';
// ============================================================================
// RAG-индекс книги (WP5, ТЗ 5.1.10, 4.3): чанкинг текста сцен, векторный
// индекс sqlite-vec (виртуальная таблица vec0), поиск ближайших фрагментов.
//
// Таблицы индекса создаются ЛЕНИВО (отдельно от schema/library.sql — см.
// примечание в шапке схемы): rag_chunk, rag_scene, rag_meta + виртуальная
// rag_vec (создаётся при первом эмбеддинге, когда известна размерность).
//
// ВАЖНЫЕ НЮАНСЫ sqlite-vec 0.1.x на Windows (проверено, см. ПЛАН §4):
//  - расширение грузится через loadExtension (vec0.dll); в упакованном
//    приложении путь к DLL обязан быть перемаршрутизирован из app.asar в
//    app.asar.unpacked (LoadLibrary не читает изнутри asar) — см. remapAsarPath;
//  - целые числа better-sqlite3 привязывает как real — PK vec0 передаём BigInt;
//  - KNN-запрос обязан содержать LIMIT (или k = ?);
//  - у vec0 нет rowid — только явный INTEGER PRIMARY KEY.
// ============================================================================

const crypto = require('node:crypto');
const path = require('node:path');

const CHUNK_SIZE = 1200; // знаков
const CHUNK_OVERLAP = 200;
const EMBED_BATCH = 32;

let dbh = null;
let vecOk = false;
let vecError = null;

/**
 * Electron asar: в упакованном приложении require.resolve('sqlite-vec-…/vec0.dll')
 * возвращает путь ВНУТРИ app.asar, а LoadLibrary не может читать DLL изнутри
 * asar («Не найден указанный модуль»). electron-builder по asarUnpack
 * распаковывает все .dll в app.asar.unpacked — перемаршрутизируем путь.
 * В дев-режиме (node_modules на диске) пути нет в строке — не меняем.
 */
function remapAsarPath(p) {
  const sep = path.sep;
  const asarSeg = `${sep}app.asar${sep}`;
  if (!p.includes(asarSeg)) return p;
  return p.split(asarSeg).join(`${sep}app.asar.unpacked${sep}`);
}

function vecLoadablePath() {
  const { getLoadablePath } = require('sqlite-vec');
  return remapAsarPath(getLoadablePath());
}

function configure({ db }) {
  dbh = db;
  vecOk = false;
  vecError = null;
  try {
    dbh.loadExtension(vecLoadablePath());
    vecOk = true;
  } catch (e) {
    vecError = e.message;
    console.warn('rag: sqlite-vec недоступен, RAG-поиск отключён:', e.message);
  }
  if (vecOk) ensureTables();
}

function requireReady() {
  if (!dbh) throw new Error('rag: не настроен (configure не вызван)');
}

function ensureTables() {
  dbh.exec(`
    CREATE TABLE IF NOT EXISTS rag_chunk (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id     INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
      scene_id    INTEGER NOT NULL REFERENCES scene(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      content     TEXT NOT NULL,
      path        TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_rag_chunk_scene ON rag_chunk(scene_id, chunk_index);
    CREATE INDEX IF NOT EXISTS ix_rag_chunk_book ON rag_chunk(book_id);

    CREATE TABLE IF NOT EXISTS rag_scene (
      scene_id     INTEGER PRIMARY KEY,
      content_hash TEXT NOT NULL,
      updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS rag_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

function getMeta(key) {
  const row = dbh.prepare('SELECT value FROM rag_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  dbh
    .prepare('INSERT INTO rag_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

/** Создание/пересоздание виртуальной таблицы под заданную размерность. */
function ensureVecTable(dim) {
  const cur = getMeta('rag_dim');
  if (cur && Number(cur) === dim) return;
  if (cur) {
    // Размерность сменилась — старый индекс несовместим, чистим всё.
    dbh.exec('DROP TABLE IF EXISTS rag_vec');
    dbh.exec('DELETE FROM rag_chunk');
    dbh.exec('DELETE FROM rag_scene');
  }
  dbh.exec(
    `CREATE VIRTUAL TABLE rag_vec USING vec0(
       chunk_id INTEGER PRIMARY KEY,
       embedding FLOAT[${dim}] distance_metric=cosine
     )`
  );
  setMeta('rag_dim', dim);
}

/** Разбиение текста на чанки ~CHUNK_SIZE знаков с перекрытием CHUNK_OVERLAP. */
function chunkText(text, { size = CHUNK_SIZE, overlap = CHUNK_OVERLAP } = {}) {
  const s = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!s) return [];
  if (s.length <= size) return [s];

  const paragraphs = s.split(/\n\s*\n|\n/).filter((p) => p.trim());
  const chunks = [];
  let cur = '';
  const flush = () => {
    const t = cur.trim();
    if (t) chunks.push(t);
    cur = t ? t.slice(Math.max(0, t.length - overlap)) : '';
  };
  for (const p of paragraphs) {
    if (p.length > size) {
      // Слишком длинный абзац — режем с перекрытием.
      if (cur.trim()) flush();
      for (let i = 0; i < p.length; i += size - overlap) {
        chunks.push(p.slice(i, i + size).trim());
        if (i + size >= p.length) break;
      }
      cur = '';
      continue;
    }
    if ((cur + '\n' + p).trim().length > size) flush();
    cur = cur ? `${cur}\n${p}` : p;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function floatBuffer(vec) {
  return Buffer.from(new Float32Array(vec).buffer);
}

/**
 * Список id сцен книги, для которых индекс устарел или отсутствует
 * (лёгкая проверка до тяжёлой синхронизации с эмбеддингами).
 */
function pendingScenes(bookId) {
  requireReady();
  if (!vecOk) return [];
  const scenes = dbh
    .prepare(
      `SELECT s.id, s.title, s.synopsis, s.content_text
         FROM scene s
         JOIN chapter c ON c.id = s.chapter_id
        WHERE c.book_id = ?
        ORDER BY s.id`
    )
    .all(Number(bookId));
  const hashStmt = dbh.prepare('SELECT content_hash FROM rag_scene WHERE scene_id = ?');
  const out = [];
  for (const sc of scenes) {
    const hash = sha256(`${sc.title || ''}\n${sc.synopsis || ''}\n${sc.content_text || ''}`);
    const stored = hashStmt.get(sc.id);
    if (!stored || stored.content_hash !== hash) out.push(sc.id);
  }
  return out;
}

/**
 * Синхронизация RAG-индекса книги: доиндексирует изменённые/новые сцены.
 * Эмбеддинги считаются ВНЕ транзакции (сетевые вызовы), затем вся запись
 * в БД — одной транзакцией.
 * @param {number} bookId
 * @param {object} embedder {provider, model, embed(texts) -> Promise<number[][]>}
 * @param {object} o {force?: boolean} — force = полная переиндексация
 * @returns {Promise<{indexed: number, skipped: number, chunks: number}>}
 */
async function syncBook(bookId, embedder, { force = false } = {}) {
  requireReady();
  if (!vecOk) return { indexed: 0, skipped: 0, chunks: 0, reason: 'sqlite-vec недоступен' };
  if (!embedder) return { indexed: 0, skipped: 0, chunks: 0, reason: 'Нет провайдера эмбеддингов' };

  const scenes = dbh
    .prepare(
      `SELECT s.id, s.title, s.synopsis, s.content_text,
              pl.name AS plotline, a.name AS act, c.title AS chapter
         FROM scene s
         JOIN chapter c ON c.id = s.chapter_id
         JOIN act a ON a.id = c.act_id
         JOIN plotline pl ON pl.id = a.plotline_id
        WHERE c.book_id = ?
        ORDER BY s.id`
    )
    .all(Number(bookId));

  // 1. Отбор сцен с изменённым текстом + подсчёт чанков.
  const hashStmt = dbh.prepare('SELECT content_hash FROM rag_scene WHERE scene_id = ?');
  const pending = [];
  let skipped = 0;
  for (const sc of scenes) {
    const full = `${sc.title || ''}\n${sc.synopsis || ''}\n${sc.content_text || ''}`;
    const hash = sha256(full);
    const stored = hashStmt.get(sc.id);
    if (!force && stored && stored.content_hash === hash) {
      skipped++;
      continue;
    }
    const path = [sc.plotline, sc.act, sc.chapter, sc.title].filter(Boolean).join(' / ');
    pending.push({ scene: sc, hash, path, chunks: chunkText(full) });
  }
  if (!pending.length) return { indexed: 0, skipped, chunks: 0 };

  // 2. Эмбеддинги (путь добавляется к тексту чанка для контекста вектора).
  let dim = null;
  for (const item of pending) {
    const embedTexts = item.chunks.map((c) => `${item.path}\n${c}`);
    const vectors = [];
    for (let i = 0; i < embedTexts.length; i += EMBED_BATCH) {
      const batch = embedTexts.slice(i, i + EMBED_BATCH);
      const got = await embedder.embed(batch);
      if (!Array.isArray(got) || !got.length || !Array.isArray(got[0])) {
        throw new Error('Провайдер эмбеддингов вернул пустой результат');
      }
      vectors.push(...got);
    }
    if (dim === null) dim = vectors[0].length;
    else if (vectors[0].length !== dim) {
      throw new Error(`Размерность эмбеддингов изменилась: ${dim} → ${vectors[0].length}`);
    }
    item.vectors = vectors;
  }

  // 3. Виртуальная таблица под известную размерность (до вставки!).
  ensureVecTable(dim);

  // 4. Запись в БД одной транзакцией.
  const upsertHash = dbh.prepare(
    `INSERT INTO rag_scene (scene_id, content_hash) VALUES (?, ?)
     ON CONFLICT(scene_id) DO UPDATE SET content_hash = excluded.content_hash, updated_at = datetime('now')`
  );
  const delSceneChunkIds = dbh.prepare('SELECT id FROM rag_chunk WHERE scene_id = ?');
  const delVecRow = dbh.prepare('DELETE FROM rag_vec WHERE chunk_id = ?');
  const delChunkRows = dbh.prepare('DELETE FROM rag_chunk WHERE scene_id = ?');
  const insChunk = dbh.prepare('INSERT INTO rag_chunk (book_id, scene_id, chunk_index, content, path) VALUES (?, ?, ?, ?, ?)');
  const insVec = dbh.prepare('INSERT INTO rag_vec (chunk_id, embedding) VALUES (?, ?)');

  const tx = dbh.transaction(() => {
    for (const item of pending) {
      const sc = item.scene;
      // Старые чанки сцены — удалить (векторные строки явно: у vec0 нет каскадов).
      for (const { id } of delSceneChunkIds.all(sc.id)) delVecRow.run(BigInt(id));
      delChunkRows.run(sc.id);

      item.chunks.forEach((c, idx) => {
        const info = insChunk.run(Number(bookId), sc.id, idx, c, item.path);
        insVec.run(BigInt(Number(info.lastInsertRowid)), floatBuffer(item.vectors[idx]));
      });
      upsertHash.run(sc.id, item.hash);
    }
  });
  tx();

  setMeta('rag_model', embedder.model || '');
  sweepOrphans();
  return { indexed: pending.length, skipped, chunks: pending.reduce((a, p) => a + p.chunks.length, 0) };
}

/** Удаление индекса сцены (вызывается при удалении сцены). */
function deleteScene(sceneId) {
  requireReady();
  const sid = Number(sceneId);
  for (const { id } of dbh.prepare('SELECT id FROM rag_chunk WHERE scene_id = ?').all(sid)) {
    dbh.prepare('DELETE FROM rag_vec WHERE chunk_id = ?').run(BigInt(id));
  }
  dbh.prepare('DELETE FROM rag_chunk WHERE scene_id = ?').run(sid);
  dbh.prepare('DELETE FROM rag_scene WHERE scene_id = ?').run(sid);
}

/**
 * Полная очистка индекса книги (при удалении книги). Векторные строки
 * удаляем явно: у vec0 нет каскадов.
 */
function deleteBookData(bookId) {
  requireReady();
  if (!vecOk) return; // индекс не создавался — чистить нечего
  const bid = Number(bookId);
  for (const { id } of dbh.prepare('SELECT id FROM rag_chunk WHERE book_id = ?').all(bid)) {
    dbh.prepare('DELETE FROM rag_vec WHERE chunk_id = ?').run(BigInt(id));
  }
  dbh.prepare('DELETE FROM rag_chunk WHERE book_id = ?').run(bid);
  // У scene нет book_id — книга связана через chapter.
  dbh
    .prepare(
      `DELETE FROM rag_scene WHERE scene_id IN (
         SELECT s.id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ?
       )`
    )
    .run(bid);
  sweepOrphans();
}

/**
 * Подчистка «сирот»: векторные строки и хеши сцен, удалённых каскадом
 * (у vec0 нет внешних ключей). Вызывается после синхронизаций.
 */
function sweepOrphans() {
  if (!vecOk) return;
  try {
    const orphanVec = dbh
      .prepare('SELECT chunk_id FROM rag_vec WHERE chunk_id NOT IN (SELECT id FROM rag_chunk)')
      .all();
    for (const { chunk_id } of orphanVec) {
      dbh.prepare('DELETE FROM rag_vec WHERE chunk_id = ?').run(BigInt(Number(chunk_id)));
    }
    dbh.prepare('DELETE FROM rag_scene WHERE scene_id NOT IN (SELECT id FROM scene)').run();
  } catch (e) {
    console.warn('rag: подчистка сирот не удалась:', e.message);
  }
}

/**
 * Поиск ближайших фрагментов книги.
 * @param {number} bookId
 * @param {number[]} queryVec эмбеддинг запроса
 * @param {number} k сколько фрагментов вернуть
 * @returns {Array<{content: string, path: string, sceneId: number, distance: number}>}
 */
function search(bookId, queryVec, k = 5) {
  requireReady();
  if (!vecOk) return [];
  const dim = Number(getMeta('rag_dim') || 0);
  if (!dim) return [];
  if (!Array.isArray(queryVec) || queryVec.length !== dim) return [];

  // KNN с запасом (фильтр по книге применяем в JS: у vec0 метаданные
  // фильтруются после ANN-поиска, поэтому берем больше k и отсеиваем).
  const rows = dbh
    .prepare(
      `SELECT chunk_id, distance FROM rag_vec
        WHERE embedding MATCH ?
        ORDER BY distance
        LIMIT ?`
    )
    .all(floatBuffer(queryVec), k * 6);

  const out = [];
  const chunkStmt = dbh.prepare('SELECT id, scene_id, content, path, book_id FROM rag_chunk WHERE id = ?');
  for (const r of rows) {
    const chunk = chunkStmt.get(Number(r.chunk_id));
    if (!chunk || Number(chunk.book_id) !== Number(bookId)) continue;
    out.push({ content: chunk.content, path: chunk.path, sceneId: chunk.scene_id, distance: r.distance });
    if (out.length >= k) break;
  }
  return out;
}

/** Статус индекса (для диагностики и индикации в UI). */
function status() {
  requireReady();
  const st = { available: vecOk, error: vecError, dim: null, model: null, scenes: 0, chunks: 0 };
  if (!vecOk) return st;
  try {
    st.dim = Number(getMeta('rag_dim')) || null;
    st.model = getMeta('rag_model') || null;
    st.scenes = dbh.prepare('SELECT COUNT(*) AS c FROM rag_scene').get().c;
    st.chunks = dbh.prepare('SELECT COUNT(*) AS c FROM rag_chunk').get().c;
  } catch {
    // Таблицы ещё не созданы (индекс не использовался) — нули.
  }
  return st;
}

module.exports = {
  configure,
  chunkText,
  pendingScenes,
  syncBook,
  deleteScene,
  deleteBookData,
  sweepOrphans,
  search,
  status,
  remapAsarPath,
  CHUNK_SIZE,
  CHUNK_OVERLAP
};