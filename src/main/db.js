'use strict';
// ============================================================================
// Слой БД: SQLite через better-sqlite3 (ТЗ 4.2).
// Файл: <userData>\library.db, где userData = %APPDATA%\kabir-cabinet (ТЗ 4.4).
// Схема: schema/library.sql (копия эталона ..\schema_library.sql, user_version=7).
// Для существующих БД со старой версией применяются миграции (migrations.js),
// перед первой миграцией создаётся синхронный бэкап (backups.js).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const SCHEMA_VERSION = 7;

let db = null;
let dbFile = null;

function appVersion() {
  // Вне Electron (например, в тестовых скриптах) модуля electron нет.
  try {
    return require('electron').app.getVersion();
  } catch {
    return '0.0.0';
  }
}

function findSchemaFile() {
  const candidates = [
    path.join(__dirname, '..', '..', 'schema', 'library.sql'), // dev: app/schema/library.sql
    path.join(process.resourcesPath || '', 'schema', 'library.sql') // сборка: resources/schema/library.sql
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

// Создаёт/открывает БД, применяет схему при первом запуске.
// Вызывается из main-процесса при старте; возвращает status().
function init(userDataDir) {
  if (db) return status();

  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'assets'), { recursive: true }); // ТЗ 4.4: папка ассетов
  dbFile = path.join(userDataDir, 'library.db');

  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON'); // обязательно: см. шапку schema_library.sql

  const hasMeta = db
    .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get().c > 0;

  if (!hasMeta) {
    const schemaFile = findSchemaFile();
    if (!schemaFile) {
      throw new Error('schema/library.sql не найден — выполните npm run sync-schema');
    }
    db.exec(fs.readFileSync(schemaFile, 'utf8')); // PRAGMA + BEGIN…COMMIT + meta
  } else {
    const userVersion = db.pragma('user_version', { simple: true });
    if (userVersion < SCHEMA_VERSION) {
      // WP9 (план §3): автоматическая миграция со снимком БД beforehand.
      // Бэкап синхронный (VACUUM INTO) — db.init остаётся синхронной функцией.
      const backups = require('./backups');
      const migrations = require('./migrations');
      backups.configure({ db, userDataDir });
      const result = migrations.runMigrations(db, {
        toVersion: SCHEMA_VERSION,
        beforeMigration: (from, to) => {
          try {
            const info = backups.createMigrationBackup(from, to);
            console.log(`БД: бэкап перед миграцией создан: ${info.path}`);
          } catch (e) {
            throw new Error(
              `Миграция схемы отменена: не удалось создать бэкап (${e.message}). ` +
              'Библиотека не изменена — освободите место на диске и перезапустите приложение.'
            );
          }
        }
      });
      if (result.migrated) console.log(`БД: схема мигрирована ${result.from} → ${result.to}`);
    }
  }

  const upsert = db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  upsert.run('app_version', appVersion());
  upsert.run('last_opened', new Date().toISOString());

  return status();
}

// Сводка о БД для интерфейса/диагностики.
function status() {
  if (!db) throw new Error('БД не инициализирована');

  const tableNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  const triggers = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c;
  const metaVer = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();

  return {
    path: dbFile,
    userVersion: db.pragma('user_version', { simple: true }),
    schemaVersion: metaVer ? metaVer.value : null,
    journalMode: db.pragma('journal_mode', { simple: true }),
    tables: tableNames.length,
    tableNames,
    triggers
  };
}

// Хэндл better-sqlite3 для модулей-репозиториев (например, library.js)
// и для тестовых скриптов. До init() возвращает null.
function handle() {
  return db;
}

module.exports = { init, status, handle, SCHEMA_VERSION };