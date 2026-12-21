'use strict';
// ============================================================================
// Слой ИИ-провайдеров (WP5, ТЗ 4.3; WP9 — план фазы 2 §3):
//  - ЯДРО OpenAI-совместимого протокола (SSE-чат, /models, /embeddings) —
//    используется и для OpenRouter (тонкая обёртка), и для ЛЮБОГО локального/
//    внешнего сервера по адресу (провайдер 'openai': Strata, LM Studio, vLLM,
//    llama.cpp и т.п.; ключ опционален, хранится в secrets как 'openai');
//  - Ollama (собственный протокол: NDJSON, /api/tags, /api/version, /api/embed);
//  - списки моделей; эмбеддинги; проверки доступности.
// Модуль НЕ зависит от Electron — используется тестами (scripts/smoke-ai.mjs,
// scripts/smoke-provider.mjs).
// ============================================================================

const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const OLLAMA_DEFAULT_BASE = 'http://127.0.0.1:11434';

/** Базовый URL OpenRouter (переопределяется в тестах на локальный сервер). */
function orBase(baseUrl) {
  return String(baseUrl || OPENROUTER_BASE).replace(/\/+$/, '');
}

/** Ошибки провайдеров с кодом ответа и текстом тела (для понятных сообщений). */
class ProviderError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.body = body;
  }
}

/** Оценка размера контекста в токенах (грубо: ~2.4 символа на токен для
 *  кириллицы — консервативнее прежних /3; JSON/латиница оценятся с запасом). */
function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / 2.4));
}

async function readErrorBody(res) {
  try {
    const t = await res.text();
    return t.length > 400 ? `${t.slice(0, 400)}…` : t;
  } catch {
    return '';
  }
}

/**
 * Таймаут запроса. WP-E.1: возвращается reset() — сбрасываемый «idle»-таймер:
 * у стримов его обнуляют при каждом полученном чанке, поэтому долгая генерация
 * не обрывается, а затихший движок убивается через ms молчания (инцидент 21.12:
 * движок Strata завис на 3,6 часа — прежний таймер снимался сразу после
 * заголовков, и на чтение тела не действовал вовсе). message — причина abort;
 * для connectionError важно слово «Таймаут» в тексте.
 */
function withTimeout(signal, ms, message) {
  const ctrl = new AbortController();
  const msg = String(message || 'Таймаут запроса');
  let timer = setTimeout(() => ctrl.abort(new Error(msg)), ms);
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(new Error(msg)), ms);
  };
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  return { signal: ctrl.signal, done: () => clearTimeout(timer), reset };
}

// ----------------------------------------------------------------------------
// Ядро OpenAI-совместимого протокола (WP9) + обёртка OpenRouter
// ----------------------------------------------------------------------------

/** Нормализация базового URL (без слэшей на конце). */
function openAIBase(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

/** Понятная ошибка вместо «fetch failed» при недоступном сервере. */
function connectionError(label, e) {
  const raw = String((e && e.message) || e || '');
  if (e && e.name === 'AbortError') return e; // отмена — не «недоступен»
  if (/таймаут/i.test(raw)) return e;
  return new ProviderError(
    `${label} недоступен — проверьте адрес и что сервер запущен (${raw || 'нет ответа'})`,
    { body: raw }
  );
}

/**
 * Список моделей OpenAI-совместимого сервера (GET {base}/models).
 * Если задан apiKey — добавляется Authorization: Bearer (исправление 401 на
 * эндпоинтах, требующих ключ, напр. Strata — WP9). label — имя в ошибках.
 */
async function listOpenAIModels({ baseUrl, apiKey = null, signal, label = 'Сервер' } = {}) {
  if (!baseUrl) throw new ProviderError(`${label}: адрес не задан`);
  const t = withTimeout(signal, 30000);
  try {
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let res;
    try {
      res = await fetch(`${openAIBase(baseUrl)}/models`, { headers, signal: t.signal });
    } catch (e) {
      throw connectionError(label, e);
    }
    if (!res.ok) {
      throw new ProviderError(`${label}: models ${res.status}`, { status: res.status, body: await readErrorBody(res) });
    }
    const json = await res.json();
    return (json.data || []).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      contextLength: m.context_length || null,
      promptPrice: m.pricing?.prompt ?? null,
      completionPrice: m.pricing?.completion ?? null,
      // WP12 (арт-студия): модальности — клиентская фильтрация image-моделей
      // (серверный фильтр output_modalities у RouterAI не работает) и полный
      // прайс для ценников. Поля добавочные — старые потребители не затронуты.
      inputModalities: Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : null,
      outputModalities: Array.isArray(m.architecture?.output_modalities) ? m.architecture.output_modalities : null,
      pricing: m.pricing && typeof m.pricing === 'object' ? m.pricing : null
    }));
  } finally {
    t.done();
  }
}

/**
 * Список моделей OpenRouter. Ключ необязателен, но если передан — уходит в
 * Authorization (раньше не уходил вовсе — 401 на защищённых эндпоинтах, WP9).
 */
async function listOpenRouterModels({ baseUrl, apiKey = null, signal } = {}) {
  return listOpenAIModels({ baseUrl: baseUrl || OPENROUTER_BASE, apiKey, signal, label: 'OpenRouter' });
}

/** Проверка ключа OpenRouter (GET /key с авторизацией). */
async function checkOpenRouterKey({ apiKey, baseUrl, signal } = {}) {
  if (!apiKey) return { ok: false, error: 'Ключ OpenRouter не задан' };
  const t = withTimeout(signal, 15000);
  try {
    const res = await fetch(`${orBase(baseUrl)}/key`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: t.signal
    });
    if (res.status === 401) return { ok: false, error: 'Ключ не принят (401)' };
    if (!res.ok) return { ok: false, error: `OpenRouter: ${res.status}` };
    const json = await res.json().catch(() => ({}));
    return { ok: true, label: json.data?.label || null, usage: json.data?.usage ?? null };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    t.done();
  }
}

/**
 * Проверка OpenAI-совместимого сервера (WP9): GET /models с опциональным ключом.
 * Если /models недоступен (404/405) — минимальный пробный запрос чата.
 * Не бросает исключений: { ok: true, models } | { ok: false, error }.
 */
async function checkOpenAI({ baseUrl, apiKey = null, signal, label = 'Локальный сервер' } = {}) {
  if (!baseUrl) return { ok: false, error: `${label}: адрес не задан` };
  const base = openAIBase(baseUrl);
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const t = withTimeout(signal, 15000);
  try {
    let res;
    try {
      res = await fetch(`${base}/models`, { headers, signal: t.signal });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { ok: false, error: `${label} недоступен — проверьте адрес и что сервер запущен` };
    }
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      const count = Array.isArray(json.data) ? json.data.length : null;
      return { ok: true, models: count };
    }
    if (res.status === 401) {
      return { ok: false, error: `${label}: ключ не принят сервером (401) — проверьте настройки подключения` };
    }
    if (res.status === 404 || res.status === 405) {
      // Нет /models — пробуем минимальный запрос чата (max_tokens: 1).
      const res2 = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ model: 'ping', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
        signal: t.signal
      }).catch(() => null);
      if (res2 && res2.ok) return { ok: true, models: null, note: '/models недоступен — сервер ответил на запрос чата' };
      return { ok: false, error: `${label}: /models недоступен (${res.status}), проверка чата тоже не удалась` };
    }
    return { ok: false, error: `${label}: ${res.status}` };
  } catch (e) {
    if (e && /таймаут/i.test(String(e.message || ''))) return { ok: false, error: 'Проверка сервера не завершилась за отведённое время' };
    return { ok: false, error: `${label} недоступен — проверьте адрес и что сервер запущен` };
  } finally {
    t.done();
  }
}

/**
 * Эмбеддинги OpenAI-совместимого сервера (POST {base}/embeddings).
 * Для провайдера 'openai' ключ опционален; label — имя в ошибках.
 */
async function openAIEmbed({ baseUrl, apiKey = null, model, texts, signal, label = 'Сервер' } = {}) {
  if (!baseUrl) throw new ProviderError(`${label}: адрес не задан`);
  if (!model) throw new ProviderError(`${label}: модель эмбеддингов не задана`);
  const t = withTimeout(signal, 60000);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let res;
    try {
      res = await fetch(`${openAIBase(baseUrl)}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: texts }),
        signal: t.signal
      });
    } catch (e) {
      throw connectionError(label, e);
    }
    if (!res.ok) {
      throw new ProviderError(`${label} embeddings: ${res.status}`, { status: res.status, body: await readErrorBody(res) });
    }
    const json = await res.json();
    const rows = (json.data || []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return rows.map((r) => r.embedding);
  } finally {
    t.done();
  }
}

/** Эмбеддинги OpenRouter (ключ обязателен — проверяет обёртка). */
async function openRouterEmbed(opts) {
  if (!opts?.apiKey) throw new ProviderError('Не задан ключ OpenRouter');
  return openAIEmbed({ ...opts, label: 'OpenRouter' });
}

/**
 * Ядро стриминга чата OpenAI-совместимого протокола (SSE, POST {base}/chat/completions).
 * Используется и для OpenRouter (атрибуция, usage, reasoning), и для любых
 * локальных/внешних серверов (провайдер 'openai').
 * @param {object} o {baseUrl, apiKey?, model, messages, temperature?, reasoningLevel?, signal?,
 *                    label?, attribution?, includeUsage?, withReasoning?, idleTimeoutMs?}
 * @param {(delta: string) => void} onChunk
 * @returns {Promise<{content: string, promptTokens: number|null, completionTokens: number|null}>}
 */
async function openAIChatStream(opts, onChunk) {
  const {
    baseUrl,
    apiKey = null,
    model,
    messages,
    temperature,
    reasoningLevel,
    signal,
    maxTokens = null,      // жёсткий лимит длины ответа (токены) — WP-C
    idleTimeoutMs = null,  // порог молчания стрима (мс); по умолчанию 600 с — WP-E.1
    label = 'Сервер',
    attribution = false,   // заголовки OpenRouter (HTTP-Referer, X-Title)
    includeUsage = false,  // тело usage: {include: true} (OpenRouter)
    withReasoning = false  // reasoning.effort + повтор без него при 400 (OpenRouter и локальный сервер)
  } = opts || {};

  if (!model) throw new ProviderError(`${label}: модель не задана`);
  const body = { model, messages, stream: true };
  if (typeof temperature === 'number') body.temperature = temperature;
  if (typeof maxTokens === 'number' && maxTokens > 0) body.max_tokens = maxTokens;
  if (includeUsage) body.usage = { include: true };
  if (withReasoning && reasoningLevel && reasoningLevel !== 'medium') body.reasoning = { effort: reasoningLevel };

  // WP-E.1: таймер покрывает ВЕСЬ запрос (fetch + чтение тела) и является
  // «idle»-таймером: обнуляется при каждом полученном чанке. Раньше он снимался
  // сразу после заголовков (.finally(t.done)), и на чтение тела таймаута не было
  // вовсе — зависший движок останавливал импорт на 3,6 часа (инцидент 21.12),
  // пока сервер сам не убивал движок. 600 с — как у Ollama: локальная генерация
  // на больших книгах может быть долгой (WP-C), но пауза между чанками больше
  // порога означает, что движок молчит.
  const idleMs = typeof idleTimeoutMs === 'number' && idleTimeoutMs > 0 ? idleTimeoutMs : 600000;
  const t = withTimeout(signal, idleMs, `Таймаут запроса: сервер молчит ${Math.round(idleMs / 1000)} с — запрос прерван`);
  const doFetch = (b) => {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (attribution) {
      headers['HTTP-Referer'] = 'https://local.kabir-cabinet.app';
      // Значения заголовков HTTP — только латиница: кириллица вызывает
      // ошибку «Cannot convert argument to a ByteString» в fetch/undici.
      headers['X-Title'] = 'Kabinet Kabira';
    }
    return fetch(`${openAIBase(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(b),
      signal: t.signal
    });
  };

  let content = '';
  let promptTokens = null;
  let completionTokens = null;
  let buffer = '';
  const decoder = new TextDecoder();
  try {
    let res;
    try {
      res = await doFetch(body);
    } catch (e) {
      throw connectionError(label, e);
    }
    // Некоторые модели не принимают reasoning — повторяем без него.
    if (!res.ok && res.status === 400 && body.reasoning) {
      const errBody = await readErrorBody(res);
      if (/reasoning/i.test(errBody)) {
        delete body.reasoning;
        res = await doFetch(body);
      }
    }
    if (!res.ok) {
      const errBody = await readErrorBody(res);
      let msg;
      if (res.status === 401) {
        msg = attribution
          ? 'Ключ OpenRouter недействителен — проверьте его в настройках подключения'
          : `${label}: ключ не принят сервером (401) — проверьте настройки подключения`;
      } else if (res.status === 402 && attribution) {
        msg = 'Недостаточно средств на балансе OpenRouter';
      } else if (res.status === 429) {
        msg = attribution
          ? 'Слишком много запросов к OpenRouter — повторите позже'
          : `${label}: слишком много запросов (429) — повторите позже`;
      } else {
        msg = `${label}: ошибка ${res.status}`;
      }
      throw new ProviderError(msg, { status: res.status, body: errBody });
    }

    for await (const chunk of res.body) {
      t.reset(); // WP-E.1: движок жив — байты приходят, idle-таймер обнуляется
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let j;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (j.error) throw new ProviderError(j.error.message || `${label}: ошибка`, { body: JSON.stringify(j.error) });
        const delta = j.choices?.[0]?.delta?.content;
        if (delta) {
          content += delta;
          onChunk(delta);
        }
        if (j.usage) {
          promptTokens = j.usage.prompt_tokens ?? promptTokens;
          completionTokens = j.usage.completion_tokens ?? completionTokens;
        }
      }
    }
    return { content, promptTokens, completionTokens };
  } finally {
    t.done();
  }
}

/**
 * Стриминг чата OpenRouter (SSE). Тонкая обёртка над ядром: ключ обязателен,
 * заголовки атрибуции, usage: {include: true}, reasoning.effort с повтором.
 */
async function openRouterChatStream(opts, onChunk) {
  if (!opts?.apiKey) throw new ProviderError('Не задан ключ OpenRouter (Настройки → Подключение)');
  return openAIChatStream(
    { ...opts, label: 'OpenRouter', attribution: true, includeUsage: true, withReasoning: true },
    onChunk
  );
}

// ----------------------------------------------------------------------------
// Ollama
// ----------------------------------------------------------------------------

function ollamaBase(baseUrl) {
  return String(baseUrl || OLLAMA_DEFAULT_BASE).replace(/\/+$/, '');
}

/** Список локальных моделей Ollama (GET /api/tags). */
async function listOllamaModels({ baseUrl, signal } = {}) {
  const t = withTimeout(signal, 8000);
  try {
    const res = await fetch(`${ollamaBase(baseUrl)}/api/tags`, { signal: t.signal });
    if (!res.ok) throw new ProviderError(`Ollama: tags ${res.status}`, { status: res.status });
    const json = await res.json();
    return (json.models || []).map((m) => ({ id: m.name, name: m.name, sizeBytes: m.size || null }));
  } finally {
    t.done();
  }
}

/** Проверка доступности Ollama (GET /api/version). */
async function checkOllama({ baseUrl, signal } = {}) {
  const t = withTimeout(signal, 5000);
  try {
    const res = await fetch(`${ollamaBase(baseUrl)}/api/version`, { signal: t.signal });
    if (!res.ok) return { ok: false, error: `Ollama: ${res.status}` };
    const json = await res.json().catch(() => ({}));
    return { ok: true, version: json.version || null };
  } catch (e) {
    return { ok: false, error: 'Ollama недоступна — запустите Ollama (команда: ollama serve)' };
  } finally {
    t.done();
  }
}

/** Эмбеддинги Ollama: /api/embed, при 404 — поштучный /api/embeddings. */
async function ollamaEmbed({ baseUrl, model, texts, signal } = {}) {
  const base = ollamaBase(baseUrl);
  const t = withTimeout(signal, 120000);
  try {
    const res = await fetch(`${base}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: t.signal
    });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.embeddings)) return json.embeddings;
      throw new ProviderError('Ollama embed: неожиданный ответ', { body: JSON.stringify(json).slice(0, 200) });
    }
    if (res.status === 404) {
      // Старый API: /api/embeddings (один prompt за раз)
      const out = [];
      for (const text of texts) {
        const r2 = await fetch(`${base}/api/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt: text }),
          signal: t.signal
        });
        if (!r2.ok) throw new ProviderError(`Ollama embeddings: ${r2.status}`, { status: r2.status, body: await readErrorBody(r2) });
        const j2 = await r2.json();
        out.push(j2.embedding);
      }
      return out;
    }
    throw new ProviderError(`Ollama embed: ${res.status}`, { status: res.status, body: await readErrorBody(res) });
  } finally {
    t.done();
  }
}

/**
 * Стриминг чата Ollama (NDJSON, POST /api/chat).
 * @param {object} o {baseUrl?, model, messages, options?, signal?}
 * @param {(delta: string) => void} onChunk
 */
async function ollamaChatStream({ baseUrl, model, messages, options, maxTokens, signal, idleTimeoutMs }, onChunk) {
  // Локальная генерация может быть долгой (WP-C). WP-E.1: таймер «idle» — покрывает
  // весь запрос и обнуляется при каждом чанке; затихший сервер убивается через
  // idleMs молчания (раньше он снимался после заголовков и на чтение тела не действовал).
  const idleMs = typeof idleTimeoutMs === 'number' && idleTimeoutMs > 0 ? idleTimeoutMs : 600000;
  const t = withTimeout(signal, idleMs, `Таймаут запроса: сервер молчит ${Math.round(idleMs / 1000)} с — запрос прерван`);
  // Жёсткий лимит длины ответа (WP-C): max_tokens → num_predict Ollama.
  const ollamaOptions = { ...(options || {}) };
  if (typeof maxTokens === 'number' && maxTokens > 0 && !ollamaOptions.num_predict) {
    ollamaOptions.num_predict = maxTokens;
  }
  let content = '';
  let promptTokens = null;
  let completionTokens = null;
  let buffer = '';
  const decoder = new TextDecoder();
  try {
    let res;
    try {
      res = await fetch(`${ollamaBase(baseUrl)}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          ...(Object.keys(ollamaOptions).length > 0 ? { options: ollamaOptions } : {})
        }),
        signal: t.signal
      });
    } catch (e) {
      // Отмена пользователем или таймаут — не «провайдер недоступен», пробрасываем как есть.
      if (t.signal.aborted) throw e;
      throw new ProviderError('Ollama недоступна — проверьте, что сервер запущен (ollama serve)');
    }
    if (!res.ok) {
      const body = await readErrorBody(res);
      let msg = `Ollama: ошибка ${res.status}`;
      if (/model.*not found/i.test(body)) msg = `Модель «${model}» не найдена в Ollama — выполните: ollama pull ${model}`;
      throw new ProviderError(msg, { status: res.status, body });
    }

    for await (const chunk of res.body) {
      t.reset(); // WP-E.1: сервер жив — байты приходят
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j.error) throw new ProviderError(j.error);
        const delta = j.message?.content;
        if (delta) {
          content += delta;
          onChunk(delta);
        }
        if (j.done) {
          promptTokens = j.prompt_eval_count ?? promptTokens;
          completionTokens = j.eval_count ?? completionTokens;
        }
      }
    }
    return { content, promptTokens, completionTokens };
  } finally {
    t.done();
  }
}

// ----------------------------------------------------------------------------
// Единая точка входа
// ----------------------------------------------------------------------------

/**
 * Стриминг чата через выбранного провайдера.
 * @param {object} o {provider: 'openrouter'|'ollama'|'openai', apiKey?, baseUrl?, model,
 *                    messages, temperature?, reasoningLevel?, signal?}
 * @param {(delta: string) => void} onChunk
 */
async function chatStream({ provider, ...rest }, onChunk) {
  if (provider === 'openrouter') return openRouterChatStream(rest, onChunk);
  if (provider === 'ollama') return ollamaChatStream(rest, onChunk);
  // 'openai' — любой OpenAI-совместимый сервер (WP9): без атрибуции/usage.
  // WP-AB (21.12.2026): reasoning.effort теперь отправляется и сюда — уровень
  // ризонинга из настроек должен доходить до локального Strata (иначе
  // настройка для reduce фактически не работала). Если сервер ответит 400 с
  // 'reasoning' в теле ошибки — ядро повторит запрос без reasoning (см. выше).
  if (provider === 'openai') {
    return openAIChatStream({ withReasoning: true, includeUsage: false, ...rest, label: 'Локальный сервер' }, onChunk);
  }
  throw new ProviderError(`Неизвестный провайдер: ${provider}`);
}

/** Эмбеддинги через выбранного провайдера. */
async function embed({ provider, apiKey, baseUrl, model, texts, signal } = {}) {
  if (provider === 'openrouter') return openRouterEmbed({ apiKey, baseUrl, model, texts, signal });
  if (provider === 'ollama') return ollamaEmbed({ baseUrl, model, texts, signal });
  if (provider === 'openai') return openAIEmbed({ apiKey, baseUrl, model, texts, signal, label: 'Локальный сервер' });
  throw new ProviderError(`Неизвестный провайдер: ${provider}`);
}

module.exports = {
  ProviderError,
  estimateTokens,
  OPENROUTER_BASE,
  OLLAMA_DEFAULT_BASE,
  listOpenAIModels,
  listOpenRouterModels,
  checkOpenRouterKey,
  checkOpenAI,
  listOllamaModels,
  checkOllama,
  chatStream,
  embed,
  openAIChatStream,
  openRouterChatStream,
  openAIEmbed,
  openRouterEmbed,
  ollamaEmbed
};