'use strict';
// ============================================================================
// Облачный TTS (WP15, план фазы 3 §3): синтез речи через OpenAI-совместимый
// эндпоинт POST {base}/audio/speech. Источник озвучки НАСТРАИВАЕМЫЙ (ответ О1
// заказчика: «заложить возможность через настройку менять источник облачного
// TTS»): адрес берётся из model_config.tts_base_url → env AI_TTS_BASE →
// инъекция тестов → значение по умолчанию (RouterAI).
//
// Ключ API: секрет 'tts' (DPAPI), при его отсутствии — ключ 'openrouter'
// (заказчик уже хранит ключ RouterAI под именем 'openrouter'; отдельный ключ
// TTS можно завести позже без изменения кода).
//
// Форматы: wav/pcm — мастер-качество (для хранения в audio_asset);
// mp3 — черновой предпросмотр (лёгкий). Ответ сервиса разбирается в трёх
// вариантах: сырые байты (audio/*), SSE-поток с base64-чанками, JSON-объект
// с base64-полем (совместимость с прокси-сервисами).
//
// Ошибки — на русском, повторы 429/524/529 с backoff (как в ai/images.js).
// Расход пишется в ai_usage с subsystem='tts' (схема v5, ТЗ 5.1.11).
// ============================================================================

const settings = require('./settings');
const providers = require('./providers');
const secrets = require('../secrets');

// Таймауты: короткий текст (пробный отрывок) — 30 с, длинная глава — до 5 мин.
const TTS_SAMPLE_TIMEOUT_MS = 30000;
const TTS_LONG_TIMEOUT_MS = 300000;
// Порог, после которого текст считается «длинным» (более 400 символов).
const TTS_LONG_INPUT_CHARS = 400;

// Повторы при перегрузке провайдера (те же статусы, что у изображений).
const RETRY_STATUSES = new Set([429, 524, 529]);
const RETRY_BACKOFF_MS = [1000, 2000];

// Значение по умолчанию — RouterAI (ответ О1; у заказчика ключ именно там).
const DEFAULT_TTS_BASE = 'https://routerai.ru/api/v1';

// Форматы-мастер и черновики; прочие провайдеры могут вернуть своё —
// опознаём по «магическим» байтам.
const FORMATS = new Set(['wav', 'pcm', 'mp3', 'flac', 'ogg', 'opus']);
const SPEED_MIN = 0.25;
const SPEED_MAX = 4.0;

let secretStore = null; // инъекция тестов: { getSecret, setSecret }
let ttsBaseFn = null; // инъекция тестов: () => string
let configured = false;

function configure(opts = {}) {
  if (opts.secrets !== undefined) secretStore = opts.secrets;
  if (opts.ttsBaseUrl !== undefined) ttsBaseFn = opts.ttsBaseUrl;
  configured = true;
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

function setSecretValue(name, value) {
  if (secretStore && typeof secretStore.setSecret === 'function') {
    return secretStore.setSecret(name, value);
  }
  return secrets.setSecret(name, value);
}

/** Нормализация базового URL (без слэшей на конце). */
function normBase(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/**
 * Адрес источника TTS по приоритету:
 *   model_config.tts_base_url (настройка UI) → env AI_TTS_BASE →
 *   настройки облачного провайдера (settings.cloud_base_url) →
 *   инъекция тестов → RouterAI по умолчанию.
 */
function ttsBase() {
  try {
    const fromDb = normBase(settings.get().tts_base_url);
    if (fromDb) return fromDb;
  } catch {
    // настройки ещё не настроены — идём дальше по цепочке
  }
  const env = String(process.env.AI_TTS_BASE || '').trim();
  if (env) return normBase(env);
  // Общий адрес облачного провайдера (meta): TTS ходит через тот же роутер.
  try {
    const fromCloud = normBase(settings.getCloudBaseUrl());
    if (fromCloud) return fromCloud;
  } catch {
    // настройки ещё не настроены — идём дальше по цепочке
  }
  if (typeof ttsBaseFn === 'function') {
    const v = ttsBaseFn();
    if (v) return normBase(v);
  }
  return DEFAULT_TTS_BASE;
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
      reject(new Error('Синтез отменён'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new Error('Синтез отменён'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** fetch с объединённым сигналом: отмена пользователя + собственный таймаут. */
async function fetchWithTimeout(url, { method = 'GET', headers = {}, body = null, signal = null, timeoutMs = TTS_SAMPLE_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    ctrl.abort(new Error(`Таймаут запроса к сервису озвучки (${Math.round(timeoutMs / 1000)} с)`));
  }, timeoutMs);
  const onAbort = () => {
    ctrl.abort(new Error('Синтез отменён'));
  };
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      ctrl.abort(new Error('Синтез отменён'));
      throw new Error('Синтез отменён');
    }
    signal.addEventListener('abort', onAbort, { once: true });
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

/** Понятная ошибка HTTP-ответа TTS (на русском). */
async function ttsHttpError(res) {
  const body = await readBodyText(res);
  const status = res.status;
  let msg;
  if (status === 401) {
    msg = 'Ключ не принят сервером озвучки (401). Откройте «Модели» и проверьте ключ OpenRouter/RouterAI';
  } else if (status === 402) {
    msg = 'Недостаточно средств для синтеза речи (402) — пополните баланс RouterAI';
  } else if (status === 404) {
    msg = 'Эндпоинт озвучки не найден (404) — проверьте адрес сервиса TTS в настройках («Модели» → «Источник облачного TTS»)';
  } else if (status === 400 && /response_format/i.test(body)) {
    // Модель не поддерживает запрошенный формат аудио — RouterAI отвечает
    // «response_format wav is not supported for this model (supported: mp3, pcm)»
    // (найдено живой проверкой M3, 16.12.2026). Мастер озвучки работает в WAV.
    const fmt = /response_format\s+([A-Za-z0-9_]+)\s+is not supported/i.exec(body);
    const sup = /supported:\s*([A-Za-z0-9_,\s]+)\)/.exec(body);
    msg = 'Сервис озвучки отклонил формат аудио (400)' +
      (fmt ? ` — модель не поддерживает ${fmt[1].toLowerCase()}` : '') +
      (sup ? ` (доступны форматы: ${sup[1].trim()})` : '') +
      '. Мастер озвучки работает в WAV — выберите в «Модели» модель с поддержкой WAV';
  } else if (status === 400 && /safety|content|moderation|filter|policy|unsafe|voice/i.test(body)) {
    msg = 'Сервис озвучки отклонил запрос (400) — проверьте текст и имя голоса. Подробнее: ' + body;
  } else if (RETRY_STATUSES.has(status)) {
    msg = `Сервис озвучки перегружен (${status}) — подождите и повторите попытку`;
  } else if (status >= 500) {
    msg = 'Сервис озвучки временно недоступен — попробуйте позже';
  } else {
    msg = `Сервис озвучки: ошибка ${status}${body ? ` — ${body}` : ''}`;
  }
  throw new providers.ProviderError(msg, { status, body });
}

/** Обёртка сетевых сбоев в понятную ошибку (отмена/таймаут не трогаем). */
function networkError(e) {
  if (isCancellation(e) || isTimeout(e)) throw e;
  throw new providers.ProviderError(
    `Сервис озвучки недоступен — проверьте интернет-соединение или адрес сервера (${String((e && e.message) || e)})`
  );
}

/** Опознание формата аудио по «магическим» байтам (заголовкам не верим). */
function sniffAudioFormat(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (buf.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  if (buf.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (buf.toString('ascii', 0, 4) === 'fLaC') return 'flac';
  return null;
}

/** Извлечение base64-аудио из произвольного JSON-чанка (разные прокси по-разному). */
function pickAudioB64(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const cand = obj.audio ?? obj.data?.audio ?? obj.delta?.audio;
  if (typeof cand === 'string') return cand;
  if (cand && typeof cand === 'object' && typeof cand.data === 'string') return cand.data;
  return null;
}

/** Разбор SSE-потока с base64-чанками (некоторые прокси вместо сырых байтов). */
function parseSseAudio(text) {
  const parts = [];
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      continue;
    }
    const b64 = pickAudioB64(obj);
    if (b64) parts.push(Buffer.from(b64, 'base64'));
  }
  if (!parts.length) {
    throw new providers.ProviderError('Сервис озвучки вернул поток без аудиоданных');
  }
  return Buffer.concat(parts);
}

/** Чтение тела ответа: сырые байты | SSE | JSON с base64. */
async function readAudioResponse(res) {
  const ct = String(res.headers.get('content-type') || '');
  if (/text\/event-stream/i.test(ct)) {
    return parseSseAudio(await res.text());
  }
  if (/application\/json/i.test(ct)) {
    const json = await res.json().catch(() => null);
    const b64 = pickAudioB64(json);
    if (!b64) throw new providers.ProviderError('Сервис озвучки вернул ответ без аудиоданных');
    return Buffer.from(b64, 'base64');
  }
  const ab = await res.arrayBuffer();
  if (!ab || !ab.byteLength) {
    throw new providers.ProviderError('Сервис озвучки вернул пустой ответ');
  }
  return Buffer.from(ab);
}

/** Формат из белого списка; неизвестный → wav (мастер). */
function normalizeFormat(value) {
  const f = String(value || '').trim().toLowerCase();
  return FORMATS.has(f) ? f : 'wav';
}

/** Скорость: clamp [0.25..4.0], по умолчанию 1.0. */
function clampSpeed(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1.0;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(n * 100) / 100));
}

/**
 * Подключение для синтеза: модель (аргумент → model_config.tts_model),
 * адрес (аргумент → настройка → env → RouterAI), ключ ('tts' → 'openrouter').
 */
function resolveTtsConn({ model, apiKey, baseUrl } = {}) {
  let cfg;
  try {
    cfg = settings.get();
  } catch {
    throw new Error('Настройки ИИ недоступны — перезапустите приложение');
  }
  const m =
    model != null && String(model).trim() !== '' ? String(model).trim() : String(cfg.tts_model || '').trim();
  if (!m) {
    throw new Error('Модель озвучки не выбрана — откройте «Модели» и выберите её в секции «Модель озвучки»');
  }
  const base = normBase(baseUrl) || ttsBase();
  const key = apiKey ?? getSecret('tts') ?? getSecret('openrouter');
  if (!key) {
    throw new Error(
      'Не задан ключ для озвучки — откройте «Модели» и введите ключ OpenRouter/RouterAI (он используется и для синтеза речи)'
    );
  }
  return { model: m, apiKey: key, baseUrl: base };
}

/** POST {base}/audio/speech с повторами 429/524/529 (backoff 1с/2с). */
async function speechWithRetries(conn, body, { signal, timeoutMs }) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${conn.apiKey}` };
  if (/openrouter\.ai/i.test(conn.baseUrl)) {
    headers['HTTP-Referer'] = 'https://local.kabir-cabinet.app';
    headers['X-Title'] = 'Kabinet Kabira';
  }
  let lastRes = null;
  for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
    try {
      lastRes = await fetchWithTimeout(`${conn.baseUrl}/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
        timeoutMs
      });
    } catch (e) {
      networkError(e); // бросает всегда
    }
    if (lastRes.ok) return lastRes;
    if (!RETRY_STATUSES.has(lastRes.status) || attempt === RETRY_BACKOFF_MS.length) break;
    try {
      await lastRes.arrayBuffer(); // съедаем тело, чтобы соединение не висело
    } catch {
      // тело ошибки не важно
    }
    await sleepWithSignal(RETRY_BACKOFF_MS[attempt], signal);
  }
  await ttsHttpError(lastRes); // бросает всегда
}

/**
 * Синтез речи. Возвращает { format, data (Uint8Array), model, voice, bytes, inputChars }.
 * @param {object} opts
 * @param {string} [opts.model] модель (по умолчанию model_config.tts_model)
 * @param {string} opts.voice голос (зависит от модели; произвольный текст)
 * @param {string} opts.input текст для озвучки
 * @param {string} [opts.format] wav|pcm|mp3|flac|ogg|opus (по умолчанию wav)
 * @param {number} [opts.speed] 0.25..4.0 (по умолчанию 1.0)
 * @param {number|null} [opts.bookId] книга для журнала расхода
 * @param {number} [opts.timeoutMs] собственный таймаут
 * @param {AbortSignal} [opts.signal] отмена
 */
async function synthesize(opts = {}) {
  const conn = resolveTtsConn(opts);
  const voice = String(opts.voice ?? '').trim();
  if (!voice) {
    throw new providers.ProviderError('Не указан голос озвучки — выберите голос или введите его имя вручную');
  }
  const input = String(opts.input ?? '');
  if (!input.trim()) {
    throw new providers.ProviderError('Текст для озвучки пуст — введите текст или выберите фрагмент главы');
  }
  const format = normalizeFormat(opts.format);
  const speed = clampSpeed(opts.speed);
  const timeoutMs =
    Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : input.length > TTS_LONG_INPUT_CHARS
        ? TTS_LONG_TIMEOUT_MS
        : TTS_SAMPLE_TIMEOUT_MS;

  const usage = {
    bookId: opts.bookId ?? null,
    subsystem: 'tts',
    provider: 'openrouter',
    model: conn.model,
    promptTokens: providers.estimateTokens(input),
    completionTokens: 0
  };

  let res;
  try {
    res = await speechWithRetries(
      conn,
      { model: conn.model, voice, input, response_format: format, speed },
      { signal: opts.signal, timeoutMs }
    );
  } catch (e) {
    try {
      settings.logUsage({ ...usage, ok: false });
    } catch {
      // журнал не должен маскировать ошибку синтеза
    }
    throw e;
  }

  let buf;
  try {
    buf = await readAudioResponse(res);
  } catch (e) {
    try {
      settings.logUsage({ ...usage, ok: false });
    } catch {
      // журнал не должен маскировать ошибку чтения ответа
    }
    throw e;
  }
  const detected = sniffAudioFormat(buf) || format;
  try {
    settings.logUsage({ ...usage, ok: true });
  } catch {
    // журнал не должен маскировать результат синтеза
  }
  return {
    format: detected,
    data: new Uint8Array(buf),
    model: conn.model,
    voice,
    bytes: buf.length,
    inputChars: input.length
  };
}

/** Список моделей, способных к синтезу речи (output_modalities: 'speech' или 'audio'). */
async function listTtsModels({ apiKey = undefined, baseUrl = undefined, signal = null } = {}) {
  const base = normBase(baseUrl) || ttsBase();
  const key = apiKey ?? getSecret('tts') ?? getSecret('openrouter');
  const list = await providers.listOpenRouterModels({ baseUrl: base, apiKey: key ?? null, signal });
  // OpenRouter помечает TTS-модели выходной модальностью 'audio', часть
  // OpenAI-совместимых сервисов — 'speech'; принимаем оба варианта. Модели с
  // неизвестными/пустыми модальностями в список не попадают (строгий отбор).
  const isSpeech = (m) =>
    Array.isArray(m.outputModalities) &&
    (m.outputModalities.includes('speech') || m.outputModalities.includes('audio'));
  return list
    .filter(isSpeech)
    .map((m) => ({
      id: m.id,
      name: m.name,
      inputModalities: m.inputModalities || null,
      outputModalities: m.outputModalities || null,
      pricing: m.pricing || { prompt: m.promptPrice, completion: m.completionPrice }
    }));
}

/** Выбор модели озвучки (model_config.tts_model; null — сброс). */
function setTtsModel(modelId) {
  const id = modelId == null || String(modelId).trim() === '' ? null : String(modelId).trim();
  return settings.save({ tts_model: id });
}

/** Настройки источника TTS + наличие ключа (для экрана «Модели»). */
function getTtsSettings() {
  const cfg = settings.get();
  return {
    tts_model: cfg.tts_model ?? null,
    tts_base_url: cfg.tts_base_url ?? null,
    effective_base_url: ttsBase(),
    has_key: !!(getSecret('tts') || getSecret('openrouter'))
  };
}

/** Сохранение настроек источника (только tts_base_url; адрес валидируется). */
function setTtsSettings(data = {}) {
  const patch = {};
  if (data.tts_base_url !== undefined) patch.tts_base_url = data.tts_base_url;
  if (Object.keys(patch).length) settings.save(patch);
  return getTtsSettings();
}

/** Отдельный ключ TTS (пустое значение удаляет; иначе храним 'tts'). */
function saveTtsKey(value) {
  setSecretValue('tts', String(value ?? ''));
  return getTtsSettings();
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('tts:list-models', async (_e, opts) => listTtsModels(opts || {}));
  ipcMain.handle('tts:set-model', (_e, modelId) => setTtsModel(modelId));
  ipcMain.handle('tts:settings', () => getTtsSettings());
  ipcMain.handle('tts:set-settings', (_e, patch) => setTtsSettings(patch || {}));
  ipcMain.handle('tts:save-key', (_e, value) => saveTtsKey(value));
  // Пробный отрывок: ожидает результат (короткий текст — до 30 с).
  ipcMain.handle('tts:sample', async (_e, req) => synthesize({ ...(req || {}), bookId: null }));
}

module.exports = {
  configure,
  registerIpc,
  synthesize,
  listTtsModels,
  setTtsModel,
  getTtsSettings,
  setTtsSettings,
  saveTtsKey,
  ttsBase,
  normalizeFormat,
  clampSpeed,
  sniffAudioFormat,
  TTS_SAMPLE_TIMEOUT_MS,
  TTS_LONG_TIMEOUT_MS,
  DEFAULT_TTS_BASE
};