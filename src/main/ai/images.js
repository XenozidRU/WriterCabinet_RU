'use strict';
// ============================================================================
// Арт-студия и модель изображений (WP12, план фаза 2 §3).
//
// Задачи модуля:
//   * список image-моделей с клиентской фильтрацией (output_modalities содержит
//     'image'; серверный фильтр RouterAI не работает) и ценами из pricing (₽);
//   * генерация изображений через OpenRouter/RouterAI либо любой
//     OpenAI-совместимый сервер:
//       путь А — POST {base}/images, ответ data[].b64_json | data[].url;
//       путь Б — POST {base}/chat/completions с modalities:["image","text"],
//                ответ choices[0].message.images[].image_url.url — data-URI ИЛИ
//                http-ссылка (парсер обязан брать оба варианта);
//   * пропорция передаётся параметром запроса (aspect_ratio / image_config.
//     aspect_ratio), а НЕ текстом промпта;
//   * промпт = база (шаблон cover_task) + суффикс стилевого пресета
//     («Без стиля» — без суффикса);
//   * base64/URL → буфер → файл в assets/ (подпапки covers/, portraits/,
//     illustrations/) + запись в image_asset; картинки в БД НЕ хранятся;
//   * галерея ассетов книги: список, загрузка своих файлов, удаление
//     (файл + запись; связи обнуляются FK ON DELETE SET NULL), установка
//     обложки/портрета/изображения элемента мира;
//   * учёт расхода ai_usage с subsystem='image_generation';
//   * улучшение описания обложки текстовой моделью (шаблон cover_improve_task).
//
// Принципы:
//   * нет Electron на импорте — модуль работает в smoke-тестах (node-скрипты);
//   * диалог выбора файла подключается лениво (только в uploadAsset) и
//     переопределяется через configure({ pickImageFile }) для тестов;
//   * все ошибки — на русском, с подсказкой что делать;
//   * отмена через AbortController (внешний signal), таймаут запроса 150 с;
//   * 429/524/529 — до 2 повторных попыток с паузами 1000/2000 мс;
//   * успех = реальные байты изображения; иначе мягкая ошибка
//     «модель отказала / не вернула изображение».
//
// Локальный источник ('local') — генерация через ComfyUI (ai/comfyui.js,
// 22.12.2026, бэклог §11 п.3): FLUX.1-schnell в GGUF-квантах (F:\AI GGUF
// Models), workflow txt2img, ожидание по /history, скачивание по /view.
// Источник выбирается настройкой image_source ('cloud' | 'local', meta).
// Обложки серий — WP13, здесь не реализуются.
//
// Перевод описания (22.12.2026, замечание заказчика): текстовые энкодеры
// FLUX (T5-XXL + CLIP-L) обучены только на английских подписях — русское
// описание для них шум, и модель вырождается в стереотипы обучающих данных
// (на практике — православные храмы). Поэтому для локального источника
// промпт автоматически переводится на английский текстовой моделью
// (промпт реестра image_translate; translatePromptForLocal ниже).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const settings = require('./settings');
const providers = require('./providers');
const comfyui = require('./comfyui');
const prompts = require('../prompts');
const secrets = require('../secrets');

// ---------------------------------------------------------------------------
// Состояние (заполняется configure)
// ---------------------------------------------------------------------------

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
let assetsDir = null;
let getWindow = null;
let secretStore = null; // тесты: { getSecret(name) }
let orBaseFn = null; // тесты/env: () => string | undefined (AI_OPENROUTER_BASE)
let pickImageFileFn = null; // тесты: () => Promise<string | null>

const DEFAULT_TEXT_MODEL_OPENROUTER = 'deepseek/deepseek-chat';

// ---------------------------------------------------------------------------
// Константы
// ---------------------------------------------------------------------------

/** Таймаут запроса к модели изображений (план: 120–180 с). */
const IMAGE_TIMEOUT_MS = 150000;

/** Статусы, при которых делаем повторные попытки (перегрузка/шлюз). */
const RETRY_STATUSES = new Set([429, 524, 529]);

/** Паузы между попытками (мс): всего до 3 попыток (исходная + 2 повтора). */
const RETRY_BACKOFF_MS = [1000, 2000];

/** Максимальный размер загружаемого пользователем файла (как обложки, 15 МБ). */
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const UPLOAD_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];

/** Пропорции, доступные в студии (план: 1:1, 3:2, 2:3). */
const RATIOS = ['1:1', '3:2', '2:3'];

/** kind image_asset → подпапка assets/ (CHECK kind: portrait|cover|illustration). */
const KIND_FOLDER = {
  cover: 'covers',
  portrait: 'portraits',
  illustration: 'illustrations'
};

/** Расширения файла по типу содержимого. */
const EXT_BY_MEDIA = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

/**
 * 14 пресетов стилей (план WP12). Суффикс добавляется к промпту строкой
 * «Стиль: …»; «Без стиля» — без суффикса.
 */
const STYLE_PRESETS = [
  { id: 'none', label: 'Без стиля', suffix: '' },
  { id: 'digital-art', label: 'Digital Art', suffix: 'digital art, высокая детализация, насыщенные цвета' },
  { id: 'digital-painting', label: 'Цифровая живопись', suffix: 'цифровая живопись, мягкий свет, проработанный фон' },
  { id: 'photorealism', label: 'Фотореализм', suffix: 'фотореализм, естественное освещение, малая глубина резкости' },
  { id: 'cinematic', label: 'Кинематографичный', suffix: 'кинематографичный кадр, киношное освещение, драматичная атмосфера' },
  { id: 'anime', label: 'Аниме', suffix: 'аниме, классический японский аниме-стиль' },
  { id: 'modern-anime', label: 'Современное аниме', suffix: 'современное аниме, мягкие линии, атмосферное освещение' },
  { id: 'fantasy', label: 'Фэнтези', suffix: 'фэнтези, волшебство, эпическая атмосфера' },
  { id: 'cyberpunk', label: 'Киберпанк', suffix: 'киберпанк, неоновые вывески, город ночью под дождём' },
  { id: 'oil', label: 'Масляная живопись', suffix: 'масляная живопись, фактура холста, видимые мазки кисти' },
  { id: 'watercolor', label: 'Акварель', suffix: 'акварель, мягкие цветовые пятна, фактура бумаги' },
  { id: 'sketch', label: 'Скетч', suffix: 'карандашный скетч, штриховка, монохром' },
  { id: 'soviet-retro', label: 'Советское ретро', suffix: 'советский ретро-плакат, ограниченная палитра, лаконичные формы' },
  { id: 'cel-shading', label: 'Сел-шейдинг', suffix: 'сел-шейдинг, чёткие контуры, плоские цветовые области' }
];

// ---------------------------------------------------------------------------
// Настройка и вспомогательное
// ---------------------------------------------------------------------------

function configure(opts = {}) {
  if (opts.db) dbh = opts.db;
  if (opts.assets) assetsDir = String(opts.assets);
  if (opts.windowGetter !== undefined) getWindow = opts.windowGetter;
  if (opts.secrets) secretStore = opts.secrets;
  if (opts.orBaseUrl !== undefined) orBaseFn = opts.orBaseUrl;
  if (opts.pickImageFile !== undefined) pickImageFileFn = opts.pickImageFile;
}

function requireReady() {
  if (!dbh || !assetsDir) {
    throw new Error('ai/images: модуль не настроен (configure не вызван)');
  }
}

function getSecret(name) {
  if (secretStore && typeof secretStore.getSecret === 'function') {
    return secretStore.getSecret(name);
  }
  try {
    return secrets.getSecret(name);
  } catch {
    return null;
  }
}

/** Базовый URL OpenRouter: инъекция тестов → env → настройка UI → значение по умолчанию. */
function orBase() {
  if (typeof orBaseFn === 'function') {
    const v = orBaseFn();
    if (v) return normBase(v);
  }
  const env = String(process.env.AI_OPENROUTER_BASE || '').trim();
  if (env) return normBase(env);
  // Адрес облачного провайдера из настроек (meta, settings.cloud_base_url).
  try {
    const fromSettings = settings.getCloudBaseUrl();
    if (fromSettings) return normBase(fromSettings);
  } catch {
    // настройки ещё не настроены — идём дальше по цепочке
  }
  return providers.OPENROUTER_BASE;
}

/** Нормализация базового URL (без слэшей на конце). */
function normBase(value) {
  const s = String(value || '').trim().replace(/\/+$/, '');
  return s;
}

function sendToWindow(channel, payload) {
  try {
    const win = typeof getWindow === 'function' ? getWindow() : null;
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  } catch {
    // окно уже закрыто — событие не доставим, это не ошибка генерации
  }
}

/** Определение типа изображения по «магическим» байтам (не доверяем заголовкам). */
function sniffMediaType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function bufferToDataUrl(buf, mediaType) {
  return `data:${mediaType || sniffMediaType(buf) || 'image/png'};base64,${buf.toString('base64')}`;
}

/** Чтение файла → data-URI (для превью и референсов). */
function fileToDataUrl(absPath) {
  try {
    const buf = fs.readFileSync(absPath);
    return bufferToDataUrl(buf, sniffMediaType(buf));
  } catch {
    return null;
  }
}

function isCancellation(e) {
  if (!e) return false;
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  return /отмен/i.test(String(e.message || ''));
}

function isTimeout(e) {
  return /таймаут/i.test(String((e && e.message) || ''));
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Генерация отменена'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new Error('Генерация отменена'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * fetch с объединённым сигналом: внешний signal (отмена пользователем) +
 * собственный таймаут. Ошибки различимы: «отмен» — отмена, «таймаут» — время.
 */
async function imageFetch(url, { method = 'GET', headers = {}, body = null, signal = null, timeoutMs = IMAGE_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    ctrl.abort(new Error('Таймаут запроса к модели изображений'));
  }, timeoutMs);
  const onAbort = () => ctrl.abort(new Error('Генерация отменена'));
  if (signal) {
    if (signal.aborted) ctrl.abort(new Error('Генерация отменена'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { method, headers, body, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function readBodyText(res) {
  try {
    const t = await res.text();
    return t.length > 400 ? `${t.slice(0, 400)}…` : t;
  } catch {
    return '';
  }
}

/** Пресет по id; неизвестный → ошибка на русском. */
function getStylePreset(id) {
  const wanted = String(id || 'none');
  const preset = STYLE_PRESETS.find((p) => p.id === wanted) || STYLE_PRESETS.find((p) => p.id === 'none');
  if (!preset) throw new Error('Неизвестый стилевой пресет');
  return preset;
}

/** Пропорция: только из белого списка; иначе 1:1. */
function normalizeRatio(value) {
  const r = String(value || '').trim();
  return RATIOS.includes(r) ? r : '1:1';
}

/** Нормализация usage из ответа (snake_case и camelCase), иначе — оценка. */
function normalizeUsage(u, promptText) {
  const pick = (...vals) => {
    for (const v of vals) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
    return 0;
  };
  const promptTokens = pick(u && (u.prompt_tokens ?? u.promptTokens ?? u.input_tokens ?? u.inputTokens));
  const completionTokens = pick(u && (u.completion_tokens ?? u.completionTokens ?? u.output_tokens ?? u.outputTokens));
  return {
    promptTokens: promptTokens || providers.estimateTokens(promptText),
    completionTokens
  };
}

// ---------------------------------------------------------------------------
// Разрешение подключения и провайдеров
// ---------------------------------------------------------------------------

/**
 * Подключение для ГЕНЕРАЦИИ изображений по model_config:
 *   provider='openai' → локальный/внешний OpenAI-совместимый сервер (нужен адрес);
 *   иначе → OpenRouter/RouterAI (нужен ключ).
 * Требует выбранной модели (model_config.image_model).
 */
function resolveImageProvider() {
  const cfg = settings.get();
  const model = String(cfg.image_model || '').trim();
  if (!model) {
    throw new Error('Модель изображений не выбрана — откройте «Модели» и выберите её в секции «Модель изображений»');
  }
  if (cfg.provider === 'openai') {
    const base = normBase(cfg.local_base_url);
    if (!base) {
      throw new Error('Адрес локального сервера не задан — откройте «Модели» и укажите адрес (например, http://127.0.0.1:11434/v1)');
    }
    return { provider: 'openai', model, apiKey: getSecret('openai') || null, baseUrl: base, label: 'Локальный сервер' };
  }
  const apiKey = getSecret('openrouter');
  if (!apiKey) {
    throw new Error('Не задан ключ OpenRouter — изображения генерируются через OpenRouter/RouterAI. Откройте «Модели» и введите ключ');
  }
  return { provider: 'openrouter', model, apiKey, baseUrl: orBase(), label: 'OpenRouter' };
}

/**
 * Текстовый провайдер для улучшения описания обложки — зеркалит логику
 * ai/index.resolveChatProvider (mixed → OpenRouter при ключе, иначе Ollama).
 */
function resolveTextProvider() {
  const cfg = settings.get();
  const orKey = getSecret('openrouter');
  let provider = cfg.provider;
  if (provider === 'mixed') provider = orKey ? 'openrouter' : 'ollama';
  if (provider === 'openrouter' && !orKey) {
    throw new Error('Не задан ключ OpenRouter — откройте «Модели» и введите ключ подключения');
  }
  if (provider === 'openai') {
    const base = normBase(cfg.local_base_url);
    if (!base) {
      throw new Error('Адрес локального сервера не задан — откройте «Модели» и укажите адрес');
    }
    const model = String(cfg.text_model || '').trim();
    if (!model || model === 'auto') {
      throw new Error('Текстовая модель для локального сервера не выбрана — откройте «Модели» и загрузите список моделей');
    }
    return { provider: 'openai', model, apiKey: getSecret('openai') || null, baseUrl: base, usageProvider: 'openai' };
  }
  if (provider === 'ollama') {
    let model = String(cfg.text_model || '').trim();
    if (!model || model === 'auto') model = '';
    return {
      provider: 'ollama',
      model,
      apiKey: null,
      baseUrl: normBase(cfg.local_base_url) || providers.OLLAMA_DEFAULT_BASE,
      usageProvider: 'ollama'
    };
  }
  let model = String(cfg.text_model || '').trim();
  if (!model || model === 'auto') model = DEFAULT_TEXT_MODEL_OPENROUTER;
  return { provider: 'openrouter', model, apiKey: orKey, baseUrl: orBase(), usageProvider: 'openrouter' };
}

// ---------------------------------------------------------------------------
// Список image-моделей (клиентская фильтрация)
// ---------------------------------------------------------------------------

/**
 * Image-модели провайдера: output_modalities содержит 'image'.
 * Цены приходят из pricing в валюте RouterAI (₽) — пересчёт не нужен.
 * Для локального OpenAI-совместимого сервера без данных о модальностях
 * в список попадают все модели (сервер под контролем пользователя).
 */
async function listImageModels({ provider = 'openrouter', apiKey = undefined, baseUrl = undefined, signal = null } = {}) {
  requireReady();
  let conn;
  if (provider === 'openai') {
    const base = normBase(baseUrl);
    if (!base) throw new Error('Адрес локального сервера не задан — укажите его в настройках подключения');
    conn = { provider: 'openai', baseUrl: base, apiKey: apiKey ?? null, label: 'Локальный сервер' };
  } else {
    conn = {
      provider: 'openrouter',
      baseUrl: normBase(baseUrl) || orBase(),
      apiKey: apiKey ?? getSecret('openrouter'),
      label: 'OpenRouter'
    };
  }
  const list =
    conn.provider === 'openrouter'
      ? await providers.listOpenRouterModels({ baseUrl: conn.baseUrl, apiKey: conn.apiKey, signal })
      : await providers.listOpenAIModels({ baseUrl: conn.baseUrl, apiKey: conn.apiKey, signal, label: conn.label });

  return list
    .filter((m) => {
      if (!Array.isArray(m.outputModalities)) return conn.provider === 'openai';
      return m.outputModalities.includes('image');
    })
    .map((m) => ({
      id: m.id,
      name: m.name,
      inputModalities: m.inputModalities || null,
      outputModalities: m.outputModalities || null,
      pricing: m.pricing || { prompt: m.promptPrice, completion: m.completionPrice }
    }));
}

/** Выбор модели изображений (model_config.image_model; null — сброс). */
function setImageModel(modelId) {
  requireReady();
  const id = modelId == null || String(modelId).trim() === '' ? null : String(modelId).trim();
  return settings.save({ image_model: id });
}

// ---------------------------------------------------------------------------
// Запрос к модели: путь А (/images) и путь Б (chat/completions + modalities)
// ---------------------------------------------------------------------------

/**
 * Выбор пути запроса по информации о модели:
 *   принимает ли модель входные изображения (input_modalities содержит 'image')
 *   → путь Б (chat/completions с modalities); иначе → путь А (/images).
 * При неизвестной информации — путь А (эндпоинт для чистой генерации).
 */
function decideApiPath(modelInfo) {
  const inputs = (modelInfo && modelInfo.inputModalities) || [];
  return inputs.includes('image') ? 'B' : 'A';
}

/** Понятная ошибка HTTP-ответа (на русском) + статус/тело для повторов. */
async function imageHttpError(res, label) {
  const body = await readBodyText(res);
  const status = res.status;
  let msg;
  if (status === 401) {
    msg =
      label === 'OpenRouter'
        ? 'Проверьте ключ OpenRouter: он недействителен или не даёт доступа к моделям изображений. Откройте «Модели» и проверьте подключение'
        : `${label}: ключ не принят сервером (401) — проверьте настройки подключения`;
  } else if (status === 402) {
    msg =
      label === 'OpenRouter'
        ? 'Пополните баланс RouterAI — для генерации изображений не хватает средств'
        : `${label}: недостаточно средств для выполнения запроса (402)`;
  } else if (status === 400 && /safety|content|moderation|filter|policy|unsafe/i.test(body)) {
    msg = 'Провайдер отклонил запрос — возможно, срабатывает фильтр контента. Измените описание и попробуйте снова';
  } else if (status === 429 || status === 524 || status === 529) {
    msg = `Сервис модели перегружен (${status}) — подождите и повторите попытку`;
  } else if (status >= 500) {
    msg = 'Сервис модели временно недоступен — попробуйте позже';
  } else {
    msg = `${label}: ошибка ${status}${body ? ` — ${body}` : ''}`;
  }
  throw new providers.ProviderError(msg, { status, body });
}

/** Обёртка сетевых сбоев в понятную ошибку (отмена/таймаут не трогаем). */
function networkError(label, e) {
  if (isCancellation(e) || isTimeout(e)) throw e;
  throw new providers.ProviderError(
    `${label} недоступен — проверьте интернет-соединение или адрес сервера (${String((e && e.message) || e)})`
  );
}

function headersFor(conn) {
  const headers = { 'Content-Type': 'application/json' };
  if (conn.apiKey) headers.Authorization = `Bearer ${conn.apiKey}`;
  if (conn.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://local.kabir-cabinet.app';
    // Значения HTTP-заголовков — только латиница (кириллица ломает fetch/undici).
    headers['X-Title'] = 'Kabinet Kabira';
  }
  return headers;
}

/** data-URI → буфер + тип. */
function dataUriToBuffer(url) {
  const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/is.exec(String(url || ''));
  if (!m) throw new providers.ProviderError('Модель вернула некорректную ссылку на изображение');
  const mime = (m[1] || '').trim() || 'image/png';
  const payload = m[2] || '';
  let buf;
  try {
    buf = Buffer.from(payload, 'base64');
  } catch {
    throw new providers.ProviderError('Модель вернула повреждённые данные изображения');
  }
  if (!buf.length) throw new providers.ProviderError('Модель вернула пустое изображение');
  return { buf, mediaType: sniffMediaType(buf) || mime };
}

/** http(s)-ссылка → буфер (скачивание с тем же таймаутом и отменой). */
async function downloadImage(url, { signal, label, requestId } = {}) {
  if (requestId) sendToWindow('images:progress', { requestId, phase: 'download', text: 'Скачиваю изображение…' });
  let res;
  try {
    res = await imageFetch(url, { signal });
  } catch (e) {
    networkError(label, e);
  }
  if (!res.ok) {
    await imageHttpError(res, label);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new providers.ProviderError('Модель вернула пустое изображение');
  const ct = String(res.headers.get('content-type') || '').split(';')[0].trim();
  return { buf, mediaType: sniffMediaType(buf) || (ct.startsWith('image/') ? ct : 'image/png') };
}

/** Источник изображения из произвольного url/b64-поля ответа. */
async function resolveImageSource(item, { signal, label, requestId }) {
  if (item && item.b64_json) {
    let buf;
    try {
      buf = Buffer.from(String(item.b64_json), 'base64');
    } catch {
      throw new providers.ProviderError('Модель вернула повреждённые данные изображения');
    }
    if (!buf.length) throw new providers.ProviderError('Модель вернула пустое изображение');
    return { buf, mediaType: sniffMediaType(buf) || 'image/png' };
  }
  const url = item && (item.url || (item.image_url && (item.image_url.url || item.image_url)));
  if (!url) return null;
  if (/^data:/i.test(String(url))) return dataUriToBuffer(url);
  if (/^https?:\/\//i.test(String(url))) return downloadImage(url, { signal, label, requestId });
  throw new providers.ProviderError('Модель вернула некорректную ссылку на изображение');
}

/** Путь А: POST {base}/images → data[].b64_json | data[].url. */
async function requestViaImagesEndpoint({ conn, model, prompt, ratio, signal, requestId }) {
  const body = { model, prompt, n: 1, aspect_ratio: ratio };
  let res;
  try {
    res = await imageFetch(`${conn.baseUrl}/images`, {
      method: 'POST',
      headers: headersFor(conn),
      body: JSON.stringify(body),
      signal
    });
  } catch (e) {
    networkError(conn.label, e);
  }
  if (!res.ok) await imageHttpError(res, conn.label);
  let json;
  try {
    json = await res.json();
  } catch {
    throw new providers.ProviderError('Модель вернула ответ без корректного JSON');
  }
  const item = Array.isArray(json && json.data) && json.data.length ? json.data[0] : null;
  if (!item) {
    throw new providers.ProviderError(
      'Модель не вернула изображение — попробуйте переформулировать запрос или выберите другую модель',
      { body: JSON.stringify(json || {}).slice(0, 200) }
    );
  }
  const img = await resolveImageSource(item, { signal, label: conn.label, requestId });
  if (!img) {
    throw new providers.ProviderError(
      'Модель не вернула изображение — попробуйте переформулировать запрос или выберите другую модель'
    );
  }
  return { ...img, usage: json.usage || null, raw: json, apiPath: 'A' };
}

/** Путь Б: POST {base}/chat/completions + modalities → message.images[].image_url.url. */
async function requestViaChat({ conn, model, prompt, ratio, references, signal, requestId }) {
  const content = [{ type: 'text', text: prompt }];
  for (const ref of references || []) {
    let dataUri = null;
    if (typeof ref === 'string') {
      dataUri = /^data:/i.test(ref) ? ref : null;
    } else if (ref && ref.path) {
      try {
        const buf = fs.readFileSync(ref.path);
        dataUri = bufferToDataUrl(buf, ref.mediaType || sniffMediaType(buf));
      } catch {
        // референс недоступен — пропускаем, не ломая генерацию
      }
    }
    if (dataUri) content.push({ type: 'image_url', image_url: { url: dataUri } });
  }
  const body = {
    model,
    messages: [{ role: 'user', content }],
    modalities: ['image', 'text'],
    image_config: { aspect_ratio: ratio }
  };
  let res;
  try {
    res = await imageFetch(`${conn.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headersFor(conn),
      body: JSON.stringify(body),
      signal
    });
  } catch (e) {
    networkError(conn.label, e);
  }
  if (!res.ok) await imageHttpError(res, conn.label);
  let json;
  try {
    json = await res.json();
  } catch {
    throw new providers.ProviderError('Модель вернула ответ без корректного JSON');
  }
  const message = json && Array.isArray(json.choices) && json.choices[0] ? json.choices[0].message : null;
  const images = message && Array.isArray(message.images) ? message.images : [];
  let img = null;
  for (const im of images) {
    img = await resolveImageSource(im && im.image_url ? im : im, { signal, label: conn.label, requestId });
    if (img) break;
  }
  if (!img) {
    // Модель может вернуть только текст (отказ) — мягкая ошибка.
    const textOnly = message && typeof message.content === 'string' ? message.content.trim().slice(0, 200) : '';
    throw new providers.ProviderError(
      textOnly
        ? `Модель не вернула изображение — попробуйте переформулировать запрос или выберите другую модель. Ответ модели: «${textOnly}»`
        : 'Модель не вернула изображение — попробуйте переформулировать запрос или выберите другую модель'
    );
  }
  return { ...img, usage: json.usage || null, raw: json, apiPath: 'B' };
}

// ---------------------------------------------------------------------------
// Сохранение результата и запись image_asset
// ---------------------------------------------------------------------------

/** Буфер → файл assets/<подпапка>/<timestamp>_<rand>.<ext>; картинки в БД не кладём. */
function saveAssetFile(buf, kind) {
  const folder = KIND_FOLDER[kind] || KIND_FOLDER.illustration;
  const dir = path.join(assetsDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  const mediaType = sniffMediaType(buf) || 'image/png';
  const ext = EXT_BY_MEDIA[mediaType] || 'png';
  const name = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const relPath = path.posix.join(folder, name);
  fs.writeFileSync(path.join(assetsDir, relPath), buf);
  return { relPath, absPath: path.join(assetsDir, relPath), mediaType };
}

// ---------------------------------------------------------------------------
// Фасад генерации (контракт плана: generateImage({source, model, prompt, ratio,
// stylePreset, references, signal}) → {path, mediaType, usage, raw} + доп. поля)
// ---------------------------------------------------------------------------

/**
 * Генерация одного изображения.
 *
 * @param {object} opts
 *   source      — 'openrouter' (по умолчанию) | 'local' (ComfyUI, 22.12.2026);
 *   model       — id модели (обязателен; иначе берётся из model_config);
 *   prompt      — базовый промпт (без стилевого суффикса);
 *   ratio       — '1:1' | '3:2' | '2:3' (параметр запроса, не текст);
 *   stylePreset — id пресета ('none' — без суффикса);
 *   references  — референсы для пути Б: [{ path, mediaType }] (локальные файлы);
 *   signal      — внешний AbortSignal (отмена пользователем);
 *   — сервисные (вне контракта фасада):
 *   apiKey/baseUrl/provider — явное подключение (иначе из model_config);
 *   modelInfo   — { inputModalities } — позволяет не запрашивать /models заново;
 *   bookId, kind, styleLabel, requestId — для записи и прогресса.
 */
async function generateImage(opts = {}) {
  requireReady();
  const {
    source = 'openrouter',
    model = null,
    prompt = '',
    ratio = '1:1',
    stylePreset = 'none',
    references = [],
    signal = null,
    apiKey = undefined,
    baseUrl = undefined,
    provider = undefined,
    modelInfo = null,
    bookId = null,
    kind = 'illustration',
    styleLabel = undefined,
    requestId = null
  } = opts;

  if (signal && signal.aborted) throw new Error('Генерация отменена');

  const basePrompt = String(prompt || '').trim();
  if (!basePrompt) throw new Error('Пустое описание — введите описание изображения');
  const style = getStylePreset(stylePreset);
  const finalPrompt = style.suffix ? `${basePrompt}\n\nСтиль: ${style.suffix}` : basePrompt;
  const finalRatio = normalizeRatio(ratio);
  const assetKind = KIND_FOLDER[kind] ? kind : 'illustration';

  // --- локальная генерация (ComfyUI, 22.12.2026 — бэклог §11 п.3) ---------
  // Модель не выбирается в облачном списке: берётся GGUF-файл, установленный
  // на сервере ComfyUI (переопределение — settings.image_local_model). Расход
  // пишется в ai_usage с provider='comfyui' (схема v8).
  if (source === 'local') {
    const cfg = settings.get();
    const baseUrl = comfyui.normBase(cfg.image_local_url) || comfyui.DEFAULT_BASE;
    // FLUX (T5-XXL + CLIP-L) понимает только английские описания — русский
    // промпт вырождается в стереотипы обучающих данных; переводим заранее
    // (22.12.2026, замечание заказчика). В image_asset.prompt по-прежнему
    // хранится русское описание — автору его читать.
    const translated = await translatePromptForLocal(finalPrompt, { bookId, signal, requestId });
    let result;
    try {
      result = await comfyui.generateLocalImage({
        baseUrl,
        promptText: translated.text,
        ratio: finalRatio,
        steps: settings.getImageLocalSteps(),
        unetName: settings.getImageLocalModel(),
        signal,
        onPhase: ({ phase, text }) => {
          if (requestId) sendToWindow('images:progress', { requestId, phase, text });
        }
      });
    } catch (e) {
      try {
        settings.logUsage({
          bookId: bookId ?? null,
          subsystem: 'image_generation',
          provider: 'comfyui',
          model: settings.getImageLocalModel() || 'comfyui',
          promptTokens: providers.estimateTokens(finalPrompt),
          completionTokens: 0,
          ok: false
        });
      } catch {
        // журнал не должен ломать основную ошибку
      }
      throw e;
    }
    const saved = saveAssetFile(result.buf, assetKind);
    const stmt = dbh
      .prepare(`INSERT INTO image_asset (book_id, kind, prompt, style, ratio, path) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        bookId ?? null,
        assetKind,
        finalPrompt,
        styleLabel !== undefined ? styleLabel : style.suffix ? style.label : null,
        finalRatio,
        saved.relPath
      );
    const imageId = Number(stmt.lastInsertRowid);
    const usage = {
      bookId: bookId ?? null,
      model: result.unetName || 'comfyui',
      promptTokens: providers.estimateTokens(finalPrompt),
      completionTokens: 0,
      ok: true
    };
    try {
      settings.logUsage({ ...usage, subsystem: 'image_generation', provider: 'comfyui' });
    } catch {
      // журнал не должен ломать основной результат
    }
    return {
      imageId,
      path: saved.relPath,
      absPath: saved.absPath,
      mediaType: saved.mediaType,
      dataUrl: bufferToDataUrl(result.buf, saved.mediaType),
      usage,
      raw: {
        promptId: result.promptId,
        filename: result.filename,
        // Английский промпт, который фактически увидела модель (для диагностики).
        ...(translated.translated ? { promptEn: translated.text } : {})
      },
      apiPath: 'local',
      model: result.unetName || 'comfyui',
      kind: assetKind,
      ratio: finalRatio,
      style: style.suffix ? style.label : null
    };
  }

  // --- подключение ---
  let conn;
  if (provider === 'openai') {
    const base = normBase(baseUrl);
    if (!base) throw new Error('Адрес локального сервера не задан — откройте «Модели» и укажите адрес');
    conn = { provider: 'openai', apiKey: apiKey ?? null, baseUrl: base, label: 'Локальный сервер' };
  } else if (provider === 'openrouter' || apiKey !== undefined || baseUrl !== undefined) {
    conn = {
      provider: 'openrouter',
      apiKey: apiKey ?? getSecret('openrouter'),
      baseUrl: normBase(baseUrl) || orBase(),
      label: 'OpenRouter'
    };
  } else {
    conn = resolveImageProvider();
  }
  if (!conn.apiKey && conn.provider === 'openrouter') {
    throw new Error('Не задан ключ OpenRouter — изображения генерируются через OpenRouter/RouterAI. Откройте «Модели» и введите ключ');
  }
  const imageName = String(model || conn.model || '').trim();
  if (!imageName) {
    throw new Error('Модель изображений не выбрана — откройте «Модели» и выберите её в секции «Модель изображений»');
  }

  // --- информация о модели (путь А/Б) ---
  let info = modelInfo;
  if (!info) {
    try {
      const list = await listImageModels({ provider: conn.provider, apiKey: conn.apiKey, baseUrl: conn.baseUrl, signal });
      info = list.find((m) => m.id === imageName) || null;
    } catch {
      info = null; // нет доступа к списку — используем путь А по умолчанию
    }
  }
  const apiPath = decideApiPath(info);

  const logFail = (e) => {
    try {
      settings.logUsage({
        bookId: bookId ?? null,
        subsystem: 'image_generation',
        provider: conn.provider === 'openai' ? 'openai' : 'openrouter',
        model: imageName,
        promptTokens: providers.estimateTokens(finalPrompt),
        completionTokens: 0,
        ok: false
      });
    } catch {
      // журнал не должен ломать основную ошибку
    }
  };
  const logOk = (usage) => {
    try {
      settings.logUsage({
        bookId: bookId ?? null,
        subsystem: 'image_generation',
        provider: conn.provider === 'openai' ? 'openai' : 'openrouter',
        model: imageName,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        ok: true
      });
    } catch {
      // журнал не должен ломать основной результат
    }
  };

  // --- запрос с повторами (429/524/529) ---
  let attempt = 0;
  for (;;) {
    if (signal && signal.aborted) throw new Error('Генерация отменена');
    try {
      if (requestId) {
        sendToWindow('images:progress', {
          requestId,
          phase: 'request',
          text: apiPath === 'B' ? 'Запрашиваю изображение у модели (chat-путь)…' : 'Запрашиваю изображение у модели…'
        });
      }
      const reqArgs = { conn, model: imageName, prompt: finalPrompt, ratio: finalRatio, signal, requestId };
      const outcome = apiPath === 'B' ? await requestViaChat({ ...reqArgs, references }) : await requestViaImagesEndpoint(reqArgs);

      if (requestId) sendToWindow('images:progress', { requestId, phase: 'save', text: 'Сохраняю изображение…' });
      const saved = saveAssetFile(outcome.buf, assetKind);

      const stmt = dbh
        .prepare(`INSERT INTO image_asset (book_id, kind, prompt, style, ratio, path) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(
          bookId ?? null,
          assetKind,
          finalPrompt,
          styleLabel !== undefined ? styleLabel : style.suffix ? style.label : null,
          finalRatio,
          saved.relPath
        );
      const imageId = Number(stmt.lastInsertRowid);
      const usage = normalizeUsage(outcome.usage, finalPrompt);
      logOk(usage);

      return {
        imageId,
        path: saved.relPath,
        absPath: saved.absPath,
        mediaType: saved.mediaType,
        dataUrl: bufferToDataUrl(outcome.buf, saved.mediaType),
        usage,
        raw: outcome.raw,
        apiPath: outcome.apiPath,
        model: imageName,
        kind: assetKind,
        ratio: finalRatio,
        style: style.suffix ? style.label : null
      };
    } catch (e) {
      if (isCancellation(e)) {
        logOk({ promptTokens: providers.estimateTokens(finalPrompt), completionTokens: 0 });
        throw new Error('Генерация отменена');
      }
      if (isTimeout(e)) {
        logOk({ promptTokens: providers.estimateTokens(finalPrompt), completionTokens: 0 });
        throw new Error('Таймаут запроса к модели изображений (150 секунд) — попробуйте ещё раз или выберите другую модель');
      }
      const status = e && e.status;
      if (RETRY_STATUSES.has(status) && attempt < RETRY_BACKOFF_MS.length) {
        attempt += 1;
        await sleepWithSignal(RETRY_BACKOFF_MS[attempt - 1], signal);
        continue;
      }
      logFail(e);
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// Перевод описания для локальной генерации (ComfyUI/FLUX понимает только EN)
// ---------------------------------------------------------------------------

/** Есть ли в тексте кириллица? (диапазон ё/Ё — русский алфавит) */
function hasCyrillic(text) {
  return /[а-яёА-ЯЁ]/.test(String(text || ''));
}

/** Очистка ответа текстовой модели: markdown-ограждение, кавычки, пробелы. */
function cleanTranslation(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```\s*$/, '').trim();
  // Если весь ответ обёрнут в парные кавычки — снимаем крайние.
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length > 1) ||
    (s.startsWith('«') && s.endsWith('»') && s.length > 1)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Похоже ли это на зачитанные инструкции шаблона вместо перевода?
 * (Инцидент 22.12.2026: модель перевела всё сообщение ЦЕЛИКОМ, включая блок
 * «ПРАВИЛА» — ответ начинался с «RULES: — Translate the entire text…», а
 * перевод шёл в конце. Такой ответ загрязняет промпт для FLUX.)
 */
function looksLikeEchoedInstructions(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^(RULES|Rules|ПРАВИЛА|Правила)\s*:/i.test(t)) return true;
  if (/Translate the entire text|Translate the text below|translate the text between/i.test(t)) return true;
  if (/не должно остаться ни одного символа кириллицы|Верни ТОЛЬКО перевод/i.test(t)) return true;
  return false;
}

/**
 * Перевод промпта на английский для локальной генерации (ComfyUI/FLUX).
 *
 * Текстовые энкодеры FLUX (T5-XXL + CLIP-L) обучены только на английском:
 * русское описание для них — шум, модель вырождается в стереотипы обучающих
 * данных (замечание заказчика 22.12.2026 — «православные храмы»). Поэтому
 * промпт сначала переводит текстовая модель (промпт реестра image_translate,
 * редактируется в «Настройки → ИИ → Промпты»).
 *
 * Поведение:
 *   • в тексте нет кириллицы — возвращается как есть (запрос не выполняется);
 *   • перевод не пустой, но содержит кириллицу — одна повторная попытка с
 *     уточняющим указанием (маленькие модели иногда оставляют слова);
 *   • ошибка текстового провайдера — русская ошибка с подсказкой (отмена и
 *     таймаут пробрасываются как есть);
 *   • расход пишется в ai_usage (subsystem='scene_generation' — как улучшение
 *     описания обложки; схема БД не меняется).
 *
 * @returns {Promise<{text: string, translated: boolean}>}
 */
async function translatePromptForLocal(text, { bookId = null, signal = null, requestId = null } = {}) {
  const src = String(text || '').trim();
  if (!src) return { text: src, translated: false };
  if (!hasCyrillic(src)) return { text: src, translated: false };
  if (requestId) {
    sendToWindow('images:progress', { requestId, phase: 'translate', text: 'Перевожу описание на английский…' });
  }
  let tp;
  try {
    tp = resolveTextProvider();
  } catch (e) {
    if (isCancellation(e)) throw e;
    throw new Error(
      'Для локальной генерации нужно перевести описание на английский (модель FLUX понимает только его), ' +
        `но текстовая модель недоступна: ${String((e && e.message) || e)}`
    );
  }
  const body = prompts.render('image_translate', { текст: src });
  const ask = (extra) => {
    let out = '';
    return providers
      .chatStream(
        {
          provider: tp.provider,
          apiKey: tp.apiKey,
          baseUrl: tp.baseUrl,
          model: tp.model,
          messages: [{ role: 'user', content: extra ? `${body}\n\n${extra}` : body }],
          signal
        },
        (delta) => {
          out += delta;
        }
      )
      .then(() => cleanTranslation(out));
  };
  let out = '';
  try {
    out = await ask(null);
    if (out && hasCyrillic(out)) {
      out = await ask('В ответе остались русские слова — переведи полностью, не оставляй ни одного символа кириллицы.');
    }
    if (out && looksLikeEchoedInstructions(out)) {
      out = await ask(
        'Ты вернул правила и пояснения вместо перевода. Верни ТОЛЬКО перевод текста между ' +
          'разделителями — без правил, пояснений, кавычек и markdown.'
      );
    }
  } catch (e) {
    if (isCancellation(e)) throw e;
    try {
      settings.logUsage({
        bookId,
        subsystem: 'scene_generation',
        provider: tp.usageProvider,
        model: tp.model,
        promptTokens: providers.estimateTokens(body),
        completionTokens: 0,
        ok: false
      });
    } catch {
      // журнал не должен ломать основную ошибку
    }
    throw new Error(
      'Не удалось перевести описание для локальной генерации: ' +
        String((e && e.message) || e) +
        '. Локальная модель FLUX понимает только английские описания — проверьте текстовую модель ' +
        'на экране «Модели» или переключитесь на облачный источник изображений.'
    );
  }
  try {
    settings.logUsage({
      bookId,
      subsystem: 'scene_generation',
      provider: tp.usageProvider,
      model: tp.model,
      promptTokens: providers.estimateTokens(body),
      completionTokens: providers.estimateTokens(out),
      ok: !!out
    });
  } catch {
    // журнал не должен ломать результат
  }
  if (!out) throw new Error('Текстовая модель не вернула перевод описания — попробуйте ещё раз');
  if (looksLikeEchoedInstructions(out)) {
    throw new Error(
      'Текстовая модель вернула не перевод, а инструкции шаблона — попробуйте сгенерировать ещё раз ' +
        'или отредактируйте промпт «Перевод описания для локальной генерации»'
    );
  }
  return { text: out, translated: true };
}

// ---------------------------------------------------------------------------
// Улучшение описания обложки текстовой моделью (шаблон cover_improve_task)
// ---------------------------------------------------------------------------

async function improveCoverDescription({ description = '', bookId = null, signal = null, requestId = null } = {}) {
  requireReady();
  const desc = String(description || '').trim();
  if (!desc) throw new Error('Нечего улучшать — введите описание обложки');
  if (requestId) sendToWindow('images:progress', { requestId, phase: 'improve', text: 'Улучшаю описание…' });
  const tp = resolveTextProvider();
  const body = prompts.render('cover_improve_task', { описание: desc });
  let text = '';
  try {
    await providers.chatStream(
      {
        provider: tp.provider,
        apiKey: tp.apiKey,
        baseUrl: tp.baseUrl,
        model: tp.model,
        messages: [{ role: 'user', content: body }],
        signal
      },
      (delta) => {
        text += delta;
      }
    );
  } catch (e) {
    try {
      settings.logUsage({
        bookId,
        subsystem: 'scene_generation',
        provider: tp.usageProvider,
        model: tp.model,
        promptTokens: providers.estimateTokens(body),
        completionTokens: 0,
        ok: false
      });
    } catch { /* журнал не ломает ошибку */ }
    throw e;
  }
  const out = String(text || '').trim();
  try {
    settings.logUsage({
      bookId,
      subsystem: 'scene_generation',
      provider: tp.usageProvider,
      model: tp.model,
      promptTokens: providers.estimateTokens(body),
      completionTokens: providers.estimateTokens(out),
      ok: !!out
    });
  } catch { /* журнал не ломает результат */ }
  if (!out) throw new Error('Текстовая модель не вернула улучшенное описание — попробуйте ещё раз');
  return out;
}

// ---------------------------------------------------------------------------
// Оркестрация студии: описание → персонажи → промпт cover_task → генерация
// ---------------------------------------------------------------------------

/**
 * Полный цикл генерации из экрана «Арт-студия».
 *
 * @param {object} req
 *   bookId       — книга (обязательна);
 *   sourceMode   — 'custom' (своё описание) | 'scene' (по сцене);
 *   description  — текст для 'custom';
 *   sceneId      — сцена для 'scene';
 *   improve      — улучшить описание текстовой моделью (только 'scene');
 *   ratio, stylePreset, kind — параметры генерации;
 *   characterIds — персонажи-референсы (чипы);
 *   signal       — отмена.
 */
async function studioGenerate(req = {}, { requestId = null } = {}) {
  requireReady();
  const {
    bookId,
    sourceMode = 'custom',
    description = '',
    sceneId = null,
    improve = false,
    ratio = '1:1',
    stylePreset = 'none',
    kind = 'illustration',
    characterIds = [],
    signal = null
  } = req;

  const bid = Number(bookId);
  if (!bid) throw new Error('Не выбрана книга — откройте студию из книги');
  const book = dbh.prepare('SELECT id, title FROM book WHERE id = ?').get(bid);
  if (!book) throw new Error('Книга не найдена');

  // 1. Описание: своё или из сцены (+ улучшение текстовой моделью).
  let finalDescription = '';
  if (sourceMode === 'scene') {
    const sid = Number(sceneId);
    if (!sid) throw new Error('Не выбрана сцена — выберите сцену для описания обложки');
    const scene = dbh.prepare('SELECT id, title, synopsis FROM scene WHERE id = ?').get(sid);
    if (!scene) throw new Error('Сцена не найдена');
    finalDescription = String(scene.synopsis || '').trim() || String(scene.title || '').trim();
    if (!finalDescription) {
      throw new Error('У сцены нет ни синопсиса, ни названия — заполните сцену или выберите другую');
    }
    if (improve) {
      finalDescription = await improveCoverDescription({ description: finalDescription, bookId: bid, signal, requestId });
    }
  } else {
    finalDescription = String(description || '').trim();
    if (!finalDescription) throw new Error('Пустое описание — введите описание обложки');
  }

  // 2. Источник изображений: 'cloud' (OpenRouter/совместимый API) или 'local'
  //    (ComfyUI, 22.12.2026). Для локальной генерации облачное подключение и
  //    список моделей не нужны — модель берётся с сервера ComfyUI.
  const imageSource = settings.getImageSource();
  let conn = null;
  let modelInfo = null;
  if (imageSource !== 'local') {
    conn = resolveImageProvider();
    try {
      const list = await listImageModels({ provider: conn.provider, apiKey: conn.apiKey, baseUrl: conn.baseUrl, signal });
      modelInfo = list.find((m) => m.id === conn.model) || null;
    } catch {
      modelInfo = null; // нет списка — путь А по умолчанию
    }
  }

  // 3. Персонажи: портреты → референсы (если модель их принимает), иначе текст.
  //    Локальный GGUF-txt2img входные изображения не принимает — персонажи текстом.
  const canTakeImages =
    imageSource === 'local'
      ? false
      : !!(modelInfo && Array.isArray(modelInfo.inputModalities) && modelInfo.inputModalities.includes('image'));
  const references = [];
  const charTexts = [];
  for (const rawId of characterIds || []) {
    const ch = dbh
      .prepare('SELECT id, name, role, bio, portrait_image_id FROM character WHERE id = ? AND book_id = ?')
      .get(Number(rawId), bid);
    if (!ch) continue;
    let usedAsRef = false;
    if (ch.portrait_image_id && canTakeImages) {
      const asset = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(ch.portrait_image_id);
      if (asset) {
        const abs = path.join(assetsDir, asset.path);
        if (fs.existsSync(abs)) {
          try {
            const buf = fs.readFileSync(abs);
            references.push({ path: abs, mediaType: sniffMediaType(buf) || 'image/png' });
            usedAsRef = true;
          } catch {
            usedAsRef = false;
          }
        }
      }
    }
    if (!usedAsRef) {
      const head = ch.role ? `${ch.name} — ${ch.role}` : ch.name;
      charTexts.push(ch.bio ? `${head}: ${String(ch.bio).trim()}` : head);
    }
  }

  // 4. Промпт = cover_task (описание + персонажи) + суффикс стиля внутри generateImage.
  const basePrompt = prompts.render('cover_task', {
    описание: finalDescription,
    персонажи: charTexts.join('\n')
  });

  // 5. Генерация (локальный источник — без облачного подключения).
  if (imageSource === 'local') {
    return generateImage({
      source: 'local',
      prompt: basePrompt,
      ratio,
      stylePreset,
      signal,
      bookId: bid,
      kind,
      styleLabel: undefined,
      requestId
    });
  }
  return generateImage({
    source: 'openrouter',
    model: conn.model,
    prompt: basePrompt,
    ratio,
    stylePreset,
    references,
    signal,
    apiKey: conn.apiKey,
    baseUrl: conn.baseUrl,
    provider: conn.provider,
    modelInfo,
    bookId: bid,
    kind,
    styleLabel: undefined,
    requestId
  });
}

// ---------------------------------------------------------------------------
// Галерея ассетов книги
// ---------------------------------------------------------------------------

/** Список image_asset книги (фильтр kind: null — все). С dataUrl для сетки. */
function listAssets(bookId, kind = null) {
  requireReady();
  const bid = Number(bookId);
  if (!bid) throw new Error('Не выбрана книга');
  const params = [bid];
  let sql = 'SELECT id, book_id, kind, prompt, style, ratio, path, created_at FROM image_asset WHERE book_id = ?';
  if (kind && KIND_FOLDER[kind]) {
    sql += ' AND kind = ?';
    params.push(kind);
  }
  sql += ' ORDER BY created_at DESC, id DESC';
  const rows = dbh.prepare(sql).all(...params);
  return rows.map((r) => ({ ...r, dataUrl: fileToDataUrl(path.join(assetsDir, r.path)) }));
}

/** Выбор файла пользователем (диалог; в тестах — инъекция pickImageFile). */
async function pickImageFile() {
  if (typeof pickImageFileFn === 'function') return pickImageFileFn();
  const { dialog } = require('electron');
  const win = typeof getWindow === 'function' ? getWindow() : null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите изображение',
    properties: ['openFile'],
    filters: [{ name: 'Изображения', extensions: UPLOAD_EXTS }]
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
  return res.filePaths[0];
}

/** Загрузка своего файла: копия в assets/<подпапка> + запись image_asset. */
async function uploadAsset({ bookId, kind = 'illustration' } = {}) {
  requireReady();
  const bid = Number(bookId);
  if (!bid) throw new Error('Не выбрана книга');
  const book = dbh.prepare('SELECT id FROM book WHERE id = ?').get(bid);
  if (!book) throw new Error('Книга не найдена');
  const assetKind = KIND_FOLDER[kind] ? kind : 'illustration';

  const src = await pickImageFile();
  if (!src) return null; // пользователь отменил

  let buf;
  try {
    buf = fs.readFileSync(src);
  } catch {
    throw new Error('Не удалось прочитать выбранный файл');
  }
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error('Файл больше 15 МБ — уменьшите изображение и попробуйте снова');
  }
  const sniffed = sniffMediaType(buf);
  if (!sniffed) {
    throw new Error('Выбранный файл не является изображением (поддерживаются PNG, JPEG, WEBP, GIF, BMP)');
  }
  const folder = KIND_FOLDER[assetKind];
  const dir = path.join(assetsDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  const ext = EXT_BY_MEDIA[sniffed] || 'png';
  const name = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const relPath = path.posix.join(folder, name);
  fs.writeFileSync(path.join(assetsDir, relPath), buf);

  const stmt = dbh
    .prepare(`INSERT INTO image_asset (book_id, kind, prompt, style, ratio, path) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(bid, assetKind, '', null, null, relPath);
  return {
    id: Number(stmt.lastInsertRowid),
    kind: assetKind,
    path: relPath,
    dataUrl: bufferToDataUrl(buf, sniffed)
  };
}

/** Удаление ассета: файл + запись. Связи (обложка/портрет/мир) обнулит FK SET NULL. */
function deleteAsset(assetId) {
  requireReady();
  const id = Number(assetId);
  const row = dbh.prepare('SELECT id, path FROM image_asset WHERE id = ?').get(id);
  if (!row) throw new Error('Изображение не найдено');
  dbh.prepare('DELETE FROM image_asset WHERE id = ?').run(id);
  // Защита от выхода за пределы assets/ (путь из БД мог быть подделан).
  const abs = path.resolve(assetsDir, row.path);
  const assetsRoot = path.resolve(assetsDir);
  if (abs.startsWith(assetsRoot + path.sep) || abs === assetsRoot) {
    try {
      fs.unlinkSync(abs);
    } catch {
      // файла уже нет — это не ошибка удаления записи
    }
  }
  return { deleted: true, id };
}

/** Ассет принадлежит книге? (для установки связей). */
function requireAssetOfBook(assetId, bookId) {
  const asset = dbh
    .prepare('SELECT id, book_id, path FROM image_asset WHERE id = ?')
    .get(Number(assetId));
  if (!asset) throw new Error('Изображение не найдено');
  if (Number(asset.book_id) !== Number(bookId)) {
    throw new Error('Изображение относится к другой книге');
  }
  return asset;
}

/** Установка обложки книги (book.cover_image_id). */
function setBookCover({ bookId, assetId }) {
  requireReady();
  const bid = Number(bookId);
  const book = dbh.prepare('SELECT id, title, cover_image_id FROM book WHERE id = ?').get(bid);
  if (!book) throw new Error('Книга не найдена');
  const asset = requireAssetOfBook(assetId, bid);
  dbh.prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(Number(asset.id), bid);
  return {
    bookId: bid,
    coverImageId: Number(asset.id),
    dataUrl: fileToDataUrl(path.join(assetsDir, asset.path))
  };
}

/** Сброс обложки книги (cover_image_id = NULL; файл остаётся на диске). */
function resetBookCover(bookId) {
  requireReady();
  const bid = Number(bookId);
  const book = dbh.prepare('SELECT id FROM book WHERE id = ?').get(bid);
  if (!book) throw new Error('Книга не найдена');
  dbh.prepare('UPDATE book SET cover_image_id = NULL WHERE id = ?').run(bid);
  return { bookId: bid, coverImageId: null };
}

/** Текущая обложка книги (для блока «Текущая обложка»). */
function coverInfo(bookId) {
  requireReady();
  const bid = Number(bookId);
  const row = dbh
    .prepare(
      `SELECT b.id, b.title, b.cover_image_id, ia.path
         FROM book b LEFT JOIN image_asset ia ON ia.id = b.cover_image_id
        WHERE b.id = ?`
    )
    .get(bid);
  if (!row) throw new Error('Книга не найдена');
  return {
    bookId: bid,
    title: row.title,
    coverImageId: row.cover_image_id ?? null,
    dataUrl: row.path ? fileToDataUrl(path.join(assetsDir, row.path)) : null
  };
}

/** Портрет персонажа (character.portrait_image_id). */
function setCharacterPortrait({ characterId, assetId }) {
  requireReady();
  const cid = Number(characterId);
  const chr = dbh.prepare('SELECT id, book_id, name FROM character WHERE id = ?').get(cid);
  if (!chr) throw new Error('Персонаж не найден');
  const asset = requireAssetOfBook(assetId, chr.book_id);
  dbh.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(Number(asset.id), cid);
  return {
    characterId: cid,
    portraitImageId: Number(asset.id),
    dataUrl: fileToDataUrl(path.join(assetsDir, asset.path))
  };
}

/** Изображение элемента мира (world_element.image_asset_id; kind='illustration'). */
function setWorldImage({ elementId, assetId }) {
  requireReady();
  const eid = Number(elementId);
  const el = dbh.prepare('SELECT id, book_id, title FROM world_element WHERE id = ?').get(eid);
  if (!el) throw new Error('Элемент мира не найден');
  const asset = requireAssetOfBook(assetId, el.book_id);
  dbh.prepare('UPDATE world_element SET image_asset_id = ? WHERE id = ?').run(Number(asset.id), eid);
  return {
    elementId: eid,
    imageAssetId: Number(asset.id),
    dataUrl: fileToDataUrl(path.join(assetsDir, asset.path))
  };
}

// ---------------------------------------------------------------------------
// Отмена генерации (реестр активных запросов)
// ---------------------------------------------------------------------------

/** requestId → AbortController активных генераций. */
const activeGenerations = new Map();

function cancelGeneration(requestId) {
  const ctrl = activeGenerations.get(String(requestId));
  if (!ctrl) return { stopped: false };
  ctrl.abort(new Error('Генерация отменена'));
  activeGenerations.delete(String(requestId));
  return { stopped: true };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc(ipcMain) {
  // --- модель изображений ---
  ipcMain.handle('images:list-models', async (_e, opts) => listImageModels(opts || {}));
  ipcMain.handle('images:set-model', (_e, modelId) => setImageModel(modelId));
  ipcMain.handle('images:presets', () => ({
    presets: STYLE_PRESETS.map((p) => ({ id: p.id, label: p.label })),
    ratios: RATIOS,
    imageModel: settings.get().image_model,
    // Локальная генерация (ComfyUI): источник и адрес сервера — для подписи
    // в студии («Локальная генерация (ComfyUI)» вместо имени облачной модели).
    imageSource: settings.getImageSource(),
    imageLocalUrl: settings.getImageLocalUrl() || comfyui.DEFAULT_BASE
  }));

  // --- локальная генерация (ComfyUI): проверка соединения + список моделей ---
  ipcMain.handle('images:local-check', async (_e, opts) => {
    const base =
      String((opts && opts.baseUrl) || '').trim() ||
      settings.getImageLocalUrl() ||
      comfyui.DEFAULT_BASE;
    const stats = await comfyui.checkServer(base, {});
    const models = await comfyui.listLocalModels(base, {});
    return { baseUrl: base, ...stats, ...models };
  });

  // --- генерация (асинхронно: requestId → события прогресса/результата) ---
  ipcMain.handle('images:generate', (_e, req) => {
    const requestId = `img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const ctrl = new AbortController();
    activeGenerations.set(requestId, ctrl);
    (async () => {
      try {
        sendToWindow('images:progress', { requestId, phase: 'start', text: 'Генерирую изображение…' });
        const asset = await studioGenerate({ ...(req || {}), signal: ctrl.signal }, { requestId });
        sendToWindow('images:done', { requestId, asset });
      } catch (e) {
        const stopped = isCancellation(e);
        sendToWindow('images:error', { requestId, error: String((e && e.message) || e), stopped });
      } finally {
        activeGenerations.delete(requestId);
      }
    })();
    return { requestId, started: true };
  });
  ipcMain.handle('images:cancel', (_e, requestId) => cancelGeneration(requestId));

  // --- улучшение описания (ожидается результат) ---
  ipcMain.handle('images:improve', async (_e, req) => {
    const { description, bookId, signal } = req || {};
    return { description: await improveCoverDescription({ description, bookId, signal }) };
  });

  // --- галерея и связи ---
  ipcMain.handle('studio:list-assets', (_e, bookId, kind) => listAssets(bookId, kind));
  ipcMain.handle('studio:upload', async (_e, req) => uploadAsset(req || {}));
  ipcMain.handle('studio:delete-asset', (_e, assetId) => deleteAsset(assetId));
  ipcMain.handle('studio:set-cover', (_e, req) => setBookCover(req || {}));
  ipcMain.handle('studio:reset-cover', (_e, bookId) => resetBookCover(bookId));
  ipcMain.handle('studio:cover-info', (_e, bookId) => coverInfo(bookId));
  ipcMain.handle('studio:set-portrait', (_e, req) => setCharacterPortrait(req || {}));
  ipcMain.handle('studio:set-world-image', (_e, req) => setWorldImage(req || {}));
}

module.exports = {
  configure,
  registerIpc,
  // фасад и orchestration
  generateImage,
  studioGenerate,
  improveCoverDescription,
  // перевод описания для локальной генерации — для тестов и отладки
  translatePromptForLocal,
  hasCyrillic,
  looksLikeEchoedInstructions,
  // модели и пресеты
  listImageModels,
  setImageModel,
  STYLE_PRESETS,
  RATIOS,
  // локальная генерация (ComfyUI) — для тестов и отладки
  comfyui,
  // галерея
  listAssets,
  uploadAsset,
  deleteAsset,
  setBookCover,
  resetBookCover,
  coverInfo,
  setCharacterPortrait,
  setWorldImage,
  // отмена и утилиты
  cancelGeneration,
  IMAGE_TIMEOUT_MS
};