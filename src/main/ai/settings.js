'use strict';
// ============================================================================
// Настройки ИИ (WP5): репозиторий model_config (одна строка id=1) и журнал
// расхода ai_usage. Ключи API живут не здесь, а в secrets.js (DPAPI).
// ТЗ 5.1.11, 4.3.
// ============================================================================

const REASONING_LEVELS = new Set(['low', 'medium', 'high']);
// WP9: 'openai' — локальный/внешний сервер с OpenAI-совместимым API.
const PROVIDERS = new Set(['openrouter', 'ollama', 'mixed', 'openai']);
const PRICE_TIERS = new Set(['budget', 'standard', 'premium']);

let dbh = null;

function configure({ db }) {
  dbh = db;
}

function requireReady() {
  if (!dbh) throw new Error('ai/settings: не настроен (configure не вызван)');
}

function defaults() {
  return {
    text_model: 'auto',
    image_model: null,
    tts_model: null,
    tts_base_url: null,
    router_model: null,
    context_model: null,
    fallback_model: null,
    reasoning_level: 'medium',
    // WP-AB (A/B-тест ризонинга, 21.12.2026): уровень ризонинга для анализа
    // импорта — по умолчанию 'low' (см. getImportReasoningLevel ниже).
    import_reasoning_level: 'low',
    provider: 'openrouter',
    local_base_url: null,
    // Адрес облачного провайдера (meta): null — по умолчанию OpenRouter.
    cloud_base_url: null,
    price_tier: 'standard',
    // WP-A (план импорта больших книг): облачные провайдеры по умолчанию ЗАПРЕЩЕНЫ.
    // Явное управление: пользователь включает на экране «Модели»; пока выключено,
    // openrouter исключается из цепочек выбора (чат и эмбеддинги), а при явном
    // выборе облака в настройках — понятная ошибка вместо тихой подмены.
    allow_cloud: false
  };
}

// Ключ в таблице meta (схема БД не меняется — тот же паттерн, что у prompts.js).
const ALLOW_CLOUD_KEY = 'settings.allow_cloud_providers';

/** Разрешены ли облачные провайдеры (meta, '1'/'0'; по умолчанию — нет). */
function getAllowCloud() {
  if (!dbh) return false;
  try {
    const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(ALLOW_CLOUD_KEY);
    return row ? row.value === '1' : false;
  } catch {
    return false;
  }
}

function setAllowCloud(allowed) {
  requireReady();
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(ALLOW_CLOUD_KEY, allowed ? '1' : '0');
}

// WP-AB (A/B-тест ризонинга, 21.12.2026): уровень ризонинга для анализа импорта
// (шаг 2: map → слияние/reduce → проверка полноты). Хранится в meta — тот же
// паттерн, что у allow_cloud; схема БД не меняется. Значения — только
// low/medium/high: 'off' исключён решением по итогам A/B-теста (полное
// отключение ризонинга роняет надёжность разбора reduce и тихо теряет
// сущности). Дефолт — 'low': надёжность как у medium при ~34% меньшем расходе
// токенов и ~36% меньшем времени (отчёт ab-ризонинг\ОТЧЁТ-ab-тест-ризонинга.md).
const IMPORT_REASONING_KEY = 'settings.import_reasoning_level';

/** Уровень ризонинга анализа импорта (meta; по умолчанию 'low'). */
function getImportReasoningLevel() {
  if (!dbh) return 'low';
  try {
    const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(IMPORT_REASONING_KEY);
    const v = row ? row.value : null;
    return REASONING_LEVELS.has(v) ? v : 'low';
  } catch {
    return 'low';
  }
}

function setImportReasoningLevel(value) {
  requireReady();
  if (!REASONING_LEVELS.has(value)) throw new Error('Недопустимый уровень ризонинга импорта');
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(IMPORT_REASONING_KEY, value);
}

// Адрес облачного провайдера (21.12.2026, запрос заказчика): по умолчанию адрес
// зашит в providers.js (https://openrouter.ai/api/v1). Поле позволяет указать
// свой OpenRouter-совместимый адрес (роутер, прокси, зеркало). Хранится в meta —
// тот же паттерн, что у allow_cloud/import_reasoning_level: схема БД не меняется.
const CLOUD_BASE_KEY = 'settings.cloud_base_url';

// Локальная генерация изображений (22.12.2026, бэклог §11 п.3 — ComfyUI):
// источник изображений 'cloud' | 'local', адрес сервера ComfyUI, число шагов и
// необязательное переопределение GGUF-модели. Хранятся в meta — тот же паттерн,
// что у allow_cloud/cloud_base_url: схема model_config не меняется.
const IMAGE_SOURCE_KEY = 'settings.image_source';
const IMAGE_LOCAL_URL_KEY = 'settings.image_local_url';
const IMAGE_LOCAL_STEPS_KEY = 'settings.image_local_steps';
const IMAGE_LOCAL_MODEL_KEY = 'settings.image_local_model';

const IMAGE_SOURCES = new Set(['cloud', 'local']);

function metaGet(key) {
  if (!dbh) return null;
  try {
    const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function metaSet(key, value) {
  requireReady();
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function metaDelete(key) {
  requireReady();
  dbh.prepare('DELETE FROM meta WHERE key = ?').run(key);
}

/** Источник изображений: 'cloud' (OpenRouter/совместимый API) | 'local' (ComfyUI). */
function getImageSource() {
  const v = metaGet(IMAGE_SOURCE_KEY);
  return IMAGE_SOURCES.has(v) ? v : 'cloud';
}

function setImageSource(value) {
  if (!IMAGE_SOURCES.has(value)) throw new Error('Недопустимый источник изображений');
  metaSet(IMAGE_SOURCE_KEY, value);
}

/** Адрес сервера ComfyUI (meta; null — значение по умолчанию ai/comfyui.js). */
function getImageLocalUrl() {
  const v = metaGet(IMAGE_LOCAL_URL_KEY);
  const s = v ? String(v).trim() : '';
  return s || null;
}

function setImageLocalUrl(value) {
  const norm = normalizeBaseUrl(value);
  if (norm == null) {
    metaDelete(IMAGE_LOCAL_URL_KEY);
  } else {
    metaSet(IMAGE_LOCAL_URL_KEY, norm);
  }
}

/** Число шагов локальной генерации (meta; по умолчанию 4 — FLUX.1-schnell). */
function getImageLocalSteps() {
  const n = Math.round(Number(metaGet(IMAGE_LOCAL_STEPS_KEY)));
  if (!Number.isFinite(n) || n < 1) return 4;
  return Math.min(50, n);
}

function setImageLocalSteps(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > 50) {
    throw new Error('Число шагов локальной генерации должно быть целым от 1 до 50');
  }
  metaSet(IMAGE_LOCAL_STEPS_KEY, String(n));
}

/** Переопределение GGUF-модели (имя файла в models/unet); null — автоопределение. */
function getImageLocalModel() {
  const v = metaGet(IMAGE_LOCAL_MODEL_KEY);
  const s = v ? String(v).trim() : '';
  return s || null;
}

function setImageLocalModel(value) {
  const s = value == null ? '' : String(value).trim();
  if (!s) {
    metaDelete(IMAGE_LOCAL_MODEL_KEY);
  } else {
    metaSet(IMAGE_LOCAL_MODEL_KEY, s);
  }
}

/** Адрес облачного провайдера (meta; null — значение по умолчанию OpenRouter). */
function getCloudBaseUrl() {
  if (!dbh) return null;
  try {
    const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(CLOUD_BASE_KEY);
    const v = row ? String(row.value).trim() : '';
    return v || null;
  } catch {
    return null;
  }
}

function setCloudBaseUrl(value) {
  requireReady();
  const norm = normalizeBaseUrl(value);
  if (norm == null) {
    dbh.prepare('DELETE FROM meta WHERE key = ?').run(CLOUD_BASE_KEY);
  } else {
    dbh
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(CLOUD_BASE_KEY, norm);
  }
}

/** Нормализация адреса локального сервера (WP9): пустое → null, иначе URL. */
function normalizeBaseUrl(value) {
  if (value == null) return null;
  const s = String(value).trim().replace(/\/+$/, '');
  if (!s) return null;
  if (!/^https?:\/\/\S+$/i.test(s)) {
    throw new Error('Адрес сервера должен начинаться с http:// или https://');
  }
  return s;
}

/** Текущая конфигурация (строка гарантированно существует — схема её создаёт). */
function get() {
  requireReady();
  const row = dbh.prepare('SELECT * FROM model_config WHERE id = 1').get();
  if (!row) return defaults();
  return {
    text_model: row.text_model,
    image_model: row.image_model,
    tts_model: row.tts_model ?? null,
    tts_base_url: row.tts_base_url ?? null,
    router_model: row.router_model,
    context_model: row.context_model,
    fallback_model: row.fallback_model,
    reasoning_level: row.reasoning_level,
    // WP-AB: хранится в meta, не в model_config (как allow_cloud).
    import_reasoning_level: getImportReasoningLevel(),
    provider: row.provider,
    local_base_url: row.local_base_url ?? null,
    // Адрес облачного провайдера хранится в meta (вне model_config).
    cloud_base_url: getCloudBaseUrl(),
    price_tier: row.price_tier,
    allow_cloud: getAllowCloud(),
    // Локальная генерация изображений (ComfyUI) — тоже meta.
    image_source: getImageSource(),
    image_local_url: getImageLocalUrl(),
    image_local_steps: getImageLocalSteps(),
    image_local_model: getImageLocalModel()
  };
}

/** Сохранение конфигурации (только белые списки полей). */
function save(data) {
  requireReady();
  const cur = get();
  const next = { ...cur };
  if (data.text_model !== undefined) next.text_model = String(data.text_model || 'auto').trim() || 'auto';
  if (data.router_model !== undefined) next.router_model = data.router_model == null ? null : String(data.router_model).trim() || null;
  if (data.image_model !== undefined) next.image_model = data.image_model == null ? null : String(data.image_model).trim() || null;
  // WP15: облачный TTS — модель озвучки и адрес источника (О1: источник настраиваемый).
  if (data.tts_model !== undefined) next.tts_model = data.tts_model == null ? null : String(data.tts_model).trim() || null;
  if (data.tts_base_url !== undefined) next.tts_base_url = normalizeBaseUrl(data.tts_base_url);
  if (data.context_model !== undefined) next.context_model = data.context_model == null ? null : String(data.context_model).trim() || null;
  if (data.fallback_model !== undefined) next.fallback_model = data.fallback_model == null ? null : String(data.fallback_model).trim() || null;
  if (data.reasoning_level !== undefined) {
    if (!REASONING_LEVELS.has(data.reasoning_level)) throw new Error('Недопустимый уровень рассуждений');
    next.reasoning_level = data.reasoning_level;
  }
  if (data.provider !== undefined) {
    if (!PROVIDERS.has(data.provider)) throw new Error('Недопустимый провайдер');
    next.provider = data.provider;
  }
  if (data.local_base_url !== undefined) {
    // WP9: адрес локального OpenAI-совместимого сервера (или свой адрес Ollama).
    next.local_base_url = normalizeBaseUrl(data.local_base_url);
  }
  if (data.cloud_base_url !== undefined) {
    // Адрес облачного провайдера (OpenRouter-совместимый роутер/прокси); хранится в meta.
    setCloudBaseUrl(data.cloud_base_url);
  }
  if (data.price_tier !== undefined) {
    if (!PRICE_TIERS.has(data.price_tier)) throw new Error('Недопустимый ценовой пресет');
    next.price_tier = data.price_tier;
  }
  // WP-A: разрешение облачных провайдеров хранится в meta (вне model_config).
  if (data.allow_cloud !== undefined) setAllowCloud(Boolean(data.allow_cloud));
  // WP-AB: уровень ризонинга импорта — там же, в meta (валидация внутри).
  if (data.import_reasoning_level !== undefined) setImportReasoningLevel(data.import_reasoning_level);
  // Локальная генерация изображений (ComfyUI) — meta (валидация внутри).
  if (data.image_source !== undefined) setImageSource(data.image_source);
  if (data.image_local_url !== undefined) setImageLocalUrl(data.image_local_url);
  if (data.image_local_steps !== undefined) setImageLocalSteps(data.image_local_steps);
  if (data.image_local_model !== undefined) setImageLocalModel(data.image_local_model);
  dbh
    .prepare(
      `UPDATE model_config
          SET text_model = ?, router_model = ?, image_model = ?,
              tts_model = ?, tts_base_url = ?,
              context_model = ?, fallback_model = ?,
              reasoning_level = ?, provider = ?, local_base_url = ?, price_tier = ?,
              updated_at = datetime('now')
        WHERE id = 1`
    )
    .run(
      next.text_model,
      next.router_model,
      next.image_model,
      next.tts_model,
      next.tts_base_url,
      next.context_model,
      next.fallback_model,
      next.reasoning_level,
      next.provider,
      next.local_base_url,
      next.price_tier
    );
  return get();
}

/** Запись в журнал расхода (ТЗ 5.1.11: токены/запросы вместо кредитов). */
function logUsage({ bookId, subsystem, provider, model, promptTokens, completionTokens, ok }) {
  requireReady();
  dbh
    .prepare(
      `INSERT INTO ai_usage (book_id, subsystem, provider, model, prompt_tokens, completion_tokens, ok)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      bookId ?? null,
      subsystem,
      provider,
      String(model || 'unknown'),
      Math.max(0, Math.round(promptTokens || 0)),
      Math.max(0, Math.round(completionTokens || 0)),
      ok ? 1 : 0
    );
}

/** Сводка расхода по книге (для индикации; полный экран — WP8). */
function usageSummary(bookId) {
  requireReady();
  const totals = dbh
    .prepare(
      `SELECT COUNT(*) AS requests,
              SUM(ok) AS ok_count,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens
         FROM ai_usage
        WHERE book_id = ?`
    )
    .get(Number(bookId));
  const byProvider = dbh
    .prepare(
      `SELECT provider, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens
         FROM ai_usage
        WHERE book_id = ?
        GROUP BY provider`
    )
    .all(Number(bookId));
  return { ...totals, byProvider };
}

/** Сводка расхода по ВСЕМ книгам (WP8, ТЗ 5.1.13: журнал расхода). */
function usageAll() {
  requireReady();
  const totals = dbh
    .prepare(
      `SELECT COUNT(*) AS requests,
              SUM(ok) AS ok_count,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens
         FROM ai_usage`
    )
    .get();
  const byBook = dbh
    .prepare(
      `SELECT COALESCE(u.book_id, 0) AS book_id,
              COALESCE(b.title, '(без книги)') AS book_title,
              COUNT(*) AS requests,
              COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0) AS tokens
         FROM ai_usage u
         LEFT JOIN book b ON b.id = u.book_id
        GROUP BY u.book_id
        ORDER BY tokens DESC`
    )
    .all();
  const bySubsystem = dbh
    .prepare(
      `SELECT subsystem, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens
         FROM ai_usage
        GROUP BY subsystem
        ORDER BY tokens DESC`
    )
    .all();
  return { ...totals, byBook, bySubsystem };
}

/** Последние записи журнала расхода (WP8). */
function usageRecent(limit = 50) {
  requireReady();
  const n = Math.min(Math.max(1, Number(limit) || 50), 500);
  return dbh
    .prepare(
      `SELECT u.id, u.book_id, COALESCE(b.title, '') AS book_title, u.subsystem,
              u.provider, u.model, u.prompt_tokens, u.completion_tokens, u.ok, u.created_at
         FROM ai_usage u
         LEFT JOIN book b ON b.id = u.book_id
        ORDER BY u.id DESC
        LIMIT ?`
    )
    .all(n);
}

module.exports = {
  configure,
  defaults,
  get,
  save,
  getAllowCloud,
  getImportReasoningLevel,
  setImportReasoningLevel,
  getCloudBaseUrl,
  setCloudBaseUrl,
  // Локальная генерация изображений (ComfyUI).
  getImageSource,
  setImageSource,
  getImageLocalUrl,
  setImageLocalUrl,
  getImageLocalSteps,
  setImageLocalSteps,
  getImageLocalModel,
  setImageLocalModel,
  IMAGE_SOURCES,
  logUsage,
  usageSummary,
  usageAll,
  usageRecent,
  REASONING_LEVELS,
  PROVIDERS,
  PRICE_TIERS
};