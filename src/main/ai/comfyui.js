'use strict';
// ============================================================================
// Локальная генерация изображений — адаптер ComfyUI (бэклог §11 п.3,
// ТЗ решение №12: локальный генератор ComfyUI/A1111 реализован 22.12.2026).
//
// Выбран ComfyUI (портативная сборка, F:\ComfyUI) + кастомный узел
// ComfyUI-GGUF (city96): модель FLUX.1-schnell в GGUF-квантах лежит в
// F:\AI GGUF Models и подключается через extra_model_paths.yaml.
//
// Контракт ComfyUI (см. также ИССЛЕДОВАНИЕ_image_api.md §6):
//   * health-check:        GET  {base}/system_stats
//   * список узлов:        GET  {base}/object_info/{NodeClass}
//   * запуск workflow:     POST {base}/prompt  {client_id, prompt: <workflow>}
//                          → {prompt_id}; ошибки валидации — HTTP 400 с
//                          {error:{type,message}, node_errors:{…}}
//   * ожидание:            GET  {base}/history/{prompt_id} — пустой объект,
//                          пока идёт расчёт; после — {<id>: {outputs:{…},
//                          status:{completed, status_str}}}
//   * скачивание:          GET  {base}/view?filename=…&subfolder=…&type=output
//   * прерывание:          POST {base}/interrupt (best-effort при отмене)
//
// Workflow — txt2img FLUX.1 (GGUF-узлы ComfyUI-GGUF):
//   UnetLoaderGGUF → DualCLIPLoaderGGUF (clip_l + t5xxl, type=flux) →
//   VAELoader (ae.safetensors) → CLIPTextEncode ×2 → EmptySD3LatentImage →
//   KSampler (euler/simple, cfg=1.0 — schnell без guidance) → VAEDecode →
//   SaveImage. Пропорции приложения: 1:1 → 1024×1024, 3:2 → 1152×768,
//   2:3 → 768×1152 (кратны 16 — требование латента FLUX).
//
// Принципы (как в остальных модулях ai/):
//   * нет Electron на импорте — модуль работает в smoke-тестах (node-скрипты);
//   * все ошибки — на русском, с подсказкой что делать;
//   * отмена через внешний AbortSignal (плюс best-effort POST /interrupt);
//   * таймаут по умолчанию 300 с: первый запуск грузит модель в VRAM.
// ============================================================================

/** Адрес ComfyUI по умолчанию (портативная сборка слушает 127.0.0.1:8188). */
const DEFAULT_BASE = 'http://127.0.0.1:8188';

/** Идентификатор клиента для ComfyUI (логи/очереди). */
const CLIENT_ID = 'kabir-cabinet';

/** Таймаут одиночного HTTP-запроса к серверу (мс). */
const REQUEST_TIMEOUT_MS = 20000;

/** Таймаут ожидания генерации (мс): первый запуск — загрузка модели в VRAM. */
const GENERATE_TIMEOUT_MS = 300000;

/** Интервал опроса /history (мс). */
const POLL_INTERVAL_MS = 1000;

/** Пропорции приложения → размеры FLUX (кратны 16). */
const RATIO_SIZES = {
  '1:1': { width: 1024, height: 1024 },
  '3:2': { width: 1152, height: 768 },
  '2:3': { width: 768, height: 1152 }
};

/** Шаги по умолчанию для FLUX.1-schnell (4 шага, без guidance). */
const DEFAULT_STEPS = 4;
const MIN_STEPS = 1;
const MAX_STEPS = 50;

// ---------------------------------------------------------------------------
// Вспомогательное
// ---------------------------------------------------------------------------

/** Нормализация базового URL (без слэшей на конце; пустое → null). */
function normBase(value) {
  const s = String(value || '').trim().replace(/\/+$/, '');
  return s || null;
}

/** Пропорция → {width, height}; неизвестная → 1:1. */
function ratioToSize(ratio) {
  const r = String(ratio || '').trim();
  return RATIO_SIZES[r] || RATIO_SIZES['1:1'];
}

/** Число шагов: клампинг 1…50, нецелое → default. */
function normalizeSteps(value, fallback = DEFAULT_STEPS) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_STEPS, Math.max(MIN_STEPS, n));
}

/** Определение типа изображения по «магическим» байтам (зеркало images.js). */
function sniffMediaType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function isCancellation(e) {
  if (!e) return false;
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  return /отмен/i.test(String(e.message || ''));
}

/** fetch с объединённым сигналом (отмена пользователя) и таймаутом. */
async function fetchWithTimeout(url, { method = 'GET', headers = {}, body = null, signal = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    ctrl.abort(new Error('Таймаут запроса к серверу ComfyUI'));
  }, timeoutMs);
  const onAbort = () => ctrl.abort(new Error('Генерация отменена'));
  if (signal) {
    if (signal.aborted) ctrl.abort(new Error('Генерация отменена'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { method, headers, body, signal: ctrl.signal });
  } catch (e) {
    if (isCancellation(e)) throw e;
    if (/таймаут/i.test(String((e && e.message) || ''))) {
      throw new Error('Таймаут запроса к серверу ComfyUI');
    }
    throw new Error(
      `Сервер ComfyUI недоступен по адресу ${url.replace(/\/(system_stats|prompt|history|view|object_info|interrupt).*$/, '')} — ` +
      'проверьте, что ComfyUI запущен (ярлык «ЗАПУСК_ComfyUI» в папке F:\\ComfyUI) и адрес указан верно ' +
      `(${String((e && e.message) || e)})`
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** Ответ → текст (обрезанный) для сообщений об ошибках. */
async function readText(res) {
  try {
    const t = await res.text();
    return t.length > 300 ? `${t.slice(0, 300)}…` : t;
  } catch {
    return '';
  }
}

/** Ошибка HTTP ComfyUI → понятное сообщение на русском. */
async function httpError(res, what) {
  const body = await readText(res);
  let detail = '';
  try {
    const j = JSON.parse(body);
    if (j && j.error && j.error.message) detail = String(j.error.message);
    else if (j && j.node_errors) detail = JSON.stringify(j.node_errors).slice(0, 200);
  } catch {
    // тело не JSON — используем как есть
  }
  if (res.status === 400) {
    throw new Error(
      `Сервер ComfyUI отклонил запрос (${what}) — проверьте установленные модели и кастомный узел ComfyUI-GGUF` +
      (detail ? `: ${detail}` : body ? `: ${body}` : '')
    );
  }
  if (res.status === 404) {
    throw new Error(`Сервер ComfyUI не нашёл ресурс (${what}, 404) — возможно, сервер выключен или это не ComfyUI`);
  }
  if (res.status >= 500) {
    throw new Error(`Сервер ComfyUI временно недоступен (${what}, ${res.status}) — посмотрите окно ComfyUI и попробуйте снова`);
  }
  throw new Error(`Сервер ComfyUI ответил ошибкой ${res.status} (${what})${body ? `: ${body}` : ''}`);
}

// ---------------------------------------------------------------------------
// Публичные функции
// ---------------------------------------------------------------------------

/**
 * Проверка соединения: GET /system_stats.
 * @returns {Promise<{ok: true, version: string|null, devices: Array}>}
 */
async function checkServer(baseUrl, { signal = null } = {}) {
  const base = normBase(baseUrl) || DEFAULT_BASE;
  let res;
  try {
    res = await fetchWithTimeout(`${base}/system_stats`, { signal });
  } catch (e) {
    throw e; // fetchWithTimeout уже вернул русскую ошибку
  }
  if (!res.ok) await httpError(res, 'system_stats');
  let json = {};
  try {
    json = await res.json();
  } catch {
    // не JSON — сервер отвечает, но не как ComfyUI
  }
  const devices = Array.isArray(json && json.devices) ? json.devices : [];
  const gpu = devices.find((d) => /cuda/i.test(String(d && d.type))) || devices[0] || null;
  return {
    ok: true,
    version: String((json && (json.system?.comfyui_version ?? json.comfyui_version)) || '') || null,
    device: gpu ? String(gpu.name || '') || null : null,
    vramTotalMb: gpu && Number.isFinite(Number(gpu.vram_total)) ? Math.round(Number(gpu.vram_total) / 1048576) : null
  };
}

/**
 * Список установленных моделей через /object_info узлов-загрузчиков.
 * Возвращает {unets, clips, vaes, ggufInstalled}. Если UnetLoaderGGUF не
 * существует — кастомный узел ComfyUI-GGUF не установлен (ggufInstalled=false).
 */
async function listLocalModels(baseUrl, { signal = null } = {}) {
  const base = normBase(baseUrl) || DEFAULT_BASE;
  const getObjectInfo = async (nodeClass) => {
    let res;
    try {
      res = await fetchWithTimeout(`${base}/object_info/${encodeURIComponent(nodeClass)}`, { signal });
    } catch (e) {
      // Сервер недоступен/таймаут — пробрасываем русскую ошибку (иначе
      // «сервер выключен» выглядел бы как «не установлен ComfyUI-GGUF»);
      // 404 (узла нет) обрабатывается ниже через res.ok.
      throw e;
    }
    if (!res.ok) return null;
    try {
      return await res.json();
    } catch {
      return null;
    }
  };
  const firstOptionList = (info, inputName) => {
    // /object_info/<Node> → {<Node>: {input: {required: {<input>: [[options,…], …]}}}
    const node = info && info[Object.keys(info)[0]];
    const req = node && node.input && node.input.required;
    const spec = req && req[inputName];
    if (!Array.isArray(spec) || !Array.isArray(spec[0])) return [];
    return spec[0].map((v) => String(v));
  };

  const [unetInfo, dualClipInfo, vaeInfo] = await Promise.all([
    getObjectInfo('UnetLoaderGGUF'),
    getObjectInfo('DualCLIPLoaderGGUF'),
    getObjectInfo('VAELoader')
  ]);
  const ggufInstalled = Boolean(unetInfo && dualClipInfo);
  return {
    ggufInstalled,
    unets: unetInfo ? firstOptionList(unetInfo, 'unet_name') : [],
    clips: dualClipInfo ? firstOptionList(dualClipInfo, 'clip_name1').concat(firstOptionList(dualClipInfo, 'clip_name2')) : [],
    vaes: vaeInfo ? firstOptionList(vaeInfo, 'vae_name') : []
  };
}

/**
 * Собрать workflow txt2img FLUX (GGUF-узлы). Узлы и входы проверены по
 * /object_info запущенного сервера (ComfyUI v0.49 + ComfyUI-GGUF).
 */
function buildWorkflow({ unetName, clipName1, clipName2, vaeName, promptText, width, height, steps, seed }) {
  return {
    '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName } },
    '2': { class_type: 'DualCLIPLoaderGGUF', inputs: { clip_name1: clipName1, clip_name2: clipName2, type: 'flux' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: vaeName } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(promptText || '') } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: '' } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
        seed: Number.isFinite(seed) ? seed : Math.floor(Math.random() * 2 ** 31),
        steps: normalizeSteps(steps),
        cfg: 1.0,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1.0
      }
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'kabir', images: ['8', 0] } }
  };
}

/** Best-effort: попросить сервер прервать текущий расчёт (освободить GPU). */
async function interrupt(base, signal = null) {
  try {
    await fetchWithTimeout(`${base}/interrupt`, { method: 'POST', signal, timeoutMs: 5000 });
  } catch {
    // сервер может быть уже недоступен — это не ошибка отмены
  }
}

/**
 * Локальная генерация одного изображения.
 *
 * @param {object} opts
 *   baseUrl    — адрес ComfyUI (пусто → DEFAULT_BASE);
 *   promptText — итоговый промпт (база + суффикс стиля, собирается вызывающим);
 *   ratio      — '1:1' | '3:2' | '2:3';
 *   steps      — число шагов (клампится 1…50, по умолчанию 4);
 *   seed       — необязательное зерно;
 *   unetName/clipName1/clipName2/vaeName — переопределение имён файлов;
 *     по умолчанию берётся первая установленная модель каждого типа;
 *   signal     — внешний AbortSignal;
 *   onPhase    — ({phase, text}) — прогресс для окна;
 *   timeoutMs  — таймаут ожидания генерации (по умолчанию 300 с).
 * @returns {Promise<{buf, mediaType, promptId, filename, unetName, steps, width, height}>}
 */
async function generateLocalImage(opts = {}) {
  const {
    baseUrl = null,
    promptText = '',
    ratio = '1:1',
    steps = DEFAULT_STEPS,
    seed = undefined,
    unetName = null,
    clipName1 = null,
    clipName2 = null,
    vaeName = null,
    signal = null,
    onPhase = null,
    timeoutMs = GENERATE_TIMEOUT_MS
  } = opts;

  const base = normBase(baseUrl) || DEFAULT_BASE;
  const text = String(promptText || '').trim();
  if (!text) throw new Error('Пустое описание — введите описание изображения');
  const size = ratioToSize(ratio);
  const stepCount = normalizeSteps(steps);
  const phase = (p, t) => {
    if (typeof onPhase === 'function') {
      try { onPhase({ phase: p, text: t }); } catch { /* окно могло закрыться */ }
    }
  };

  // 1. Имена моделей: явные или первые установленные (один запрос object_info).
  phase('resolve', 'Определяю установленные модели ComfyUI…');
  const models = await listLocalModels(base, { signal });
  if (!models.ggufInstalled) {
    throw new Error(
      'На сервере ComfyUI не найден кастомный узел ComfyUI-GGUF — без него GGUF-модели не загружаются. ' +
      'Установите узел в F:\\ComfyUI\\ComfyUI\\custom_nodes\\ComfyUI-GGUF и перезапустите ComfyUI'
    );
  }
  const unet = unetName || models.unets[0];
  if (!unet) {
    throw new Error(
      'На сервере ComfyUI не найдено ни одной GGUF-модели (models/unet). ' +
      'Положите файл .gguf в F:\\AI GGUF Models\\unet (или в ComfyUI\\models\\unet) и перезапустите сервер'
    );
  }
  const clip1 = clipName1 || models.clips.find((c) => /clip[_-]?l/i.test(c)) || models.clips[0];
  const clip2 = clipName2 || models.clips.find((c) => /t5/i.test(c) && c !== clip1) || models.clips[1];
  // VAE: для FLUX нужен именно ae.safetensors — в списке VAELoader могут быть
  // встроенные taesdxl/taesd/taef1 (для других архитектур), их не берём.
  const vae =
    vaeName ||
    models.vaes.find((v) => /^ae\.(safetensors|sft|ckpt|pth|bin)$/i.test(v)) ||
    models.vaes[0];
  if (!clip1 || !clip2 || !vae) {
    throw new Error(
      'На сервере ComfyUI не хватает файлов для генерации: нужны clip_l и t5xxl (models/clip) и VAE ae.safetensors (models/vae). ' +
      `Найдено: clip — ${models.clips.length}, vae — ${models.vaes.length}`
    );
  }

  // 2. Отправка workflow.
  phase('request', 'Отправляю запрос в ComfyUI…');
  const workflow = buildWorkflow({
    unetName: unet,
    clipName1: clip1,
    clipName2: clip2,
    vaeName: vae,
    promptText: text,
    width: size.width,
    height: size.height,
    steps: stepCount,
    seed
  });
  let promptId = null;
  {
    let res;
    try {
      res = await fetchWithTimeout(`${base}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: CLIENT_ID, prompt: workflow }),
        signal
      });
    } catch (e) {
      if (isCancellation(e)) throw e;
      throw e;
    }
    if (!res.ok) await httpError(res, 'запуск генерации');
    let json = {};
    try {
      json = await res.json();
    } catch {
      throw new Error('Сервер ComfyUI вернул ответ без корректного JSON при запуске генерации');
    }
    promptId = json && json.prompt_id ? String(json.prompt_id) : null;
    if (!promptId) {
      throw new Error('Сервер ComfyUI не вернул идентификатор задачи (prompt_id) — посмотрите окно ComfyUI');
    }
  }

  // 3. Ожидание завершения: опрос /history/{prompt_id}.
  phase('generate', `Локальная генерация (${stepCount} ${stepCount === 1 ? 'шаг' : stepCount < 5 ? 'шага' : 'шагов'}, ${size.width}×${size.height})…`);
  const deadline = Date.now() + timeoutMs;
  let outputs = null;
  for (;;) {
    if (signal && signal.aborted) {
      await interrupt(base);
      throw new Error('Генерация отменена');
    }
    if (Date.now() > deadline) {
      await interrupt(base);
      throw new Error(
        `Таймаут локальной генерации (${Math.round(timeoutMs / 1000)} секунд) — возможно, сервер не успевает; ` +
        'попробуйте ещё раз или уменьшите число шагов'
      );
    }
    let res;
    try {
      res = await fetchWithTimeout(`${base}/history/${encodeURIComponent(promptId)}`, { signal });
    } catch (e) {
      if (isCancellation(e)) {
        await interrupt(base);
        throw e;
      }
      throw e;
    }
    if (!res.ok) await httpError(res, 'проверка хода генерации');
    let json = {};
    try {
      json = await res.json();
    } catch {
      json = {};
    }
    const entry = json && json[promptId];
    if (entry) {
      const status = entry.status || {};
      if (status.completed) {
        outputs = (entry.outputs && entry.outputs['9'] && entry.outputs['9'].images) || null;
        if (!outputs || !outputs.length) {
          throw new Error(
            'Генерация завершилась без изображения — посмотрите окно ComfyUI (возможно, не хватает памяти или не найден файл модели)'
          );
        }
        break;
      }
      if (status.status_str === 'error' || status.status_str === 'cancelled') {
        await interrupt(base);
        const errInfo = status.messages ? JSON.stringify(status.messages).slice(0, 200) : '';
        throw new Error(
          `ComfyUI сообщил об ошибке генерации (${status.status_str})${errInfo ? `: ${errInfo}` : ''} — ` +
          'проверьте установленные модели и окно ComfyUI'
        );
      }
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }

  // 4. Скачивание байтов изображения.
  const img = outputs[0];
  const filename = String(img.filename || '');
  const subfolder = String(img.subfolder || '');
  const type = String(img.type || 'output');
  phase('download', 'Скачиваю изображение…');
  const viewUrl =
    `${base}/view?filename=${encodeURIComponent(filename)}` +
    `&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}`;
  let res;
  try {
    res = await fetchWithTimeout(viewUrl, { signal, timeoutMs: 60000 });
  } catch (e) {
    if (isCancellation(e)) throw e;
    throw new Error(`Не удалось скачать изображение с сервера ComfyUI: ${String((e && e.message) || e)}`);
  }
  if (!res.ok) await httpError(res, 'скачивание изображения');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('Сервер ComfyUI вернул пустое изображение');
  const mediaType = sniffMediaType(buf) || 'image/png';

  phase('save', 'Сохраняю изображение…');
  return {
    buf,
    mediaType,
    promptId,
    filename,
    unetName: unet,
    clipName1: clip1,
    clipName2: clip2,
    vaeName: vae,
    steps: stepCount,
    width: size.width,
    height: size.height
  };
}

module.exports = {
  DEFAULT_BASE,
  DEFAULT_STEPS,
  MIN_STEPS,
  MAX_STEPS,
  RATIO_SIZES,
  normBase,
  ratioToSize,
  normalizeSteps,
  buildWorkflow,
  checkServer,
  listLocalModels,
  generateLocalImage,
  interrupt
};