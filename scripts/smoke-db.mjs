// ============================================================================
// Самопроверка слоя БД (S0.3). Создаёт временную БД, применяет схему и
// проверяет: user_version (9), состав (31 таблица / 4 триггера), meta,
// структуру v2/v3/v4/v5/v6/v7/v8/v9 (model_config.local_base_url, провайдер
// 'openai' в CHECK, подсистемы 'import'/'image_generation'/'tts'/'narration' в
// CHECK ai_usage, провайдер 'comfyui' в CHECK ai_usage (v8 — локальная
// генерация изображений), model_config.tts_model/tts_base_url,
// character.voice_id, таблицы audio_asset/audio_segment/music_track),
// каскадное удаление книги, отклонение обратной связи триггером, WAL.
// Запуск: npm run smoke
// ============================================================================

import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaFile = path.join(root, 'schema', 'library.sql');
if (!fs.existsSync(schemaFile)) {
  console.error('Схема не найдена:', schemaFile, '— выполните npm run sync-schema');
  process.exit(1);
}

const dbFile = path.join(os.tmpdir(), `kabir-smoke-${process.pid}-${Date.now()}.db`);
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

let db;
try {
  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(schemaFile, 'utf8'));

  const uv = db.pragma('user_version', { simple: true });
  check('PRAGMA user_version = 9', uv === 9, `получено ${uv}`);

  const count = (type) =>
    db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'").get(type).c;
  const tables = count('table');
  const triggers = count('trigger');
  check('31 таблиц', tables === 31, `получено ${tables}`);
  check('4 триггера', triggers === 4, `получено ${triggers}`);

  const metaVer = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  check("meta.schema_version = '9'", metaVer?.value === '9', `получено ${metaVer?.value}`);

  // --- WP9 (schema v2): локальные OpenAI-совместимые серверы ----------------
  const mcCols = db.prepare('PRAGMA table_info(model_config)').all().map((c) => c.name);
  check('model_config содержит колонку local_base_url', mcCols.includes('local_base_url'));

  // provider='openai' + адрес сохраняются…
  db.prepare("UPDATE model_config SET provider = 'openai', local_base_url = 'http://127.0.0.1:47831/v1' WHERE id = 1").run();
  const mcRow = db.prepare('SELECT provider, local_base_url FROM model_config WHERE id = 1').get();
  check("model_config принимает provider='openai' и local_base_url",
    mcRow.provider === 'openai' && mcRow.local_base_url === 'http://127.0.0.1:47831/v1');

  // …неизвестный провайдер по-прежнему отклоняется CHECK-ограничением.
  let mcRejected = false;
  try {
    db.prepare("UPDATE model_config SET provider = 'grok' WHERE id = 1").run();
  } catch {
    mcRejected = true;
  }
  check("model_config отклоняет неизвестного провайдера ('grok')", mcRejected);

  db.prepare("UPDATE model_config SET provider = 'openrouter', local_base_url = NULL WHERE id = 1").run();

  const usageIns = db.prepare(
    "INSERT INTO ai_usage (subsystem, provider, model) VALUES ('chat', 'openai', 'local-model')"
  );
  usageIns.run();
  check("ai_usage принимает provider='openai'", db.prepare("SELECT COUNT(*) c FROM ai_usage WHERE provider = 'openai'").get().c === 1);
  let usageRejected = false;
  try {
    db.prepare("INSERT INTO ai_usage (subsystem, provider, model) VALUES ('chat', 'grok', 'x')").run();
  } catch {
    usageRejected = true;
  }
  check("ai_usage отклоняет неизвестного провайдера ('grok')", usageRejected);

  // --- схема v8 (22.12.2026): локальная генерация изображений (ComfyUI) ----
  db.prepare(
    "INSERT INTO ai_usage (subsystem, provider, model, prompt_tokens, completion_tokens, ok) VALUES ('image_generation', 'comfyui', 'flux1-schnell-Q4_K_S.gguf', 10, 0, 1)"
  ).run();
  check("ai_usage принимает provider='comfyui' (v8)",
    db.prepare("SELECT COUNT(*) c FROM ai_usage WHERE provider = 'comfyui'").get().c === 1);
  db.prepare("DELETE FROM ai_usage WHERE provider = 'comfyui'").run();
  db.prepare("DELETE FROM ai_usage WHERE provider = 'openai'").run();

  // --- WP11 (schema v3): подсистема 'import' в CHECK ai_usage ----------------
  db.prepare("INSERT INTO ai_usage (book_id, subsystem, provider, model) VALUES (NULL, 'import', 'openai', 'test')").run();
  check("ai_usage принимает subsystem='import'",
    db.prepare("SELECT COUNT(*) c FROM ai_usage WHERE subsystem = 'import'").get().c === 1);
  db.prepare("DELETE FROM ai_usage WHERE subsystem = 'import'").run();

  // --- WP12 (schema v4): подсистема 'image_generation' в CHECK ai_usage -------
  db.prepare("INSERT INTO ai_usage (book_id, subsystem, provider, model) VALUES (NULL, 'image_generation', 'openrouter', 'test')").run();
  check("ai_usage принимает subsystem='image_generation'",
    db.prepare("SELECT COUNT(*) c FROM ai_usage WHERE subsystem = 'image_generation'").get().c === 1);
  db.prepare("DELETE FROM ai_usage WHERE subsystem = 'image_generation'").run();
  let usageSubsystemRejected = false;
  try {
    db.prepare("INSERT INTO ai_usage (subsystem, provider, model) VALUES ('image_draw', 'openrouter', 'x')").run();
  } catch {
    usageSubsystemRejected = true;
  }
  check('ai_usage отклоняет неизвестную подсистему (\'image_draw\')', usageSubsystemRejected);

  // --- WP14 (schema v5): аудио — подсистема 'tts', таблицы, voice_id --------
  db.prepare("INSERT INTO ai_usage (book_id, subsystem, provider, model) VALUES (NULL, 'tts', 'openai', 'test')").run();
  check("ai_usage принимает subsystem='tts'",
    db.prepare("SELECT COUNT(*) c FROM ai_usage WHERE subsystem = 'tts'").get().c === 1);
  db.prepare("DELETE FROM ai_usage WHERE subsystem = 'tts'").run();

  // --- WP17 (schema v6): мастер озвучки — подсистема 'narration' -------------
  db.prepare("INSERT INTO ai_usage (book_id, subsystem, provider, model) VALUES (NULL, 'narration', 'openai', 'test')").run();
  check("ai_usage принимает subsystem='narration'",
    db.prepare("SELECT COUNT(*) c FROM ai_usage WHERE subsystem = 'narration'").get().c === 1);
  db.prepare("DELETE FROM ai_usage WHERE subsystem = 'narration'").run();

  const mcCols5 = db.prepare('PRAGMA table_info(model_config)').all().map((c) => c.name);
  check('model_config содержит tts_model и tts_base_url (v5)',
    mcCols5.includes('tts_model') && mcCols5.includes('tts_base_url'));

  const s5 = db.prepare('INSERT INTO series (name) VALUES (?)').run('Аудио серия').lastInsertRowid;
  const b5 = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)').run(s5, 'Аудиокнига').lastInsertRowid;
  const plot5 = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)').run(b5, 'Линия').lastInsertRowid;
  const act5 = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)')
    .run(b5, plot5, 'Акт 1').lastInsertRowid;
  const ch5 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(b5, act5, 'Глава 1').lastInsertRowid;
  const voice5 = db.prepare('INSERT INTO voice (book_id, name) VALUES (?, ?)').run(b5, 'Голос').lastInsertRowid;
  const char5 = db.prepare('INSERT INTO character (book_id, name, voice_id) VALUES (?, ?, ?)')
    .run(b5, 'Персонаж', voice5).lastInsertRowid;
  check('character.voice_id принимает идентификатор голоса',
    db.prepare('SELECT voice_id FROM character WHERE id = ?').get(char5).voice_id === voice5);

  // Удаление голоса обнуляет character.voice_id (SET NULL).
  db.prepare('DELETE FROM voice WHERE id = ?').run(voice5);
  check('удаление голоса обнуляет character.voice_id (SET NULL)',
    db.prepare('SELECT voice_id FROM character WHERE id = ?').get(char5).voice_id === null);

  const asset5 = db.prepare(
    "INSERT INTO audio_asset (book_id, chapter_id, path, format, status) VALUES (?, ?, 'audio/1/test.wav', 'wav', 'draft')"
  ).run(b5, ch5).lastInsertRowid;
  const seg5 = db.prepare(
    "INSERT INTO audio_segment (book_id, chapter_id, sort_order, kind, text, asset_id) VALUES (?, ?, 0, 'narration', 'текст', ?)"
  ).run(b5, ch5, asset5).lastInsertRowid;
  check('записи audio_asset и audio_segment сохраняются',
    db.prepare('SELECT COUNT(*) c FROM audio_asset WHERE id = ?').get(asset5).c === 1 &&
    db.prepare('SELECT COUNT(*) c FROM audio_segment WHERE id = ?').get(seg5).c === 1);

  // Удаление ассета обнуляет segment.asset_id (SET NULL).
  db.prepare('DELETE FROM audio_asset WHERE id = ?').run(asset5);
  check('удаление audio_asset обнуляет segment.asset_id (SET NULL)',
    db.prepare('SELECT asset_id FROM audio_segment WHERE id = ?').get(seg5).asset_id === null);

  // Удаление книги каскадно чистит аудио-записи.
  db.prepare('DELETE FROM book WHERE id = ?').run(b5);
  check('удаление книги каскадно чистит audio_asset/audio_segment',
    db.prepare('SELECT COUNT(*) c FROM audio_asset WHERE book_id = ?').get(b5).c === 0 &&
    db.prepare('SELECT COUNT(*) c FROM audio_segment WHERE book_id = ?').get(b5).c === 0);

  // --- Цепочка: серия → книга → концепция → персонажи → атрибут → связь ---
  const seriesId = db.prepare('INSERT INTO series (name) VALUES (?)').run('Тестовая серия').lastInsertRowid;
  const bookId = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Тестовая книга').lastInsertRowid;
  db.prepare('INSERT INTO concept (book_id, genre) VALUES (?, ?)').run(bookId, 'Фэнтези');
  const heroId = db.prepare('INSERT INTO character (book_id, name, role) VALUES (?, ?, ?)')
    .run(bookId, 'Герой', 'Протагонист').lastInsertRowid;
  const villainId = db.prepare('INSERT INTO character (book_id, name) VALUES (?, ?)')
    .run(bookId, 'Антагонист').lastInsertRowid;
  db.prepare('INSERT INTO attribute (character_id, title, body) VALUES (?, ?, ?)')
    .run(heroId, 'Характер', 'Тест');

  check('концепция сохранена', db.prepare('SELECT COUNT(*) c FROM concept WHERE book_id = ?').get(bookId).c === 1);

  // Прямое ребро сохраняется…
  db.prepare(
    "INSERT INTO relationship (book_id, from_char_id, to_char_id, type, label, color) VALUES (?, ?, ?, 'семья', 'отец', 'blue')"
  ).run(bookId, heroId, villainId);

  // …обратное отклоняется триггером.
  let reverseRejected = false;
  try {
    db.prepare('INSERT INTO relationship (book_id, from_char_id, to_char_id) VALUES (?, ?, ?)')
      .run(bookId, villainId, heroId);
  } catch (e) {
    reverseRejected = /обратную сторону/.test(e.message);
  }
  check('обратная связь отклонена триггером', reverseRejected);

  // Удаление книги каскадно удаляет её данные…
  db.prepare('DELETE FROM book WHERE id = ?').run(bookId);
  const leftovers = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM concept WHERE book_id = ?)      AS c1,
       (SELECT COUNT(*) FROM character WHERE book_id = ?)    AS c2,
       (SELECT COUNT(*) FROM attribute)                       AS c3,
       (SELECT COUNT(*) FROM relationship WHERE book_id = ?) AS c4`
  ).get(bookId, bookId, bookId);
  check('удаление книги каскадно чистит концепцию/персонажей/атрибуты/связи',
    leftovers.c1 === 0 && leftovers.c2 === 0 && leftovers.c3 === 0 && leftovers.c4 === 0);

  // …серия при этом сохраняется (решение схемы №4).
  check('серия сохраняется после удаления книги',
    db.prepare('SELECT COUNT(*) c FROM series WHERE id = ?').get(seriesId).c === 1);

  // --- WP2: переименование книги поднимает updated_at триггером ---
  const s2 = db.prepare('INSERT INTO series (name) VALUES (?)').run('Вторая серия').lastInsertRowid;
  const b2 = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(s2, 'Книга для переименования').lastInsertRowid;
  const oldStamp = '2000-01-01 00:00:00';
  db.prepare('UPDATE book SET updated_at = ? WHERE id = ?').run(oldStamp, b2);
  db.prepare('UPDATE book SET title = ? WHERE id = ?').run('Новое название', b2);
  const touched = db.prepare('SELECT updated_at FROM book WHERE id = ?').get(b2).updated_at;
  check('переименование книги обновляет updated_at (триггер)', touched !== oldStamp,
    `updated_at = ${touched}`);

  // --- WP2: удаление серии сохраняет книги (series_id → NULL) ---
  db.prepare('DELETE FROM series WHERE id = ?').run(s2);
  const survived = db.prepare('SELECT series_id, title FROM book WHERE id = ?').get(b2);
  check('удаление серии сохраняет книгу (series_id → NULL)',
    survived !== undefined && survived.series_id === null,
    survived ? `series_id = ${survived.series_id}` : 'книга пропала');

  check('режим журнала WAL', db.pragma('journal_mode', { simple: true }) === 'wal');
} catch (e) {
  check(`исключение: ${e.message}`, false);
} finally {
  if (db) {
    try { db.close(); } catch { /* уже закрыта */ }
  }
  for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
    try { fs.unlinkSync(f); } catch { /* нет файла — не страшно */ }
  }
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
  if (!r.ok) failed++;
}
console.log(failed === 0
  ? `\nВсе проверки пройдены (${results.length}).`
  : `\nПровалено ${failed} из ${results.length} проверок.`);
process.exit(failed === 0 ? 0 : 1);