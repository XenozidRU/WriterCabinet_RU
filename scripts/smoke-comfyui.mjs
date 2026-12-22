// ============================================================================
// Самопроверка локальной генерации изображений (ComfyUI, 22.12.2026 —
// бэклог §11 п.3). Поднимает локальный mock-сервер ComfyUI (GET /system_stats,
// GET /object_info/<Node>, POST /prompt, GET /history/<id>, GET /view,
// POST /interrupt) и временную БД со схемой v8. Проверяет:
//   • утилиты: normBase, ratioToSize (1:1/3:2/2:3 + фолбэк), normalizeSteps
//     (клампинг 1…50, нецелое → 4), buildWorkflow (узлы FLUX GGUF, cfg=1.0,
//     EmptySD3LatentImage, SaveImage 'kabir');
//   • checkServer: версия/устройство/VRAM; сервер выключен → русская ошибка
//     с подсказкой про ярлык «ЗАПУСК_ComfyUI»;
//   • listLocalModels: списки unet/clip/vae; нет ComfyUI-GGUF → ggufInstalled
//     false; нет GGUF-файлов → пустой список;
//   • generateLocalImage: успех (PNG-байты, workflow на сервере: текст промпта,
//     размер по пропорции, шаги, client_id), переопределение модели, 400 →
//     «отклонил запрос», нет узла/моделей/clip+vae → понятные ошибки,
//     таймаут → «Таймаут локальной генерации» + /interrupt, отмена сигналом →
//     «Генерация отменена» + /interrupt, пустой промпт;
//   • настройки: image_source/image_local_url/image_local_steps/
//     image_local_model — дефолты, round-trip, валидация, save()/get();
//   • images.js: studioGenerate с источником 'local' — файл в assets/, запись
//     image_asset, ai_usage provider='comfyui' ok=1; персонаж идёт ТЕКСТОМ
//     (портрет не используется как референс); ошибка пишется в журнал ok=0;
//   • перевод описания (22.12.2026 — FLUX понимает только английский): mock
//     текстового сервера (SSE /v1/chat/completions); в ComfyUI уходит перевод;
//     в image_asset хранится русское описание; расход перевода в ai_usage;
//     промпт без кириллицы — без запроса к текстовому серверу; кириллица в
//     ответе — повторная попытка; эхо инструк шаблона («RULES: …») — повторная
//     попытка, а при повторе ошибка; ошибка текстового сервера — понятная
//     ошибка и журнал ok=0; текстовая модель не выбрана — ошибка с подсказкой;
//   • IPC: каналы images:presets (imageSource/imageLocalUrl) и
//     images:local-check зарегистрированы и работают.
// Запуск: npm run smoke-comfyui
// ============================================================================

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaFile = path.join(root, 'schema', 'library.sql');
if (!fs.existsSync(schemaFile)) {
  console.error('Схема не найдена:', schemaFile, '— выполните npm run sync-schema');
  process.exit(1);
}

const dbMod = require('../src/main/db.js');
const settings = require('../src/main/ai/settings.js');
const comfyui = require('../src/main/ai/comfyui.js');
const images = require('../src/main/ai/images.js');
const promptsMod = require('../src/main/prompts.js');

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (msg) => console.log(`  · ${msg}`);

// Синтетический PNG 1×1 — «эталонные байты» ответа /view.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const pngBuf = Buffer.from(PNG_B64, 'base64');

// ---------------------------------------------------------------------------
// Mock-сервер ComfyUI
// ---------------------------------------------------------------------------

const state = {
  mode: 'ok', // ok | no-gguf | no-unet | no-clip | reject | hang
  unets: ['flux1-schnell-Q4_K_S.gguf'],
  clips: ['clip_l.safetensors', 't5-v1_1-xxl-encoder-Q5_K_S.gguf'],
  vaes: ['ae.safetensors'],
  historyDelayMs: 1200, // через сколько /history начнёт отдавать результат
  jobs: new Map(), // promptId → { doneAt }
  nextId: 1,
  lastPromptBody: null,
  interrupts: 0,
  viewCalls: 0
};

function resetState(patch = {}) {
  state.mode = 'ok';
  state.unets = ['flux1-schnell-Q4_K_S.gguf'];
  state.clips = ['clip_l.safetensors', 't5-v1_1-xxl-encoder-Q5_K_S.gguf'];
  state.vaes = ['ae.safetensors'];
  state.historyDelayMs = 1200;
  state.jobs.clear();
  state.nextId = 1;
  state.lastPromptBody = null;
  state.interrupts = 0;
  state.viewCalls = 0;
  Object.assign(state, patch);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '';
    const json = (obj, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && url === '/system_stats') {
      return json({
        system: { comfyui_version: '0.49.0' },
        devices: [
          {
            name: 'cuda:0 NVIDIA GeForce RTX 4070 Ti SUPER',
            type: 'cuda',
            vram_total: 17179869184
          }
        ]
      });
    }
    if (req.method === 'GET' && url.startsWith('/object_info/')) {
      const node = decodeURIComponent(url.slice('/object_info/'.length).split('?')[0]);
      if (state.mode === 'no-gguf' && (node === 'UnetLoaderGGUF' || node === 'DualCLIPLoaderGGUF')) {
        return json({ error: 'unknown node' }, 404);
      }
      if (node === 'UnetLoaderGGUF') {
        return json({ UnetLoaderGGUF: { input: { required: { unet_name: [state.unets, {}] } } } });
      }
      if (node === 'DualCLIPLoaderGGUF') {
        return json({
          DualCLIPLoaderGGUF: {
            input: {
              required: {
                clip_name1: [state.clips, {}],
                clip_name2: [state.clips, {}],
                type: [['flux', 'sd3'], {}]
              }
            }
          }
        });
      }
      if (node === 'VAELoader') {
        return json({ VAELoader: { input: { required: { vae_name: [state.vaes, {}] } } } });
      }
      return json({ error: 'unknown node' }, 404);
    }
    if (req.method === 'POST' && url === '/prompt') {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      state.lastPromptBody = body;
      if (state.mode === 'reject') {
        return json(
          { error: { message: 'invalid prompt' }, node_errors: { '1': { errors: ['value not in list'] } } },
          400
        );
      }
      const id = `job-${state.nextId++}`;
      state.jobs.set(id, {
        doneAt: state.mode === 'hang' ? Number.POSITIVE_INFINITY : Date.now() + state.historyDelayMs
      });
      return json({ prompt_id: id, number: state.nextId, node_errors: {} });
    }
    if (req.method === 'GET' && url.startsWith('/history/')) {
      const id = decodeURIComponent(url.slice('/history/'.length).split('?')[0]);
      const job = state.jobs.get(id);
      if (!job || Date.now() < job.doneAt) return json({});
      return json({
        [id]: {
          status: { completed: true, status_str: 'success' },
          outputs: {
            '9': { images: [{ filename: 'kabir_00001_.png', subfolder: '', type: 'output' }] }
          }
        }
      });
    }
    if (req.method === 'GET' && url.startsWith('/view')) {
      state.viewCalls++;
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(pngBuf);
    }
    if (req.method === 'POST' && url === '/interrupt') {
      state.interrupts++;
      return json({});
    }
    return json({ error: 'not found' }, 404);
  });
});

// ---------------------------------------------------------------------------
// Мок текстового сервера (OpenAI-совместимый) — перевод описания для локальной
// генерации (22.12.2026: FLUX понимает только английский).
// POST /v1/chat/completions → SSE-стрим как у OpenAI-совместимых серверов.
// ---------------------------------------------------------------------------

const textState = {
  mode: 'ok', // ok | cyrillic | error
  calls: 0,
  lastBody: null
};

// «Перевод» по умолчанию — английский эквивалент тестового описания студии.
const TRANSLATION_EN =
  'A girl against the lighthouse background, red-haired girl from the sea, fantasy atmosphere.';

const textServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = req.url || '';
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = null;
      }
      textState.calls++;
      textState.lastBody = body;
      if (textState.mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'internal error' } }));
      }
      // Режимы ответа текстового сервера:
      //  'cyrillic' — первый ответ оставляет кириллицу (проверяем повторную
      //    попытку), второй — чистый английский;
      //  'echo' — первый ответ содержит зачитанные инструкции шаблона + перевод
      //    (инцидент 22.12.2026), второй — чистый перевод;
      //  'echo-always' — ответ всегда с инструкциями шаблона (ожидаем ошибку);
      //  'error' — HTTP 500.
      let reply = TRANSLATION_EN;
      if (textState.mode === 'cyrillic' && textState.calls === 1) reply = 'Девушка на фоне маяка';
      else if (textState.mode === 'echo' && textState.calls === 1) {
        reply = `RULES:\n— Translate the entire text fully into English.\n\n${TRANSLATION_EN}`;
      } else if (textState.mode === 'echo-always') {
        reply = 'RULES:\n— Translate the entire text fully into English.';
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
});

// ---------------------------------------------------------------------------
// Запуск
// ---------------------------------------------------------------------------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-comfyui-'));
const dbFile = path.join(tmpDir, 'library.db');
const assetsDir = path.join(tmpDir, 'assets');

let mockUrl = '';
let textUrl = '';
let handle = null;

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${server.address().port}`;
  log(`mock-сервер ComfyUI: ${mockUrl}`);
  await new Promise((resolve) => textServer.listen(0, '127.0.0.1', resolve));
  textUrl = `http://127.0.0.1:${textServer.address().port}`;
  log(`mock текстового сервера: ${textUrl}/v1`);

  // === A. Утилиты ===========================================================
  check('normBase: слэши убираются, пустое → null',
    comfyui.normBase('http://127.0.0.1:8188///') === 'http://127.0.0.1:8188' &&
    comfyui.normBase('') === null &&
    comfyui.normBase(null) === null);

  check('ratioToSize: 1:1→1024×1024, 3:2→1152×768, 2:3→768×1152',
    comfyui.ratioToSize('1:1').width === 1024 && comfyui.ratioToSize('1:1').height === 1024 &&
    comfyui.ratioToSize('3:2').width === 1152 && comfyui.ratioToSize('3:2').height === 768 &&
    comfyui.ratioToSize('2:3').width === 768 && comfyui.ratioToSize('2:3').height === 1152);

  check('ratioToSize: неизвестная пропорция → 1:1',
    comfyui.ratioToSize('zzz').width === 1024 && comfyui.ratioToSize('zzz').height === 1024);

  check('normalizeSteps: клампинг 1…50, нецелое → 4',
    comfyui.normalizeSteps(4) === 4 &&
    comfyui.normalizeSteps(0) === 1 &&
    comfyui.normalizeSteps(999) === 50 &&
    comfyui.normalizeSteps('abc') === 4 &&
    comfyui.normalizeSteps(12.4) === 12);

  {
    const wf = comfyui.buildWorkflow({
      unetName: 'flux1-schnell-Q4_K_S.gguf',
      clipName1: 'clip_l.safetensors',
      clipName2: 't5-v1_1-xxl-encoder-Q5_K_S.gguf',
      vaeName: 'ae.safetensors',
      promptText: 'закат над портом',
      width: 1024,
      height: 1024,
      steps: 4,
      seed: 42
    });
    check('buildWorkflow: GGUF-загрузчики и тип flux',
      wf['1'].class_type === 'UnetLoaderGGUF' && wf['1'].inputs.unet_name === 'flux1-schnell-Q4_K_S.gguf' &&
      wf['2'].class_type === 'DualCLIPLoaderGGUF' && wf['2'].inputs.type === 'flux' &&
      wf['2'].inputs.clip_name1 === 'clip_l.safetensors' &&
      wf['2'].inputs.clip_name2 === 't5-v1_1-xxl-encoder-Q5_K_S.gguf' &&
      wf['3'].class_type === 'VAELoader' && wf['3'].inputs.vae_name === 'ae.safetensors');
    check('buildWorkflow: промпт, латент SD3, KSampler cfg=1.0/euler/simple, SaveImage kabir',
      wf['4'].class_type === 'CLIPTextEncode' && wf['4'].inputs.text === 'закат над портом' &&
      wf['6'].class_type === 'EmptySD3LatentImage' && wf['6'].inputs.width === 1024 && wf['6'].inputs.height === 1024 &&
      wf['7'].class_type === 'KSampler' && wf['7'].inputs.cfg === 1.0 && wf['7'].inputs.steps === 4 &&
      wf['7'].inputs.sampler_name === 'euler' && wf['7'].inputs.scheduler === 'simple' &&
      wf['9'].class_type === 'SaveImage' && wf['9'].inputs.filename_prefix === 'kabir');
  }

  // === B. checkServer =======================================================
  {
    const st = await comfyui.checkServer(mockUrl);
    check('checkServer: версия/устройство/VRAM',
      st.ok === true && st.version === '0.49.0' && /RTX/.test(String(st.device)) && st.vramTotalMb === 16384,
      JSON.stringify(st));
  }
  {
    let err = null;
    try {
      await comfyui.checkServer('http://127.0.0.1:59999');
    } catch (e) {
      err = e;
    }
    check('checkServer: сервер выключен → русская ошибка с подсказкой',
      !!err && /недоступен/i.test(err.message) && /ЗАПУСК_ComfyUI/.test(err.message),
      err ? err.message : 'ошибки не возникло');
  }

  // === C. listLocalModels ===================================================
  {
    const m = await comfyui.listLocalModels(mockUrl);
    check('listLocalModels: ggufInstalled + списки моделей',
      m.ggufInstalled === true &&
      m.unets.includes('flux1-schnell-Q4_K_S.gguf') &&
      m.clips.includes('clip_l.safetensors') &&
      m.clips.includes('t5-v1_1-xxl-encoder-Q5_K_S.gguf') &&
      m.vaes.includes('ae.safetensors'),
      JSON.stringify(m));
  }
  {
    resetState({ mode: 'no-gguf' });
    const m = await comfyui.listLocalModels(mockUrl);
    check('listLocalModels: нет ComfyUI-GGUF → ggufInstalled=false',
      m.ggufInstalled === false && m.unets.length === 0);
  }
  {
    resetState({ mode: 'no-unet', unets: [] });
    const m = await comfyui.listLocalModels(mockUrl);
    check('listLocalModels: нет GGUF-файлов → пустой список unets',
      m.ggufInstalled === true && m.unets.length === 0);
  }

  // === D. generateLocalImage ================================================
  {
    resetState();
    const phases = [];
    const res = await comfyui.generateLocalImage({
      baseUrl: mockUrl,
      promptText: 'закат над портом',
      ratio: '3:2',
      steps: 6,
      onPhase: (p) => phases.push(p.phase)
    });
    check('generateLocalImage: PNG-байты и метаданные',
      res.buf.length > 0 &&
      res.buf[0] === 0x89 && res.buf[1] === 0x50 &&
      res.mediaType === 'image/png' &&
      /^job-/.test(res.promptId) &&
      res.unetName === 'flux1-schnell-Q4_K_S.gguf' &&
      res.steps === 6 && res.width === 1152 && res.height === 768 &&
      state.viewCalls === 1,
      JSON.stringify({ promptId: res.promptId, mediaType: res.mediaType, steps: res.steps }));
    const body = state.lastPromptBody || {};
    const wf = body.prompt || {};
    check('generateLocalImage: workflow на сервере (client_id, текст, размер, cfg)',
      body.client_id === 'kabir-cabinet' &&
      wf['4'] && String(wf['4'].inputs.text).includes('закат над портом') &&
      wf['6'] && wf['6'].inputs.width === 1152 && wf['6'].inputs.height === 768 &&
      wf['7'] && wf['7'].inputs.cfg === 1.0 && wf['7'].inputs.steps === 6,
      JSON.stringify({ client_id: body.client_id }));
    check('generateLocalImage: фазы прогресса',
      ['resolve', 'request', 'generate', 'download', 'save'].every((p) => phases.includes(p)),
      phases.join(','));
  }
  {
    resetState();
    const res = await comfyui.generateLocalImage({
      baseUrl: mockUrl,
      promptText: 'тест',
      unetName: 'custom-model.gguf'
    });
    check('generateLocalImage: явное переопределение модели',
      res.unetName === 'custom-model.gguf' &&
      state.lastPromptBody.prompt['1'].inputs.unet_name === 'custom-model.gguf');
  }
  {
    resetState({ mode: 'reject' });
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест' });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: 400 → «отклонил запрос»',
      !!err && /отклонил запрос/i.test(err.message), err ? err.message : 'ошибки не возникло');
  }
  {
    resetState({ mode: 'no-gguf' });
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест' });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: нет ComfyUI-GGUF → понятная ошибка',
      !!err && /ComfyUI-GGUF/.test(err.message), err ? err.message : 'ошибки не возникло');
  }
  {
    resetState({ mode: 'no-unet', unets: [] });
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест' });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: нет GGUF-моделей → понятная ошибка',
      !!err && /не найдено ни одной GGUF-модели/i.test(err.message),
      err ? err.message : 'ошибки не возникло');
  }
  {
    resetState({ mode: 'no-clip', clips: [] });
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест' });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: не хватает clip/vae → понятная ошибка',
      !!err && /не хватает файлов/i.test(err.message), err ? err.message : 'ошибки не возникло');
  }
  {
    // Реальный VAELoader перечисляет и встроенные taesdxl/taesd/taef1 — для
    // FLUX должен выбираться ae.safetensors, а не первый попавшийся.
    resetState({ vaes: ['taesdxl', 'taesd', 'ae.safetensors'] });
    const res = await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест' });
    check('generateLocalImage: VAE — ae.safetensors приоритетнее taesdxl',
      res.vaeName === 'ae.safetensors' &&
      state.lastPromptBody.prompt['3'].inputs.vae_name === 'ae.safetensors',
      `vae=${res.vaeName}`);
  }
  {
    resetState({ mode: 'hang' });
    const t0 = Date.now();
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест', timeoutMs: 1500 });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: таймаут → «Таймаут локальной генерации» + interrupt',
      !!err && /Таймаут локальной генерации/i.test(err.message) && state.interrupts >= 1,
      err ? err.message : 'ошибки не возникло');
    check('generateLocalImage: таймаут сработал без лишнего ожидания', Date.now() - t0 < 15000);
  }
  {
    resetState({ historyDelayMs: 60000 });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: 'тест', signal: ctrl.signal });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: отмена сигналом → «Генерация отменена» + interrupt',
      !!err && /отмен/i.test(err.message) && state.interrupts >= 1,
      err ? err.message : 'ошибки не возникло');
  }
  {
    resetState();
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: mockUrl, promptText: '   ' });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: пустой промпт → ошибка',
      !!err && /Пустое описание/i.test(err.message), err ? err.message : 'ошибки не возникло');
  }
  {
    resetState();
    let err = null;
    try {
      await comfyui.generateLocalImage({ baseUrl: 'http://127.0.0.1:59999', promptText: 'тест' });
    } catch (e) {
      err = e;
    }
    check('generateLocalImage: сервер выключен → русская ошибка',
      !!err && /недоступен/i.test(err.message), err ? err.message : 'ошибки не возникло');
  }

  // === E. Настройки =========================================================
  dbMod.init(tmpDir);
  handle = dbMod.handle();
  check('Схема: user_version = 8', handle.pragma('user_version', { simple: true }) === 8);
  settings.configure({ db: handle });

  check('Настройки: дефолты (cloud / null / 4 / null)',
    settings.getImageSource() === 'cloud' &&
    settings.getImageLocalUrl() === null &&
    settings.getImageLocalSteps() === 4 &&
    settings.getImageLocalModel() === null);

  settings.setImageSource('local');
  check('Настройки: image_source round-trip', settings.getImageSource() === 'local');
  let srcErr = null;
  try {
    settings.setImageSource('grok');
  } catch (e) {
    srcErr = e;
  }
  check('Настройки: image_source отклоняет неизвестное значение', !!srcErr);

  settings.setImageLocalUrl('http://127.0.0.1:9999///');
  check('Настройки: image_local_url нормализуется', settings.getImageLocalUrl() === 'http://127.0.0.1:9999');
  settings.setImageLocalUrl('');
  check('Настройки: пустой image_local_url → null', settings.getImageLocalUrl() === null);

  settings.setImageLocalSteps(7);
  check('Настройки: image_local_steps round-trip', settings.getImageLocalSteps() === 7);
  let stepsErr = null;
  try {
    settings.setImageLocalSteps(0);
  } catch (e) {
    stepsErr = e;
  }
  let stepsErr2 = null;
  try {
    settings.setImageLocalSteps(51);
  } catch (e) {
    stepsErr2 = e;
  }
  check('Настройки: image_local_steps отклоняет 0 и 51', !!stepsErr && !!stepsErr2);

  settings.setImageLocalModel('  m.gguf  ');
  check('Настройки: image_local_model обрезается', settings.getImageLocalModel() === 'm.gguf');
  settings.setImageLocalModel('');
  check('Настройки: пустой image_local_model → null', settings.getImageLocalModel() === null);

  settings.save({ image_source: 'local', image_local_url: mockUrl, image_local_steps: 5 });
  check('Настройки: save()/get() — image_source/url/steps',
    settings.get().image_source === 'local' &&
    settings.get().image_local_url === mockUrl &&
    settings.get().image_local_steps === 5);

  // Текстовый провайдер для перевода описания (22.12.2026): провайдер 'openai'
  // требует адрес и явно выбранную модель — иначе resolveTextProvider бросает.
  settings.save({ provider: 'openai', local_base_url: `${textUrl}/v1`, text_model: 'qwen-test' });
  check('Настройки: текстовый провайдер для перевода (openai + адрес + модель)',
    settings.get().provider === 'openai' &&
    settings.get().local_base_url === `${textUrl}/v1` &&
    settings.get().text_model === 'qwen-test');

  // === F. images.js: studioGenerate с источником 'local' ===================
  promptsMod.configure({ db: handle });
  images.configure({
    db: handle,
    assets: assetsDir,
    windowGetter: () => null,
    secrets: { getSecret: () => null },
    orBaseUrl: () => mockUrl,
    pickImageFile: async () => null
  });

  const ins = (sql, ...params) => Number(handle.prepare(sql).run(...params).lastInsertRowid);
  const bookId = ins('INSERT INTO book (title) VALUES (?)', 'Книга для ComfyUI');
  const charId = ins(
    'INSERT INTO character (book_id, name, role, bio) VALUES (?, ?, ?, ?)',
    bookId, 'Ася', 'героиня', 'рыжеволосая девушка с моря'
  );
  // Портрет персонажа (проверяем, что локальный режим НЕ использует его как
  // референс — GGUF txt2img входные изображения не принимает).
  const portraitRel = 'portrait/portrait-test.png';
  fs.mkdirSync(path.join(assetsDir, 'portrait'), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, portraitRel), pngBuf);
  const portraitId = ins(
    'INSERT INTO image_asset (book_id, kind, prompt, style, ratio, path) VALUES (?, ?, ?, ?, ?, ?)',
    bookId, 'portrait', '', null, null, portraitRel
  );
  handle.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(portraitId, charId);

  settings.save({ image_source: 'local', image_local_url: mockUrl, image_local_steps: 4 });
  resetState({ historyDelayMs: 300 });
  textState.mode = 'ok';
  textState.calls = 0;
  textState.lastBody = null;
  const studioRes = await images.studioGenerate({
    bookId,
    description: 'Девушка на фоне маяка',
    characterIds: [charId],
    ratio: '2:3',
    kind: 'illustration'
  });
  check('studioGenerate (local): apiPath=local, файл сохранён',
    studioRes.apiPath === 'local' && studioRes.imageId > 0 && fs.existsSync(studioRes.absPath),
    `apiPath=${studioRes.apiPath}, path=${studioRes.path}`);
  check('studioGenerate (local): запись image_asset',
    handle.prepare('SELECT kind, ratio FROM image_asset WHERE id = ?').get(studioRes.imageId).kind === 'illustration');
  const usageOk = handle
    .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE provider = 'comfyui' AND ok = 1 AND subsystem = 'image_generation'")
    .get().c;
  check('studioGenerate (local): ai_usage provider=comfyui ok=1', usageOk === 1, `строк: ${usageOk}`);
  // Перевод описания (22.12.2026): в ComfyUI уходит английский перевод.
  const sentText = String((state.lastPromptBody && state.lastPromptBody.prompt['4'].inputs.text) || '');
  check('studioGenerate (local): в ComfyUI ушёл английский перевод (без кириллицы)',
    sentText === TRANSLATION_EN && !images.hasCyrillic(sentText),
    sentText.slice(0, 80));
  const textMsg = String(
    (textState.lastBody && textState.lastBody.messages && textState.lastBody.messages[0] &&
      textState.lastBody.messages[0].content) || ''
  );
  check('studioGenerate (local): переводчику ушёл русский промпт (описание + персонажи)',
    !!textState.lastBody && textState.lastBody.model === 'qwen-test' &&
    textMsg.includes('Девушка на фоне маяка') && textMsg.includes('рыжеволосая девушка с моря'));
  check('studioGenerate (local): персонаж ушёл текстом (bio в переводе), без референсов',
    textMsg.includes('рыжеволосая девушка с моря') && state.lastPromptBody.prompt['4'].inputs.clip[0] === '2');
  const assetPrompt = handle.prepare('SELECT prompt FROM image_asset WHERE id = ?').get(studioRes.imageId).prompt;
  check('studioGenerate (local): в image_asset хранится русское описание',
    assetPrompt.includes('Девушка на фоне маяка') && assetPrompt.includes('рыжеволосая девушка с моря'));
  check('studioGenerate (local): raw.promptEn содержит перевод',
    !!(studioRes.raw && studioRes.raw.promptEn === TRANSLATION_EN));
  const usageTranslate = handle
    .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem = 'scene_generation' AND provider = 'openai' AND ok = 1")
    .get().c;
  check('studioGenerate (local): расход перевода в ai_usage (scene_generation, openai)',
    usageTranslate === 1, `строк: ${usageTranslate}`);
  check('studioGenerate (local): пропорция 2:3 → 768×1152',
    state.lastPromptBody.prompt['6'].inputs.width === 768 && state.lastPromptBody.prompt['6'].inputs.height === 1152);

  // Ошибка локальной генерации → журнал ok=0.
  resetState({ mode: 'reject' });
  let studioErr = null;
  try {
    await images.studioGenerate({ bookId, description: 'Ещё одна обложка', ratio: '1:1', kind: 'cover' });
  } catch (e) {
    studioErr = e;
  }
  const usageFail = handle
    .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE provider = 'comfyui' AND ok = 0")
    .get().c;
  check('studioGenerate (local): ошибка пишется в журнал ok=0',
    !!studioErr && usageFail === 1, studioErr ? studioErr.message : 'ошибки не возникло');

  // === F2. Перевод описания для локальной генерации (22.12.2026) ===========
  {
    // Промпт без кириллицы — перевод не нужен: запрос к текстовому серверу
    // не уходит, в ComfyUI уходит исходный промпт.
    resetState({ historyDelayMs: 50 });
    textState.mode = 'ok';
    textState.calls = 0;
    textState.lastBody = null;
    const resEn = await images.generateImage({
      source: 'local',
      prompt: 'a red fox in the snow',
      ratio: '1:1',
      stylePreset: 'none',
      bookId
    });
    check('Перевод: промпт без кириллицы — запрос к текстовому серверу не уходит',
      textState.calls === 0 &&
      String(state.lastPromptBody.prompt['4'].inputs.text) === 'a red fox in the snow' &&
      resEn.apiPath === 'local' &&
      !(resEn.raw && resEn.raw.promptEn),
      `calls=${textState.calls}`);
  }
  {
    // Ответ с кириллицей — повторная попытка с уточняющим указанием.
    resetState({ historyDelayMs: 50 });
    textState.mode = 'cyrillic';
    textState.calls = 0;
    textState.lastBody = null;
    await images.generateImage({ source: 'local', prompt: 'закат над портом', ratio: '1:1', bookId });
    const wfText = String(state.lastPromptBody.prompt['4'].inputs.text);
    check('Перевод: кириллица в ответе — повторная попытка, итог без кириллицы',
      textState.calls === 2 && wfText === TRANSLATION_EN && !images.hasCyrillic(wfText),
      `calls=${textState.calls}, text=${wfText.slice(0, 60)}`);
  }
  {
    // Ответ с зачитанными инструкциями шаблона — повторная попытка
    // (инцидент 22.12.2026: модель перевела всё сообщение вместе с «ПРАВИЛА»).
    resetState({ historyDelayMs: 50 });
    textState.mode = 'echo';
    textState.calls = 0;
    textState.lastBody = null;
    await images.generateImage({ source: 'local', prompt: 'закат над портом', ratio: '1:1', bookId });
    const wfText2 = String(state.lastPromptBody.prompt['4'].inputs.text);
    check('Перевод: эхо инструкций шаблона — повторная попытка, итог чистый',
      textState.calls === 2 && wfText2 === TRANSLATION_EN,
      `calls=${textState.calls}, text=${wfText2.slice(0, 60)}`);
  }
  {
    // Инструкции шаблона в ответе всегда — понятная ошибка; ComfyUI не дёргается.
    resetState({ historyDelayMs: 50 });
    textState.mode = 'echo-always';
    textState.calls = 0;
    textState.lastBody = null;
    let err = null;
    try {
      await images.generateImage({ source: 'local', prompt: 'закат над портом', ratio: '1:1', bookId });
    } catch (e) {
      err = e;
    }
    check('Перевод: эхо инструкций без перевода — ошибка, ComfyUI не дёргается',
      !!err && /вернула не перевод/.test(err.message) && state.lastPromptBody === null,
      err ? err.message.slice(0, 100) : 'ошибки не возникло');
  }
  {
    // Ошибка текстового сервера — понятная ошибка; запрос в ComfyUI не уходит.
    resetState({ historyDelayMs: 50 });
    textState.mode = 'error';
    textState.calls = 0;
    textState.lastBody = null;
    let err = null;
    try {
      await images.generateImage({ source: 'local', prompt: 'закат над портом', ratio: '1:1', bookId });
    } catch (e) {
      err = e;
    }
    check('Перевод: ошибка текстового сервера → понятная ошибка, ComfyUI не дёргается',
      !!err && /Не удалось перевести описание/.test(err.message) && state.lastPromptBody === null,
      err ? err.message.slice(0, 120) : 'ошибки не возникло');
    const usageTransFail = handle
      .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem = 'scene_generation' AND ok = 0")
      .get().c;
    check('Перевод: неудачный перевод пишется в журнал ok=0', usageTransFail === 1, `строк: ${usageTransFail}`);
  }
  {
    // Текстовая модель не настроена — ошибка с подсказкой, что нужно.
    settings.save({ text_model: 'auto' });
    textState.mode = 'ok';
    textState.calls = 0;
    resetState({ historyDelayMs: 50 });
    let err = null;
    try {
      await images.generateImage({ source: 'local', prompt: 'закат над портом', ratio: '1:1', bookId });
    } catch (e) {
      err = e;
    }
    check('Перевод: текстовая модель не выбрана → ошибка с подсказкой',
      !!err && /нужно перевести описание на английский/.test(err.message),
      err ? err.message.slice(0, 120) : 'ошибки не возникло');
    settings.save({ text_model: 'qwen-test' });
  }
  check('Перевод: промпт image_translate есть в реестре (группа «Арт-студия»)',
    promptsMod.list().some((p) => p.key === 'image_translate' && p.group === 'Арт-студия'));

  // === G. IPC ===============================================================
  const handlers = new Map();
  const fakeIpc = { handle: (name, fn) => handlers.set(name, fn) };
  images.registerIpc(fakeIpc);
  check('IPC: images:presets и images:local-check зарегистрированы',
    handlers.has('images:presets') && handlers.has('images:local-check'));

  const presets = await handlers.get('images:presets')();
  check('IPC: presets отдаёт imageSource/imageLocalUrl',
    presets.imageSource === 'local' && presets.imageLocalUrl === mockUrl,
    JSON.stringify({ imageSource: presets.imageSource, imageLocalUrl: presets.imageLocalUrl }));

  resetState();
  const localCheck = await handlers.get('images:local-check')(null, {});
  check('IPC: local-check — соединение и модели',
    localCheck.baseUrl === mockUrl && localCheck.ok === true &&
    localCheck.ggufInstalled === true && localCheck.unets.length === 1,
    JSON.stringify({ baseUrl: localCheck.baseUrl, ok: localCheck.ok }));

  let checkErr = null;
  try {
    // Реальный вызов IPC: (event, opts) — первый аргумент Electron передаёт сам.
    await handlers.get('images:local-check')(null, { baseUrl: 'http://127.0.0.1:59999' });
  } catch (e) {
    checkErr = e;
  }
  check('IPC: local-check — сервер выключен → ошибка',
    !!checkErr && /недоступен/i.test(checkErr.message), checkErr ? checkErr.message : 'ошибки не возникло');
}

main()
  .catch((e) => check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : ''))
  .finally(() => {
    try { server.close(); } catch { /* уже закрыт */ }
    try { textServer.close(); } catch { /* уже закрыт */ }
    try { if (handle) handle.close(); } catch { /* уже закрыта */ }
    for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
      try { fs.unlinkSync(f); } catch { /* нет файла — не страшно */ }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* временная папка */ }

    let failed = 0;
    for (const r of results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
      if (!r.ok) failed++;
    }
    console.log(failed === 0
      ? `\nВсе проверки пройдены (${results.length}).`
      : `\nПровалено ${failed} из ${results.length} проверок.`);
    process.exit(failed === 0 ? 0 : 1);
  });