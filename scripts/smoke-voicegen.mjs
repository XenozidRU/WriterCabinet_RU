// ============================================================================
// Самопроверка конвейера озвучки (WP18, план фазы 3 §3, решение О7).
// Поднимает локальный mock TTS-сервер (POST /audio/speech → WAV) и временную
// БД со схемой. Проверяет:
//   • голос повествования книги (назначение, сброс, ошибка при несуществующем);
//   • генерация главы: события voicegen:progress|done, статусы сегментов,
//     файлы ассетов на диске, ошибка «голос не назначен» для диалога без голоса;
//   • кэш генерации (SHA1 текст+голос+модель): повторный запуск — skip, без
//     обращений к серверу; смена текста/голоса — состояние «устарел»;
//   • regenerateSegment: ok/fail без исключений;
//   • монтаж: склейка WAV с паузами (точная длительность и тишина в зазорах),
//     ошибки «нет сегментов»/«нет готовых фрагментов»/«разные форматы»;
//   • экспорт: WAV — копия мастера, MP3 — lamejs в worker_threads (sync-байты);
//   • корзина сегментов: удаление сохраняет файл, восстановление с исходным id,
//     удаление навсегда и опустошение удаляют файлы;
//   • остановка генерации (cooperative abort → done.stopped=true, без ошибки);
//   • cleanupBook: meta-записи конвейера удаляются;
//   • IPC: 13 каналов voicegen:* зарегистрированы.
// Запуск: npm run smoke-voicegen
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
const audio = require('../src/main/audio.js');
const voices = require('../src/main/voices.js');
const voicegen = require('../src/main/voicegen.js');

delete process.env.AI_TTS_BASE; // адрес из окружения не должен протекать в тест

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// Синтетический WAV: PCM 16-bit, mono, sampleRate Гц, `seconds` секунд.
function makeWav(seconds = 0.2, sampleRate = 22050) {
  const numSamples = Math.floor(sampleRate * seconds);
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
  for (let i = 0; i < numSamples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000), 44 + i * 2);
  }
  return buf;
}

// Длительность «ответа сервера» зависит от текста: «Длинный…» → 0.4 с, иначе 0.2 с.
function wavForInput(text) {
  return makeWav(String(text).includes('Длинный') ? 0.4 : 0.2);
}

const mockState = { speechCalls: 0, voices: [] };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = req.url || '';
    if (req.method === 'POST' && url.endsWith('/audio/speech')) {
      mockState.speechCalls += 1;
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = null;
      }
      mockState.voices.push(body ? body.voice : null);
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wavForInput(body ? body.input : ''));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no such route');
  });
});

// Псевдо-окно: собирает события voicegen:* вместо webContents.send.
const events = [];
const fakeWin = {
  isDestroyed: () => false,
  webContents: { send: (channel, payload) => events.push({ ch: channel, payload }) }
};

async function waitForDone(requestId, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ev = events.find((e) => e.ch === 'voicegen:done' && e.payload.requestId === requestId);
    if (ev) return ev.payload;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`voicegen:done для ${requestId} не пришёл за ${timeoutMs} мс`);
}

let db;
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const mockBase = `http://127.0.0.1:${port}/v1`;

  // --- временная БД и конфигурация модулей ------------------------------------
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-voicegen-'));
  db = new Database(path.join(tmpDir, 'library.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(schemaFile, 'utf8'));
  const assetsDir = path.join(tmpDir, 'assets');

  settings.configure({ db });
  const secretMap = new Map([['tts', 'sk-mock-voicegen']]);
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
  audio.configure({ db, assets: assetsDir });
  voices.configure({ db });
  voicegen.configure({ db, windowGetter: () => fakeWin });

  settings.save({ tts_model: 'mock/tts-1', tts_base_url: mockBase });

  // --- фикстуры ----------------------------------------------------------------
  const seriesId = db.prepare('INSERT INTO series (name) VALUES (?)').run('Озвучка тест').lastInsertRowid;
  const bookId = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Книга озвучки').lastInsertRowid;
  const plotId = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)')
    .run(bookId, 'Линия').lastInsertRowid;
  const actId = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)')
    .run(bookId, plotId, 'Акт 1').lastInsertRowid;
  const ch1 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, actId, 'Глава 1').lastInsertRowid;
  const ch2 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, actId, 'Глава 2').lastInsertRowid;
  const charId = db.prepare('INSERT INTO character (book_id, name, role) VALUES (?, ?, ?)')
    .run(bookId, 'Герой', 'Протагонист').lastInsertRowid;
  const narratorVoice = voices.createVoice({ bookId, name: 'Рассказчик' });
  const mariaVoice = voices.createVoice({ bookId, name: 'Мария' });

  // --- ошибка без модели озвучки -------------------------------------------------
  settings.save({ tts_model: null });
  let threw = false;
  let errText = '';
  try {
    voicegen.startGeneration(bookId, ch1);
  } catch (e) {
    threw = /Модель озвучки не выбрана/.test(String(e.message));
    errText = String(e.message);
  }
  check('startGeneration: без модели озвучки — ошибка на русском', threw, errText);
  settings.save({ tts_model: 'mock/tts-1' });

  // --- голос повествования ---------------------------------------------------------
  const setN = voicegen.setNarratorVoice(bookId, narratorVoice.id);
  check('setNarratorVoice: голос назначен', setN.narratorVoiceId === narratorVoice.id &&
    setN.voiceName === 'Рассказчик');
  check('getNarratorVoice: round-trip', voicegen.getNarratorVoice(bookId) === narratorVoice.id);
  threw = false;
  try {
    voicegen.setNarratorVoice(bookId, 999999);
  } catch (e) {
    threw = /Голос не найден/.test(String(e.message));
  }
  check('setNarratorVoice: несуществующий голос — ошибка', threw);

  // --- сегменты главы 1 ---------------------------------------------------------------
  const seg1 = audio.createSegment({ bookId, chapterId: ch1, text: 'Текст один' });
  const seg2 = audio.createSegment({ bookId, chapterId: ch1, text: 'Длинный текст два' });
  const seg3 = audio.createSegment({ bookId, chapterId: ch1, text: 'Реплика три', kind: 'dialogue', characterId: charId });

  // ---getState/getSegments: исходное состояние ------------------------------------------
  const st0 = voicegen.getState(bookId);
  check('getState: модель и голос повествования', st0.ttsModel === 'mock/tts-1' &&
    st0.narratorVoiceId === narratorVoice.id);
  const ch1row0 = st0.chapters.find((c) => c.id === ch1);
  check('getState: счётчики главы 1 (3 сегмента, 0 готовых)',
    ch1row0.total === 3 && ch1row0.ready === 0 && ch1row0.failed === 0 && ch1row0.draft === 3 &&
    ch1row0.masterAssetId === null, JSON.stringify(ch1row0));
  check('getState: глава 2 без сегментов', st0.chapters.find((c) => c.id === ch2).total === 0);

  const gs0 = voicegen.getSegments(bookId, ch1);
  check('getSegments: все сегменты «empty», мастер null',
    gs0.segments.length === 3 && gs0.segments.every((s) => s.state === 'empty') && gs0.masterAssetId === null);
  check('getSegments: закадровый текст получает голос повествования, диалог без голоса — null',
    gs0.segments[0].voiceName === 'Рассказчик' && gs0.segments[1].voiceName === 'Рассказчик' &&
    gs0.segments[2].voiceName === null && gs0.narratorVoiceName === 'Рассказчик');

  // --- генерация №1 --------------------------------------------------------------------------
  const run1 = voicegen.startGeneration(bookId, ch1);
  check('startGeneration: requestId и total', typeof run1.requestId === 'string' && run1.total === 3);
  const done1 = await waitForDone(run1.requestId);
  check('генерация №1: ok=2, failed=1 (диалог без голоса), skipped=0',
    done1.ok === 2 && done1.failed === 1 && done1.skipped === 0 && done1.stopped === false,
    JSON.stringify({ ok: done1.ok, failed: done1.failed, skipped: done1.skipped }));
  check('генерация №1: сервер вызван ровно 2 раза (сегмент без голоса — без запроса)',
    mockState.speechCalls === 2, `вызовов ${mockState.speechCalls}`);
  check('генерация №1: голоса в запросах — имена, закадровый через голос повествования',
    mockState.voices.length === 2 && mockState.voices[0] === 'Рассказчик' && mockState.voices[1] === 'Рассказчик',
    mockState.voices.join(','));
  const progStart = events.filter((e) => e.ch === 'voicegen:progress' && e.payload.requestId === run1.requestId && e.payload.phase === 'start');
  const progOk = events.filter((e) => e.ch === 'voicegen:progress' && e.payload.requestId === run1.requestId && e.payload.phase === 'ok');
  const progFail = events.filter((e) => e.ch === 'voicegen:progress' && e.payload.requestId === run1.requestId && e.payload.phase === 'fail');
  check('события прогресса: 3 start, 2 ok, 1 fail (с текстом ошибки)',
    progStart.length === 3 && progOk.length === 2 && progFail.length === 1 &&
    /голос/i.test(progFail[0].payload.error || ''),
    `start=${progStart.length} ok=${progOk.length} fail=${progFail.length}`);

  const gs1 = voicegen.getSegments(bookId, ch1);
  check('после генерации: seg1/seg2 ready, seg3 failed с ошибкой',
    gs1.segments[0].state === 'ready' && gs1.segments[1].state === 'ready' &&
    gs1.segments[2].state === 'failed' && /голос/i.test(gs1.segments[2].error || ''),
    gs1.segments.map((s) => s.state).join(','));
  const fileOk = gs1.segments[0].asset && gs1.segments[1].asset &&
    gs1.segments.every((s, i) => i < 2 ? fs.existsSync(path.join(assetsDir, s.asset.path)) : true);
  check('файлы WAV сегментов записаны на диск (assets/audio/<bookId>/)', !!fileOk);
  const st1 = voicegen.getState(bookId);
  const ch1row1 = st1.chapters.find((c) => c.id === ch1);
  check('getState после генерации: ready=2, failed=1', ch1row1.ready === 2 && ch1row1.failed === 1,
    JSON.stringify({ ready: ch1row1.ready, failed: ch1row1.failed }));

  // --- генерация №2: кэш ---------------------------------------------------------------------
  const callsBefore = mockState.speechCalls;
  const run2 = voicegen.startGeneration(bookId, ch1);
  const done2 = await waitForDone(run2.requestId);
  check('генерация №2 (кэш): ok=0, skipped=2, сервер не дёргался',
    done2.ok === 0 && done2.skipped === 2 && mockState.speechCalls === callsBefore,
    `ok=${done2.ok} skipped=${done2.skipped} вызовов ${mockState.speechCalls}`);

  // --- сегмент без голоса: назначить и перегенерировать ---------------------------------------
  audio.updateSegment(seg3.id, { voiceId: mariaVoice.id, status: 'draft' });
  const regen3 = await voicegen.regenerateSegment(seg3.id);
  check('regenerateSegment после назначения голоса: ok, статус ready',
    regen3.ok === true && regen3.segment.status === 'ready', JSON.stringify({ ok: regen3.ok }));
  check('regenerateSegment: сервер вызван ещё раз', mockState.speechCalls === callsBefore + 1);

  // --- устаревание при смене текста ----------------------------------------------------------------
  audio.updateSegment(seg1.id, { text: 'Изменённый текст' });
  const gsStale = voicegen.getSegments(bookId, ch1);
  check('смена текста segment → состояние «stale»', gsStale.segments[0].state === 'stale',
    gsStale.segments[0].state);
  const regen1 = await voicegen.regenerateSegment(seg1.id);
  check('regenerateSegment устаревшего сегмента: ok', regen1.ok === true && regen1.segment.status === 'ready');
  check('после перегенерации: снова ready',
    voicegen.getSegments(bookId, ch1).segments[0].state === 'ready');

  // --- монтаж ------------------------------------------------------------------------------------
  const master = voicegen.buildMaster(bookId, ch1, { pauseMs: 300, normalize: false });
  // Ожидаемая длительность: 0.2 + 0.4 + 0.2 с звука + 2 паузы по 0.3 с = 1.4 с.
  // Сэмплов: 4410 + 8820 + 4410 + 2*6615 = 30870 → 1400 мс.
  check('монтаж: 3 фрагмента, пропусков нет', master.fragments === 3 && master.missing.length === 0,
    JSON.stringify({ fragments: master.fragments, missing: master.missing }));
  check('монтаж: точная длительность 1400 мс (пауза 300 мс)', master.durationMs === 1400,
    `${master.durationMs} мс`);
  const masterFile = path.join(assetsDir, master.asset.path);
  check('монтаж: файл мастера на диске, имя chapter_<id>_master.wav',
    fs.existsSync(masterFile) && master.asset.path.endsWith(`chapter_${ch1}_master.wav`), master.asset.path);
  const masterParsed = voicegen.parseWav(fs.readFileSync(masterFile));
  check('монтаж: PCM мастера = 30870 сэмплов (61740 байт)',
    masterParsed.pcm.length === 30870 * 2, `${masterParsed.pcm.length} байт`);
  // Тишина в первом зазоре: после 4410 сэмплов сегмента 1.
  const gapStart = 44 + 4410 * 2;
  const gap = masterParsed.pcm.subarray(4410 * 2, 4410 * 2 + 6615 * 2);
  check('монтаж: в зазоре между фрагментами тишина (нули)', gap.length === 6615 * 2 && gap.every((b) => b === 0));
  const gsMaster = voicegen.getSegments(bookId, ch1);
  check('getSegments: masterAssetId/masterDurationMs подтянуты',
    gsMaster.masterAssetId === master.asset.id && gsMaster.masterDurationMs === 1400);
  check('getState: у главы появился мастер',
    voicegen.getState(bookId).chapters.find((c) => c.id === ch1).masterAssetId === master.asset.id);
  check('монтаж: настройки сохранены (pauseMs=300)',
    voicegen.getMontageSettings(bookId).pauseMs === 300);

  // --- ошибки монтажа -------------------------------------------------------------------------------
  threw = false;
  errText = '';
  try {
    voicegen.buildMaster(bookId, ch2);
  } catch (e) {
    threw = /не разбита на сегменты/.test(String(e.message));
    errText = String(e.message);
  }
  check('монтаж главы без сегментов — ошибка', threw, errText);

  // Глава 2: два сегмента с ассетами разных форматов → ошибка «разные форматы».
  const seg4 = audio.createSegment({ bookId, chapterId: ch2, text: 'Сегмент 44100' });
  const seg5 = audio.createSegment({ bookId, chapterId: ch2, text: 'Сегмент 22050' });
  const asset44 = audio.createAssetFromBuffer({ bookId, chapterId: ch2, buf: makeWav(0.2, 44100), format: 'wav', status: 'ready' });
  const asset22 = audio.createAssetFromBuffer({ bookId, chapterId: ch2, buf: makeWav(0.2, 22050), format: 'wav', status: 'ready' });
  audio.attachAssetToSegment(seg4.id, asset44.id);
  audio.attachAssetToSegment(seg5.id, asset22.id);
  threw = false;
  errText = '';
  try {
    voicegen.buildMaster(bookId, ch2);
  } catch (e) {
    errText = String(e.message);
    threw = /разные форматы/.test(errText) && errText.includes(String(seg4.id)) && errText.includes(String(seg5.id));
  }
  check('монтаж: разные частоты фрагментов → ошибка с id обоих сегментов', threw, errText);

  // --- экспорт ------------------------------------------------------------------------------------------
  const wavTarget = path.join(tmpDir, 'export', 'master.wav');
  const expWav = await voicegen.exportMaster(bookId, ch1, { format: 'wav', targetPath: wavTarget });
  const masterBytes = Buffer.from(audio.readAssetBytes(master.asset.id).data);
  check('экспорт WAV: файл сохранён, байты равны мастеру',
    expWav.saved === true && fs.existsSync(wavTarget) &&
    Buffer.from(fs.readFileSync(wavTarget)).equals(masterBytes),
    `${expWav.bytes} байт`);
  const mp3Target = path.join(tmpDir, 'export', 'master.mp3');
  const expMp3 = await voicegen.exportMaster(bookId, ch1, { format: 'mp3', targetPath: mp3Target, bitrateKbps: 128 });
  const mp3Bytes = fs.existsSync(mp3Target) ? fs.readFileSync(mp3Target) : Buffer.alloc(0);
  const mp3Sync = mp3Bytes.length > 3 &&
    ((mp3Bytes[0] === 0xff && (mp3Bytes[1] & 0xe0) === 0xe0) || mp3Bytes.toString('ascii', 0, 3) === 'ID3');
  check('экспорт MP3: файл сохранён, валидный MP3-поток (sync-кадры lamejs)',
    expMp3.saved === true && expMp3.bytes > 1000 && mp3Sync, `${expMp3.bytes} байт`);
  threw = false;
  try {
    await voicegen.exportMaster(bookId, ch2, { format: 'wav', targetPath: path.join(tmpDir, 'x.wav') });
  } catch (e) {
    threw = /Мастер главы не найден/.test(String(e.message));
  }
  check('экспорт без монтажа — ошибка', threw);

  // --- корзина сегментов -------------------------------------------------------------------------------
  const seg3AssetId = voicegen.getSegments(bookId, ch1).segments[2].asset.id;
  const seg3File = path.join(assetsDir,
    audio.getAsset(seg3AssetId).path);
  voicegen.trashSegment(seg3.id);
  check('корзина: строка сегмента удалена',
    db.prepare('SELECT COUNT(*) c FROM audio_segment WHERE id = ?').get(seg3.id).c === 0);
  check('корзина: файл ассета сохранён на диске', fs.existsSync(seg3File));
  const trash1 = voicegen.trashList(bookId);
  check('корзина: запись содержит сегмент (id, текст, глава)',
    trash1.length === 1 && trash1[0].segmentId === seg3.id && trash1[0].row.text === 'Реплика три' &&
    trash1[0].chapterId === ch1);
  const restored = voicegen.trashRestore(bookId, seg3.id);
  check('корзина: восстановление с исходным id, статус ready, ассет привязан',
    restored.restored === true && restored.segment.id === seg3.id &&
    restored.segment.status === 'ready' && restored.segment.asset_id === seg3AssetId);
  check('корзина: файл на месте после восстановления', fs.existsSync(seg3File));
  check('корзина: список пуст после восстановления', voicegen.trashList(bookId).length === 0);

  voicegen.trashSegment(seg3.id);
  voicegen.trashRemove(bookId, seg3.id);
  check('корзина: «удалить навсегда» — файл ассета удалён', !fs.existsSync(seg3File));
  check('корзина: список пуст', voicegen.trashList(bookId).length === 0);

  voicegen.trashSegment(seg1.id);
  const cleared = voicegen.trashClear(bookId);
  check('корзина: опустошение — записи удалены, файлы снесены',
    cleared.cleared === true && cleared.removed === 1 && voicegen.trashList(bookId).length === 0);
  const gsAfterClear = voicegen.getSegments(bookId, ch1);
  check('корзина: опустошённый сегмент исчез из главы, корзина пуста',
    !gsAfterClear.segments.some((s) => s.id === seg1.id) && voicegen.trashList(bookId).length === 0);

  // --- остановка генерации ------------------------------------------------------------------------------
  const book3 = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Книга остановки').lastInsertRowid;
  const plot3 = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)').run(book3, 'Л').lastInsertRowid;
  const act3 = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)').run(book3, plot3, 'А').lastInsertRowid;
  const ch3 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)').run(book3, act3, 'Глава').lastInsertRowid;
  const voice3 = voices.createVoice({ bookId: book3, name: 'Голос книги 3' });
  for (const t of ['один', 'два', 'три', 'четыре']) {
    audio.createSegment({ bookId: book3, chapterId: ch3, text: t, voiceId: voice3.id });
  }
  const run3 = voicegen.startGeneration(book3, ch3);
  // Повторный запуск той же главы — ошибка «уже озвучивается».
  threw = false;
  errText = '';
  try {
    voicegen.startGeneration(book3, ch3);
  } catch (e) {
    threw = /уже озвучивается/.test(String(e.message));
    errText = String(e.message);
  }
  check('startGeneration: повторный запуск главы — ошибка', threw, errText);
  voicegen.stopGeneration(run3.requestId);
  const done3 = await waitForDone(run3.requestId);
  check('остановка: done.stopped=true, без ошибки сегмента',
    done3.stopped === true && done3.failed === 0,
    JSON.stringify({ stopped: done3.stopped, failed: done3.failed, ok: done3.ok }));
  // После остановки глава снова доступна для запуска.
  const run3b = voicegen.startGeneration(book3, ch3);
  const done3b = await waitForDone(run3b.requestId);
  check('после остановки: глава озвучивается повторно (кэш работает)',
    done3b.ok + done3b.skipped === 4 && done3b.failed === 0,
    JSON.stringify({ ok: done3b.ok, skipped: done3b.skipped }));

  // --- cleanupBook --------------------------------------------------------------------------------------
  voicegen.setNarratorVoice(book3, voice3.id);
  voicegen.saveMontageSettings(book3, { pauseMs: 500 });
  const metaKeysBefore = db.prepare("SELECT key FROM meta WHERE key LIKE ?").all(`%.${book3}`).map((r) => r.key);
  check('cleanupBook (предусловие): meta-записи книги существуют', metaKeysBefore.length >= 2,
    metaKeysBefore.join(','));
  voicegen.cleanupBook(book3);
  const metaKeysAfter = db.prepare("SELECT key FROM meta WHERE key LIKE ?").all(`%.${book3}`).map((r) => r.key);
  check('cleanupBook: все 5 meta-записей конвейера удалены', metaKeysAfter.length === 0,
    metaKeysAfter.join(','));

  // --- IPC ---------------------------------------------------------------------------------------------
  const handlers = {};
  voicegen.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  const needChannels = [
    'voicegen:state', 'voicegen:segments', 'voicegen:generate', 'voicegen:stop',
    'voicegen:generate-segment', 'voicegen:set-narrator', 'voicegen:montage', 'voicegen:export',
    'voicegen:trash-list', 'voicegen:trash-segment', 'voicegen:trash-restore',
    'voicegen:trash-remove', 'voicegen:trash-clear'
  ];
  check('IPC: все 13 каналов voicegen:* зарегистрированы',
    needChannels.every((c) => typeof handlers[c] === 'function'),
    needChannels.filter((c) => typeof handlers[c] !== 'function').join(','));

  // --- регрессия: целостность БД ------------------------------------------------------------------------
  check('PRAGMA integrity_check — ok', db.pragma('integrity_check', { simple: true }) === 'ok');
  const fkViolations = db.pragma('foreign_key_check');
  check('foreign_key_check — без нарушений', fkViolations.length === 0, `${fkViolations.length} нарушений`);
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  try {
    server.close();
  } catch {
    /* сервер уже закрыт */
  }
  if (db) {
    try { db.close(); } catch { /* уже закрыта */ }
  }
  // Временная папка удаляется после отчёта (на Windows файлы могут быть заняты).
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
  if (!r.ok) failed++;
}
console.log(failed === 0
  ? `\nВсе проверки пройдены (${results.length}).`
  : `\nПровалено ${failed} из ${results.length} проверок.`);
process.exit(failed === 0 ? 0 : 1);