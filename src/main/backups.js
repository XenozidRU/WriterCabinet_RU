'use strict';
// ============================================================================
// Бэкапы библиотеки (WP8, ТЗ 4.4, 5.1.13; план §2 WP8).
// Бэкап = консистентная копия library.db (online backup API better-sqlite3)
// + копия папки assets в отдельный каталог <userData>\backups\<метка>\.
// Ручные и автоматические (по расписанию из meta: интервал и число хранимых
// авто-бэкапов). Восстановление выполняется при следующем запуске:
// restore() кладёт копию в <userData>\restore-pending\ и маркер; main-процесс
// применяет его до db.init() (applyPendingRestore).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');

let dbh = null;
let userDataDir = null;

function configure({ db, userDataDir: dir } = {}) {
  if (db !== undefined) dbh = db;
  if (dir !== undefined) userDataDir = dir;
}

function requireReady() {
  if (!dbh || !userDataDir) throw new Error('backups: не настроен (configure не вызван)');
}

function backupsDir() {
  return path.join(userDataDir, 'backups');
}

function pendingDir() {
  return path.join(userDataDir, 'restore-pending');
}

function markerFile() {
  return path.join(userDataDir, 'restore-pending.json');
}

// --- Служебное: размеры папок/файлов ----------------------------------------

function fileOrDirSize(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return st.size;
    let sum = 0;
    for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
      sum += fileOrDirSize(path.join(p, ent.name));
    }
    return sum;
  } catch {
    return 0;
  }
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function removeDir(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

// --- meta: настройки расписания автобэкапов ---------------------------------

function metaGet(key, fallback) {
  try {
    const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : fallback;
  } catch {
    return fallback;
  }
}

function metaSet(key, value) {
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function autoSettings() {
  return {
    enabled: metaGet('backup.auto', '1') !== '0',
    intervalDays: Math.max(1, Number(metaGet('backup.interval_days', '7')) || 7),
    keep: Math.min(100, Math.max(1, Number(metaGet('backup.keep', '10')) || 10))
  };
}

// --- Создание бэкапа ---------------------------------------------------------

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/**
 * Синхронный бэкап перед миграцией схемы (WP9). В отличие от createBackup()
 * (асинхронный online backup API) использует VACUUM INTO — консистентный
 * снимок БД с учётом WAL, без awaits; вызывается из db.init() ДО миграций.
 * Кладёт копию library.db и assets в <backups>\migration-<с>to<по>-<метка>\
 * и пишет строку в таблицу backup. При сбое исключение (миграция не начинается).
 */
function createMigrationBackup(fromVersion, toVersion) {
  requireReady();
  const dir = backupsDir();
  fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, `migration-${fromVersion}to${toVersion}-${stamp()}`);
  for (let n = 2; fs.existsSync(target); n++) {
    target = path.join(dir, `migration-${fromVersion}to${toVersion}-${stamp()}-${n}`);
  }
  fs.mkdirSync(target, { recursive: true });

  try {
    // VACUUM INTO — синхронный консистентный снимок (путь экранируется кавычками).
    const dbCopy = path.join(target, 'library.db').replace(/'/g, "''");
    dbh.exec(`VACUUM INTO '${dbCopy}'`);
    copyDir(path.join(userDataDir, 'assets'), path.join(target, 'assets'));
  } catch (e) {
    removeDir(target);
    throw new Error(`Не удалось создать бэкап перед миграцией: ${e.message}`);
  }

  const size = fileOrDirSize(target);
  const info = dbh
    .prepare('INSERT INTO backup (path, kind, size_bytes) VALUES (?, ?, ?)')
    .run(target, 'auto', size);
  return dbh.prepare('SELECT * FROM backup WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * Создаёт бэкап: <backups>\<метка>\{library.db, assets\}.
 * kind: 'manual' | 'auto'. Возвращает строку таблицы backup.
 */
async function createBackup(kind = 'manual') {
  requireReady();
  if (kind !== 'auto' && kind !== 'manual') throw new Error('Недопустимый тип бэкапа');

  const dir = backupsDir();
  fs.mkdirSync(dir, { recursive: true });
  // Имя с точностью до секунды; при быстром создании (тесты, серия бэкапов)
  // добавляем суффикс, чтобы папки не сталкивались.
  let target = path.join(dir, stamp());
  for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${stamp()}-${n}`);
  fs.mkdirSync(target, { recursive: true });

  try {
    // Консистентная онлайн-копия БД (учитывает данные в WAL).
    await dbh.backup(path.join(target, 'library.db'));
    // Копия ассетов (обложки, портреты, иллюстрации).
    copyDir(path.join(userDataDir, 'assets'), path.join(target, 'assets'));
  } catch (e) {
    removeDir(target);
    throw new Error(`Не удалось создать бэкап: ${e.message}`);
  }

  const size = fileOrDirSize(target);
  const info = dbh
    .prepare('INSERT INTO backup (path, kind, size_bytes) VALUES (?, ?, ?)')
    .run(target, kind, size);
  return dbh.prepare('SELECT * FROM backup WHERE id = ?').get(info.lastInsertRowid);
}

// --- Список/удаление ---------------------------------------------------------

function listBackups() {
  requireReady();
  return dbh
    .prepare('SELECT * FROM backup ORDER BY id DESC')
    .all()
    .map((r) => ({ ...r, exists: fs.existsSync(path.join(r.path, 'library.db')) }));
}

function deleteBackup(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM backup WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Бэкап не найден');
  removeDir(row.path);
  dbh.prepare('DELETE FROM backup WHERE id = ?').run(row.id);
  return { deleted: row.id };
}

// --- Восстановление (отложенное, до открытия БД) -----------------------------

/**
 * Готовит восстановление: копирует library.db из бэкапа в restore-pending\
 * и пишет маркер. Фактическая подмена файла произойдёт при следующем запуске
 * (applyPendingRestore до db.init). Возвращает { restartRequired: true }.
 */
function restoreBackup(id) {
  requireReady();
  const row = dbh.prepare('SELECT * FROM backup WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Бэкап не найден');
  const src = path.join(row.path, 'library.db');
  if (!fs.existsSync(src)) throw new Error('Файл бэкапа отсутствует — восстановление невозможно');

  const pend = pendingDir();
  removeDir(pend);
  fs.mkdirSync(pend, { recursive: true });
  fs.copyFileSync(src, path.join(pend, 'library.db'));
  fs.writeFileSync(markerFile(), JSON.stringify({ backupId: row.id, backupPath: row.path, requestedAt: new Date().toISOString() }, null, 2));
  return { restartRequired: true, backupId: row.id };
}

/**
 * Применяет отложенное восстановление, если маркер есть. Вызывается из
 * main-процесса ДО db.init(). Возвращает информацию о восстановлении или null.
 */
function applyPendingRestore() {
  try {
    if (!fs.existsSync(markerFile())) return null;
    const marker = JSON.parse(fs.readFileSync(markerFile(), 'utf8'));
    const pend = pendingDir();
    const pendDb = path.join(pend, 'library.db');
    if (!fs.existsSync(pendDb)) {
      fs.rmSync(markerFile(), { force: true });
      return null;
    }
    const dbPath = path.join(userDataDir, 'library.db');
    // Текущая БД (и WAL/SHM) складывается в backups\pre-restore-<метка>\.
    const safe = path.join(backupsDir(), `pre-restore-${stamp()}`);
    fs.mkdirSync(safe, { recursive: true });
    for (const f of ['library.db', 'library.db-wal', 'library.db-shm']) {
      const p = path.join(userDataDir, f);
      if (fs.existsSync(p)) fs.renameSync(p, path.join(safe, path.basename(f)));
    }
    fs.copyFileSync(pendDb, dbPath);
    fs.rmSync(markerFile(), { force: true });
    removeDir(pend);
    return { restoredFrom: marker.backupPath || null, backupId: marker.backupId ?? null, safetyCopy: safe };
  } catch (e) {
    console.error('backups: ошибка отложенного восстановления:', e);
    return null;
  }
}

// --- Автобэкап при старте ----------------------------------------------------

function latestAuto() {
  try {
    return dbh.prepare("SELECT * FROM backup WHERE kind = 'auto' ORDER BY id DESC LIMIT 1").get() || null;
  } catch {
    return null;
  }
}

function pruneAuto(keep) {
  const autos = dbh.prepare("SELECT * FROM backup WHERE kind = 'auto' ORDER BY id DESC").all();
  for (const row of autos.slice(keep)) {
    try {
      removeDir(row.path);
      dbh.prepare('DELETE FROM backup WHERE id = ?').run(row.id);
    } catch {
      /* один сбойной бэкап не должен мешать остальным */
    }
  }
}

/**
 * Вызывается при старте приложения: если автобэкап включён и последний
 * авто-бэкап старше интервала — создаёт новый и обрезает список до keep.
 * Не бросает исключений (сбой бэкапа не должен ломать запуск).
 */
async function maybeAutoBackup() {
  try {
    requireReady();
    const s = autoSettings();
    if (!s.enabled) return { skipped: 'disabled' };
    const last = latestAuto();
    if (last) {
      const ageDays = (Date.now() - new Date(`${last.created_at}Z`).getTime()) / 86400000;
      if (Number.isFinite(ageDays) && ageDays < s.intervalDays) return { skipped: 'recent', last };
    }
    const row = await createBackup('auto');
    pruneAuto(s.keep);
    return { created: row };
  } catch (e) {
    console.error('backups: автобэкап не выполнен:', e.message);
    return { error: e.message };
  }
}

// --- Статус хранилища (для «Настройки → Приложение») -------------------------

function storageStatus() {
  requireReady();
  const s = autoSettings();
  const backups = listBackups();
  const last = backups[0] || null;
  let nextDue = null;
  if (s.enabled) {
    const lastAuto = backups.find((b) => b.kind === 'auto');
    if (!lastAuto) nextDue = 'при следующем запуске';
    else {
      const due = new Date(new Date(`${lastAuto.created_at}Z`).getTime() + s.intervalDays * 86400000);
      nextDue = due.toISOString();
    }
  }
  return {
    userDataDir,
    backupsDir: backupsDir(),
    dbPath: path.join(userDataDir, 'library.db'),
    dbSizeBytes: fileOrDirSize(path.join(userDataDir, 'library.db')),
    assetsSizeBytes: fileOrDirSize(path.join(userDataDir, 'assets')),
    backups,
    autoEnabled: s.enabled,
    intervalDays: s.intervalDays,
    keep: s.keep,
    lastBackup: last,
    nextAutoDue: nextDue,
    pendingRestore: fs.existsSync(markerFile())
  };
}

function setAutoSettings({ enabled, intervalDays, keep }) {
  requireReady();
  if (enabled !== undefined) metaSet('backup.auto', enabled ? '1' : '0');
  if (intervalDays !== undefined) metaSet('backup.interval_days', Math.max(1, Math.min(365, Math.round(Number(intervalDays) || 7))));
  if (keep !== undefined) metaSet('backup.keep', Math.max(1, Math.min(100, Math.round(Number(keep) || 10))));
  return autoSettings();
}

function registerIpc(ipcMain) {
  ipcMain.handle('backup:create', async (_e, kind) => createBackup(kind === 'auto' ? 'auto' : 'manual'));
  ipcMain.handle('backup:list', () => listBackups());
  ipcMain.handle('backup:delete', (_e, id) => deleteBackup(id));
  ipcMain.handle('backup:restore', (_e, id) => restoreBackup(id));
  ipcMain.handle('backup:status', () => storageStatus());
  ipcMain.handle('backup:auto-settings', (_e, data) => setAutoSettings(data || {}));
  ipcMain.handle('backup:open-folder', () => {
    const { shell } = require('electron');
    fs.mkdirSync(backupsDir(), { recursive: true });
    return shell.openPath(backupsDir());
  });
}

module.exports = {
  configure,
  createBackup,
  createMigrationBackup,
  listBackups,
  deleteBackup,
  restoreBackup,
  applyPendingRestore,
  maybeAutoBackup,
  storageStatus,
  setAutoSettings,
  registerIpc
};