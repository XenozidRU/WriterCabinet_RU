#!/usr/bin/env node
'use strict';
// ============================================================================
// live-check.mjs — живая проверка провайдеров (веха M2, план фазы 2 §3).
//
// В отличие от smoke-наборов (мок-серверы), скрипт обращается к РЕАЛЬНЫМ
// провайдерам через реальный код приложения (providers.js, prompts.js,
// images.js, settings.js, db.js). Все данные — только во временном каталоге:
// боевая БД и библиотека заказчика не затрагиваются.
//
// Режимы:
//   node scripts/live-check.mjs chat    — Strata (локальный OpenAI-сервер)
//   node scripts/live-check.mjs images  — RouterAI (генерация изображений)
//   node scripts/live-check.mjs tts     — RouterAI (синтез речи, WP15)
//   node scripts/live-check.mjs comfyui — локальная генерация (ComfyUI +
//                                          FLUX.1-schnell GGUF, 22.12.2026;
//                                          с LIVE_STRATA_KEY — полный путь
//                                          «русское описание → перевод →
//                                          ComfyUI», без ключа — английский
//                                          промпт)
//   node scripts/live-check.mjs         — все (по умолчанию)
//
// Ключи берутся из переменных окружения, никогда не сохраняются и не печатаются:
//   LIVE_STRATA_KEY   — ключ локального сервера (Strata → Serving → API-ключ);
//   LIVE_ROUTERAI_KEY — ключ RouterAI (кабинет routerai.ru); используется и
//                       для живого TTS-проверки.
// Переопределение адресов: LIVE_STRATA_BASE (по умолчанию
// http://127.0.0.1:47831/v1), LIVE_STRATA_MODEL (по умолчанию
// qwen4-35b-a3b-ud-q4_k_xl), LIVE_ROUTERAI_BASE (по умолчанию
// https://routerai.ru/api/v1), LIVE_TTS_MODEL (модель озвучки; по умолчанию —
// самая дешёвая, поддержвающая WAV: подбор эмпирический, см. checkTts),
// LIVE_TTS_VOICE (голос; по умолчанию alloy), LIVE_COMFYUI_BASE (адрес
// ComfyUI; по умолчанию http://127.0.0.1:8188).
//
// Коды выхода: 0 — все проверки PASS; 1 — есть FAIL; 2 — нет ключей для
// запрошенного режима (проверка не выполнена).
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const STRATA_BASE = process.env.LIVE_STRATA_BASE || 'http://127.0.0.1:47831/v1';
const STRATA_MODEL = process.env.LIVE_STRATA_MODEL || 'qwen4-35b-a3b-ud-q4_k_xl';
const ROUTER_BASE = process.env.LIVE_ROUTERAI_BASE || 'https://routerai.ru/api/v1';

let passed = 0;
let failed = 0;

function log(s) {
  console.log(s);
}

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function mod(rel) {
  return require(path.join(root, 'src', 'main', rel));
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Закрывает соединение с БД и удаляет временный каталог (не роняет скрипт). */
function cleanup(dir, dbMod) {
  try {
    const h = dbMod && dbMod.handle && dbMod.handle();
    if (h && typeof h.close === 'function' && h.open) h.close();
  } catch {
    // закрытие — не критично
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.warn(`  (временный каталог не удалён: ${dir} — ${e.message})`);
  }
}

// ---------------------------------------------------------------------------
// Чат через Strata: реальный код providers + prompts
// ---------------------------------------------------------------------------

async function checkChat() {
  const apiKey = String(process.env.LIVE_STRATA_KEY || '').trim();
  if (!apiKey) {
    console.log('[chat] LIVE_STRATA_KEY не задан — живая проверка Strata НЕ ВЫПОЛНЕНА');
    return 2;
  }
  const providers = mod('ai/providers.js');
  const prompts = mod('prompts.js');
  const dbMod = mod('db.js');

  // Временная БД — только для реестра промптов (prompts.render читает из БД).
  const dir = tmpDir('kabir-live-chat-');
  dbMod.init(dir);
  prompts.configure({ db: dbMod.handle() });

  log(`[chat] Strata: ${STRATA_BASE}, модель ${STRATA_MODEL}`);

  // 1. «Проверить соединение» (то же, что делает кнопка на экране «Модели»).
  const conn = await providers.checkOpenAI({ baseUrl: STRATA_BASE, apiKey });
  check('проверка соединения', conn.ok === true, JSON.stringify(conn));

  // 2. «Список моделей» с ключом в Authorization (исправление WP9 — 401).
  const models = await providers.listOpenAIModels({ baseUrl: STRATA_BASE, apiKey });
  const ids = models.map((m) => m.id);
  check('список моделей с ключом получен', ids.length > 0, ids.join(', '));
  check(`в списке есть модель ${STRATA_MODEL}`, ids.includes(STRATA_MODEL));

  // 3. Системный промпт из реестра (как в настоящем чате приложения).
  const sys = prompts.render('chat_system');
  check('промпт chat_system отрендерен', sys.length > 50, `${sys.length} симв.`);

  // 4. Реальный чат: стриминг через providers.chatStream.
  const t0 = Date.now();
  let chunks = 0;
  const res = await providers.chatStream(
    {
      provider: 'openai',
      baseUrl: STRATA_BASE,
      apiKey,
      model: STRATA_MODEL,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: 'Ответь ровно одним словом: ок' }
      ]
    },
    () => {
      chunks += 1;
    }
  );
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const content = String(res.content || '').trim();
  check('модель ответила', content.length > 0, `"${content.slice(0, 80)}"`);
  check('ответ содержит «ок»', /ок/i.test(content));
  check('стриминг пришёл чанками', chunks > 0, `чанков: ${chunks}`);
  log(
    `         время ~${sec} с; токены: prompt=${res.promptTokens ?? '?'}, completion=${res.completionTokens ?? '?'}`
  );

  cleanup(dir, dbMod);
  return 0;
}

// ---------------------------------------------------------------------------
// Изображения через RouterAI: реальный код images + settings + db
// ---------------------------------------------------------------------------

/** Минимальная числовая цена модели (pricing RouterAI приходит строками). */
function modelPrice(m) {
  const vals = [];
  const pricing = m.pricing || {};
  for (const v of Object.values(pricing)) {
    const n = parseFloat(v);
    if (Number.isFinite(n)) vals.push(n);
  }
  return vals.length ? Math.min(...vals) : Infinity;
}

function imageSignatureOk(buf) {
  if (buf.length < 12) return false;
  const hex = buf.slice(0, 12).toString('hex');
  if (hex.startsWith('89504e47')) return true; // PNG
  if (hex.startsWith('ffd8ff')) return true; // JPEG
  if (buf.slice(0, 4).toString('latin1') === 'GIF8') return true; // GIF
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return true;
  return false;
}

async function checkImages() {
  const apiKey = String(process.env.LIVE_ROUTERAI_KEY || '').trim();
  if (!apiKey) {
    console.log('[images] LIVE_ROUTERAI_KEY не задан — живая проверка изображений НЕ ВЫПОЛНЕНА');
    return 2;
  }
  const dbMod = mod('db.js');
  const settings = mod('ai/settings.js');
  const images = mod('ai/images.js');

  // Временная БД и каталог assets — библиотека заказчика не затрагивается.
  const dir = tmpDir('kabir-live-img-');
  dbMod.init(dir);
  const db = dbMod.handle();
  settings.configure({ db });
  images.configure({
    db,
    assets: path.join(dir, 'assets'),
    secrets: { getSecret: (name) => (name === 'openrouter' ? apiKey : null) },
    orBaseUrl: () => ROUTER_BASE
  });

  log(`[images] RouterAI: ${ROUTER_BASE}`);

  // 1. Список image-моделей (клиентская фильтрация по output_modalities).
  const list = await images.listImageModels({ provider: 'openrouter', apiKey, baseUrl: ROUTER_BASE });
  check('список image-моделей получен', list.length > 0, `моделей: ${list.length}`);
  for (const m of list.slice(0, 30)) {
    log(`         ${m.id}  pricing=${JSON.stringify(m.pricing)}`);
  }
  if (!list.length) return 1;

  // 2. Самая дешёвая модель — один тестовый запрос (минимальный расход).
  const cheapest = [...list].sort((a, b) => modelPrice(a) - modelPrice(b))[0];
  const t0 = Date.now();
  const out = await images.generateImage({
    source: 'openrouter',
    provider: 'openrouter',
    apiKey,
    baseUrl: ROUTER_BASE,
    model: cheapest.id,
    modelInfo: cheapest,
    prompt: 'Тестовое изображение: спелое красное яблоко на простом белом столе, мягкий дневной свет',
    ratio: '1:1',
    stylePreset: 'none',
    kind: 'illustration'
  });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);

  // 3. Файл на диске + подпись изображения.
  check('файл изображения сохранён', !!out.absPath && fs.existsSync(out.absPath), out.path || '');
  const buf = fs.existsSync(out.absPath) ? fs.readFileSync(out.absPath) : Buffer.alloc(0);
  check('подпись изображения корректна (PNG/JPEG/GIF/WebP)', imageSignatureOk(buf), `${buf.length} байт`);

  // 4. Записи в БД: image_asset и расход ai_usage.
  const row = db.prepare('SELECT * FROM image_asset WHERE id = ?').get(out.imageId);
  check('запись image_asset создана', !!row && row.ratio === '1:1' && row.kind === 'illustration', row ? `id=${row.id}` : 'нет');
  const usage = db
    .prepare("SELECT * FROM ai_usage WHERE subsystem = 'image_generation' ORDER BY id DESC LIMIT 1")
    .get();
  check(
    'расход записан (image_generation, openrouter, ok=1)',
    !!usage && usage.ok === 1 && usage.provider === 'openrouter' && usage.model === cheapest.id,
    usage ? `${usage.provider}/${usage.model}` : 'нет'
  );
  log(`         модель: ${cheapest.id}; время ~${sec} с; файл: ${out.absPath}`);

  // 5. Копия изображения в рабочую папку проекта — показать заказчику.
  const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  const ext = extMap[out.mediaType] || 'png';
  const destImg = path.resolve(root, '..', `живая-проверка-изображение.${ext}`);
  fs.copyFileSync(out.absPath, destImg);
  log(`         копия для заказчика: ${destImg}`);

  cleanup(dir, dbMod);
  return 0;
}

// ---------------------------------------------------------------------------
// Озвучка через RouterAI (WP15): реальный код tts + settings + db
// ---------------------------------------------------------------------------

/** Подпись аудио: WAV (RIFF/WAVE), MP3 (ID3 или кадр 0xFFEx) — что вернёт sniff. */
function audioSignatureOk(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WAVE') return true;
  if (buf.slice(0, 3).toString('latin1') === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return false;
}

async function checkTts() {
  const apiKey = String(process.env.LIVE_ROUTERAI_KEY || '').trim();
  if (!apiKey) {
    console.log('[tts] LIVE_ROUTERAI_KEY не задан — живая проверка озвучки НЕ ВЫПОЛНЕНА');
    return 2;
  }
  const dbMod = mod('db.js');
  const settings = mod('ai/settings.js');
  const tts = mod('ai/tts.js');

  // Временная БД — библиотека заказчика не затрагивается.
  const dir = tmpDir('kabir-live-tts-');
  dbMod.init(dir);
  const db = dbMod.handle();
  settings.configure({ db });
  tts.configure({
    secrets: { getSecret: (name) => (name === 'openrouter' ? apiKey : null) }
  });

  log(`[tts] RouterAI: ${ROUTER_BASE}`);

  // 1. Список speech-моделей (фильтрация output_modalities — в tts.js).
  const list = await tts.listTtsModels({ apiKey, baseUrl: ROUTER_BASE });
  check('список speech-моделей получен', list.length > 0, `моделей: ${list.length}`);
  for (const m of list.slice(0, 30)) {
    log(`         ${m.id}  pricing=${JSON.stringify(m.pricing)}`);
  }
  if (!list.length) {
    log('         Подсказка: у RouterAI speech-модели помечены output_modalities=["audio"];');
    log('         если список пуст — проверьте, что фильтр в ai/tts.js принимает "audio".');
    cleanup(dir, dbMod);
    return 1;
  }

  // 2. Синтез короткой фразы в WAV (мастер-формат мастера озвучки). Модель —
  // из LIVE_TTS_MODEL; иначе перебор по цене (дешёвые → дорогие) до первого
  // успеха: список API не объявляет поддерживаемые форматы, и часть моделей
  // отвечает 400 «response_format wav is not supported ... supported: mp3, pcm»
  // (найдено живой проверкой 16.12.2026). Отказ модели не тарифицируется —
  // перебор дешёвый; 401/402/404 (ключ/баланс/эндпоинт) от модели не зависят.
  const envModel = String(process.env.LIVE_TTS_MODEL || '').trim();
  const voice = String(process.env.LIVE_TTS_VOICE || 'alloy').trim() || 'alloy';
  const ordered = [...list].sort((a, b) => modelPrice(a) - modelPrice(b));
  const candidates = envModel ? [envModel] : ordered.map((m) => m.id).slice(0, 6);
  const t0 = Date.now();
  let model = null;
  let res = null;
  const errors = [];
  for (const id of candidates) {
    log(`         попытка: ${id} (wav, голос ${voice})`);
    try {
      res = await tts.synthesize({
        model: id,
        voice,
        input: 'Короткая живая проверка озвучки. Если вы слышите этот текст — синтез речи настроен верно.',
        format: 'wav',
        apiKey,
        baseUrl: ROUTER_BASE
      });
      model = id;
      break;
    } catch (e) {
      const msg = String((e && e.message) || e);
      errors.push(`${id}: ${msg.replace(/\s+/g, ' ').slice(0, 120)}`);
      log(`         — отказ: ${msg.replace(/\s+/g, ' ').slice(0, 140)}`);
      if (/\b(401|402|404)\b/.test(msg)) break;
    }
  }
  if (!res) {
    check('синтез короткой фразы (wav)', false, errors.join(' | ').slice(0, 300));
    log('         подсказка: задайте модель вручную LIVE_TTS_MODEL=<id> и/или голос LIVE_TTS_VOICE=<голос>');
    cleanup(dir, dbMod);
    return 1;
  }
  const sec = ((Date.now() - t0) / 1000).toFixed(1);

  // 3. Подпись аудио + временный файл.
  const buf = Buffer.from(res.data);
  check('аудио получено и опознано (WAV/MP3)', audioSignatureOk(buf) && res.format !== 'pcm',
    `формат=${res.format}, ${res.bytes} байт`);
  const tmpFile = path.join(dir, `sample-${Date.now()}.${res.format === 'wav' ? 'wav' : 'mp3'}`);
  fs.writeFileSync(tmpFile, buf);
  check('временный файл синтеза записан', fs.existsSync(tmpFile), tmpFile);

  // 4. Расход в журнале (subsystem='tts', ok=1).
  const usage = db.prepare("SELECT * FROM ai_usage WHERE subsystem = 'tts' ORDER BY id DESC LIMIT 1").get();
  check(
    'расход записан (tts, openrouter, ok=1)',
    !!usage && usage.ok === 1 && usage.provider === 'openrouter' && usage.model === model,
    usage ? `${usage.provider}/${usage.model}` : 'нет'
  );
  log(`         модель: ${model}; голос: ${voice}; время ~${sec} с`);

  // 5. Копия в рабочую папку проекта — показать/прослушать заказчику.
  const dest = path.resolve(root, '..', `живая-проверка-озвучки.${res.format === 'wav' ? 'wav' : 'mp3'}`);
  fs.copyFileSync(tmpFile, dest);
  log(`         копия для заказчика: ${dest}`);

  cleanup(dir, dbMod);
  return 0;
}

// ---------------------------------------------------------------------------
// Локальная генерация изображений (ComfyUI, 22.12.2026 — бэклог §11 п.3):
// реальный код images.js + comfyui.js против запущенного ComfyUI.
// ---------------------------------------------------------------------------

async function checkComfyui() {
  const base = String(process.env.LIVE_COMFYUI_BASE || 'http://127.0.0.1:8188').replace(/\/+$/, '');
  const comfyui = mod('ai/comfyui.js');

  // Сервер должен быть запущен (ярлык «ЗАПУСК_ComfyUI» в F:\ComfyUI).
  let stats;
  try {
    stats = await comfyui.checkServer(base);
  } catch (e) {
    console.log(`[comfyui] сервер недоступен (${base}) — живая проверка НЕ ВЫПОЛНЕНА: ${e.message}`);
    return 2;
  }
  log(`[comfyui] ${base} — ComfyUI ${stats.version}, ${stats.device}, VRAM ${stats.vramTotalMb} МБ`);

  const dbMod = mod('db.js');
  const settings = mod('ai/settings.js');
  const images = mod('ai/images.js');

  // Перевод описания (22.12.2026): русское описание переводит текстовая модель
  // (Strata — тот же локальный OpenAI-сервер, что и в режиме chat). Если ключ
  // Strata не задан — проверка перевода невозможна, генерация проверяется по
  // английскому промпту (путь ComfyUI без перевода).
  const strataKey = String(process.env.LIVE_STRATA_KEY || '').trim();
  const withTranslation = !!strataKey;

  // Временная БД и каталог assets — библиотека заказчика не затрагивается.
  const dir = tmpDir('kabir-live-comfyui-');
  dbMod.init(dir);
  const db = dbMod.handle();
  settings.configure({ db });
  images.configure({
    db,
    assets: path.join(dir, 'assets'),
    secrets: { getSecret: (name) => (name === 'openai' && strataKey ? strataKey : null) },
    orBaseUrl: () => 'http://127.0.0.1:1' // облако не должно использоваться
  });
  settings.save({
    image_source: 'local',
    image_local_url: base,
    image_local_steps: 4,
    ...(withTranslation ? { provider: 'openai', local_base_url: STRATA_BASE, text_model: STRATA_MODEL } : {})
  });

  // 1. Список установленных на сервере моделей.
  const models = await comfyui.listLocalModels(base);
  check('ComfyUI-GGUF установлен, модели на месте',
    models.ggufInstalled && models.unets.length > 0 && models.clips.length > 0 && models.vaes.length > 0,
    `unet=${models.unets.join(',')}; clip=${models.clips.length}; vae=${models.vaes.length}`);
  if (!(models.ggufInstalled && models.unets.length)) return 1;

  // 2. Реальная генерация через фасад приложения (source='local').
  //    С ключом Strata — русское описание (полный путь: перевод → ComfyUI);
  //    без ключа — английское описание (проверяется только путь ComfyUI).
  const prompt = withTranslation
    ? 'Тестовое изображение: спелое красное яблоко на простом белом столе, мягкий дневной свет'
    : 'Test image: a ripe red apple on a plain white table, soft daylight';
  log(`[comfyui] описание: ${withTranslation ? 'русское (с переводом через Strata)' : 'английское (перевод не проверяется — нет LIVE_STRATA_KEY)'}`);
  const t0 = Date.now();
  const out = await images.generateImage({
    source: 'local',
    prompt,
    ratio: '1:1',
    stylePreset: 'none',
    kind: 'illustration'
  });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);

  // 3. Файл на диске + подпись изображения.
  check('файл изображения сохранён', !!out.absPath && fs.existsSync(out.absPath), out.path || '');
  const buf = fs.existsSync(out.absPath) ? fs.readFileSync(out.absPath) : Buffer.alloc(0);
  check('подпись изображения корректна (PNG/JPEG/GIF/WebP)', imageSignatureOk(buf), `${buf.length} байт`);

  // 3a. Перевод: русское описание ушло в ComfyUI в английском виде.
  if (withTranslation) {
    check('перевод выполнен (raw.promptEn без кириллицы)',
      !!(out.raw && out.raw.promptEn) && !/[а-яёА-ЯЁ]/.test(String(out.raw.promptEn)),
      out.raw && out.raw.promptEn ? String(out.raw.promptEn).slice(0, 80) : 'нет promptEn');
    const usageTrans = db
      .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem = 'scene_generation' AND ok = 1")
      .get().c;
    check('расход перевода записан (scene_generation, ok=1)', usageTrans >= 1, `строк: ${usageTrans}`);
  }

  // 4. Записи в БД: image_asset и расход ai_usage (provider='comfyui', схема v8).
  const row = db.prepare('SELECT * FROM image_asset WHERE id = ?').get(out.imageId);
  check('запись image_asset создана', !!row && row.ratio === '1:1' && row.kind === 'illustration', row ? `id=${row.id}` : 'нет');
  const usage = db
    .prepare("SELECT * FROM ai_usage WHERE subsystem = 'image_generation' ORDER BY id DESC LIMIT 1")
    .get();
  check(
    'расход записан (image_generation, comfyui, ok=1)',
    !!usage && usage.ok === 1 && usage.provider === 'comfyui',
    usage ? `${usage.provider}/${usage.model}` : 'нет'
  );
  log(`         модель: ${out.model}; время ~${sec} с; файл: ${out.absPath}`);

  // 5. Копия изображения в рабочую папку проекта — показать заказчику.
  const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  const ext = extMap[out.mediaType] || 'png';
  const destImg = path.resolve(root, '..', `живая-проверка-изображение-local.${ext}`);
  fs.copyFileSync(out.absPath, destImg);
  log(`         копия для заказчика: ${destImg}`);

  cleanup(dir, dbMod);
  return 0;
}

// ---------------------------------------------------------------------------
// Точка входа
// ---------------------------------------------------------------------------

const mode = String(process.argv[2] || 'all').toLowerCase();

// Режим 'all': каждый режим — в собственном процессе, потому что db.js —
// синглтон (повторный init в том же процессе не откроет вторую временную БД).
if (mode === 'all') {
  const { spawnSync } = require('node:child_process');
  const scriptPath = fileURLToPath(import.meta.url);
  let rcAll = 0;
  for (const m of ['chat', 'images', 'tts', 'comfyui']) {
    const r = spawnSync(process.execPath, [scriptPath, m], { stdio: 'inherit' });
    if (r.status === 1) rcAll = 1;
    else if (r.status === 2 && rcAll !== 1) rcAll = 2;
  }
  process.exit(rcAll);
}

let rc = 0;

if (mode === 'chat' || mode === 'all') {
  log('=== Живая проверка: чат через Strata (реальный код приложения) ===');
  rc = Math.max(rc, await checkChat());
}
if (mode === 'images' || mode === 'all') {
  log('=== Живая проверка: изображения через RouterAI (реальный код приложения) ===');
  rc = Math.max(rc, await checkImages());
}
if (mode === 'tts' || mode === 'all') {
  log('=== Живая проверка: озвучка через RouterAI (реальный код приложения) ===');
  rc = Math.max(rc, await checkTts());
}
if (mode === 'comfyui' || mode === 'all') {
  log('=== Живая проверка: локальная генерация через ComfyUI (реальный код приложения) ===');
  rc = Math.max(rc, await checkComfyui());
}

log('');
log(`Итого: PASS ${passed}, FAIL ${failed}${rc === 2 ? ' (режимы без ключей пропущены)' : ''}`);
if (failed > 0) rc = Math.max(rc, 1);
process.exit(rc);