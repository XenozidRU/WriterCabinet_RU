-- ============================================================================
-- «Кабинет Кабира» — физическая схема базы данных library.db
-- ============================================================================
-- Файл БД:      %APPDATA%\kabir-cabinet\library.db (+ папка ассетов рядом)
-- СУБД:         SQLite, доступ через better-sqlite3.
--                При каждом подключении обязательно: PRAGMA foreign_keys = ON;
-- Версия схемы: PRAGMA user_version = 9  (и дублируется в таблице meta)
-- Основание:    ТЗ «Кабинет Кабира» v1.2 от 12.12.2026, раздел 6 «Модель
--               данных»; функциональные требования — разделы 5.1–5.3.
-- История версий:
--   v1 — начальная схема (WP1–WP8);
--   v2 — WP9: локальные серверы с OpenAI-совместимым API (провайдер 'openai'
--        в model_config и ai_usage, колонка model_config.local_base_url).
--        Миграция v1→v2: src/main/migrations.js (применяется автоматически,
--        перед миграцией делается синхронный бэкап VACUUM INTO).
--   v3 — WP11: мастер импорта книги. В ai_usage разрешён подсистема 'import'
--        (расход токенов анализа книги). Таблица import_job уже существовала
--        со схемы v1. Миграция v2→v3: src/main/migrations.js (пересборка
--        ai_usage, перед миграцией — синхронный бэкап VACUUM INTO).
--   v4 — WP12: арт-студия и модель изображений. В ai_usage разрешена
--        подсистема 'image_generation' (расход запросов генерации изображений).
--        Миграция v3→v4: src/main/migrations.js (пересборка ai_usage, перед
--        миграцией — синхронный бэкап VACUUM INTO).
--   v5 — WP14 (фаза 3): аудиокниги. Новые таблицы audio_asset и
--        audio_segment; model_config.tts_model/tts_base_url (сменяемый
--        источник облачного TTS — решение О1); character.voice_id (голос
--        персонажа); в ai_usage разрешена подсистема 'tts'. Миграция v4→v5:
--        src/main/migrations.js (пересборка ai_usage, перед миграцией —
--        синхронный бэкап VACUUM INTO).
--   v6 — WP17 (фаза 3): мастер подготовки озвучки. В ai_usage разрешена
--        подсистема 'narration' (расход токенов нарезки текста на сегменты
--        озвучки). Миграция v5→v6: src/main/migrations.js (пересборка
--        ai_usage, перед миграцией — синхронный бэкап VACUUM INTO).
--   v7 — WP19 (фаза 3, отложенный бэклог, решение О8): музыка. Новая таблица
--        music_track (WAV-дорожки, загруженные в книгу, привязка к главе,
--        сведение в мастер главы). Миграция v6→v7: src/main/migrations.js
--        (CREATE TABLE IF NOT EXISTS, идемпотентна; перед миграцией —
--        синхронный бэкап VACUUM INTO).
--   v8 — 22.12.2026 (отложенный бэклог §11 п.3): локальная генерация
--        изображений. В ai_usage разрешён провайдер 'comfyui' (запросы к
--        локальному серверу ComfyUI). Миграция v7→v8: src/main/migrations.js
--        (пересборка ai_usage, перед миграцией — синхронный бэкап VACUUM INTO).
--   v9 — 24.12.2026 («серийная база знаний», ПЛАН_разработки_серийная_база_
--        знаний.md): у character/world_category/world_element/plotline/
--        relationship book_id стал допускать NULL и добавлен series_id
--        (CHECK: сущность принадлежит ровно одной области — книге или серии);
--        серийные сущности попадают в контекст ИИ всех книг серии.
--        Миграция v8→v9: src/main/migrations.js (пересборка пяти таблиц с
--        временным PRAGMA foreign_keys=OFF; пересоздание частичных
--        уникальных индексов и триггеров связей; перед миграцией —
--        синхронный бэкап VACUUM INTO).
--
-- Соглашения:
--   * id              — INTEGER PRIMARY KEY AUTOINCREMENT;
--   * created_at /
--     updated_at      — текст ISO-8601 в UTC, DEFAULT (datetime('now'));
--   * sort_order      — целочисленный индекс сортировки (drag-and-drop);
--   * булевы поля     — INTEGER 0/1 (enabled, is_draft, is_custom, ok);
--   * rich-текст      — TipTap JSON в *_json-колонках; для поиска, счётчиков,
--                       экспорта и RAG дублируется в *_text (обычный текст);
--   * имена таблиц    — англ., соответсвуют сущностям раздела 6 ТЗ.
--
-- Соответствие сущностей ТЗ (раздел 6) и таблиц:
--   Series          -> series
--   Book            -> book
--   Concept         -> concept            (1:1 к book)
--   WorldCategory   -> world_category
--   WorldElement    -> world_element
--   Character       -> character
--   Attribute       -> attribute          (атрибуты персонажа)
--   Relationship    -> relationship       (связи персонажей)
--   Plotline        -> plotline
--   Act             -> act
--   Chapter         -> chapter
--   Scene           -> scene
--   KeyPoint        -> key_point          (вехи, привязаны к сюжетной линии)
--   Style           -> style
--   Chat            -> chat
--   Message         -> message
--   ImageAsset      -> image_asset
--   ModelConfig     -> model_config       (одна строка, id = 1)
--   Settings        -> app_settings       (одна строка, id = 1)
--   ImportJob       -> import_job         (фаза 2)
--   Voice           -> voice              (фаза 3)
--   Backup          -> backup
--
-- Таблицы-расширения (не названы в разделе 6 ТЗ, но следуют из требований;
-- помечены '[расширение]' в комментариях):
--   scene_version   — версионирование сцен, ТЗ 5.1.8 и 8.2 ('[расширение]');
--   scene_character — участники сцены для панели генерации, ТЗ 5.1.6
--                     ('[расширение]');
--   style_sample    — отрывок для ИИ-анализа стиля (лимит 40 000 знаков),
--                     ТЗ 5.1.7; на него ссылается style.source_sample_id
--                     ('[расширение]');
--   ai_usage        — журнал расхода токенов/запросов вместо кредитов,
--                     ТЗ 5.1.11 ('[расширение]');
--   meta            — служебные ключи/значения (версия схемы и т.п.)
--                     ('[расширение]');
--   audio_asset     — файл озвучки + метаданные (фаза 3, ТЗ 5.3),
--                     '[расширение]';
--   audio_segment   — сегмент текста книги к озвучке (закадровый/диалог,
--                     фаза 3, ТЗ 5.3), '[расширение]';
--   music_track     — WAV-дорожка музыки книги/главы (WP19, решение О8),
--                     '[расширение]'.
--
-- Принятые проектные решения:
--   1. Relationship хранится ОДНОЙ строкой на ребро A->B (раздел 6 ТЗ
--      допускает «пара рёбер или одно ребро с флагом»). Двусторонность
--      обеспечивается на уровне отображения: связь видна у обоих
--      персонажей, удаление скрывает её у обоих. Уникальный индекс
--      ux_relationship_dir запрещает точные дубли одного ребра, а триггеры
--      trg_relationship_no_reverse_* не дают одновременно существовать A->B и B->A.
--      Палитра colors (ТЗ 5.1.4): neutral, blue, indigo, violet, rose,
--      scarlet, orange, amber (+ пользовательские значения допустимы).
--   2. Ключи API ИИ-провайдеров В БД НЕ хранятся — только в шифрованном
--      хранилище ОС (Windows DPAPI / keyring), ТЗ 4.3, 8.3.
--   3. word_count у chapter/scene поддерживает приложение (при сохранении
--      текста); триггеры его не пересчитывают.
--   4. Удаление книги удаляет ВСЕ её данные (ON DELETE CASCADE) — включая
--      структуру, базу знаний, чаты, ассеты книги. Удаление серии обнуляет
--      book.series_id (книги сохраняются) и каскадно удаляет СЕРИЙНЫЕ сущности
--      (персонажи/категории/элементы/линии/связи с series_id, v9).
--   5. Векторный индекс RAG (sqlite-vec) добавляется отдельным скриптом
--      после подключения расширения sqlite-vec — см. блок в конце файла.
-- ============================================================================

PRAGMA foreign_keys = ON;
PRAGMA user_version = 9;

BEGIN;

-- ============================================================================
-- 0. Служебные таблицы
-- ============================================================================

-- '[расширение]' Служебные ключи/значения: версия схемы, версия приложения.
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- ============================================================================
-- 1. Ассеты (изображения) — создаём раньше остальных: на них ссылаются
--    обложки серий/книг, изображения элементов мира и портреты.
--    book_id Nullable: ассет может быть «общим» (до создания книги).
-- ============================================================================

CREATE TABLE image_asset (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER REFERENCES book(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('portrait', 'cover', 'illustration')),
    prompt     TEXT NOT NULL DEFAULT '',   -- промпт генерации (если генерировалось)
    style      TEXT,                       -- стиль/пресет (фаза 2, арт-студия)
    ratio      TEXT,                       -- пропорции: '1:1' | '3:2' | '2:3' (фаза 2)
    path       TEXT NOT NULL,              -- путь к файлу в папке ассетов
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_asset_book ON image_asset(book_id);

-- ============================================================================
-- 2. Библиотека: серии и книги (ТЗ 5.1.1)
-- ============================================================================

CREATE TABLE series (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT NOT NULL,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    cover_image_id INTEGER REFERENCES image_asset(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE book (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id      INTEGER REFERENCES series(id) ON DELETE SET NULL,
    title          TEXT NOT NULL,
    cover_image_id INTEGER REFERENCES image_asset(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_book_series ON book(series_id);

-- ============================================================================
-- 3. Концепция книги (ТЗ 5.1.2) — 8 полей, 1:1 к книге.
--    Готовность («N из 8, X%») вычисляется приложением по непустым полям.
-- ============================================================================

CREATE TABLE concept (
    book_id     INTEGER PRIMARY KEY REFERENCES book(id) ON DELETE CASCADE,
    genre       TEXT NOT NULL DEFAULT '',  -- Жанр
    audience    TEXT NOT NULL DEFAULT '',  -- Целевая аудитория
    logline     TEXT NOT NULL DEFAULT '',  -- Логлайн
    theme       TEXT NOT NULL DEFAULT '',  -- Тема
    mood        TEXT NOT NULL DEFAULT '',  -- Настроение/Тон
    setting     TEXT NOT NULL DEFAULT '',  -- Сеттинг
    protagonist TEXT NOT NULL DEFAULT '',  -- Протагонист
    conflict    TEXT NOT NULL DEFAULT '',  -- Конфликт/Антагонист
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================================
-- 4. Основы мира: категории и элементы (ТЗ 5.1.3)
-- ============================================================================

-- '[v9] Серийная база знаний': сущность принадлежит РОВНО одной области —
-- книге ИЛИ серии (book_id XOR series_id). Серийные сущности видны во всех
-- книгах серии (контекст ИИ). Удаление серии каскадно удаляет её серийные
-- сущности; удаление книги — только её книжные.
CREATE TABLE world_category (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER REFERENCES book(id) ON DELETE CASCADE,
    series_id  INTEGER REFERENCES series(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
);

CREATE INDEX ix_world_category_book ON world_category(book_id);
CREATE INDEX ix_world_category_series ON world_category(series_id);

CREATE TABLE world_element (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id         INTEGER REFERENCES book(id) ON DELETE CASCADE,
    series_id       INTEGER REFERENCES series(id) ON DELETE CASCADE,
    category_id     INTEGER REFERENCES world_category(id) ON DELETE SET NULL, -- 'Нет' = NULL
    title           TEXT NOT NULL DEFAULT '',  -- заголовок с инлайн-переименованием
    body            TEXT NOT NULL DEFAULT '',  -- описание (свободный текст / Markdown)
    enabled         INTEGER NOT NULL DEFAULT 1, -- 1 = «включать в контекст ИИ»
    image_asset_id  INTEGER REFERENCES image_asset(id) ON DELETE SET NULL,
    is_draft        INTEGER NOT NULL DEFAULT 1, -- 1 = «Черновик», 0 = «Готово»
    sort_order      INTEGER NOT NULL DEFAULT 0, -- drag-сортировка
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
);

CREATE INDEX ix_world_element_book ON world_element(book_id, sort_order);
CREATE INDEX ix_world_element_series ON world_element(series_id, sort_order);
CREATE INDEX ix_world_element_category ON world_element(category_id);

-- ============================================================================
-- 5. Персонажи, атрибуты, связи (ТЗ 5.1.4)
-- ============================================================================

-- '[v9]' book_id XOR series_id — персонаж книги или персонаж серии
-- (серийные персонажи видны во всех книгах серии и попадают в их контекст ИИ).
CREATE TABLE character (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id           INTEGER REFERENCES book(id) ON DELETE CASCADE,
    series_id         INTEGER REFERENCES series(id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    role              TEXT NOT NULL DEFAULT '',  -- роль в истории
    bio               TEXT NOT NULL DEFAULT '',  -- свободное описание
    portrait_image_id INTEGER REFERENCES image_asset(id) ON DELETE SET NULL,
    voice_id        INTEGER REFERENCES voice(id) ON DELETE SET NULL,
                    -- '[фаза 3]' голос персонажа для озвучки диалогов (ТЗ 5.3).
                    -- NULL — голос не назначен; при удалении голоса — SET NULL.
    sort_order        INTEGER NOT NULL DEFAULT 0,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
);

CREATE INDEX ix_character_book ON character(book_id);
CREATE INDEX ix_character_series ON character(series_id);

-- '[расширение]' Атрибут персонажа (ТЗ: сущность Attribute).
CREATE TABLE attribute (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    character_id INTEGER NOT NULL REFERENCES character(id) ON DELETE CASCADE,
    title        TEXT NOT NULL DEFAULT '',  -- «Детство», «Характер», «Внешность»…
    body         TEXT NOT NULL DEFAULT '',
    enabled      INTEGER NOT NULL DEFAULT 1, -- 1 = «включать в контекст ИИ»
    is_draft     INTEGER NOT NULL DEFAULT 1, -- «Черновик»/«Готово»
    sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX ix_attribute_character ON attribute(character_id);

-- Связь персонажей. Одна строка = одно ребро; граф двусторонний на уровне
-- отображения (см. решение 1 в шапке). color — ключ палитры:
-- neutral | blue | indigo | violet | rose | scarlet | orange | amber
-- (и др. — произвольные значения допустимы).
-- '[v9]' book_id XOR series_id: связь книги связывает персонажей книги,
-- связь серии — серийных персонажей. Уникальность ребра — два частичных
-- индекса (в SQLite NULL в уникальном индексе считается различным).
CREATE TABLE relationship (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id      INTEGER REFERENCES book(id) ON DELETE CASCADE,
    series_id    INTEGER REFERENCES series(id) ON DELETE CASCADE,
    from_char_id INTEGER NOT NULL REFERENCES character(id) ON DELETE CASCADE,
    to_char_id   INTEGER NOT NULL REFERENCES character(id) ON DELETE CASCADE,
    type         TEXT NOT NULL DEFAULT '',  -- тип отношений (напр. 'семья', 'работа')
    label        TEXT NOT NULL DEFAULT '',  -- короткая подпись на ребре графа
    color        TEXT NOT NULL DEFAULT 'neutral',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (from_char_id <> to_char_id),
    CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
);

CREATE INDEX ix_relationship_book ON relationship(book_id);
CREATE INDEX ix_relationship_series ON relationship(series_id);
CREATE UNIQUE INDEX ux_relationship_dir_book ON relationship(book_id, from_char_id, to_char_id)
    WHERE book_id IS NOT NULL;
CREATE UNIQUE INDEX ux_relationship_dir_series ON relationship(series_id, from_char_id, to_char_id)
    WHERE series_id IS NOT NULL;

-- Одно ребро на пару персонажей в пределах ОБЛАСТИ (книга или серия): дубль
-- в обратную сторону (B->A при существующем A->B) запрещается на уровне БД.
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

-- '[расширение]' Участники сцены — персонажи для панели генерации сцены
-- (чипы «Персонажи», ТЗ 5.1.6). Не обязательна: если приложение не ведёт
-- список участников, таблица просто остаётся пустой.
CREATE TABLE scene_character (
    scene_id     INTEGER NOT NULL REFERENCES scene(id) ON DELETE CASCADE,
    character_id INTEGER NOT NULL REFERENCES character(id) ON DELETE CASCADE,
    PRIMARY KEY (scene_id, character_id)
);

-- ============================================================================
-- 6. Структура истории: сюжетные линии → акты → главы → сцены → вехи
--    (ТЗ 5.1.5)
-- ============================================================================

-- '[v9]' book_id XOR series_id: серийная сюжетная линия не имеет актов
-- (только название+описание) и попадает в контекст всех книг серии.
CREATE TABLE plotline (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id     INTEGER REFERENCES book(id) ON DELETE CASCADE,
    series_id   INTEGER REFERENCES series(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    sort_order  INTEGER NOT NULL DEFAULT 0,
    CHECK ((book_id IS NOT NULL) != (series_id IS NOT NULL))
);

CREATE INDEX ix_plotline_book ON plotline(book_id);
CREATE INDEX ix_plotline_series ON plotline(series_id);

CREATE TABLE act (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id     INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    plotline_id INTEGER NOT NULL REFERENCES plotline(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT '',
    sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX ix_act_plotline ON act(plotline_id);

CREATE TABLE chapter (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    act_id     INTEGER NOT NULL REFERENCES act(id) ON DELETE CASCADE,
    title      TEXT NOT NULL DEFAULT '',
    synopsis   TEXT NOT NULL DEFAULT '',
    word_count INTEGER NOT NULL DEFAULT 0,  -- сумма по сценам; ведёт приложение
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX ix_chapter_act ON chapter(act_id);
CREATE INDEX ix_chapter_book ON chapter(book_id);

CREATE TABLE scene (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id   INTEGER NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
    title        TEXT NOT NULL DEFAULT '',  -- нумерованный заголовок сцены
    synopsis     TEXT NOT NULL DEFAULT '',  -- синопсис
    content_json TEXT NOT NULL DEFAULT '',  -- текст сцены, TipTap doc (JSON)
    content_text TEXT NOT NULL DEFAULT '',  -- тот же текст обычными словами:
                                            -- поиск, счётчики, экспорт, RAG
    word_count   INTEGER NOT NULL DEFAULT 0,
    sort_order   INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_scene_chapter ON scene(chapter_id, sort_order);

-- Ключевая точка («веха») — между главами, привязана к сюжетной линии главы.
CREATE TABLE key_point (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id     INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    chapter_id  INTEGER NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
    plotline_id INTEGER NOT NULL REFERENCES plotline(id) ON DELETE CASCADE,
    title       TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    sort_order  INTEGER NOT NULL DEFAULT 0  -- drag-перестановка между главами/линиями
);

CREATE INDEX ix_key_point_book ON key_point(book_id);
CREATE INDEX ix_key_point_plotline ON key_point(plotline_id);

-- '[расширение]' Версионирование сцен (ТЗ 5.1.8 «история версий сцены»,
-- 8.2 «откат к прошлой версии»; ум-редактирование с сохранением оригинала,
-- ТЗ 5.1.9). Снимок сохраняется до каждой существенной правки/генерации.
CREATE TABLE scene_version (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    scene_id     INTEGER NOT NULL REFERENCES scene(id) ON DELETE CASCADE,
    content_json TEXT NOT NULL DEFAULT '',
    content_text TEXT NOT NULL DEFAULT '',
    origin       TEXT NOT NULL DEFAULT 'manual'
                 CHECK (origin IN ('manual', 'ai_generation', 'ai_edit', 'import', 'restore')),
    comment      TEXT,                       -- напр. «после генерации», «откат»
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_scene_version_scene ON scene_version(scene_id, created_at);

-- '[расширение]' Участники панели генерации — сцены-референсы для генерации
-- (мультивыбор, ТЗ 5.1.6). Хранит последний выбранный набор референсов сцены.
-- (Не путать с scene_character: это персонажи, участвующие в сцене.)
CREATE TABLE scene_reference (
    scene_id       INTEGER NOT NULL REFERENCES scene(id) ON DELETE CASCADE,
    reference_id   INTEGER NOT NULL REFERENCES scene(id) ON DELETE CASCADE,
    PRIMARY KEY (scene_id, reference_id),
    CHECK (scene_id <> reference_id)
);

-- ============================================================================
-- 7. Библиотека авторских стилей (ТЗ 5.1.7)
-- ============================================================================

-- '[расширение]' Отрывок текста для ИИ-анализа стиля (лимит 40 000 знаков).
CREATE TABLE style_sample (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    text       TEXT NOT NULL,                -- отрывок (<= 40 000 знаков)
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE style (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id          INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    name             TEXT NOT NULL,
    prompt_body      TEXT NOT NULL DEFAULT '',  -- подробный промпт: роль ИИ,
                                                -- голос, синтаксис, тон, лексика
    source_sample_id INTEGER REFERENCES style_sample(id) ON DELETE SET NULL,
    sort_order       INTEGER NOT NULL DEFAULT 0, -- drag-сортировка
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_style_book ON style(book_id);

-- ============================================================================
-- 8. ИИ-чат (ТЗ 5.1.10)
-- ============================================================================

CREATE TABLE chat (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id         INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    title           TEXT NOT NULL DEFAULT 'Новый чат',
    memory_messages INTEGER NOT NULL DEFAULT 20
                    CHECK (memory_messages BETWEEN 10 AND 50), -- слайдер памяти
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_chat_book ON chat(book_id);

CREATE TABLE message (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id           INTEGER NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
    role              TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content           TEXT NOT NULL DEFAULT '',
    mentions_json     TEXT NOT NULL DEFAULT '[]',
                      -- упоминания: [{"type":"scene"|"character","id":123}, …]
    model             TEXT,                  -- модель, ответившая (для assistant)
    prompt_tokens     INTEGER,               -- расход контекста (индикация, ТЗ 5.1.10)
    completion_tokens INTEGER,
    cost              REAL,                  -- оценка стоимости (опционально)
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_message_chat ON message(chat_id, id);

-- '[расширение]' Журнал расхода ИИ (ТЗ 5.1.11 «индикация расхода
-- (токены/запросы) вместо кредитов»). Пишется при каждом запросе к провайдеру.
CREATE TABLE ai_usage (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id           INTEGER REFERENCES book(id) ON DELETE SET NULL,
    subsystem         TEXT NOT NULL
                      CHECK (subsystem IN ('chat', 'scene_generation', 'router',
                                           'context_search', 'style_analysis',
                                           'smart_edit', 'sync', 'import',
                                           'image_generation', 'tts',
                                           'narration')),
                      -- 'import' — мастер импорта книги (WP11): анализ текста
                      -- книги моделью (шаг 2) и разбивка на сцены (шаг 4)
                      -- 'image_generation' — арт-студия (WP12): запросы к
                      -- модели изображений (обложки, иллюстрации, портреты)
                      -- 'tts' — озвучка (фаза 3, WP15+): запросы к облачному
                      -- TTS (расход символов/запросов, ТЗ 5.3)
                      -- 'narration' — мастер подготовки озвучки (WP17):
                      -- нарезка текста главы на сегменты повествование/диалог
    provider          TEXT NOT NULL
                      CHECK (provider IN ('openrouter', 'ollama', 'openai', 'comfyui')),
                      -- 'openai' — локальный/внешний сервер с OpenAI-совместимым
                      -- API (WP9); например, Strata/LM Studio/vLLM/llama.cpp
                      -- 'comfyui' — локальная генерация изображений через
                      -- ComfyUI (22.12.2026, бэклог §11 п.3; схема v8)
    model             TEXT NOT NULL,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    ok                INTEGER NOT NULL DEFAULT 1,  -- 0 = ошибка запроса
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_usage_book ON ai_usage(book_id, created_at);

-- ============================================================================
-- 9. Модели и настройки (ТЗ 5.1.11, 5.1.13) — по одной строке, id = 1.
--    ВАЖНО: ключи API здесь НЕ хранятся (шифрованное хранилище ОС, DPAPI).
-- ============================================================================

CREATE TABLE model_config (
    id              INTEGER PRIMARY KEY CHECK (id = 1),
    text_model      TEXT NOT NULL DEFAULT 'auto',
                    -- текстовая модель: 'auto' или идентификатор модели
                    -- (OpenRouter/Ollama), напр. 'deepseek/deepseek-chat'
    image_model     TEXT,                  -- модель изображений (фаза 2)
    tts_model       TEXT,                  -- модель озвучки (фаза 3, WP14+).
                    -- NULL — модель не выбрана. Идентификатор модели TTS
                    -- у выбранного источника облачного TTS.
    tts_base_url    TEXT,                  -- адрес облачного TTS (OpenAI-
                    -- совместимый endpoint /audio/speech), напр.
                    -- 'https://routerai.ru/api/v1'. NULL — по умолчанию
                    -- используется адрес облачного провайдера, настроенный
                    -- для изображений. Источник TTS сменяем через настройки
                    -- (решение О1, ТЗ 5.3): могут появиться новые сервисы.
    router_model    TEXT,                  -- модель роутера
    context_model   TEXT,                  -- модель поиска контекста (RAG)
    fallback_model  TEXT,                  -- общая резервная модель
    reasoning_level TEXT NOT NULL DEFAULT 'medium'
                    CHECK (reasoning_level IN ('low', 'medium', 'high')),
    provider        TEXT NOT NULL DEFAULT 'openrouter'
                    CHECK (provider IN ('openrouter', 'ollama', 'mixed', 'openai')),
                    -- 'openai' — локальный/внешний сервер с OpenAI-совместимым
                    -- API (WP9); адрес в local_base_url, ключ — в secrets ('openai')
    local_base_url  TEXT,                  -- адрес OpenAI-совместимого сервера (WP9),
                    -- напр. 'http://127.0.0.1:47831/v1'. Используется при
                    -- provider='openai'; при provider='ollama' — необязательное
                    -- переопределение адреса (по умолчанию http://127.0.0.1:11434).
                    -- NULL — не задан.
    price_tier      TEXT NOT NULL DEFAULT 'standard'
                    CHECK (price_tier IN ('budget', 'standard', 'premium')),
                    -- пресеты $ / $$ (дешёвые / сбалансированные / премиум)
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO model_config(id) VALUES (1);

CREATE TABLE app_settings (
    id                 INTEGER PRIMARY KEY CHECK (id = 1),
    theme              TEXT NOT NULL DEFAULT 'system'
                       CHECK (theme IN ('light', 'dark', 'system')),
    language           TEXT NOT NULL DEFAULT 'ru',  -- интерфейс только русский
    map_view           TEXT NOT NULL DEFAULT 'graph'
                       CHECK (map_view IN ('list', 'graph')),
    map_scenes_as_list INTEGER NOT NULL DEFAULT 1,  -- «показывать сцены списком»
    plotlines_per_page INTEGER NOT NULL DEFAULT 10, -- «сюжетных линий на стр.»
    workspace_behavior TEXT NOT NULL DEFAULT 'auto',
                       -- поведение рабочей области (автопереключение вкладок и т.п.)
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO app_settings(id) VALUES (1);

-- ============================================================================
-- 10. Экспорт/бэкап, импорт, голоса
-- ============================================================================

-- Бэкапы всей библиотеки (копия .db + ассетов), ТЗ 4.4, 5.1.13.
CREATE TABLE backup (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    path       TEXT NOT NULL,
    kind       TEXT NOT NULL DEFAULT 'manual' CHECK (kind IN ('auto', 'manual')),
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- '[фаза 2]' Мастер импорта книги (ТЗ 5.2): 4 шага, можно повторять.
-- book_id Nullable: на шаге 1 книга ещё не создана.
CREATE TABLE import_job (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id     INTEGER REFERENCES book(id) ON DELETE SET NULL,
    step        INTEGER NOT NULL DEFAULT 1 CHECK (step BETWEEN 1 AND 4),
    source_path TEXT,                        -- загруженный файл (TXT/DOCX/MD)
    status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'running', 'done', 'error')),
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_import_job_book ON import_job(book_id);

-- '[фаза 3]' Голоса для аудиокниг (ТЗ 5.3).
CREATE TABLE voice (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id     INTEGER REFERENCES book(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',    -- тембр/характер/манера речи
    source      TEXT NOT NULL DEFAULT 'cloud' CHECK (source IN ('cloud', 'local')),
    is_custom   INTEGER NOT NULL DEFAULT 0,  -- «создать свой голос»
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- '[фаза 3]' Аудиоассет (WP14): файл озвучки + метаданные. path хранится
-- относительно папки ассетов ('audio/<bookId>/…'), как у image_asset.
-- Файлы удаляются приложением вместе с записями: при удалении книги —
-- хук library.onBookDeleted, при удалении главы — хук structure.
CREATE TABLE audio_asset (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id      INTEGER REFERENCES book(id) ON DELETE CASCADE,
    chapter_id   INTEGER REFERENCES chapter(id) ON DELETE CASCADE,
    scene_id     INTEGER REFERENCES scene(id) ON DELETE SET NULL,
    character_id INTEGER REFERENCES character(id) ON DELETE SET NULL,
    voice_id     INTEGER REFERENCES voice(id) ON DELETE SET NULL,
    provider     TEXT NOT NULL DEFAULT 'cloud' CHECK (provider IN ('cloud', 'local')),
    model        TEXT NOT NULL DEFAULT '',   -- идентификатор модели TTS
    voice        TEXT NOT NULL DEFAULT '',   -- пресет/описание голоса
    path         TEXT NOT NULL,              -- относительный путь в assets/
    format       TEXT NOT NULL DEFAULT 'wav' CHECK (format IN ('wav', 'mp3')),
    duration_ms  INTEGER NOT NULL DEFAULT 0, -- длительность (из заголовка WAV)
    input_chars  INTEGER NOT NULL DEFAULT 0, -- знаков подано на озвучку
    cost_rub     REAL,                       -- стоимость, ₽ (NULL — неизвестна)
    status       TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'ready', 'failed')),
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_audio_asset_book ON audio_asset(book_id);
CREATE INDEX ix_audio_asset_chapter ON audio_asset(chapter_id);

-- '[фаза 3]' Сегмент озвучки (WP14): фрагмент текста книги (закадровый текст
-- или реплика персонажа) с привязкой к главе/персонажу/голосу. asset_id —
-- результат озвучки сегмента (NULL — сегмент ещё не озвучен).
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

-- '[фаза 3]' Музыкальная дорожка (WP19, решение О8): WAV-файл, загруженный в
-- книгу, фоновая музыка главы. path хранится относительно папки ассетов
-- ('audio/<bookId>/music/…') и удаляется вместе с записью: при удалении книги
-- — вся папка audio/<bookId> (хук library.onBookDeleted), при удалении главы —
-- хук music.cleanupChaptersFiles. chapter_id NULL — дорожка для всей книги
-- (сводится во все её главы). Только WAV (MP3 вне объёма WP19): формат
-- проверяется при загрузке (RIFF/WAVE), отдельной колонки format нет.
CREATE TABLE music_track (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id     INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    chapter_id  INTEGER REFERENCES chapter(id) ON DELETE CASCADE, -- NULL = для всей книги
    name        TEXT NOT NULL,
    path        TEXT NOT NULL,              -- относительный путь в assets/
    duration_ms INTEGER NOT NULL DEFAULT 0, -- длительность (из заголовка WAV)
    volume      REAL NOT NULL DEFAULT 1.0,  -- 0.0…2.0 (0–200 %)
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX ix_music_track_book ON music_track(book_id);
CREATE INDEX ix_music_track_chapter ON music_track(chapter_id);

-- ============================================================================
-- 11. Триггеры обновления updated_at (книга и сцена — часто редактируются)
-- ============================================================================

CREATE TRIGGER trg_book_touch AFTER UPDATE ON book
FOR EACH ROW
BEGIN
    UPDATE book SET updated_at = datetime('now') WHERE id = OLD.id;
END;

CREATE TRIGGER trg_scene_touch AFTER UPDATE ON scene
FOR EACH ROW
BEGIN
    UPDATE scene SET updated_at = datetime('now') WHERE id = OLD.id;
END;

-- ============================================================================
-- 12. Служебные записи
-- ============================================================================

INSERT INTO meta(key, value) VALUES ('schema_version', '9');

COMMIT;

-- ============================================================================
-- RAG / векторный индекс (ТЗ 4.2, 4.3) — подключается отдельным скриптом
-- после установки расширения sqlite-vec (или переносится в LanceDB).
-- Пример для sqlite-vec (размерность — под выбранную модель эмбеддингов):
--
--   CREATE VIRTUAL TABLE scene_embedding USING vec0(
--       scene_id  INTEGER PRIMARY KEY,
--       embedding FLOAT[768]
--   );
--
-- Чанкинг — по сценам; эмбеддинги обновляются при изменении scene.content_text.
-- ============================================================================

-- Конец схемы. Миграции: простого повышения PRAGMA user_version недостаточно —
-- изменения CHECK-ограничений требуют пересоздания таблиц (SQLite нельзя
-- ALTER'ом менять CHECK). Реализация: src/main/migrations.js (v1→v2 —
-- пересборка model_config и ai_usage; v2→v3 — пересборка ai_usage с 'import';
-- v3→v4 — пересборка ai_usage с 'image_generation'; v4→v5 — таблицы
-- audio_asset/audio_segment, model_config.tts_model/tts_base_url,
-- character.voice_id, пересборка ai_usage с 'tts'; v5→v6 — пересборка
-- ai_usage с 'narration'; v6→v7 — таблица music_track (CREATE TABLE IF NOT
-- EXISTS, идемпотентна); v7→v8 — пересборка ai_usage с провайдером 'comfyui';
-- v8→v9 — «серийная база знаний»: book_id допускает NULL и добавлен series_id
-- у character/world_category/world_element/plotline/relationship (CHECK ровно
-- одна область — книга или серия), пересобраны уникальные индексы и триггеры
-- связей);
-- db.init применяет миграции автоматически, перед первой миграцией делается
-- синхронный бэкап (VACUUM INTO + копия ассетов, запись в таблицу backup).