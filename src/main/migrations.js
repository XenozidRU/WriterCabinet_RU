'use strict';
// ============================================================================
// Миграции схемы БД (WP9, WP11; план разработки фазы 2 §3).
// SQLite не умеет ALTER'ить CHECK-ограничения, а схема v2 расширяет CHECK в
// model_config.provider и ai_usage.provider и добавляет колонку
// model_config.local_base_url — поэтому таблицы пересобираются по стандартной
// процедуре: новая таблица → копирование данных → удаление старой → переименование.
// Схема v3 (WP11) расширяет CHECK в ai_usage подсистемой 'import' (мастер
// импорта книги) — та же пересборка ai_usage.
// Схема v4 (WP12, арт-студия) расширяет CHECK в ai_usage подсистемой
// 'image_generation' (запросы к модели изображений) — та же пересборка.
// Схема v5 (WP14, фаза 3 — аудиокниги): таблицы audio_asset/audio_segment,
// model_config.tts_model/tts_base_url (сменяемый источник облачного TTS,
// решение О1), character.voice_id, CHECK в ai_usage с подсистемой 'tts'.
// Схема v6 (WP17, фаза 3 — мастер подготовки озвучки): CHECK в ai_usage
// расширяется подсистемой 'narration' (расход токенов нарезки текста главы на
// сегменты повествование/диалог) — та же пересборка ai_usage.
// Схема v7 (WP19, фаза 3 — отложенный бэклог «Музыка», решение О8): новая
// таблица music_track (WAV-дорожки, загруженные в книгу; привязка к главе или
// ко всей книге; сведение в мастер главы). CHECK-ограничений не меняет —
// достаточно CREATE TABLE, пересборка таблиц не требуется.
// Схема v8 (22.12.2026, бэклог §11 п.3 — локальная генерация изображений):
// CHECK в ai_usage.provider расширяется значением 'comfyui' (запросы к
// локальному серверу ComfyUI) — та же пересборка ai_usage.
//
// Вызывается из db.init() для существующих БД, где user_version < SCHEMA_VERSION.
// Перед первой миграцией db.init делает синхронный бэкап (backups.
// createMigrationBackup — VACUUM INTO + копия ассетов + запись в backup).
//
// Каждая миграция:
//   * идемпотентна (проверяет фактическую структуру, а не только user_version);
//   * выполняется в одной транзакции (при сбое — ROLLBACK, БД остаётся v1);
//   * сама повышает PRAGMA user_version и meta.schema_version.
// ============================================================================

function tableExists(db, name) {
  return db
    .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name).c > 0;
}

function columnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

/**
 * v1 → v2 (WP9): локальные серверы с OpenAI-совместимым API.
 * model_config: + CHECK 'openai', + колонка local_base_url.
 * ai_usage:     + CHECK 'openai'.
 * Данные строк полностью сохраняются; индексы пересоздаются.
 */
function migrateV1toV2(db) {
  // Идемпотентность: если колонка уже есть — таблица уже v2, только версии.
  if (!columnExists(db, 'model_config', 'local_base_url')) {
    db.exec('BEGIN');
    try {
      // --- model_config ------------------------------------------------------
      db.exec(`
        CREATE TABLE model_config_new (
          id              INTEGER PRIMARY KEY CHECK (id = 1),
          text_model      TEXT NOT NULL DEFAULT 'auto',
          image_model     TEXT,
          router_model    TEXT,
          context_model   TEXT,
          fallback_model  TEXT,
          reasoning_level TEXT NOT NULL DEFAULT 'medium'
                          CHECK (reasoning_level IN ('low', 'medium', 'high')),
          provider        TEXT NOT NULL DEFAULT 'openrouter'
                          CHECK (provider IN ('openrouter', 'ollama', 'mixed', 'openai')),
          local_base_url  TEXT,
          price_tier      TEXT NOT NULL DEFAULT 'standard'
                          CHECK (price_tier IN ('budget', 'standard', 'premium')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO model_config_new
          (id, text_model, image_model, router_model, context_model,
           fallback_model, reasoning_level, provider, price_tier, updated_at)
        SELECT
           id, text_model, image_model, router_model, context_model,
           fallback_model, reasoning_level, provider, price_tier, updated_at
          FROM model_config;
        DROP TABLE model_config;
        ALTER TABLE model_config_new RENAME TO model_config;
      `);

      // --- ai_usage ----------------------------------------------------------
      db.exec(`
        CREATE TABLE ai_usage_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
          subsystem         TEXT NOT NULL
                            CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                                 'context_search', 'style_analysis',
                                                 'smart_edit', 'sync')),
          provider          TEXT NOT NULL
                            CHECK (provider IN ('openrouter', 'ollama', 'openai')),
          model             TEXT NOT NULL,
          prompt_tokens     INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          ok                INTEGER NOT NULL DEFAULT 1,
          created_at        TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO ai_usage_new
          (id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at)
        SELECT
           id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at
          FROM ai_usage;
        DROP TABLE ai_usage;
        ALTER TABLE ai_usage_new RENAME TO ai_usage;
        CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);
      `);

      // --- служебные версии ----------------------------------------------------
      db.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
      db.pragma('user_version = 2');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
      throw new Error(`Миграция схемы v1→v2 не удалась: ${e.message}`);
    }
    return;
  }

  // Таблицы уже v2 (например, прерванная предыдущая попытка) — просто версии.
  db.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
  db.pragma('user_version = 2');
}

/**
 * v2 → v3 (WP11): мастер импорта книги.
 * ai_usage: + CHECK подсистема 'import' (расход токенов анализа книги).
 * Таблица import_job уже существовала со схемы v1 — не трогаем.
 * Данные строк полностью сохраняются; индекс пересоздаётся.
 */
function migrateV2toV3(db) {
  // Идемпотентность: смотрим на фактический CHECK ai_usage (sqlite_master.sql),
  // а не только на user_version — возможно, предыдущая попытка прервалась.
  const usageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get()?.sql ?? '';
  const alreadyHasImport = /'import'/.test(usageSql);

  if (!alreadyHasImport) {
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE ai_usage_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
          subsystem         TEXT NOT NULL
                            CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                                 'context_search', 'style_analysis',
                                                 'smart_edit', 'sync', 'import')),
          provider          TEXT NOT NULL
                            CHECK (provider IN ('openrouter', 'ollama', 'openai')),
          model             TEXT NOT NULL,
          prompt_tokens     INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          ok                INTEGER NOT NULL DEFAULT 1,
          created_at        TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO ai_usage_new
          (id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at)
        SELECT
           id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at
          FROM ai_usage;
        DROP TABLE ai_usage;
        ALTER TABLE ai_usage_new RENAME TO ai_usage;
        CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);
      `);

      db.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
      db.pragma('user_version = 3');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
      throw new Error(`Миграция схемы v2→v3 не удалась: ${e.message}`);
    }
    return;
  }

  // ai_usage уже содержит 'import' — просто версии.
  db.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
  db.pragma('user_version = 3');
}

/**
 * v3 → v4 (WP12): арт-студия и модель изображений.
 * ai_usage: + CHECK подсистема 'image_generation' (запросы к модели
 * изображений: обложки, иллюстрации, портреты — таблица ai_usage используется
 * как журнал расхода, image-модели могут не возвращать токены).
 * Данные строк полностью сохраняются; индекс пересоздаётся.
 */
function migrateV3toV4(db) {
  // Идемпотентность: смотрим на фактический CHECK ai_usage (sqlite_master.sql),
  // а не только на user_version — возможно, предыдущая попытка прервалась.
  const usageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get()?.sql ?? '';
  const alreadyHasImage = /'image_generation'/.test(usageSql);

  if (!alreadyHasImage) {
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE ai_usage_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
          subsystem         TEXT NOT NULL
                            CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                                 'context_search', 'style_analysis',
                                                 'smart_edit', 'sync', 'import',
                                                 'image_generation')),
          provider          TEXT NOT NULL
                            CHECK (provider IN ('openrouter', 'ollama', 'openai')),
          model             TEXT NOT NULL,
          prompt_tokens     INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          ok                INTEGER NOT NULL DEFAULT 1,
          created_at        TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO ai_usage_new
          (id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at)
        SELECT
           id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at
          FROM ai_usage;
        DROP TABLE ai_usage;
        ALTER TABLE ai_usage_new RENAME TO ai_usage;
        CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);
      `);

      db.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
      db.pragma('user_version = 4');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
      throw new Error(`Миграция схемы v3→v4 не удалась: ${e.message}`);
    }
    return;
  }

  // ai_usage уже содержит 'image_generation' — просто версии.
  db.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
  db.pragma('user_version = 4');
}

/**
 * v4 → v5 (WP14, фаза 3): аудиокниги.
 * Новые таблицы audio_asset и audio_segment; model_config.tts_model и
 * model_config.tts_base_url (сменяемый источник облачного TTS — решение О1,
 * ТЗ 5.3); character.voice_id (голос персонажа, FK voice SET NULL);
 * ai_usage: + CHECK подсистема 'tts' (запросы к облачному TTS).
 * Данные строк полностью сохраняются; индекс ai_usage пересоздаётся.
 */
function migrateV4toV5(db) {
  // Идемпотентность: смотрим на фактическую структуру (CHECK ai_usage,
  // колонки, таблицы), а не только на user_version — возможно, предыдущая
  // попытка прервалась на середине.
  const usageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get()?.sql ?? '';
  const hasTts = /'tts'/.test(usageSql);
  const hasAudioAsset = tableExists(db, 'audio_asset');
  const hasAudioSegment = tableExists(db, 'audio_segment');
  const hasTtsModel = columnExists(db, 'model_config', 'tts_model');
  const hasTtsBaseUrl = columnExists(db, 'model_config', 'tts_base_url');
  const hasVoiceId = columnExists(db, 'character', 'voice_id');

  const allDone = hasTts && hasAudioAsset && hasAudioSegment && hasTtsModel && hasTtsBaseUrl && hasVoiceId;
  if (allDone) {
    // Всё уже на месте (прерванная попытка) — просто версии.
    db.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
    db.pragma('user_version = 5');
    return;
  }

  db.exec('BEGIN');
  try {
    // 1. ai_usage: пересборка с 'tts' в CHECK (SQLite не умеет ALTER CHECK).
    if (!hasTts) {
      db.exec(`
        CREATE TABLE ai_usage_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
          subsystem         TEXT NOT NULL
                            CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                                 'context_search', 'style_analysis',
                                                 'smart_edit', 'sync', 'import',
                                                 'image_generation', 'tts')),
          provider          TEXT NOT NULL
                            CHECK (provider IN ('openrouter', 'ollama', 'openai')),
          model             TEXT NOT NULL,
          prompt_tokens     INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          ok                INTEGER NOT NULL DEFAULT 1,
          created_at        TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO ai_usage_new
          (id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at)
        SELECT
           id, book_id, subsystem, provider, model, prompt_tokens,
           completion_tokens, ok, created_at
          FROM ai_usage;
        DROP TABLE ai_usage;
        ALTER TABLE ai_usage_new RENAME TO ai_usage;
        CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);
      `);
    }

    // 2. model_config: модель и адрес облачного TTS (источник сменяем, О1).
    if (!hasTtsModel) {
      db.exec('ALTER TABLE model_config ADD COLUMN tts_model TEXT');
    }
    if (!hasTtsBaseUrl) {
      db.exec('ALTER TABLE model_config ADD COLUMN tts_base_url TEXT');
    }

    // 3. character: голос персонажа для озвучки диалогов.
    if (!hasVoiceId) {
      db.exec('ALTER TABLE character ADD COLUMN voice_id INTEGER REFERENCES voice(id) ON DELETE SET NULL');
    }

    // 4. Аудиоассеты: файл озвучки + метаданные.
    if (!hasAudioAsset) {
      db.exec(`
        CREATE TABLE audio_asset (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id      INTEGER REFERENCES book(id) ON DELETE CASCADE,
          chapter_id   INTEGER REFERENCES chapter(id) ON DELETE CASCADE,
          scene_id     INTEGER REFERENCES scene(id) ON DELETE SET NULL,
          character_id INTEGER REFERENCES character(id) ON DELETE SET NULL,
          voice_id     INTEGER REFERENCES voice(id) ON DELETE SET NULL,
          provider     TEXT NOT NULL DEFAULT 'cloud' CHECK (provider IN ('cloud', 'local')),
          model        TEXT NOT NULL DEFAULT '',
          voice        TEXT NOT NULL DEFAULT '',
          path         TEXT NOT NULL,
          format       TEXT NOT NULL DEFAULT 'wav' CHECK (format IN ('wav', 'mp3')),
          duration_ms  INTEGER NOT NULL DEFAULT 0,
          input_chars  INTEGER NOT NULL DEFAULT 0,
          cost_rub     REAL,
          status       TEXT NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'ready', 'failed')),
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX ix_audio_asset_book ON audio_asset(book_id);
        CREATE INDEX ix_audio_asset_chapter ON audio_asset(chapter_id);
      `);
    }

    // 5. Сегменты озвучки: текст + привязка к главе/персонажу/голос/ассету.
    if (!hasAudioSegment) {
      db.exec(`
        CREATE TABLE audio_segment (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id      INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          chapter_id   INTEGER NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
          sort_order   INTEGER NOT NULL DEFAULT 0,
          kind         TEXT NOT NULL DEFAULT 'narration'
                       CHECK (kind IN ('narration', 'dialogue')),
          character_id INTEGER REFERENCES character(id) ON DELETE SET NULL,
          text         TEXT NOT NULL DEFAULT '',
          voice_id     INTEGER REFERENCES voice(id) ON DELETE SET NULL,
          asset_id     INTEGER REFERENCES audio_asset(id) ON DELETE SET NULL,
          status       TEXT NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'ready', 'failed')),
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX ix_audio_segment_book ON audio_segment(book_id);
        CREATE INDEX ix_audio_segment_chapter ON audio_segment(chapter_id, sort_order);
      `);
    }

    // 6. Служебные версии.
    db.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
    db.pragma('user_version = 5');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
    throw new Error(`Миграция схемы v4→v5 не удалась: ${e.message}`);
  }
}

/**
 * v5 → v6 (WP17, фаза 3): мастер подготовки озвучки.
 * ai_usage: + CHECK подсистема 'narration' (запросы текстовой модели на
 * нарезку текста главы на сегменты повествование/диалог).
 * Данные строк полностью сохраняются; индекс ai_usage пересоздаётся.
 */
function migrateV5toV6(db) {
  // Идемпотентность: смотрим на фактический CHECK ai_usage, а не только на
  // user_version — возможно, предыдущая попытка прервалась на середине.
  const usageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get()?.sql ?? '';
  const hasNarration = /'narration'/.test(usageSql);

  if (hasNarration) {
    // CHECK уже обновлён (прерванная попытка) — просто версии.
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
    db.pragma('user_version = 6');
    return;
  }

  db.exec('BEGIN');
  try {
    // ai_usage: пересборка с 'narration' в CHECK (SQLite не умеет ALTER CHECK).
    db.exec(`
      CREATE TABLE ai_usage_new (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
        subsystem         TEXT NOT NULL
                          CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                               'context_search', 'style_analysis',
                                               'smart_edit', 'sync', 'import',
                                               'image_generation', 'tts',
                                               'narration')),
        provider          TEXT NOT NULL
                          CHECK (provider IN ('openrouter', 'ollama', 'openai')),
        model             TEXT NOT NULL,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        ok                INTEGER NOT NULL DEFAULT 1,
        created_at        TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO ai_usage_new
        (id, book_id, subsystem, provider, model, prompt_tokens,
         completion_tokens, ok, created_at)
      SELECT
         id, book_id, subsystem, provider, model, prompt_tokens,
         completion_tokens, ok, created_at
        FROM ai_usage;
      DROP TABLE ai_usage;
      ALTER TABLE ai_usage_new RENAME TO ai_usage;
      CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);
    `);

    // Служебные версии.
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
    db.pragma('user_version = 6');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
    throw new Error(`Миграция схемы v5→v6 не удалась: ${e.message}`);
  }
}

/**
 * v6 → v7 (WP19, фаза 3 — «Музыка», решение О8).
 * Новая таблица music_track: WAV-дорожки, загруженные в книгу (путь в
 * assets/audio/<bookId>/music/…), привязка к главе (chapter_id NULL — для всей
 * книги), громкость 0.0…2.0. CHECK-ограничения существующих таблиц не
 * затрагивает — пересборка не нужна.
 */
function migrateV6toV7(db) {
  // Идемпотентность: смотрим на фактическое наличие таблицы, а не только на
  // user_version — возможно, предыдущая попытка прервалась на середине.
  if (tableExists(db, 'music_track')) {
    // Таблица уже создана (прерванная попытка) — просто версии.
    db.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'");
    db.pragma('user_version = 7');
    return;
  }

  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE music_track (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id     INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
        chapter_id  INTEGER REFERENCES chapter(id) ON DELETE CASCADE, -- NULL = для всей книги
        name        TEXT NOT NULL,
        path        TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        volume      REAL NOT NULL DEFAULT 1.0,  -- 0.0…2.0 (0–200 %)
        sort_order  INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX ix_music_track_book ON music_track(book_id);
      CREATE INDEX ix_music_track_chapter ON music_track(chapter_id);
    `);

    // Служебные версии.
    db.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'");
    db.pragma('user_version = 7');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
    throw new Error(`Миграция схемы v6→v7 не удалась: ${e.message}`);
  }
}

/**
 * v7 → v8 (22.12.2026, бэклог §11 п.3 — локальная генерация изображений).
 * ai_usage: + CHECK провайдер 'comfyui' (запросы к локальному серверу
 * ComfyUI; расход учитывается как и у облачных генераторов).
 * Данные строк полностью сохраняются; индекс ai_usage пересоздаётся.
 */
function migrateV7toV8(db) {
  // Идемпотентность: смотрим на фактический CHECK ai_usage (sqlite_master.sql),
  // а не только на user_version — возможно, предыдущая попытка прервалась.
  const usageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get()?.sql ?? '';
  const hasComfyui = /'comfyui'/.test(usageSql);

  if (hasComfyui) {
    // CHECK уже обновлён (прерванная попытка) — просто версии.
    db.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
    db.pragma('user_version = 8');
    return;
  }

  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE ai_usage_new (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
        subsystem         TEXT NOT NULL
                          CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                               'context_search', 'style_analysis',
                                               'smart_edit', 'sync', 'import',
                                               'image_generation', 'tts',
                                               'narration')),
        provider          TEXT NOT NULL
                          CHECK (provider IN ('openrouter', 'ollama', 'openai', 'comfyui')),
        model             TEXT NOT NULL,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        ok                INTEGER NOT NULL DEFAULT 1,
        created_at        TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO ai_usage_new
        (id, book_id, subsystem, provider, model, prompt_tokens,
         completion_tokens, ok, created_at)
      SELECT
         id, book_id, subsystem, provider, model, prompt_tokens,
         completion_tokens, ok, created_at
        FROM ai_usage;
      DROP TABLE ai_usage;
      ALTER TABLE ai_usage_new RENAME TO ai_usage;
      CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);
    `);

    // Служебные версии.
    db.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
    db.pragma('user_version = 8');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
    throw new Error(`Миграция схемы v7→v8 не удалась: ${e.message}`);
  }
}

const MIGRATIONS = {
  1: migrateV1toV2,
  2: migrateV2toV3,
  3: migrateV3toV4,
  4: migrateV4toV5,
  5: migrateV5toV6,
  6: migrateV6toV7,
  7: migrateV7toV8
};

/**
 * Применяет все миграции от текущего user_version до toVersion.
 * @param db хэндл better-sqlite3
 * @param opts.toVersion целевая версия схемы
 * @param opts.beforeMigration вызывается один раз перед ПЕРВОЙ миграцией
 *        (аргументы: from, to) — здесь db.init делает бэкап.
 * @returns { migrated, from, to }
 */
function runMigrations(db, { toVersion, beforeMigration } = {}) {
  const current = db.pragma('user_version', { simple: true });
  const target = Number(toVersion);
  if (!Number.isInteger(target) || target < current) {
    throw new Error(`runMigrations: некорректная целевая версия (${toVersion})`);
  }
  if (current >= target) return { migrated: false, from: current, to: current };

  let first = true;
  for (let v = current; v < target; v++) {
    const fn = MIGRATIONS[v];
    if (!fn) {
      throw new Error(
        `Нет миграции из версии схемы ${v} в ${v + 1}: обновите приложение или восстановите бэкап`
      );
    }
    if (first && typeof beforeMigration === 'function') {
      beforeMigration(v, v + 1);
      first = false;
    }
    fn(db);
  }
  return { migrated: true, from: current, to: db.pragma('user_version', { simple: true }) };
}

module.exports = {
  runMigrations,
  migrateV1toV2,
  migrateV2toV3,
  migrateV3toV4,
  migrateV4toV5,
  migrateV5toV6,
  migrateV6toV7,
  migrateV7toV8
};