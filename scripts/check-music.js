'use strict';
// ============================================================================
// Сквозная самопроверка вкладки «Музыка» экрана «Аудио» в настоящем окне
// приложения (хвост приёмки M3, HANDOFF §11 п.5; WP19 — план фазы 3).
// Запускает приложение с ВРЕМЕННОЙ библиотекой (userData переопределён до
// готовности приложения), проверяет:
//   1) рендерер смонтирован без ошибок;
//   2) preload-белый список видит namespace music (7 методов);
//   3) вкладка «Музыка» — полноценная (WP19): заголовок, пояснение, кнопка
//      «Загрузить дорожку», селект привязки, пустое состояние;
//   4) загрузка WAV-дорожки (через API, файл на диске) → строка дорожки:
//      имя, длительность, кнопка прослушивания, громкость, привязка;
//   5) правка дорожки через UI: переименование, громкость, привязка к главе
//      (события focusout/change — как у настоящего пользователя);
//   6) прослушивание: кнопка переключается «▶ Слушать» → «⏸ Стоп» → стоп;
//   7) удаление через UI с подтверждением: строка исчезает, файл с диска;
//   8) end-to-end сведения: генерация главы через мок TTS → «Монтаж» в
//      редакторе главы → уведомление «сведено дорожек: 1», мастер собран;
//   9) удаление книги уносит папку music с диска (каскад WP19).
// Запуск: npm run check-music — требуется предварительный npm run build
// (окно грузит dist/renderer/index.html). Временная БД удаляется после проверки.
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { app, BrowserWindow } = require('electron');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-music-check-'));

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

  // 2. Namespace music в белом списке preload (7 методов, WP19).
  const musicApi = await evalIn(`(() => {
    const m = window.api && window.api.music;
    if (!m) return { exists: false };
    const methods = ['pick', 'list', 'get', 'create', 'update', 'remove', 'read'];
    return { exists: true, missingMethods: methods.filter((x) => typeof m[x] !== 'function') };
  })()`);
  check(
    'window.api.music: 7 invoke-методов (WP19)',
    musicApi.exists && musicApi.missingMethods.length === 0,
    JSON.stringify(musicApi)
  );

  // 3. Мок TTS + подготовка книги/главы/сегментов/голоса/настроек TTS.
  const baseUrl = await startMockServer();
  const setup = await evalIn(`(async () => {
    const out = {};
    const book = await window.api.library.createBook({ title: 'Книга для музыки', seriesId: null });
    out.bookId = book.id;
    const pl = await window.api.structure.createPlotline(book.id, 'Линия A', '');
    const act = await window.api.structure.createAct(pl.id, 'Акт 1');
    const ch = await window.api.structure.createChapter(act.id, 'Глава 1', '');
    out.chapterId = ch.id;
    const voice = await window.api.voices.create({ bookId: book.id, name: 'Тест-голос', source: 'cloud' });
    out.voiceId = voice.id;
    await window.api.audio.createSegment({ bookId: book.id, chapterId: ch.id, kind: 'narration', text: 'Первый фрагмент закадрового текста.' });
    await window.api.audio.createSegment({ bookId: book.id, chapterId: ch.id, kind: 'narration', text: 'Второй фрагмент закадрового текста.' });
    await window.api.tts.saveKey(${JSON.stringify(MOCK_KEY)});
    await window.api.tts.setSettings({ tts_base_url: ${JSON.stringify(baseUrl)} });
    await window.api.tts.setModel('mock-tts-model');
    await window.api.voicegen.setNarrator(book.id, voice.id);
    return out;
  })()`);
  check('подготовка: книга/глава/2 сегмента/голос/настройки TTS/голос повествования',
    setup.bookId && setup.chapterId && setup.voiceId, JSON.stringify(setup));

  // 4. Режим «Аудио»: экран с вкладками.
  const modeClicked = await clickMode('Аудио');
  await sleep(700);
  const audioScreen = await evalIn(`(() => {
    const h1 = document.querySelector('.screen h1');
    const tabs = [...document.querySelectorAll('.project-tabs button')].map((b) => b.textContent.trim());
    return { h1: !!h1 && h1.textContent.trim() === 'Аудио', tabs };
  })()`);
  check('режим «Аудио»: экран открыт, вкладки Озвучка/Голоса/Музыка',
    modeClicked && audioScreen.h1 && ['Озвучка', 'Голоса', 'Музыка'].every((x) => audioScreen.tabs.includes(x)),
    JSON.stringify(audioScreen));

  // 5. Вкладка «Музыка» — полноценная (WP19), пустое состояние.
  const musicTabClicked = await clickProjectTab('Музыка');
  await sleep(500);
  const musicUi = await evalIn(`(() => {
    const t = document.body.innerText;
    const loadBtn = [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Загрузить дорожку');
    const bindSelect = document.querySelector('select[aria-label="Привязка новой дорожки"]');
    return {
      heading: t.includes('Музыка'),
      note: t.includes('Фоновые WAV-дорожки'),
      loadBtn,
      bindSelect: !!bindSelect,
      bindFirst: bindSelect ? bindSelect.options[0].textContent.trim() : null,
      empty: t.includes('Дорожек пока нет')
    };
  })()`);
  check('вкладка «Музыка»: заголовок, пояснение, «Загрузить дорожку», селект привязки, пустое состояние',
    musicTabClicked && musicUi.heading && musicUi.note && musicUi.loadBtn && musicUi.bindSelect &&
    musicUi.bindFirst === 'Для всей книги' && musicUi.empty,
    JSON.stringify(musicUi));

  // 6. Загрузка WAV-дорожки (файл на диске → API; диалог выбора в автотесте
  //    не проходим — music.create принимает путь напрямую). Дорожка «вся книга».
  const trackFile = path.join(tmpDir, 'тест-дорожка.wav');
  fs.writeFileSync(trackFile, makeWav(1.0));
  const created = await evalIn(`(async () => {
    const t = await window.api.music.create({ bookId: ${setup.bookId}, filePath: ${JSON.stringify(trackFile)}, chapterId: null, name: 'Тест-дорожка' });
    return { id: t.id, name: t.name, durationMs: t.duration_ms, volume: t.volume, chapterId: t.chapter_id, path: t.path };
  })()`);
  check('загрузка дорожки: запись создана (имя, длительность 1 с, громкость 1.0, вся книга)',
    created.id && created.name === 'Тест-дорожка' && created.durationMs >= 950 && created.durationMs <= 1050 &&
    created.volume === 1 && created.chapterId === null,
    JSON.stringify(created));
  const trackAbsPath = path.join(tmpDir, 'assets', created.path);
  check('загрузка дорожки: копия файла в assets книги', fs.existsSync(trackAbsPath), created.path);

  // Перезаход на вкладку (MusicTab перезагружает список при монтировании).
  await clickProjectTab('Озвучка');
  await sleep(250);
  await clickProjectTab('Музыка');
  await sleep(500);

  const rowUi = await evalIn(`(() => {
    const item = document.querySelector('.list__item');
    if (!item) return { row: false };
    const nameInput = item.querySelector('input[aria-label="Имя дорожки"]');
    const volInput = item.querySelector('input[aria-label="Громкость дорожки"]');
    const bindSelect = item.querySelector('select[aria-label="Привязка дорожки"]');
    const btns = [...item.querySelectorAll('button')].map((b) => b.textContent.trim());
    return {
      row: true,
      name: nameInput ? nameInput.value : null,
      volume: volInput ? volInput.value : null,
      bindValue: bindSelect ? bindSelect.value : null,
      duration: item.querySelector('.badge') ? item.querySelector('.badge').textContent.trim() : null,
      listen: btns.includes('▶ Слушать'),
      del: btns.includes('Удалить'),
      note: item.innerText.includes('вся книга')
    };
  })()`);
  check('строка дорожки: имя, длительность 0:01, «▶ Слушать», громкость 100, «вся книга», «Удалить»',
    rowUi.row && rowUi.name === 'Тест-дорожка' && rowUi.duration === '0:01' && rowUi.listen &&
    rowUi.volume === '100' && rowUi.note && rowUi.del,
    JSON.stringify(rowUi));

  // 7. Переименование через UI (uncontrolled input + focusout → React onBlur).
  const renamed = await evalIn(`(async () => {
    const item = document.querySelector('.list__item');
    const input = item.querySelector('input[aria-label="Имя дорожки"]');
    input.value = 'Новое имя дорожки';
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const list = await window.api.music.list({ bookId: ${setup.bookId} });
    return list.length === 1 ? list[0].name : null;
  })()`);
  check('переименование через UI сохранено', renamed === 'Новое имя дорожки', String(renamed));

  // 8. Громкость через UI: 50 % → 0.5.
  const volRes = await evalIn(`(async () => {
    const item = document.querySelector('.list__item');
    const input = item.querySelector('input[aria-label="Громкость дорожки"]');
    input.value = '50';
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const list = await window.api.music.list({ bookId: ${setup.bookId} });
    return list.length === 1 ? list[0].volume : null;
  })()`);
  check('громкость через UI: 50 % сохранена как 0.5', volRes === 0.5, String(volRes));

  // 9. Привязка к главе через UI (controlled select + change).
  const bindRes = await evalIn(`(async () => {
    const item = document.querySelector('.list__item');
    const sel = item.querySelector('select[aria-label="Привязка дорожки"]');
    const opt = [...sel.options].find((o) => o.textContent.trim() === 'Глава 1');
    if (!opt) return { error: 'нет опции «Глава 1»', options: [...sel.options].map((o) => o.textContent.trim()) };
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const list = await window.api.music.list({ bookId: ${setup.bookId} });
    return list.length === 1 ? { chapterId: list[0].chapter_id, note: document.querySelector('.list__item').innerText.includes('Глава 1') } : null;
  })()`);
  check('привязка к главе через UI: chapter_id установлен, подпись «Глава 1»',
    bindRes && bindRes.chapterId === setup.chapterId && bindRes.note === true, JSON.stringify(bindRes));

  // 10. Прослушивание: кнопка переключается в «⏸ Стоп» и обратно.
  const playRes = await evalIn(`(async () => {
    const btn = [...document.querySelectorAll('.list__item button')].find((b) => b.textContent.trim() === '▶ Слушать');
    if (!btn) return { error: 'нет кнопки «▶ Слушать»' };
    btn.click();
    await new Promise((r) => setTimeout(r, 500));
    const stopBtn = [...document.querySelectorAll('.list__item button')].find((b) => b.textContent.trim() === '⏸ Стоп');
    const switched = !!stopBtn;
    if (stopBtn) stopBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    const back = [...document.querySelectorAll('.list__item button')].some((b) => b.textContent.trim() === '▶ Слушать');
    return { switched, back };
  })()`);
  check('прослушивание: кнопка «▶ Слушать» → «⏸ Стоп» → стоп',
    playRes.switched === true && playRes.back === true, JSON.stringify(playRes));

  // 11. Удаление через UI: «Удалить» → ConfirmDialog → «Удалить»; файл с диска.
  const delRes = await evalIn(`(async () => {
    const item = document.querySelector('.list__item');
    const delBtn = [...item.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Удалить');
    delBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    const dlg = document.querySelector('[role="dialog"][aria-label="Удалить дорожку?"]');
    if (!dlg) return { dialog: false };
    const msg = dlg.innerText.includes('будут удалены с диска');
    const confirmBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Удалить');
    if (!confirmBtn) return { dialog: true, msg, confirm: false };
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 600));
    const dlgGone = !document.querySelector('[role="dialog"][aria-label="Удалить дорожку?"]');
    const empty = document.body.innerText.includes('Дорожек пока нет');
    return { dialog: true, msg, confirm: true, dlgGone, empty };
  })()`);
  check('удаление через UI: диалог с подтверждением, строка исчезает, пустое состояние',
    delRes.dialog && delRes.msg && delRes.confirm && delRes.dlgGone && delRes.empty, JSON.stringify(delRes));
  check('удаление дорожки: файл с диска удалён', !fs.existsSync(trackAbsPath), created.path);

  // 11а. Восстановление дорожки, привязанной к главе (для сведения в монтаже).
  // Исходный файл test-track.wav на диске остался (удалена лишь копия в assets).
  const recreated = await evalIn(`(async () => {
    const t = await window.api.music.create({ bookId: ${setup.bookId}, filePath: ${JSON.stringify(trackFile)}, chapterId: ${setup.chapterId}, name: 'Фоновая музыка' });
    return { id: t.id, chapterId: t.chapter_id };
  })()`);
  check('дорожка восстановлена с привязкой к главе', recreated.id && recreated.chapterId === setup.chapterId,
    JSON.stringify(recreated));

  // 12. Генерация главы через мок TTS (сегменты готовы к монтажу).
  const gen = await evalIn(`(async () => {
    const out = {};
    const events = [];
    const offD = window.api.voicegen.onDone((e) => events.push(e));
    const offE = window.api.voicegen.onError((e) => events.push(e));
    try {
      await window.api.voicegen.generate(${setup.bookId}, ${setup.chapterId});
      const t0 = Date.now();
      while (Date.now() - t0 < 20000) {
        if (events.length > 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      out.done = events.length > 0 && events[0].bookId === ${setup.bookId} && events[0].ok !== false;
      out.hasError = events.some((e) => e.message !== undefined);
      const seg = await window.api.voicegen.segments(${setup.bookId}, ${setup.chapterId});
      out.ready = seg.segments.filter((s) => s.state === 'ready').length;
    } finally {
      offD(); offE();
    }
    return out;
  })()`);
  check('генерация главы (мок TTS): done, 2 сегмента ready',
    gen.done === true && gen.hasError === false && gen.ready === 2, JSON.stringify(gen));

  // 13. Монтаж через UI: «Сегменты и монтаж» → «Монтаж» → сведение музыки.
  await clickProjectTab('Озвучка');
  await sleep(400);
  const montage = await evalIn(`(async () => {
    const out = {};
    const chBtn = [...document.querySelectorAll('.list__item button')].find((b) => b.textContent.trim() === 'Сегменты и монтаж');
    if (!chBtn) return { error: 'нет кнопки «Сегменты и монтаж»' };
    chBtn.click();
    await new Promise((r) => setTimeout(r, 600));
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return { error: 'редактор главы не открылся' };
    const montageBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Монтаж');
    if (!montageBtn) return { error: 'нет кнопки «Монтаж»' };
    montageBtn.click();
    const t0 = Date.now();
    let notice = null;
    while (Date.now() - t0 < 15000) {
      const ok = dlg.querySelector('.status-ok');
      if (ok && ok.textContent.includes('Мастер собран')) { notice = ok.textContent.trim(); break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    out.notice = notice;
    out.musicMixed = !!notice && notice.includes('сведено дорожек: 1');
    out.masterBtn = !![...dlg.querySelectorAll('button')].find((b) => b.textContent.trim() === '▶ Слушать мастер');
    const closeBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Закрыть');
    if (closeBtn) closeBtn.click();
    return out;
  })()`);
  check('монтаж через UI: мастер собран, музыка сведена (1 дорожка), «Слушать мастер»',
    montage.notice && montage.musicMixed && montage.masterBtn, JSON.stringify(montage));

  // 14. Удаление книги: папка music с диска (каскад WP19).
  const cleanup = await evalIn(`(async () => {
    try {
      await window.api.library.deleteBook(${setup.bookId});
      return { deleted: true };
    } catch (e) {
      return { deleted: false, error: e.message || String(e) };
    }
  })()`);
  check('удаление книги выполнено без ошибок', cleanup.deleted === true, cleanup.error || '');
  const bookAudioDir = path.join(tmpDir, 'assets', 'audio', String(setup.bookId));
  check('удаление книги: папка assets/audio/<bookId> (включая music/) удалена', !fs.existsSync(bookAudioDir), bookAudioDir);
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