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
// Схема v9 (24.12.2026 — «серийная база знаний», ПЛАН_разработки_серийная_
// база_знаний.md): у character/world_category/world_element/plotline/
// relationship book_id допускает NULL и добавляется series_id (CHECK: ровно
// одна область — книга или серия). Пересборка пяти таблиц по стандартной
// процедуре, НО с временным PRAGMA foreign_keys=OFF: у пересобираемых таблиц
// есть FK-дочерние (attribute/relationship/scene_character → character;
// world_element → world_category; act/key_point → plotline), и DROP TABLE
// при включённых FK каскадно уничтожил бы их строки. Заодно пересоздаются
// частичные уникальные индексы ребёр и триггеры обратной связи (обе области).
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

/**
 * v8 → v9 (24.12.2026 — «серийная база знаний», ПЛАН_разработки_серийная_
 * база_знаний.md). Персонажи, категории и элементы мира, сюжетные линии и
 * связи могут принадлежать СЕРИИ (series_id), а не книге: book_id становится
 * допускающим NULL, добавляется CHECK «ровно одна область» (book_id XOR
 * series_id). Серийные сущности попадают в контекст ИИ всех книг серии.
 *
 * Пересборка character/world_category/world_element/plotline/relationship по
 * стандартной процедуре (новая таблица → копирование → DROP → RENAME).
 * ВАЖНО: на время пересборки выключается PRAGMA foreign_keys (и включается
 * обратно в finally) — у пересобираемых таблиц есть FK-дочерние (attribute,
 * relationship, scene_character → character; world_element → world_category;
 * act, key_point → plotline), и DROP TABLE при включённых FK каскадно
 * уничтожил бы их строки. Все пять пересборок — в одной транзакции.
 *
 * Уникальность ребра relationship: прежний индекс ux_relationship_dir
 * (book_id, from, to) не годится для серийных рёбер (в SQLite NULL в
 * уникальном индексе считается различным) — заменяется двумя частичными
 * индексами (по книге и по серии). Триггеры trg_relationship_no_reverse_*
 * пересоздаются с проверкой в пределах общей области.
 *
 * Данные строк полностью сохраняются (book_id прежний, series_id NULL —
 * существующие сущности остаются книжными).
 */
function migrateV8toV9(db) {
  // Идемпотентность: смотрим на фактическую структуру character, а не только
  // на user_version — возможно, предыдущая попытка прервалась.
  const chrSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'character'")
    .get()?.sql ?? '';
  if (/series_id/.test(chrSql)) {
    // Серийная колонка уже на месте (прерванная попытка) — просто версии.
    db.exec("UPDATE meta SET value = '9' WHERE key = 'schema_version'");
    db.pragma('user_version = 9');
    return;
  }

  // FK-дочерние таблицы пересобираемых сущностей: DROP без каскада.
  db.pragma('foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    try {
      db.exec(`
        -- 1. character ------------------------------------------------------
        CREATE TABLE character_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id           INTEGER REFERENCES book(id) ON DELETE CASCADE,
          series_id         INTEGER REFERENCES series(id) ON DELETE CASCADE,
          name              TEXT NOT NULL,
          role              TEXT NOT NULL DEFAULT '',
          bio               TEXT NOT NULL DEFAULT '',
          portrait_image_id INTEGER REFERENCES image_asset(id) ON DELETE SET NULL,
          voice_id          INTEGER REFERENCES voice(id) ON DELETE SET NULL,
          sort_order        INTEGER NOT NULL DEFAULT 0,
          created_at        TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
        );
        INSERT INTO character_new
          (id, book_id, name, role, bio, portrait_image_id, voice_id,
           sort_order, created_at, updated_at)
        SELECT id, book_id, name, role, bio, portrait_image_id, voice_id,
               sort_order, created_at, updated_at
          FROM character;
        DROP TABLE character;
        ALTER TABLE character_new RENAME TO character;
        CREATE INDEX ix_character_book ON character(book_id);
        CREATE INDEX ix_character_series ON character(series_id);

        -- 2. world_category -------------------------------------------------
        CREATE TABLE world_category_new (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id    INTEGER REFERENCES book(id) ON DELETE CASCADE,
          series_id  INTEGER REFERENCES series(id) ON DELETE CASCADE,
          name       TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
        );
        INSERT INTO world_category_new (id, book_id, name, sort_order)
          SELECT id, book_id, name, sort_order FROM world_category;
        DROP TABLE world_category;
        ALTER TABLE world_category_new RENAME TO world_category;
        CREATE INDEX ix_world_category_book ON world_category(book_id);
        CREATE INDEX ix_world_category_series ON world_category(series_id);

        -- 3. world_element --------------------------------------------------
        CREATE TABLE world_element_new (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id         INTEGER REFERENCES book(id) ON DELETE CASCADE,
          series_id       INTEGER REFERENCES series(id) ON DELETE CASCADE,
          category_id     INTEGER REFERENCES world_category(id) ON DELETE SET NULL,
          title           TEXT NOT NULL DEFAULT '',
          body            TEXT NOT NULL DEFAULT '',
          enabled         INTEGER NOT NULL DEFAULT 1,
          image_asset_id  INTEGER REFERENCES image_asset(id) ON DELETE SET NULL,
          is_draft        INTEGER NOT NULL DEFAULT 1,
          sort_order      INTEGER NOT NULL DEFAULT 0,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
        );
        INSERT INTO world_element_new
          (id, book_id, category_id, title, body, enabled, image_asset_id,
           is_draft, sort_order, created_at, updated_at)
        SELECT id, book_id, category_id, title, body, enabled, image_asset_id,
               is_draft, sort_order, created_at, updated_at
          FROM world_element;
        DROP TABLE world_element;
        ALTER TABLE world_element_new RENAME TO world_element;
        CREATE INDEX ix_world_element_book ON world_element(book_id, sort_order);
        CREATE INDEX ix_world_element_series ON world_element(series_id, sort_order);
        CREATE INDEX ix_world_element_category ON world_element(category_id);

        -- 4. plotline ---------------------------------------------------------
        CREATE TABLE plotline_new (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id     INTEGER REFERENCES book(id) ON DELETE CASCADE,
          series_id   INTEGER REFERENCES series(id) ON DELETE CASCADE,
          name        TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          sort_order  INTEGER NOT NULL DEFAULT 0,
          CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
        );
        INSERT INTO plotline_new (id, book_id, name, description, sort_order)
          SELECT id, book_id, name, description, sort_order FROM plotline;
        DROP TABLE plotline;
        ALTER TABLE plotline_new RENAME TO plotline;
        CREATE INDEX ix_plotline_book ON plotline(book_id);
        CREATE INDEX ix_plotline_series ON plotline(series_id);

        -- 5. relationship -----------------------------------------------------
        CREATE TABLE relationship_new (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id      INTEGER REFERENCES book(id) ON DELETE CASCADE,
          series_id    INTEGER REFERENCES series(id) ON DELETE CASCADE,
          from_char_id INTEGER NOT NULL REFERENCES character(id) ON DELETE CASCADE,
          to_char_id   INTEGER NOT NULL REFERENCES character(id) ON DELETE CASCADE,
          type         TEXT NOT NULL DEFAULT '',
          label        TEXT NOT NULL DEFAULT '',
          color        TEXT NOT NULL DEFAULT 'neutral',
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK (from_char_id <> to_char_id),
          CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
        );
        INSERT INTO relationship_new
          (id, book_id, from_char_id, to_char_id, type, label, color, created_at)
        SELECT id, book_id, from_char_id, to_char_id, type, label, color, created_at
          FROM relationship;
        DROP TABLE relationship;
        ALTER TABLE relationship_new RENAME TO relationship;
        CREATE INDEX ix_relationship_book ON relationship(book_id);
        CREATE INDEX ix_relationship_series ON relationship(series_id);
        CREATE UNIQUE INDEX ux_relationship_dir_book
          ON relationship(book_id, from_char_id, to_char_id) WHERE book_id IS NOT NULL;
        CREATE UNIQUE INDEX ux_relationship_dir_series
          ON relationship(series_id, from_char_id, to_char_id) WHERE series_id IS NOT NULL;

        -- Триггеры обратной связи: проверка в пределах общей области.
        CREATE TRIGGER trg_relationship_no_reverse_ins BEFORE INSERT ON relationship
        FOR EACH ROW
        BEGIN
            SELECT RAISE(ABORT, 'Связь в обратную сторону уже существует')
            WHERE EXISTS (
                SELECT 1 FROM relationship
                WHERE ((NEW.book_id IS NOT NULL AND book_id = NEW.book_id)
                    OR (NEW.series_id IS NOT NULL AND series_id = NEW.series_id))
                  AND from_char_id = NEW.to_char_id
                  AND to_char_id = NEW.from_char_id
            );
        END;

        CREATE TRIGGER trg_relationship_no_reverse_upd BEFORE UPDATE OF from_char_id, to_char_id ON relationship
        FOR EACH ROW
        BEGIN
            SELECT RAISE(ABORT, 'Связь в обратную сторону уже существует')
            WHERE EXISTS (
                SELECT 1 FROM relationship
                WHERE ((NEW.book_id IS NOT NULL AND book_id = NEW.book_id)
                    OR (NEW.series_id IS NOT NULL AND series_id = NEW.series_id))
                  AND id <> NEW.id
                  AND from_char_id = NEW.to_char_id
                  AND to_char_id = NEW.from_char_id
            );
        END;
      `);

      // Служебные версии.
      db.exec("UPDATE meta SET value = '9' WHERE key = 'schema_version'");
      db.pragma('user_version = 9');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
      throw new Error(`Миграция схемы v8→v9 не удалась: ${e.message}`);
    }
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

const MIGRATIONS = {
  1: migrateV1toV2,
  2: migrateV2toV3,
  3: migrateV3toV4,
  4: migrateV4toV5,
  5: migrateV5toV6,
  6: migrateV6toV7,
  7: migrateV7toV8,
  8: migrateV8toV9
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
  migrateV7toV8,
  migrateV8toV9
};