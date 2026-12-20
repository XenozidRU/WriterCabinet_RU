'use strict';
// ============================================================================
// Копирование книги (WP8, ТЗ 5.1.12 «Создать копию книги»).
// Транзакционно дублируются: концепция, основы мира (категории/элементы),
// персонажи (+атрибуты, связи, изображения), структура (линии→акты→главы→
// сцены с текстом, ключевые точки), стили (+образцы) и файлы ассетов.
// НЕ копируются (по решению плана WP8): чаты/сообщения, версии сцен, RAG-индекс,
// журнал расхода — копия начинается с чистого ИИ-истории.
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let dbh = null;
let assetsDir = null;

function configure({ db, assets }) {
  dbh = db;
  assetsDir = assets;
}

function requireReady() {
  if (!dbh || !assetsDir) throw new Error('bookcopy: не настроен (configure не вызван)');
}

function bookView(bookId) {
  return dbh
    .prepare(
      `SELECT b.id, b.title, b.series_id, s.name AS series_name, b.cover_image_id,
              b.created_at, b.updated_at
         FROM book b LEFT JOIN series s ON s.id = b.series_id
        WHERE b.id = ?`
    )
    .get(bookId);
}

/** Копирует файл ассета в новую путевую запись; возвращает новый относительный путь. */
function copyAssetFile(relPath, kind, newBookId) {
  const abs = path.resolve(assetsDir, relPath);
  if (!abs.startsWith(path.resolve(assetsDir)) || !fs.existsSync(abs)) return null;
  const ext = path.extname(abs) || '.bin';
  const dir = path.posix.dirname(relPath.replace(/\\/g, '/'));
  const rel = path.posix.join(
    dir === '.' ? '' : dir,
    `${kind}-${newBookId}-${crypto.randomBytes(6).toString('hex')}${ext}`
  );
  const dest = path.join(assetsDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(abs, dest);
  return rel.split(path.sep).join('/');
}

/**
 * Создаёт копию книги. Возвращает BookView новой книги.
 * Название: «{Исходное} (копия)».
 */
function copyBook(bookId) {
  requireReady();
  const srcId = Number(bookId);
  const src = dbh.prepare('SELECT * FROM book WHERE id = ?').get(srcId);
  if (!src) throw new Error('Книга не найдена');

  const run = dbh.transaction(() => {
    // 1. Новая книга (обложка проставится после копирования ассетов).
    const info = dbh
      .prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
      .run(src.series_id, `${src.title} (копия)`);
    const newId = Number(info.lastInsertRowid);

    // 2. Ассеты книги (обложки, портреты, иллюстрации): файл + запись.
    const assetMap = new Map(); // старый image_asset.id → новый
    const assets = dbh.prepare('SELECT * FROM image_asset WHERE book_id = ?').all(srcId);
    for (const a of assets) {
      const newRel = copyAssetFile(a.path, a.kind, newId);
      if (!newRel) continue; // файл отсутствует — пропускаем (ссылки обнулятся)
      const r = dbh
        .prepare(
          `INSERT INTO image_asset (book_id, kind, prompt, style, ratio, path)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(newId, a.kind, a.prompt, a.style, a.ratio, newRel);
      assetMap.set(a.id, Number(r.lastInsertRowid));
    }
    if (src.cover_image_id && assetMap.has(src.cover_image_id)) {
      dbh.prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(assetMap.get(src.cover_image_id), newId);
    }

    // 3. Концепция (8 полей).
    const concept = dbh.prepare('SELECT * FROM concept WHERE book_id = ?').get(srcId);
    if (concept) {
      dbh
        .prepare(
          `INSERT INTO concept (book_id, genre, audience, logline, theme, mood, setting, protagonist, conflict)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId, concept.genre, concept.audience, concept.logline, concept.theme, concept.mood, concept.setting, concept.protagonist, concept.conflict);
    }

    // 4. Основы мира: категории, затем элементы (с картой категорий и картинок).
    const catMap = new Map();
    for (const c of dbh.prepare('SELECT * FROM world_category WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      const r = dbh
        .prepare('INSERT INTO world_category (book_id, name, sort_order) VALUES (?, ?, ?)')
        .run(newId, c.name, c.sort_order);
      catMap.set(c.id, Number(r.lastInsertRowid));
    }
    for (const e of dbh.prepare('SELECT * FROM world_element WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      dbh
        .prepare(
          `INSERT INTO world_element
             (book_id, category_id, title, body, enabled, image_asset_id, is_draft, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId,
          e.category_id != null && catMap.has(e.category_id) ? catMap.get(e.category_id) : null,
          e.title,
          e.body,
          e.enabled,
          e.image_asset_id != null && assetMap.has(e.image_asset_id) ? assetMap.get(e.image_asset_id) : null,
          e.is_draft,
          e.sort_order
        );
    }

    // 5. Персонажи (+атрибуты), затем связи и участники сцен.
    const charMap = new Map();
    for (const c of dbh.prepare('SELECT * FROM character WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      const r = dbh
        .prepare(
          `INSERT INTO character (book_id, name, role, bio, portrait_image_id, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId,
          c.name,
          c.role,
          c.bio,
          c.portrait_image_id != null && assetMap.has(c.portrait_image_id) ? assetMap.get(c.portrait_image_id) : null,
          c.sort_order
        );
      charMap.set(c.id, Number(r.lastInsertRowid));
      for (const at of dbh.prepare('SELECT * FROM attribute WHERE character_id = ? ORDER BY sort_order, id').all(c.id)) {
        dbh
          .prepare(
            `INSERT INTO attribute (character_id, title, body, enabled, is_draft, sort_order)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(charMap.get(c.id), at.title, at.body, at.enabled, at.is_draft, at.sort_order);
      }
    }
    for (const r of dbh.prepare('SELECT * FROM relationship WHERE book_id = ?').all(srcId)) {
      if (!charMap.has(r.from_char_id) || !charMap.has(r.to_char_id)) continue;
      dbh
        .prepare(
          `INSERT INTO relationship (book_id, from_char_id, to_char_id, type, label, color)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(newId, charMap.get(r.from_char_id), charMap.get(r.to_char_id), r.type, r.label, r.color);
    }

    // 6. Структура: линии → акты → главы → сцены (с текстом) → ключевые точки.
    const plMap = new Map();
    for (const p of dbh.prepare('SELECT * FROM plotline WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      const r = dbh
        .prepare('INSERT INTO plotline (book_id, name, description, sort_order) VALUES (?, ?, ?, ?)')
        .run(newId, p.name, p.description, p.sort_order);
      plMap.set(p.id, Number(r.lastInsertRowid));
    }
    const actMap = new Map();
    for (const a of dbh.prepare('SELECT * FROM act WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      const r = dbh
        .prepare('INSERT INTO act (book_id, plotline_id, name, sort_order) VALUES (?, ?, ?, ?)')
        .run(newId, plMap.get(a.plotline_id), a.name, a.sort_order);
      actMap.set(a.id, Number(r.lastInsertRowid));
    }
    const chapterMap = new Map();
    for (const c of dbh.prepare('SELECT * FROM chapter WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      const r = dbh
        .prepare(
          `INSERT INTO chapter (book_id, act_id, title, synopsis, word_count, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(newId, actMap.get(c.act_id), c.title, c.synopsis, c.word_count, c.sort_order);
      chapterMap.set(c.id, Number(r.lastInsertRowid));
    }
    const sceneMap = new Map();
    for (const s of dbh
      .prepare('SELECT s.* FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ? ORDER BY c.sort_order, c.id, s.sort_order, s.id')
      .all(srcId)) {
      const r = dbh
        .prepare(
          `INSERT INTO scene (chapter_id, title, synopsis, content_json, content_text, word_count, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(chapterMap.get(s.chapter_id), s.title, s.synopsis, s.content_json, s.content_text, s.word_count, s.sort_order);
      const newSceneId = Number(r.lastInsertRowid);
      sceneMap.set(s.id, newSceneId);
      // Участники сцены.
      for (const sc of dbh.prepare('SELECT character_id FROM scene_character WHERE scene_id = ?').all(s.id)) {
        if (charMap.has(sc.character_id)) {
          dbh
            .prepare('INSERT OR IGNORE INTO scene_character (scene_id, character_id) VALUES (?, ?)')
            .run(newSceneId, charMap.get(sc.character_id));
        }
      }
    }
    for (const k of dbh.prepare('SELECT * FROM key_point WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      if (!chapterMap.has(k.chapter_id) || !plMap.has(k.plotline_id)) continue;
      dbh
        .prepare(
          `INSERT INTO key_point (book_id, chapter_id, plotline_id, title, description, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(newId, chapterMap.get(k.chapter_id), plMap.get(k.plotline_id), k.title, k.description, k.sort_order);
    }

    // 7. Стили: образцы (для ссылок) и сами стили.
    const sampleMap = new Map();
    for (const sm of dbh.prepare('SELECT * FROM style_sample WHERE book_id = ? ORDER BY id').all(srcId)) {
      const r = dbh
        .prepare('INSERT INTO style_sample (book_id, text) VALUES (?, ?)')
        .run(newId, sm.text);
      sampleMap.set(sm.id, Number(r.lastInsertRowid));
    }
    for (const st of dbh.prepare('SELECT * FROM style WHERE book_id = ? ORDER BY sort_order, id').all(srcId)) {
      dbh
        .prepare(
          `INSERT INTO style (book_id, name, prompt_body, source_sample_id, sort_order)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(
          newId,
          st.name,
          st.prompt_body,
          st.source_sample_id != null && sampleMap.has(st.source_sample_id) ? sampleMap.get(st.source_sample_id) : null,
          st.sort_order
        );
    }

    return bookView(newId);
  });

  return run();
}

function registerIpc(ipcMain) {
  ipcMain.handle('book:copy', (_e, bookId) => copyBook(bookId));
}

module.exports = { configure, copyBook, registerIpc };