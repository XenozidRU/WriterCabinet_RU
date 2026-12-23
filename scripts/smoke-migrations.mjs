'use strict';
// ============================================================================
// Тест миграций схемы на копии боевой БД (вехи M2/M3, план фазы 2 §3, план
// фазы 3 WP14, WP17 и WP19: «проверка на копии боевой БД — миграции
// v1→v2→v3→v4→v5→v6→v7→v8 с автобэкапами»).
//
// Что делает:
//   1. Копирует боевую БД (каталог данных разрешается как в приложении:
//      указатель %APPDATA%\kabir-cabinet-pointer.txt → иначе
//      %APPDATA%\kabir-cabinet; library.db + WAL/SHM) и папку assets во
//      временный каталог (боевую БД НЕ открывает и не меняет).
//   2. Откатывает копию к схеме v1: удаляет таблицы аудио (audio_segment/
//      audio_asset) и музыкальных дорожек (music_track), пересобирает
//      model_config (без колонки local_base_url,
//      CHECK provider без 'openai') и ai_usage (CHECK provider без 'openai',
//      CHECK subsystem без 'import'/'image_generation'/'tts') — точная
//      инверсия миграций v1→v2/v3→v4/v5 из src/main/migrations.js;
//      user_version=1, meta.schema_version='1'; добавляет две строки-маркера.
//   3. Вызывает НАСТОЯЩИЙ db.init(userDataDir) — реальный код-путь запуска
//      приложения: обнаружение user_version<9 → backups.createMigrationBackup
//      (VACUUM INTO + копия assets + запись в таблицу backup) → миграции
//      v1→v2→v3→v4→v5→v6→v7→v8→v9 в одной транзакции каждая.
//   4. Проверяет: user_version=9 и meta.schema_version='9'; PRAGMA
//      integrity_check; сохранность данных (счётчики строк до/после, строки-
//      маркеры, модель-конфиг); новые CHECK'ы пропускают 'openai'/'import'/
//      'image_generation'/'tts'/'narration'/'comfyui'; таблицы аудио и
//      music_track созданы заново; character.
//      voice_id, model_config.tts_model/tts_base_url на месте; бэкап создан
//      (папка migration-1to2-*, library.db внутри — снимок v1, assets
//      скопированы, запись в backup); повторный запуск (отдельный процесс)
//      НЕ мигрирует и НЕ создаёт бэкап; runMigrations-guard идемпотентен.
//
// Запуск: npm run smoke-migrations (требует наличия боевой БД).
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// Каталог данных разрешается так же, как в приложении (resolveDataDir в
// main.js): файл-указатель %APPDATA%\kabir-cabinet-pointer.txt (UTF-16LE,
// абсолютный путь) → иначе каталог по умолчанию %APPDATA%\kabir-cabinet.
// Раньше LIVE_DIR был захардкожен на %APPDATA%\kabir-cabinet: если данные
// установлены в другое место (указатель), боевая БД не находилась, и набор
// ТИХО выходил с кодом 0, ничего не проверив (фикс 22.12.2026).
function resolveDataDir() {
  const appData = process.env.APPDATA || '';
  const defaultDir = path.join(appData, 'kabir-cabinet');
  try {
    let p = fs.readFileSync(path.join(appData, 'kabir-cabinet-pointer.txt')).toString('utf16le');
    if (p.charCodeAt(0) === 0xfeff) p = p.slice(1); // BOM — не должен быть, но снимем
    p = p.trim();
    if (p && path.isAbsolute(p)) return p;
  } catch (e) {
    /* нет указателя или не читается — каталог по умолчанию */
  }
  return defaultDir;
}

const LIVE_DIR = resolveDataDir();
const LIVE_DB = path.join(LIVE_DIR, 'library.db');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-migrations-'));
const userDataDir = path.join(tmpRoot, 'userData');
fs.mkdirSync(userDataDir, { recursive: true });

// --- SQL-определения v1 (инверсия migrations.js) -----------------------------
const MODEL_CONFIG_V1 = `
  CREATE TABLE model_config_v1 (
    id              INTEGER PRIMARY KEY CHECK (id = 1),
    text_model      TEXT NOT NULL DEFAULT 'auto',
    image_model     TEXT,
    router_model    TEXT,
    context_model   TEXT,
    fallback_model  TEXT,
    reasoning_level TEXT NOT NULL DEFAULT 'medium'
                    CHECK (reasoning_level IN ('low', 'medium', 'high')),
    provider        TEXT NOT NULL DEFAULT 'openrouter'
                    CHECK (provider IN ('openrouter', 'ollama', 'mixed')),
    price_tier      TEXT NOT NULL DEFAULT 'standard'
                    CHECK (price_tier IN ('budget', 'standard', 'premium')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );`;
const AI_USAGE_V1 = `
  CREATE TABLE ai_usage_v1 (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
    subsystem         TEXT NOT NULL
                      CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                           'context_search', 'style_analysis',
                                           'smart_edit', 'sync')),
    provider          TEXT NOT NULL
                      CHECK (provider IN ('openrouter', 'ollama')),
    model             TEXT NOT NULL,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    ok                INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );`;

function tableCounts(dbh) {
  const names = dbh
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);
  const out = {};
  for (const n of names) out[n] = dbh.prepare(`SELECT COUNT(*) AS c FROM "${n}"`).get().c;
  return out;
}

function main() {
  // 1. Копия боевой БД.
  if (!fs.existsSync(LIVE_DB)) {
    // Раньше здесь был молчаливый return — набор «зеленел» с кодом 0, ничего
    // не проверив. Теперь — явный провал с итогом (фикс 22.12.2026).
    check('боевая БД найдена (каталог данных из указателя/по умолчанию)', false, LIVE_DB);
    dbh2summary();
    return;
  }
  check('боевая БД найдена (каталог данных из указателя/по умолчанию)', true, LIVE_DB);
  for (const suffix of ['', '-wal', '-shm']) {
    const src = LIVE_DB + suffix;
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(userDataDir, 'library.db' + suffix));
  }
  // Копия assets (для бэкапа перед миграцией).
  const liveAssets = path.join(LIVE_DIR, 'assets');
  const dstAssets = path.join(userDataDir, 'assets');
  fs.mkdirSync(dstAssets, { recursive: true });
  let assetCount = 0;
  if (fs.existsSync(liveAssets)) {
    for (const ent of fs.readdirSync(liveAssets, { withFileTypes: true })) {
      if (ent.isFile()) {
        fs.copyFileSync(path.join(liveAssets, ent.name), path.join(dstAssets, ent.name));
        assetCount++;
      }
    }
  }
  check('копия боевой БД и assets во временный каталог', true, `assets-файлов: ${assetCount}`);

  const Database = require('better-sqlite3');
  const copyDb = path.join(userDataDir, 'library.db');
  const dbh = new Database(copyDb); // откроет копию и выполнит восстановление WAL
  dbh.pragma('foreign_keys = ON');

  const liveVersion = dbh.pragma('user_version', { simple: true });
  check('копия — рабочая БД (user_version читаемый)', Number.isInteger(liveVersion),
    `версия копии: ${liveVersion}`);

  const markerModelA = 'migration-marker-a';
  const markerModelB = 'migration-marker-b';

  // 2. Откат к v1.
  dbh.exec('BEGIN');
  try {
    // Таблицы аудио (v5) и music_track (v7) — сносим: миграции v4→v5/v6→v7
    // создадут их заново.
    dbh.exec('DROP TABLE IF EXISTS audio_segment; DROP TABLE IF EXISTS audio_asset; DROP TABLE IF EXISTS music_track;');
    dbh.exec(MODEL_CONFIG_V1);
    dbh.exec(`
      INSERT INTO model_config_v1
        (id, text_model, image_model, router_model, context_model,
         fallback_model, reasoning_level, provider, price_tier, updated_at)
      SELECT id, text_model, image_model, router_model, context_model,
             fallback_model, reasoning_level,
             CASE WHEN provider IN ('openrouter', 'ollama', 'mixed') THEN provider ELSE 'openrouter' END,
             price_tier, updated_at
        FROM model_config;
      DROP TABLE model_config;
      ALTER TABLE model_config_v1 RENAME TO model_config;`);

    dbh.exec(AI_USAGE_V1);
    dbh.exec(`
      INSERT INTO ai_usage_v1
        (id, book_id, subsystem, provider, model, prompt_tokens,
         completion_tokens, ok, created_at)
      SELECT id, book_id,
             CASE WHEN subsystem IN ('chat', 'scene_generation', 'router',
                                     'context_search', 'style_analysis',
                                     'smart_edit', 'sync') THEN subsystem ELSE 'chat' END,
             CASE WHEN provider IN ('openrouter', 'ollama') THEN provider ELSE 'openrouter' END,
             model, prompt_tokens, completion_tokens, ok, created_at
        FROM ai_usage;
      DROP TABLE ai_usage;
      ALTER TABLE ai_usage_v1 RENAME TO ai_usage;
      CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);`);

    dbh.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
    dbh.pragma('user_version = 1');
    // Строки-маркеры: доживут до v4 и подтвердят сохранность данных.
    dbh.prepare(`INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok, created_at)
                 VALUES (NULL, 'chat', 'openrouter', ?, 10, 20, 1, datetime('now'))`).run(markerModelA);
    dbh.prepare(`INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok, created_at)
                 VALUES (NULL, 'sync', 'ollama', ?, 5, 7, 1, datetime('now'))`).run(markerModelB);
    dbh.exec('COMMIT');
  } catch (e) {
    try { dbh.exec('ROLLBACK'); } catch { /* уже откатилось */ }
    check('откат копии к схеме v1', false, e.message);
    dbh.close();
    return;
  }
  check('откат копии к схеме v1 (model_config/ai_usage пересобраны, аудио-таблицы снесены, маркеры добавлены)',
    dbh.pragma('user_version', { simple: true }) === 1 &&
    !dbh.prepare("SELECT sql FROM sqlite_master WHERE name = 'model_config'").get().sql.includes('local_base_url') &&
    !dbh.prepare("SELECT sql FROM sqlite_master WHERE name = 'audio_asset'").get(),
    `user_version=${dbh.pragma('user_version', { simple: true })}`);

  // Снимок данных ПОСЛЕ отката (состояние v1 вместе с маркерами) — с ним
  // сравниваем результат миграций. Боевая БД могла быть v5 (таблицы аудио):
  // в снимке их нет, но миграция v4→v5 создаст их заново (допустимые новые).
  const before = tableCounts(dbh);
  const cfgBefore = dbh.prepare('SELECT * FROM model_config WHERE id = 1').get() || null;
  const usageBefore = dbh.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tok FROM ai_usage').get();
  dbh.close();

  // 3. Настоящий db.init — реальный код-путь (бэкап + миграции).
  const db = require('../src/main/db.js');
  let status = null;
  let initError = null;
  try {
    status = db.init(userDataDir);
  } catch (e) {
    initError = e;
  }
  check('db.init на копии v1: миграции v1→v8 прошли без ошибок', initError === null && status !== null,
    initError ? initError.message : `userVersion=${status && status.userVersion}, tables=${status && status.tables}`);
  if (initError || !status) {
    dbh2summary();
    return;
  }
  const dbh2 = db.handle();

  // 4. Проверки после миграции.
  check('user_version=9 и meta.schema_version=9',
    status.userVersion === 9 && status.schemaVersion === '9',
    `userVersion=${status.userVersion}, meta=${status.schemaVersion}`);
  check('PRAGMA integrity_check — ok', dbh2.pragma('integrity_check', { simple: true }) === 'ok');

  const mcSql = dbh2.prepare("SELECT sql FROM sqlite_master WHERE name = 'model_config'").get().sql;
  const usageSql = dbh2.prepare("SELECT sql FROM sqlite_master WHERE name = 'ai_usage'").get().sql;
  check('схема v5: model_config содержит local_base_url и CHECK с openai',
    mcSql.includes('local_base_url') && /'openai'/.test(mcSql));
  check('схема v6: ai_usage содержит import, image_generation, tts, narration и openai',
    /'import'/.test(usageSql) && /'image_generation'/.test(usageSql) && /'tts'/.test(usageSql) &&
    /'narration'/.test(usageSql) && /'openai'/.test(usageSql));
  check('схема v8: ai_usage содержит провайдера comfyui (локальная генерация)',
    /'comfyui'/.test(usageSql));
  const mcCols5 = dbh2.prepare('PRAGMA table_info(model_config)').all().map((c) => c.name);
  check('схема v5: model_config содержит tts_model и tts_base_url',
    mcCols5.includes('tts_model') && mcCols5.includes('tts_base_url'));
  const chCols5 = dbh2.prepare('PRAGMA table_info(character)').all().map((c) => c.name);
  check('схема v5: character содержит voice_id', chCols5.includes('voice_id'));
  check('схема v5: таблицы audio_asset и audio_segment созданы',
    !!dbh2.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='audio_asset'").get() &&
    !!dbh2.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='audio_segment'").get());
  const musicSql = dbh2.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='music_track'").get()?.sql;
  check('схема v7: таблица music_track создана (WP19)',
    !!musicSql && /chapter_id/.test(musicSql) && /volume/.test(musicSql));

  const after = tableCounts(dbh2);
  const diff = [];
  for (const k of Object.keys(before)) {
    const expected = after[k] ?? 0;
    const actual = before[k];
    if (k === 'backup') {
      if (expected !== actual + 1) diff.push(`${k}: было ${actual}, стало ${expected} (ожидалось +1 бэкап)`);
    } else if (expected !== actual) {
      diff.push(`${k}: было ${actual}, стало ${expected}`);
    }
  }
  // Таблицы аудио (v5) и music_track (v7) создают миграции v4→v5/v6→v7 —
  // в снимке v1 их нет, это норма.
  const EXPECTED_NEW = new Set(['audio_asset', 'audio_segment', 'music_track']);
  for (const k of Object.keys(after)) {
    if (!(k in before) && !EXPECTED_NEW.has(k)) diff.push(`${k}: новой таблицы нет в снимке`);
  }
  check('данные сохранены: счётчики строк всех таблиц (backup +1; аудио-таблицы и music_track — новые)',
    diff.length === 0, diff.join('; ') || 'все таблицы совпали');

  const markers = dbh2.prepare('SELECT COUNT(*) AS c FROM ai_usage WHERE model IN (?, ?)').get(markerModelA, markerModelB);
  check('строки-маркеры дожили до v8', markers.c === 2, `найдено ${markers.c} из 2`);
  const cfgAfter = dbh2.prepare('SELECT * FROM model_config WHERE id = 1').get() || null;
  const cfgSame = cfgBefore && cfgAfter &&
    cfgAfter.text_model === cfgBefore.text_model &&
    cfgAfter.price_tier === cfgBefore.price_tier &&
    cfgAfter.reasoning_level === cfgBefore.reasoning_level &&
    (cfgAfter.image_model || null) === (cfgBefore.image_model || null) &&
    (cfgAfter.router_model || null) === (cfgBefore.router_model || null);
  check('model_config: строка конфигурации сохранила значения', !!cfgSame,
    cfgBefore ? `text_model=${cfgBefore.text_model} → ${cfgAfter && cfgAfter.text_model}` : 'в боевой БД не было строки id=1');
  const usageAfter = dbh2.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tok FROM ai_usage').get();
  check('ai_usage: сумма токенов сохранена (маркеры учтены в снимке)',
    usageAfter.tok === usageBefore.tok,
    `было ${usageBefore.tok}, стало ${usageAfter.tok}`);

  // Новые CHECK'ы пропускают значения v4.
  let insertOk = true;
  let insertErr = '';
  try {
    const info = dbh2.prepare(`INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok, created_at)
                               VALUES (NULL, 'image_generation', 'openai', 'migration-check-v4', 0, 0, 1, datetime('now'))`).run();
    dbh2.prepare('DELETE FROM ai_usage WHERE id = ?').run(info.lastInsertRowid);
  } catch (e) {
    insertOk = false;
    insertErr = e.message;
  }
  check('CHECK: запись ai_usage с subsystem=image_generation и provider=openai проходит',
    insertOk, insertErr);

  let insertTtsOk = true;
  let insertTtsErr = '';
  try {
    const info2 = dbh2.prepare(`INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok, created_at)
                               VALUES (NULL, 'tts', 'openai', 'migration-check-v5', 0, 0, 1, datetime('now'))`).run();
    dbh2.prepare('DELETE FROM ai_usage WHERE id = ?').run(info2.lastInsertRowid);
  } catch (e) {
    insertTtsOk = false;
    insertTtsErr = e.message;
  }
  check("CHECK v5: запись ai_usage с subsystem='tts' проходит", insertTtsOk, insertTtsErr);

  let insertNarrOk = true;
  let insertNarrErr = '';
  try {
    const info3 = dbh2.prepare(`INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok, created_at)
                               VALUES (NULL, 'narration', 'openai', 'migration-check-v6', 0, 0, 1, datetime('now'))`).run();
    dbh2.prepare('DELETE FROM ai_usage WHERE id = ?').run(info3.lastInsertRowid);
  } catch (e) {
    insertNarrOk = false;
    insertNarrErr = e.message;
  }
  check("CHECK v6: запись ai_usage с subsystem='narration' проходит", insertNarrOk, insertNarrErr);

  let insertComfyOk = true;
  let insertComfyErr = '';
  try {
    const info4 = dbh2.prepare(`INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok, created_at)
                               VALUES (NULL, 'image_generation', 'comfyui', 'migration-check-v8', 0, 0, 1, datetime('now'))`).run();
    dbh2.prepare('DELETE FROM ai_usage WHERE id = ?').run(info4.lastInsertRowid);
  } catch (e) {
    insertComfyOk = false;
    insertComfyErr = e.message;
  }
  check("CHECK v8: запись ai_usage с provider='comfyui' проходит", insertComfyOk, insertComfyErr);

  // Бэкап перед миграцией.
  const backupRows = dbh2.prepare("SELECT * FROM backup WHERE kind = 'auto' AND path LIKE '%migration-1to2-%'").all();
  check('автобэкап перед миграцией: запись в таблице backup', backupRows.length === 1,
    `записей: ${backupRows.length}`);
  if (backupRows.length === 1) {
    const bdir = backupRows[0].path;
    const bdb = path.join(bdir, 'library.db');
    check('автобэкап: папка migration-1to2-* с library.db существует', fs.existsSync(bdb), bdir);
    let backupVersion = null;
    try {
      const b = new Database(bdb, { readonly: true });
      backupVersion = b.pragma('user_version', { simple: true });
      b.close();
    } catch { /* не открывается */ }
    check('автобэкап: снимок — состояние ДО миграции (v1)', backupVersion === 1,
      `user_version бэкапа: ${backupVersion}`);
    const assetsInBackup = fs.existsSync(path.join(bdir, 'assets'));
    check('автобэкап: папка assets скопирована', assetsInBackup);
  }

  // Идемпотентность: runMigrations-guard в этом же процессе.
  const migrations = require('../src/main/migrations.js');
  const guard = migrations.runMigrations(dbh2, { toVersion: 9 });
  check('runMigrations-guard: повторный вызов на v9 ничего не мигрирует',
    guard.migrated === false && guard.from === 9 && guard.to === 9, JSON.stringify(guard));

  dbh2.close();

  // Повторный запуск приложения (отдельный процесс): не мигрирует, не бэкапит.
  const outJson = path.join(tmpRoot, 'second-launch.json');
  const secondScript = `
    const fs = require('node:fs');
    const db = require(${JSON.stringify(path.join(scriptDir, '..', 'src', 'main', 'db.js'))});
    const s = db.init(process.argv[1]);
    fs.writeFileSync(process.argv[2], JSON.stringify({
      userVersion: s.userVersion, schemaVersion: s.schemaVersion, tables: s.tables
    }));`;
  let second = null;
  try {
    execFileSync(process.execPath, ['-e', secondScript, userDataDir, outJson], { stdio: 'inherit' });
    second = JSON.parse(fs.readFileSync(outJson, 'utf8'));
  } catch (e) {
    second = { error: e.message };
  }
  check('повторный запуск (отдельный процесс): БД уже v9, без миграций',
    second && second.userVersion === 9 && second.schemaVersion === '9',
    second ? JSON.stringify(second) : 'не удалось запустить');
  const dbh3 = new Database(copyDb, { readonly: true });
  const backupCountAfter = dbh3.prepare("SELECT COUNT(*) AS c FROM backup WHERE kind='auto' AND path LIKE '%migration-1to2-%'").get().c;
  dbh3.close();
  check('повторный запуск: новый бэкап не создан', backupCountAfter === 1,
    `бэкапов migration-1to2: ${backupCountAfter}`);

  dbh2summary();
}

function dbh2summary() {
  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
    if (!r.ok) failed++;
  }
  console.log(failed === 0 ? `\nВсе проверки пройдены (${results.length}).` : `\nПровалено ${failed} из ${results.length} проверок.`);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    /* временная папка — не страшно */
  }
  process.exit(failed === 0 ? 0 : 1);
}

try {
  main();
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
  dbh2summary();
}