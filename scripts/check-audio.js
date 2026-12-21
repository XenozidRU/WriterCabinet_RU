'use strict';
// ============================================================================
// Сквозная самопроверка WP18 (фаза 3): экран «Аудио», режим «Аудио», озвучка,
// монтаж и экспорт. Запускает приложение с ВРЕМЕННОЙ библиотекой (userData
// переопределён до готовности приложения), проверяет:
//   1) рендерер смонтирован без ошибок;
//   2) preload-белый список видит namespace voicegen (12 методов + 3 события);
//   3) боковая панель: кнопка «Аудио» активна, переход открывает экран «Аудио»
//      с вкладками «Озвучка»/«Голоса»/«Музыка»; вкладка «Музыка» — полноценная
//      (WP19; подробная проверка — scripts/check-music.js); вкладка «Голоса» —
//      панель голосов книги;
//   4) end-to-end озвучки через мок TTS-сервера (как Strata, ключ обязателен):
//      книга → главы → сегменты → голос повествования → генерация (события
//      прогресса приходят в рендерер) → монтаж → экспорт WAV и MP3 на диск;
//   5) после перезахода в режим «Аудио» список глав показывает кнопки «Озвучить»
//      и «Сегменты и монтаж», карточка показывает выбранную модель озвучки.
// Запуск: npm run check-audio — требуется предварительный npm run build
// (окно грузит dist/renderer/index.html). Временная БД удаляется после проверки.
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { app, BrowserWindow } = require('electron');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-audio-check-'));

// main.js фиксирует userData в момент require; переопределяем до готовности
// приложения, чтобы проверка не трогала рабочую библиотеку.
require('../src/main/main.js');
app.setPath('userData', tmpDir);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// --- Мок TTS-сервера (OpenAI-совместимый /audio/speech, ключ обязателен) -----
const MOCK_KEY = 'test-key-123';
let mockServer = null;
let mockPort = 0;
const mockState = { speechCalls: 0, lastBody: null };

function makeWav(seconds = 0.2, sampleRate = 22050) {
  const n = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // моно
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function startMockServer() {
  return new Promise((resolve) => {
    mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const url = req.url || '';
        const sendJson = (code, obj) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        const hasKey = (req.headers.authorization || '') === `Bearer ${MOCK_KEY}`;
        if (url.endsWith('/audio/speech') && req.method === 'POST') {
          if (!hasKey) return sendJson(401, { error: { message: 'Invalid API key' } });
          mockState.speechCalls += 1;
          let body = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
          mockState.lastBody = body;
          res.writeHead(200, { 'Content-Type': 'audio/wav' });
          return res.end(makeWav(0.2));
        }
        return sendJson(404, { error: { message: 'not found' } });
      });
    });
    mockServer.listen(0, '127.0.0.1', () => {
      mockPort = mockServer.address().port;
      resolve(`http://127.0.0.1:${mockPort}`);
    });
  });
}

async function main() {
  // Ждём окно (main.js создаёт его при готовности приложения).
  let win = null;
  for (let i = 0; i < 100 && !win; i++) {
    win = BrowserWindow.getAllWindows()[0] || null;
    if (!win) await sleep(100);
  }
  if (!win) throw new Error('окно приложения не открылось');
  await new Promise((resolve) => {
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', resolve);
    else resolve();
  });
  await sleep(800); // монтаж React + первый library:list

  const evalIn = (code) => win.webContents.executeJavaScript(code);

  const waitText = async (text, timeoutMs = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const found = await evalIn(`document.body.innerText.includes(${JSON.stringify(text)})`);
      if (found) return true;
      await sleep(150);
    }
    return false;
  };

  const clickMode = (label) => evalIn(`(() => {
    const btns = [...document.querySelectorAll('.sidebar__modes-btns .nav-item')];
    const b = btns.find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    if (b && !b.disabled) { b.click(); return true; }
    return false;
  })()`);

  const clickProjectTab = (label) => evalIn(`(() => {
    const btns = [...document.querySelectorAll('.project-tabs button')];
    const b = btns.find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    if (b) { b.click(); return true; }
    return false;
  })()`);

  // 1. Рендерер смонтирован.
  check(
    'рендерер смонтирован (root не пуст)',
    await evalIn(`(document.querySelector('#root')?.children.length || 0) > 0`)
  );

  // 2. Namespace voicegen в белом списке preload (12 методов + 3 события).
  const voicegenApi = await evalIn(`(() => {
    const v = window.api && window.api.voicegen;
    if (!v) return { exists: false };
    const methods = ['state', 'segments', 'generate', 'stop', 'regenerateSegment', 'setNarrator',
      'montage', 'export', 'trashList', 'trashSegment', 'trashRestore', 'trashRemove', 'trashClear'];
    const events = ['onProgress', 'onDone', 'onError'];
    return {
      exists: true,
      missingMethods: methods.filter((m) => typeof v[m] !== 'function'),
      missingEvents: events.filter((m) => typeof v[m] !== 'function')
    };
  })()`);
  check(
    'window.api.voicegen: 13 invoke-методов + 3 события (WP18)',
    voicegenApi.exists && voicegenApi.missingMethods.length === 0 && voicegenApi.missingEvents.length === 0,
    JSON.stringify(voicegenApi)
  );

  // 3. Режим «Аудио»: кнопка активна.
  const audioBtn = await evalIn(`(() => {
    const btns = [...document.querySelectorAll('.sidebar__modes-btns .nav-item')];
    const b = btns.find((x) => x.textContent.trim() === 'Аудио');
    return b ? { exists: true, disabled: b.disabled } : { exists: false };
  })()`);
  check('боковая панель: кнопка «Аудио» существует и активна',
    audioBtn.exists && audioBtn.disabled === false, JSON.stringify(audioBtn));

  // 4. Mок TTS + подготовка книги/главы/сегментов/голоса через API рендерера.
  const baseUrl = await startMockServer();
  const setup = await evalIn(`(async () => {
    const out = {};
    const book = await window.api.library.createBook({ title: 'Книга для аудио', seriesId: null });
    out.bookId = book.id;
    const pl = await window.api.structure.createPlotline(book.id, 'Линия A', '');
    const act = await window.api.structure.createAct(pl.id, 'Акт 1');
    const ch = await window.api.structure.createChapter(act.id, 'Глава 1', '');
    out.chapterId = ch.id;
    const voice = await window.api.voices.create({ bookId: book.id, name: 'Тест-голос', source: 'cloud' });
    out.voiceId = voice.id;
    const s1 = await window.api.audio.createSegment({ bookId: book.id, chapterId: ch.id, kind: 'narration', text: 'Первый фрагмент закадрового текста.' });
    const s2 = await window.api.audio.createSegment({ bookId: book.id, chapterId: ch.id, kind: 'narration', text: 'Второй фрагмент закадрового текста.' });
    const s3 = await window.api.audio.createSegment({ bookId: book.id, chapterId: ch.id, kind: 'dialogue', text: '— Диалог без голоса.', voiceId: null });
    out.segments = [s1.id, s2.id, s3.id];
    await window.api.tts.saveKey(${JSON.stringify(MOCK_KEY)});
    await window.api.tts.setSettings({ tts_base_url: ${JSON.stringify(baseUrl)} });
    await window.api.tts.setModel('mock-tts-model');
    await window.api.voicegen.setNarrator(book.id, voice.id);
    const st = await window.api.voicegen.state(book.id);
    out.state = { ttsModel: st.ttsModel, narratorVoiceId: st.narratorVoiceId };
    return out;
  })()`);
  check('подготовка: книга/глава/3 сегмента/голос/настройки TTS/голос повествования',
    setup.bookId && setup.chapterId && setup.voiceId &&
    setup.state && setup.state.ttsModel === 'mock-tts-model' && setup.state.narratorVoiceId === setup.voiceId,
    JSON.stringify({ state: setup.state }));

  // 5. Переход в режим «Аудио»: экран с вкладками (книга уже создана).
  const modeClicked = await clickMode('Аудио');
  await sleep(700);
  const audioScreen = await evalIn(`(() => {
    const t = document.body.innerText;
    const h1 = document.querySelector('.screen h1');
    const tabs = [...document.querySelectorAll('.project-tabs button')].map((b) => b.textContent.trim());
    const pressed = [...document.querySelectorAll('.sidebar__modes-btns .nav-item')]
      .find((b) => b.getAttribute('aria-pressed') === 'true');
    return {
      h1: !!h1 && h1.textContent.trim() === 'Аудио',
      tabs,
      pressedMode: pressed ? pressed.textContent.trim() : null,
      bookField: t.includes('Книга'),
      narratorField: t.includes('Голос повествования')
    };
  })()`);
  check('режим «Аудио»: экран открыт, вкладка активна, вкладки Озвучка/Голоса/Музыка',
    modeClicked && audioScreen.h1 && audioScreen.pressedMode === 'Аудио' &&
    ['Озвучка', 'Голоса', 'Музыка'].every((x) => audioScreen.tabs.includes(x)) &&
    audioScreen.bookField && audioScreen.narratorField,
    JSON.stringify(audioScreen));

  // 6. Вкладка «Музыка» — полноценная вкладка WP19 (заглушка О8 заменена;
  //    подробная проверка вкладки — scripts/check-music.js).
  const musicTab = await clickProjectTab('Музыка');
  await sleep(400);
  const musicUi = await evalIn(`(() => {
    const t = document.body.innerText;
    const loadBtn = [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Загрузить дорожку');
    return { heading: t.includes('Музыка'), note: t.includes('Фоновые WAV-дорожки'), loadBtn };
  })()`);
  check('вкладка «Музыка»: полноценная вкладка WP19 (не заглушка)',
    musicTab && musicUi.heading && musicUi.note && musicUi.loadBtn, JSON.stringify(musicUi));
  await clickProjectTab('Озвучка');
  await sleep(300);

  // 7. Генерация: события прогресса приходят в рендерер, готовность сегментов.
  const gen = await evalIn(`(async () => {
    const out = {};
    const events = [];
    const offP = window.api.voicegen.onProgress((e) => events.push(['progress', e]));
    const offD = window.api.voicegen.onDone((e) => events.push(['done', e]));
    const offE = window.api.voicegen.onError((e) => events.push(['error', e]));
    try {
      out.started = await window.api.voicegen.generate(${setup.bookId}, ${setup.chapterId});
      const t0 = Date.now();
      while (Date.now() - t0 < 20000) {
        if (events.some((x) => x[0] === 'done' || x[0] === 'error')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      out.events = events.map((x) => [x[0], x[1] && x[1].requestId !== undefined ? x[1].requestId : null]);
      const done = events.find((x) => x[0] === 'done');
      out.done = done ? done[1] : null;
      out.hasError = events.some((x) => x[0] === 'error');
      const seg = await window.api.voicegen.segments(${setup.bookId}, ${setup.chapterId});
      out.segments = seg.segments.map((s) => ({ id: s.id, state: s.state, error: s.error || null }));
      out.masterAssetId = seg.masterAssetId;
    } finally {
      offP(); offD(); offE();
    }
    return out;
  })()`);
  check('генерация: done пришёл, ошибок нет', gen.done && gen.hasError === false,
    JSON.stringify({ done: gen.done, error: gen.hasError }));
  check('генерация: события прогресса доставлены в рендерер',
    gen.events.filter((x) => x[0] === 'progress').length >= 3,
    `progress=${gen.events.filter((x) => x[0] === 'progress').length}`);
  check('генерация: сервер вызван 2 раза (диалог без голоса — без запроса)',
    mockState.speechCalls === 2, `вызовов ${mockState.speechCalls}`);
  check('генерация: тело запроса — модель и имя голоса (не id)',
    mockState.lastBody && mockState.lastBody.model === 'mock-tts-model' && mockState.lastBody.voice === 'Тест-голос',
    JSON.stringify(mockState.lastBody && { model: mockState.lastBody.model, voice: mockState.lastBody.voice }));
  const segStates = gen.segments.map((s) => s.state);
  check('генерация: сегменты 1–2 ready, сегмент 3 failed (голос не назначен)',
    segStates[0] === 'ready' && segStates[1] === 'ready' && segStates[2] === 'failed' &&
    !!gen.segments[2].error,
    JSON.stringify(gen.segments));
  check('генерация: мастер ещё не собран', gen.masterAssetId === null);

  // 7. Монтаж.
  const montage = await evalIn(`(async () => {
    const out = {};
    out.m = await window.api.voicegen.montage(${setup.bookId}, ${setup.chapterId}, { pauseMs: 300 });
    const st = await window.api.voicegen.state(${setup.bookId});
    const ch = st.chapters.find((c) => c.id === ${setup.chapterId});
    out.masterAssetId = ch ? ch.masterAssetId : null;
    out.masterDurationMs = ch ? ch.masterDurationMs : null;
    return out;
  })()`);
  check('монтаж: мастер собран (asset + длительность ≈ 700 мс: 2×200 мс + пауза 300 мс)',
    montage.masterAssetId !== null && montage.m && montage.m.durationMs >= 650 && montage.m.durationMs <= 750 &&
    montage.m.fragments === 2,
    JSON.stringify({ masterAssetId: montage.masterAssetId, ms: montage.m && montage.m.durationMs, fragments: montage.m && montage.m.fragments }));

  // 8. Экспорт WAV и MP3 на диск (targetPath — без диалога).
  const wavPath = path.join(tmpDir, 'e2e-мастер.wav');
  const mp3Path = path.join(tmpDir, 'e2e-мастер.mp3');
  const exportRes = await evalIn(`(async () => {
    const out = {};
    try {
      out.wav = await window.api.voicegen.export(${setup.bookId}, ${setup.chapterId},
        { format: 'wav', targetPath: ${JSON.stringify(wavPath)} });
      out.mp3 = await window.api.voicegen.export(${setup.bookId}, ${setup.chapterId},
        { format: 'mp3', bitrateKbps: 128, targetPath: ${JSON.stringify(mp3Path)} });
    } catch (e) {
      out.error = e.message || String(e);
    }
    return out;
  })()`);
  const wavOk = fs.existsSync(wavPath) && fs.statSync(wavPath).size > 1000;
  const mp3Buf = fs.existsSync(mp3Path) ? fs.readFileSync(mp3Path) : null;
  const mp3Ok = !!mp3Buf && mp3Buf.length > 500 && mp3Buf[0] === 0xff && (mp3Buf[1] & 0xe0) === 0xe0;
  check('экспорт WAV: файл сохранён', !exportRes.error && wavOk,
    exportRes.error || `bytes=${wavOk ? fs.statSync(wavPath).size : 0}`);
  check('экспорт MP3: файл сохранён, sync-кадры lamejs', !exportRes.error && mp3Ok,
    exportRes.error || `bytes=${mp3Buf ? mp3Buf.length : 0}`);

  // 9. Возврат в режим «Аудио» после перезахода: список глав и модель.
  await clickMode('Текст');
  await sleep(400);
  await clickMode('Аудио');
  await sleep(900);
  const reentry = await evalIn(`(() => {
    const t = document.body.innerText;
    return {
      chapter: t.includes('Глава 1'),
      voiceBtn: t.includes('Озвучить'),
      editorBtn: t.includes('Сегменты и монтаж'),
      model: t.includes('mock-tts-model'),
      narrator: t.includes('Тест-голос')
    };
  })()`);
  check('режим «Аудио» (перезаход): глава, кнопки «Озвучить»/«Сегменты и монтаж», модель, голос',
    reentry.chapter && reentry.voiceBtn && reentry.editorBtn && reentry.model && reentry.narrator,
    JSON.stringify(reentry));

  // 10. Удаление книги чистит meta конвейера (хук onBookDeleted → cleanupBook).
  const cleanup = await evalIn(`(async () => {
    const out = {};
    try {
      await window.api.library.deleteBook(${setup.bookId});
      out.deleted = true;
    } catch (e) {
      out.deleted = false;
      out.error = e.message || String(e);
    }
    return out;
  })()`);
  check('удаление книги: выполнено без ошибок', cleanup.deleted === true,
    cleanup.error || '');
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (e) {
    check(`исключение: ${e.message}`, false);
  }
  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
    if (!r.ok) failed++;
  }
  console.log(failed === 0 ? `\nВсе проверки пройдены (${results.length}).` : `\nПровалено ${failed} из ${results.length} проверок.`);
  try {
    if (mockServer) mockServer.close();
  } catch {
    /* мок уже закрыт */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    /* временная папка — не страшно */
  }
  app.exit(failed === 0 ? 0 : 1);
});