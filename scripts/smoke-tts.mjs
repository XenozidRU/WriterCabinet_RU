// ============================================================================
// Самопроверка облачного TTS (WP15, план фазы 3 §3). Поднимает локальный
// mock-сервер OpenAI-совместимого TTS (GET /models, POST /audio/speech) и
// временную БД со схемой v5. Проверяет:
//   • утилиты: normalizeFormat, clampSpeed, sniffAudioFormat;
//   • настройки: round-trip tts_model/tts_base_url, валидация адреса,
//     приоритет источника (БД → RouterAI по умолчанию), getTtsSettings;
//   • ключи: 'tts' → запасной 'openrouter', удаление пустым значением;
//   • список speech-моделей: строгая фильтрация ('speech' и 'audio' — да,
//     image/text/без модальностей — нет);
//   • синтез: сырые байты (audio/wav), SSE-поток с base64-чанками, JSON с
//     base64-полем; тело запроса (модель/голос/текст/формат/скорость);
//   • clamp скорости на уровне запроса (99 → 4, 0 → 0.25);
//   • ошибки на русском: 401 (ключ), 402 (баланс), 404 (эндпоинт), 400 (формат не поддерживается моделью);
//   • повторы 429 с backoff → успех после двух перегрузов;
//   • отмена внешним сигналом;
//   • журнал расхода: subsystem='tts', ok=1/ok=0, токены, book_id NULL;
//   • IPC: 6 каналов tts:* зарегистрированы.
// Запуск: npm run smoke-tts
// ============================================================================

import http from 'node:http';
import Database from 'better-sqlite3';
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

const settings = require('../src/main/ai/settings.js');
const tts = require('../src/main/ai/tts.js');

// env: адрес по умолчанию не должен протекать из окружения тестов
delete process.env.AI_TTS_BASE;

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// Синтетический WAV (RIFF/PCM 16-bit, 1 канал, ~0.1 с) — «эталонные байты».
function makeWav() {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * 0.1);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) buf.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), 44 + i * 2);
  return buf;
}
const wavBuf = makeWav();

// Список моделей mock-сервера: две speech-модели ('speech' и 'audio'),
// image-, text-модель и модель без модальностей (в список не должны попасть).
const MOCK_MODELS = [
  {
    id: 'openai/tts-1',
    name: 'TTS-1',
    architecture: { input_modalities: ['text'], output_modalities: ['speech'] },
    pricing: { prompt: '0.000005', completion: '0' }
  },
  {
    id: 'openai/gpt-4o-mini-tts',
    name: 'GPT-4o mini TTS',
    architecture: { input_modalities: ['text'], output_modalities: ['audio'] },
    pricing: { prompt: '0.0000005', completion: '0' }
  },
  {
    id: 'openai/dall-e-3',
    name: 'DALL·E 3',
    architecture: { input_modalities: ['text'], output_modalities: ['image'] },
    pricing: {}
  },
  {
    id: 'openai/gpt-4o',
    name: 'GPT-4o',
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    pricing: {}
  },
  { id: 'mystery/model', name: 'Mystery', pricing: {} }
];

const state = { speechCalls: 0, retryModelHits: 0, lastBody: null };

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: MOCK_MODELS }));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/audio/speech')) {
      state.speechCalls++;
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      state.lastBody = body;
      const model = String((body && body.model) || '');
      if (model === 'bad-key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"invalid key"}');
        return;
      }
      if (model === 'no-money') {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end('{"error":"insufficient balance"}');
        return;
      }
      if (model === 'missing') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      if (model === 'bad-format') {
        // Реальный ответ RouterAI для моделей без поддержки WAV (живая проверка M3).
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"response_format wav is not supported for this model (supported: mp3, pcm)","code":400}}');
        return;
      }
      if (model === 'retry-model') {
        state.retryModelHits++;
        if (state.retryModelHits < 3) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end('{"error":"rate limit"}');
          return;
        }
      }
      if (model === 'sse-model') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const half = Math.ceil(wavBuf.length / 2);
        res.write(`data: {"audio":"${wavBuf.subarray(0, half).toString('base64')}"}\n\n`);
        res.write(`data: {"delta":{"audio":"${wavBuf.subarray(half).toString('base64')}}"}}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (model === 'json-model') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ audio: wavBuf.toString('base64') }));
        return;
      }
      if (model === 'slow-model') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'audio/wav' });
          res.end(wavBuf);
        }, 400);
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wavBuf);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no such route');
  });
});

let db;
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const mockBase = `http://127.0.0.1:${port}/v1`;

  // --- временная БД и конфигурация модулей -----------------------------------
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-tts-'));
  db = new Database(path.join(tmpDir, 'library.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(schemaFile, 'utf8'));
  settings.configure({ db });

  const secretMap = new Map();
  tts.configure({
    secrets: {
      getSecret: (name) => secretMap.get(name) ?? null,
      setSecret: (name, value) => {
        const v = String(value ?? '');
        if (!v) secretMap.delete(name);
        else secretMap.set(name, v);
      }
    }
  });

  // --- утилиты ----------------------------------------------------------------
  check('normalizeFormat: MP3 → mp3', tts.normalizeFormat('MP3') === 'mp3');
  check('normalizeFormat: FLAC → flac', tts.normalizeFormat('FLAC') === 'flac');
  check('normalizeFormat: неизвестный → wav', tts.normalizeFormat('xyz') === 'wav');
  check('normalizeFormat: пусто/undefined → wav', tts.normalizeFormat('') === 'wav' && tts.normalizeFormat() === 'wav');

  check('clampSpeed: 10 → 4.0', tts.clampSpeed(10) === 4.0);
  check('clampSpeed: 0.01 → 0.25', tts.clampSpeed(0.01) === 0.25);
  check('clampSpeed: мусор → 1.0', tts.clampSpeed('abc') === 1.0);
  check('clampSpeed: 1.5 → 1.5', tts.clampSpeed(1.5) === 1.5);

  const mp3Frame = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  check('sniff: RIFF/WAVE → wav', tts.sniffAudioFormat(wavBuf) === 'wav');
  check('sniff: ID3 → mp3', tts.sniffAudioFormat(Buffer.concat([Buffer.from('ID3'), wavBuf])) === 'mp3');
  check('sniff: кадр 0xFFFB → mp3', tts.sniffAudioFormat(mp3Frame) === 'mp3');
  check('sniff: OggS → ogg', tts.sniffAudioFormat(Buffer.from('OggS        ')) === 'ogg');
  check('sniff: fLaC → flac', tts.sniffAudioFormat(Buffer.from('fLaC        ')) === 'flac');
  check('sniff: мусор → null', tts.sniffAudioFormat(Buffer.from('это не аудио вообще!!!')) === null);
  check('sniff: короткий буфер → null', tts.sniffAudioFormat(Buffer.from('RIFF')) === null);

  // --- настройки (round-trip, валидация, приоритет) ---------------------------
  settings.save({ tts_model: 'openai/tts-1', tts_base_url: 'https://example.test/v1/' });
  const cfg = settings.get();
  check('settings: tts_model round-trip', cfg.tts_model === 'openai/tts-1', String(cfg.tts_model));
  check('settings: tts_base_url round-trip (слэши срезаны)', cfg.tts_base_url === 'https://example.test/v1',
    String(cfg.tts_base_url));
  check('settings: ttsBase берёт адрес из БД (приоритет)', tts.ttsBase() === 'https://example.test/v1');

  let threw = false;
  try {
    settings.save({ tts_base_url: 'not-a-url' });
  } catch (e) {
    threw = /http/i.test(String(e.message));
  }
  check('settings: невалидный адрес TTS → ошибка на русском', threw);

  settings.save({ tts_base_url: null });
  check('settings: пусто → RouterAI по умолчанию', tts.ttsBase() === tts.DEFAULT_TTS_BASE,
    tts.ttsBase());
  check('DEFAULT_TTS_BASE = https://routerai.ru/api/v1', tts.DEFAULT_TTS_BASE === 'https://routerai.ru/api/v1');

  // --- ключи и настройки источника --------------------------------------------
  let view = tts.getTtsSettings();
  check('getTtsSettings: без ключей has_key=false', view.has_key === false);
  check('getTtsSettings: effective_base_url — RouterAI по умолчанию', view.effective_base_url === tts.DEFAULT_TTS_BASE);

  tts.saveTtsKey('sk-tts-test');
  check('saveTtsKey: ключ "tts" → has_key=true', tts.getTtsSettings().has_key === true);
  tts.saveTtsKey('');
  check('saveTtsKey: пустое значение удаляет ключ', tts.getTtsSettings().has_key === false);
  secretMap.set('openrouter', 'sk-or-fallback');
  check('ключ "tts" отсутствует → запасной "openrouter"', tts.getTtsSettings().has_key === true);
  secretMap.delete('openrouter');
  check('оба ключа пусты → has_key=false', tts.getTtsSettings().has_key === false);

  settings.save({ tts_model: 'openai/gpt-4o-mini-tts' });
  check('setTtsModel: сохраняет модель', settings.get().tts_model === 'openai/gpt-4o-mini-tts');
  tts.setTtsModel(null);
  check('setTtsModel(null): сбрасывает', settings.get().tts_model === null);
  tts.setTtsModel('   ');
  check('setTtsModel("  "): пустая строка → null', settings.get().tts_model === null);

  const view2 = tts.setTtsSettings({ tts_base_url: 'https://x.test/api/v1/' });
  check('setTtsSettings: нормализует адрес', view2.tts_base_url === 'https://x.test/api/v1' &&
    view2.effective_base_url === 'https://x.test/api/v1');
  settings.save({ tts_base_url: mockBase });

  // --- IPC: каналы зарегистрированы -------------------------------------------
  const handlers = {};
  tts.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  const need = ['tts:list-models', 'tts:set-model', 'tts:settings', 'tts:set-settings', 'tts:save-key', 'tts:sample'];
  check('IPC: все 6 каналов tts:* зарегистрированы', need.every((c) => typeof handlers[c] === 'function'));
  const ipcView = await handlers['tts:settings']();
  check('IPC tts:settings возвращает view с effective_base_url', ipcView && ipcView.effective_base_url === mockBase);

  // --- список speech-моделей ----------------------------------------------------
  const models = await tts.listTtsModels({ apiKey: 'sk-test', baseUrl: mockBase });
  const ids = models.map((m) => m.id).sort();
  check('listTtsModels: только speech/audio-модели (2 из 5)', models.length === 2, ids.join(','));
  check('listTtsModels: tts-1 и gpt-4o-mini-tts в списке',
    ids.includes('openai/tts-1') && ids.includes('openai/gpt-4o-mini-tts'));
  check('listTtsModels: image/text/без модальностей исключены',
    !ids.includes('openai/dall-e-3') && !ids.includes('openai/gpt-4o') && !ids.includes('mystery/model'));
  check('listTtsModels: поля модели заполнены', typeof models[0].name === 'string' && Array.isArray(models[0].outputModalities));

  // --- синтез: сырые байты -------------------------------------------------------
  secretMap.set('openrouter', 'sk-test');
  settings.save({ tts_model: 'openai/tts-1' });
  const input = 'Привет, мир! Это проверка синтеза речи.';
  const r1 = await tts.synthesize({ voice: 'alloy', input, format: 'wav' });
  check('synthesize: формат опознан как wav', r1.format === 'wav');
  check('synthesize: байты совпадают с ответом сервера', Buffer.from(r1.data).equals(wavBuf),
    `bytes=${r1.bytes}`);
  check('synthesize: поля результата (model/voice/bytes/inputChars)',
    r1.model === 'openai/tts-1' && r1.voice === 'alloy' && r1.bytes === wavBuf.length && r1.inputChars === input.length);
  check('synthesize: тело запроса (модель/голос/текст/формат)',
    state.lastBody && state.lastBody.model === 'openai/tts-1' && state.lastBody.voice === 'alloy' &&
    state.lastBody.input === input && state.lastBody.response_format === 'wav');
  check('synthesize: скорость по умолчанию 1', state.lastBody.speed === 1, String(state.lastBody && state.lastBody.speed));

  await tts.synthesize({ model: 'openai/tts-1', voice: 'echo', input: 'x', speed: 99 });
  check('synthesize: скорость 99 → clamp 4.0', state.lastBody.speed === 4, String(state.lastBody.speed));
  await tts.synthesize({ model: 'openai/tts-1', voice: 'echo', input: 'x', speed: 0 });
  check('synthesize: скорость 0 → clamp 0.25', state.lastBody.speed === 0.25, String(state.lastBody.speed));

  // --- синтез: SSE и JSON --------------------------------------------------------
  const r2 = await tts.synthesize({ model: 'sse-model', voice: 'alloy', input: 'SSE-тест' });
  check('synthesize: SSE base64-чанки склеены в WAV', r2.format === 'wav' && Buffer.from(r2.data).equals(wavBuf));
  const r3 = await tts.synthesize({ model: 'json-model', voice: 'alloy', input: 'JSON-тест' });
  check('synthesize: JSON base64-поле разобран', r3.format === 'wav' && Buffer.from(r3.data).equals(wavBuf));

  // --- ошибки HTTP ----------------------------------------------------------------
  const expectErr = async (model, re, name) => {
    try {
      await tts.synthesize({ model, voice: 'alloy', input: 'тест' });
      check(name, false, 'ошибки не случилось');
    } catch (e) {
      check(name, re.test(String(e.message)), String(e.message).slice(0, 80));
    }
  };
  await expectErr('bad-key', /ключ/i, 'ошибка 401: ключ не принят');
  await expectErr('no-money', /средств|баланс/i, 'ошибка 402: баланс');
  await expectErr('missing', /эндпоинт/i, 'ошибка 404: эндпоинт не найден');
  // 400 «модель не поддерживает формат» — по-русски, со списком доступных форматов.
  try {
    await tts.synthesize({ model: 'bad-format', voice: 'alloy', input: 'тест' });
    check('ошибка 400: формат не поддерживается моделью', false, 'ошибки не случилось');
  } catch (e) {
    const m = String(e.message);
    check('ошибка 400: формат не поддерживается — по-русски, со списком форматов',
      /не поддерживает wav/i.test(m) && /mp3, pcm/.test(m), m.slice(0, 120));
  }

  // --- повторы 429 ------------------------------------------------------------------
  state.retryModelHits = 0;
  const callsBefore = state.speechCalls;
  const r4 = await tts.synthesize({ model: 'retry-model', voice: 'alloy', input: 'retry-тест' });
  check('synthesize: 429×2 → успех на 3-й попытке',
    Buffer.from(r4.data).equals(wavBuf) && state.retryModelHits === 3 &&
    state.speechCalls - callsBefore === 3,
    `hits=${state.retryModelHits}`);

  // --- валидация входа -----------------------------------------------------------------
  settings.save({ tts_model: null });
  try {
    await tts.synthesize({ voice: 'alloy', input: 'тест' });
    check('synthesize: без модели → ошибка', false);
  } catch (e) {
    check('synthesize: без модели → ошибка на русском', /Модель озвучки не выбрана/.test(String(e.message)));
  }
  settings.save({ tts_model: 'openai/tts-1' });
  try {
    await tts.synthesize({ voice: '', input: 'тест' });
    check('synthesize: пустой голос → ошибка', false);
  } catch (e) {
    check('synthesize: пустой голос → ошибка на русском', /голос/i.test(String(e.message)));
  }
  try {
    await tts.synthesize({ voice: 'alloy', input: '   ' });
    check('synthesize: пустой текст → ошибка', false);
  } catch (e) {
    check('synthesize: пустой текст → ошибка на русском', /пуст/i.test(String(e.message)));
  }
  secretMap.delete('openrouter');
  try {
    await tts.synthesize({ voice: 'alloy', input: 'тест' });
    check('synthesize: без ключа → ошибка', false);
  } catch (e) {
    check('synthesize: без ключа → ошибка на русском', /ключ/i.test(String(e.message)));
  }
  secretMap.set('openrouter', 'sk-test');

  // --- отмена внешним сигналом -----------------------------------------------------------
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 50);
  try {
    await tts.synthesize({ model: 'slow-model', voice: 'alloy', input: 'отмена', signal: ctrl.signal });
    check('synthesize: отмена сигналом → ошибка', false, 'синтез завершился вместо отмены');
  } catch (e) {
    const txt = `${e.name} ${e.message}`;
    check('synthesize: отмена сигналом → «Синтез отменён»', /отмен|AbortError|abort/i.test(txt), txt.slice(0, 80));
  }

  // --- журнал расхода ---------------------------------------------------------------------
  const okRows = db.prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem='tts' AND ok=1").get().c;
  const failRows = db.prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE subsystem='tts' AND ok=0").get().c;
  check('ai_usage: успешные записи subsystem=tts (≥5)', okRows >= 5, `ok=${okRows}`);
  check('ai_usage: записи ошибок subsystem=tts (≥5: 401/402/404/400-формат/отмена)', failRows >= 5, `fail=${failRows}`);
  const row = db.prepare(
    "SELECT * FROM ai_usage WHERE subsystem='tts' AND ok=1 AND model='openai/tts-1' ORDER BY id DESC LIMIT 1"
  ).get();
  check('ai_usage: поля записи (provider, токены, book_id NULL)',
    !!row && row.provider === 'openrouter' && row.prompt_tokens >= 1 && row.completion_tokens === 0 && row.book_id === null,
    row ? `prompt=${row.prompt_tokens}` : 'нет строки');

  // --- итог --------------------------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  console.log(`Smoke TTS (WP15): ${results.length - failed.length}/${results.length} проверок пройдено`);
  for (const r of results) {
    console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.extra ? ` — ${r.extra}` : ''}`);
  }
  server.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
} catch (e) {
  console.error('СМОК-ТЕСТ TTS УПАЛ:', e);
  try { server.close(); } catch { /* уже закрыт */ }
  try { db && db.close(); } catch { /* уже закрыта */ }
  process.exit(1);
}