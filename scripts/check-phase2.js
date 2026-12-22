'use strict';
// ============================================================================
// Сквозная самопроверка фазы 2 (WP9–WP13, критерии приёмки ТЗ §10.1, веха M2)
// под настоящим Electron. Запускает приложение с ВРЕМЕННОЙ библиотекой
// (userData переопределён до готовности приложения), проверяет:
//   1) рендерер смонтирован без ошибок;
//   2) preload-белый список видит все namespaces фазы 2: library (обложки
//      серий), sync, bookImport (15 методов), images (10), studio (9),
//      prompts, gen, styles + WP9-методы ai (setKey/deleteKey/listModels/
//      checkProvider с opts);
//   3) WP9 end-to-end: мок OpenAI-совместимого сервера, требующего ключ
//      (как Strata): ключ сохраняется через DPAPI (secrets.json, не в БД и
//      не в настройках), список моделей и проверка соединения работают;
//      без ключа эндпоинт отвечает 401;
//   4) WP13: переключатель «Режим» в боковой панели (Текст/Обложки/Аудио —
//      с WP18 кнопка «Аудио» активна и открывает экран озвучки), экран «Режим «Обложки»» со встроенной студией, списком
//      серий и книг; обложка серии применяется и сбрасывается (IPC + UI
//      библиотеки); обложка книги через студию (setCover/coverInfo/resetCover);
//      хвост WP2: перенос книги между сериями через UI («Перенести в серию…»);
//   5) WP11: вкладка «Импорт» на вкладках книги, 4 шага; импорт TXT-файла
//      и разбиение на главы без ИИ (шаги 1 и 3);
//   6) WP10: кнопка «Синхронизировать по тексту сцены» на вкладке «Текст»
//      активируется при выбранной сцене;
//   7) WP12: экран «Арт-студия» (книга, свои описания/по сцене, 3 пропорции,
//      14 пресетов, «Сгенерировать»/«Создать обложку», «Текущая обложка»,
//      «Галерея книги»); экран «Модели»: сегмент «Локально» (Ollama /
//      OpenAI-совместимый + адрес), секция «Модель изображений»;
//   8) промпты фазы 2: 21 промпт в реестре (8 новых ключей, включая
//      import_completeness_check из WP-D; + narration_tag фазы 3 и
//      image_translate от 22.12.2026), группы «Синхронизация»,
//      «Импорт книги», «Арт-студия» видны в «Настройки → ИИ → Промпты»
//      (критерий 10.1.7).
// Запуск: npm run check-phase2 — требуется предварительный npm run build
// (окно грузит dist/renderer/index.html). Временная БД удаляется после проверки.
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { app, BrowserWindow } = require('electron');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-phase2-check-'));

// main.js фиксирует userData в момент require; переопределяем до готовности
// приложения, чтобы проверка не трогала рабочую библиотеку.
require('../src/main/main.js');
app.setPath('userData', tmpDir);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// --- Мок OpenAI-совместимого сервера, требующего ключ (WP9, как Strata) ------
const MOCK_KEY = 'test-key-123';
let mockServer = null;
let mockPort = 0;

function startMockServer() {
  return new Promise((resolve) => {
    mockServer = http.createServer((req, res) => {
      const url = req.url || '';
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const sendJson = (code, obj) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        const hasKey = (req.headers.authorization || '') === `Bearer ${MOCK_KEY}`;

        if (url === '/v1/models' && req.method === 'GET') {
          if (!hasKey) return sendJson(401, { error: { message: 'Invalid API key' } });
          return sendJson(200, {
            object: 'list',
            data: [{ id: 'mock-model-a', name: 'Mock A' }, { id: 'mock-model-b', name: 'Mock B' }]
          });
        }
        if (url === '/v1/chat/completions' && req.method === 'POST') {
          if (!hasKey) return sendJson(401, { error: { message: 'Invalid API key' } });
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ок' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        return sendJson(404, { error: { message: 'not found' } });
      });
    });
    mockServer.listen(0, '127.0.0.1', () => {
      mockPort = mockServer.address().port;
      resolve(`http://127.0.0.1:${mockPort}/v1`);
    });
  });
}

// 1×1 PNG (для записи test-ассета на диск).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const IMPORT_TEXT =
  'Глава 1.\n' +
  'Герой стоит на пороге старого дома и вспоминает детство. Ветер шумит в садах, ' +
  'а время будто остановилось. Ему предстоит вернуться туда, откуда он ушёл много лет назад, ' +
  'и разобраться в том, что оставил после себя.\n\n' +
  'Глава 2.\n' +
  'Вторая глава рассказывает о встрече героя с другом. Они много говорили о прошлом ' +
  'и о планах на будущее. К вечеру стало ясно: решение принято, и дорога открыта.\n';
const EXPECTED_IMPORT_CHARS = IMPORT_TEXT.trim().length;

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

  const clickNav = (label) => evalIn(`(() => {
    const btns = [...document.querySelectorAll('.sidebar__nav .nav-item')];
    const b = btns.find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    if (b) { b.click(); return true; }
    return false;
  })()`);

  // 1. Рендерер смонтирован.
  check(
    'рендерер смонтирован (root не пуст)',
    await evalIn(`(document.querySelector('#root')?.children.length || 0) > 0`)
  );

  // 2. Namespaces фазы 2 в белом списке preload.
  check(
    'window.api.library: обложки серий (pickSeriesCover/setSeriesCover/resetSeriesCover)',
    await evalIn(`(() => {
      const l = window.api && window.api.library;
      return !!l && typeof l.pickSeriesCover === 'function' &&
        typeof l.setSeriesCover === 'function' && typeof l.resetSeriesCover === 'function';
    })()`)
  );
  check(
    'window.api.sync: start/stop/apply + события (WP10)',
    await evalIn(`(() => {
      const s = window.api && window.api.sync;
      if (!s) return false;
      return ['start', 'stop', 'apply', 'onProposal', 'onDone', 'onError'].every((k) => typeof s[k] === 'function');
    })()`)
  );
  check(
    'window.api.bookImport: все 15 методов (WP11)',
    await evalIn(`(() => {
      const b = window.api && window.api.bookImport;
      if (!b) return false;
      return ['pickFile', 'importText', 'getState', 'estimate', 'analyze', 'cancel', 'getDraft',
        'applyDraft', 'splitChapters', 'applyChapters', 'proposeScenes', 'applyScenes',
        'onProgress', 'onDone', 'onError'].every((k) => typeof b[k] === 'function');
    })()`)
  );
  check(
    'window.api.images: listModels/setModel/presets/generate/cancel/improve + события (WP12)',
    await evalIn(`(() => {
      const im = window.api && window.api.images;
      if (!im) return false;
      return ['listModels', 'setModel', 'presets', 'generate', 'cancel', 'improve',
        'onProgress', 'onDone', 'onError'].every((k) => typeof im[k] === 'function');
    })()`)
  );
  check(
    'window.api.studio: галерея и связи (WP12, 9 методов)',
    await evalIn(`(() => {
      const st = window.api && window.api.studio;
      if (!st) return false;
      return ['listAssets', 'upload', 'deleteAsset', 'setCover', 'resetCover', 'coverInfo',
        'setPortrait', 'setWorldImage'].every((k) => typeof st[k] === 'function');
    })()`)
  );
  check(
    'window.api.ai: WP9-методы (setKey/deleteKey/listModels/checkProvider)',
    await evalIn(`(() => {
      const ai = window.api && window.api.ai;
      if (!ai) return false;
      return ['setKey', 'deleteKey', 'listModels', 'checkProvider', 'getSettings', 'saveSettings']
        .every((k) => typeof ai[k] === 'function');
    })()`)
  );
  check(
    'window.api.prompts/gen/styles — регресс WP6–WP7',
    await evalIn(`(() => {
      return !!window.api.prompts && typeof window.api.prompts.list === 'function' &&
        typeof window.api.prompts.save === 'function' && typeof window.api.prompts.reset === 'function' &&
        !!window.api.gen && typeof window.api.gen.start === 'function' &&
        !!window.api.styles && typeof window.api.styles.list === 'function';
    })()`)
  );

  // 3. WP9 end-to-end: мок OpenAI-совместимого сервера с ключом.
  const baseUrl = await startMockServer();
  const wp9 = await evalIn(`(async () => {
    const ai = window.api.ai;
    const out = {};
    await ai.setKey('openai', ${JSON.stringify(MOCK_KEY)});
    const st = await ai.getSettings();
    out.hasLocalKey = st.hasLocalKey === true;
    out.keyLeak = JSON.stringify(st).includes(${JSON.stringify(MOCK_KEY)});
    try {
      const models = await ai.listModels('openai', { baseUrl: ${JSON.stringify(baseUrl)} });
      out.models = Array.isArray(models) ? models : [];
    } catch (e) { out.modelsErr = e.message || String(e); out.models = []; }
    try {
      out.check = await ai.checkProvider('openai', { baseUrl: ${JSON.stringify(baseUrl)} });
    } catch (e) { out.check = { ok: false, error: e.message || String(e) }; }
    await ai.deleteKey('openai');
    try {
      await ai.listModels('openai', { baseUrl: ${JSON.stringify(baseUrl)} });
      out.noKeyPassed = true; // ключ не требуется — мок бы вернул 401
    } catch (e) { out.noKeyPassed = false; }
    return out;
  })()`);
  check('WP9: ключ локального сервера сохранён (DPAPI), в настройках не светится',
    wp9.hasLocalKey && !wp9.keyLeak, JSON.stringify({ hasLocalKey: wp9.hasLocalKey, keyLeak: wp9.keyLeak }));
  check('WP9: secrets.json создан в каталоге данных', fs.existsSync(path.join(tmpDir, 'secrets.json')));
  check('WP9: список моделей с ключа (эндпоинт под авторизацией)',
    wp9.models.includes('mock-model-a') && wp9.models.includes('mock-model-b'),
    wp9.modelsErr || JSON.stringify(wp9.models));
  check('WP9: проверка соединения — ok', wp9.check && wp9.check.ok === true,
    JSON.stringify(wp9.check));
  check('WP9: без ключа список моделей не проходит (401)', wp9.noKeyPassed === false);
  if (mockServer) mockServer.close();

  // 4. WP13: переключатель «Режим» и экран «Обложки».
  const sidebarModes = await evalIn(`(() => {
    const label = document.querySelector('#sidebar-modes-label');
    const btns = [...document.querySelectorAll('.sidebar__modes-btns button')].map((b) => ({
      text: b.textContent.replace('фаза 3', '').trim(), disabled: b.disabled
    }));
    return { label: label ? label.textContent.trim() : null, btns };
  })()`);
  check('WP13/WP18: боковая панель — переключатель «Режим» (Текст/Обложки/Аудио активен)',
    sidebarModes.label === 'Режим' &&
    sidebarModes.btns.some((b) => b.text === 'Текст') &&
    sidebarModes.btns.some((b) => b.text === 'Обложки') &&
    sidebarModes.btns.some((b) => b.text === 'Аудио' && b.disabled === false),
    JSON.stringify(sidebarModes));

  const clickedCovers = await evalIn(`(() => {
    const b = [...document.querySelectorAll('.sidebar__modes-btns button')]
      .find((x) => x.textContent.trim() === 'Обложки');
    if (b) { b.click(); return true; }
    return false;
  })()`);
  check('WP13: клик по режиму «Обложки»', clickedCovers === true);
  const coversLoaded = await waitText('Режим «Обложки»');
  const coversUi = await evalIn(`(() => {
    const t = document.body.innerText;
    return {
      h1: !!document.querySelector('.screen h1') && document.querySelector('.screen h1').textContent.includes('Обложки'),
      newSeries: t.includes('Новая серия'),
      newBook: t.includes('Новая книга'),
      studio: t.includes('Сгенерировать') && t.includes('Описание изображения')
    };
  })()`);
  check('WP13: экран «Режим «Обложки»» — заголовок, «Новая серия»/«Новая книга», встроенная студия',
    coversLoaded && coversUi.h1 && coversUi.newSeries && coversUi.newBook && coversUi.studio,
    `loaded=${coversLoaded} ${JSON.stringify(coversUi)}`);

  // Возврат в режим «Текст».
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.sidebar__modes-btns button')]
      .find((x) => x.textContent.trim() === 'Текст');
    if (b) b.click();
  })()`);
  await sleep(300);
  check('WP13: возврат в режим «Текст» (навигация видна)',
    (await clickNav('Библиотека')) === true);

  // 5. Обложки серий и книги через IPC + UI библиотеки.
  const db = require('../src/main/db');
  const coverState = await evalIn(`(async () => {
    const out = {};
    const series = await window.api.library.createSeries('E2E-серия M2');
    out.seriesId = series.id;
    const book = await window.api.library.createBook({ title: 'E2E-книга M2', seriesId: series.id });
    out.bookId = book.id;
    // Хвост WP2 (перенос книги между сериями): целевая серия для проверки UI.
    const series2 = await window.api.library.createSeries('E2E-серия цель');
    out.series2Id = series2.id;
    // Ассет изображения создаём напрямую (диалог выбора файла в проверке не воспроизводим).
    out.assetId = window.__m2AssetId;
    return out;
  })()`);

  // Записываем PNG на диск и строку image_asset в БД (процесс main).
  const assetsDir = path.join(tmpDir, 'assets');
  fs.mkdirSync(path.join(assetsDir, 'covers'), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, 'covers', 'm2-test.png'), TINY_PNG);
  const assetRow = db.handle()
    .prepare(`INSERT INTO image_asset (book_id, kind, prompt, style, ratio, path)
              VALUES (?, 'cover', '', 'Фэнтези', '1:1', 'covers/m2-test.png')`)
    .run(coverState.bookId);
  const assetId = Number(assetRow.lastInsertRowid);

  const coverFlow = await evalIn(`(async () => {
    const out = {};
    // Обложка серии: применить → проверить связь → сбросить.
    const set = await window.api.library.setSeriesCover(${coverState.seriesId}, ${assetId});
    out.setCoverImageId = set.coverImageId;
    out.setDataUrl = typeof set.dataUrl === 'string' && set.dataUrl.startsWith('data:image');
    const list1 = await window.api.library.list();
    const s1 = list1.series.find((s) => s.id === ${coverState.seriesId});
    out.seriesCover = s1 ? s1.cover_image_id : null;
    await window.api.library.resetSeriesCover(${coverState.seriesId});
    const list2 = await window.api.library.list();
    const s2 = list2.series.find((s) => s.id === ${coverState.seriesId});
    out.seriesCoverAfterReset = s2 ? s2.cover_image_id : 'не найдена';
    // Обложка книги через студию.
    await window.api.studio.setCover({ bookId: ${coverState.bookId}, assetId: ${assetId} });
    const info = await window.api.studio.coverInfo(${coverState.bookId});
    out.bookCover = info.coverImageId;
    out.bookCoverDataUrl = typeof info.dataUrl === 'string' && info.dataUrl.startsWith('data:image');
    await window.api.studio.resetCover(${coverState.bookId});
    const info2 = await window.api.studio.coverInfo(${coverState.bookId});
    out.bookCoverAfterReset = info2.coverImageId;
    return out;
  })()`);
  check('обложка серии: применена (cover_image_id + data URL)',
    coverFlow.setCoverImageId === assetId && coverFlow.setDataUrl && coverFlow.seriesCover === assetId,
    JSON.stringify(coverFlow));
  check('обложка серии: сброс (cover_image_id = NULL)', coverFlow.seriesCoverAfterReset === null);
  check('обложка книги: studio.setCover/coverInfo/resetCover',
    coverFlow.bookCover === assetId && coverFlow.bookCoverDataUrl && coverFlow.bookCoverAfterReset === null);

  // UI библиотеки: серия с обложкой → перезагружаем (связь уже сброшена,
  // применяем снова для проверки UI) и смотрим кнопки.
  await evalIn(`window.api.library.setSeriesCover(${coverState.seriesId}, ${assetId})`);
  await win.webContents.reload();
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  await sleep(900);
  const libUi = await evalIn(`(() => {
    const t = document.body.innerText;
    const btns = [...document.querySelectorAll('button')].map((b) => b.textContent.trim());
    return {
      seriesShown: t.includes('E2E-серия M2'),
      replace: btns.includes('Заменить обложку'),
      remove: btns.includes('Убрать обложку'),
      thumb: !!document.querySelector('.series-card img, .series-card [class*="cover"] img')
    };
  })()`);
  check('UI библиотеки: серия с обложкой — «Заменить обложку»/«Убрать обложку»',
    libUi.seriesShown && libUi.replace && libUi.remove, JSON.stringify(libUi));

  // 5а. Хвост WP2: перенос книги между сериями через UI (меню «⋮» →
  // «Перенести в серию…» → диалог с селект; moveBook в API был с WP2).
  const moveFlow = await evalIn(`(async () => {
    const out = {};
    const card = [...document.querySelectorAll('.book-card')].find((c) => c.innerText.includes('E2E-книга M2'));
    if (!card) return { error: 'карточка книги не найдена' };
    card.querySelector('.book-card__menu-btn').click();
    await new Promise((r) => setTimeout(r, 250));
    const moveItem = [...document.querySelectorAll('.book-card__menu [role="menuitem"]')]
      .find((b) => b.textContent.trim() === 'Перенести в серию…');
    out.menuItem = !!moveItem;
    if (!moveItem) return out;
    moveItem.click();
    await new Promise((r) => setTimeout(r, 300));
    const dlg = document.querySelector('[role="dialog"]');
    out.dialog = !!dlg;
    if (!dlg) return out;
    out.title = dlg.querySelector('.modal__title')?.textContent.trim() ?? null;
    const sel = dlg.querySelector('select');
    out.preselect = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].textContent.trim() : null;
    const opt = [...sel.options].find((o) => o.textContent.trim() === 'E2E-серия цель');
    if (!opt) return out;
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const submitBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Перенести');
    if (!submitBtn) return out;
    submitBtn.click();
    await new Promise((r) => setTimeout(r, 800));
    const list = await window.api.library.list();
    out.seriesIdAfter = list.books.find((b) => b.id === ${coverState.bookId})?.series_id ?? null;
    const card2 = [...document.querySelectorAll('.book-card')].find((c) => c.innerText.includes('E2E-книга M2'));
    out.badge = card2 ? card2.innerText.includes('E2E-серия цель') : false;
    return out;
  })()`);
  check('хвост WP2: меню «⋮» книги содержит «Перенести в серию…»', moveFlow.menuItem === true, JSON.stringify(moveFlow));
  check('хвост WP2: диалог переноса — заголовок с названием книги, текущая серия предвыбрана',
    moveFlow.dialog === true && !!moveFlow.title && moveFlow.title.includes('E2E-книга M2') &&
    moveFlow.preselect === 'E2E-серия M2', JSON.stringify(moveFlow));
  check('хвост WP2: перенос через UI — серия изменена (БД) и бейдж на карточке обновлён',
    moveFlow.seriesIdAfter === coverState.series2Id && moveFlow.badge === true, JSON.stringify(moveFlow));

  // Возврат в исходное состояние: целевая серия удаляется (книга остаётся,
  // series_id → NULL — решение схемы №4), экран перезагружается для дальнейших шагов.
  await evalIn(`window.api.library.deleteSeries(${coverState.series2Id})`);
  await win.webContents.reload();
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  await sleep(900);

  // 6. WP11: вкладка «Импорт» и шаги 1/3 (без ИИ).
  const opened = await evalIn(`(() => {
    const title = [...document.querySelectorAll('.book-card__title')]
      .find((b) => b.textContent.includes('E2E-книга M2'));
    if (title) { title.click(); return true; }
    return false;
  })()`);
  check('книга открывается из библиотеки (клик по карточке)', opened === true);
  await sleep(700);
  const tabs = await evalIn(`[...document.querySelectorAll('.project-tabs button')].map((b) => b.textContent.trim())`);
  const expectedTabs = ['Структура', 'Концепция', 'Основы мира', 'Персонажи и связи', 'Текст', 'Стили', 'Импорт'];
  check('вкладки книги: все 7 на месте (включая «Импорт»)',
    expectedTabs.every((t) => tabs.includes(t)), JSON.stringify(tabs));

  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.project-tabs button')].find((x) => x.textContent.trim() === 'Импорт');
    if (b) b.click();
  })()`);
  await sleep(400);
  const importUi = await evalIn(`(() => {
    const t = document.body.innerText;
    return {
      s1: t.includes('Шаг 1. Импортируйте текст книги'),
      s2: t.includes('Шаг 2. Проанализируйте книгу'),
      s3: t.includes('Шаг 3. Разбейте текст на главы'),
      s4: t.includes('Шаг 4. Разбейте главы на сцены')
    };
  })()`);
  check('WP11: вкладка «Импорт» — 4 шага отрисованы',
    importUi.s1 && importUi.s2 && importUi.s3 && importUi.s4, JSON.stringify(importUi));

  const importTxt = path.join(tmpDir, 'import-m2.txt');
  fs.writeFileSync(importTxt, IMPORT_TEXT, 'utf8');
  const importFlow = await evalIn(`(async () => {
    const out = {};
    out.imported = await window.api.bookImport.importText(${coverState.bookId}, ${JSON.stringify(importTxt)});
    const st = await window.api.bookImport.getState(${coverState.bookId});
    out.hasText = st.hasText === true;
    out.chars = st.chars;
    out.chapters = await window.api.bookImport.splitChapters(${coverState.bookId});
    return out;
  })()`);
  check('WP11: шаг 1 — TXT импортирован (кодировка определена, знаки посчитаны)',
    importFlow.imported && importFlow.imported.encoding === 'utf-8' &&
    importFlow.imported.chars === EXPECTED_IMPORT_CHARS &&
    importFlow.hasText && importFlow.chars === IMPORT_TEXT.length,
    JSON.stringify({ imported: importFlow.imported, hasText: importFlow.hasText, stChars: importFlow.chars }));
  check('WP11: шаг 3 — текст разбит на 2 главы по заголовкам',
    Array.isArray(importFlow.chapters) && importFlow.chapters.length === 2 &&
    importFlow.chapters[0].title.includes('Глава 1') && importFlow.chapters[1].title.includes('Глава 2'),
    JSON.stringify((importFlow.chapters || []).map((c) => c.title)));

  // 7. WP10: кнопка синхронизации на вкладке «Текст».
  await evalIn(`(async () => {
    const pl = await window.api.structure.createPlotline(${coverState.bookId}, 'Линия M2');
    const act = await window.api.structure.createAct(pl.id, 'Акт M2');
    const ch = await window.api.structure.createChapter(act.id, 'Глава M2');
    const sc = await window.api.structure.createScene(ch.id, 'Сцена M2');
    await window.api.structure.saveScene(sc.id, JSON.stringify({ type: 'doc', content: [] }),
      'Герой встречается с другом после долгой дороги.');
    window.__m2ChapterId = ch.id;
  })()`);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.project-tabs button')].find((x) => x.textContent.trim() === 'Текст');
    if (b) b.click();
  })()`);
  await sleep(600);
  const syncBtn = await evalIn(`(() => {
    const sel = document.querySelector('.gen__picker select');
    if (!sel) return { picker: false };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, String(window.__m2ChapterId));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { picker: true };
  })()`);
  await sleep(400);
  const syncState = await evalIn(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Синхронизировать по тексту сцены');
    return b ? { exists: true, disabled: b.disabled } : { exists: false };
  })()`);
  check('WP10: вкладка «Текст» — выбор главы работает', syncBtn.picker === true, JSON.stringify(syncBtn));
  check('WP10: кнопка «Синхронизировать по тексту сцены» активна при выбранной сцене',
    syncState.exists && syncState.disabled === false, JSON.stringify(syncState));

  // 8. WP12: экран «Арт-студия».
  const navStudio = await clickNav('Арт-студия');
  check('навигация: пункт «Арт-студия» найден', navStudio === true);
  await sleep(600);
  const studioUi = await evalIn(`(() => {
    const t = document.body.innerText;
    const h1 = document.querySelector('.screen h1');
    const chips = [...document.querySelectorAll('.studio-style-chips')];
    const styleChips = chips.length ? chips[0].querySelectorAll('button').length : 0;
    return {
      h1: !!h1 && h1.textContent.includes('Арт-студия'),
      bookSelect: t.includes('— Выберите книгу —'),
      ownSource: t.includes('Своё описание'),
      byScene: t.includes('По сцене'),
      description: t.includes('Описание изображения'),
      ratios: ['1:1', '3:2', '2:3'].every((r) => t.includes(r)),
      styleChips,
      generate: t.includes('Сгенерировать'),
      makeCover: t.includes('Создать обложку'),
      currentCover: t.includes('Текущая обложка'),
      gallery: t.includes('Галерея книги')
    };
  })()`);
  const presetsRes = await evalIn(`window.api.images.presets()`);
  const presets = (presetsRes && presetsRes.presets) || [];
  check('WP12: экран «Арт-студия» отрисован (книга, источники, описание, пропорции, кнопки, обложка, галерея)',
    studioUi.h1 && studioUi.bookSelect && studioUi.ownSource && studioUi.byScene &&
    studioUi.description && studioUi.ratios && studioUi.generate && studioUi.makeCover &&
    studioUi.currentCover && studioUi.gallery, JSON.stringify(studioUi));
  check('WP12: 14 пресетов стиля в реестре и 14 чипов на экране',
    presets.length === 14 && studioUi.styleChips === 14 &&
    ['1:1', '3:2', '2:3'].every((r) => (presetsRes && presetsRes.ratios || []).includes(r)),
    `presets=${presets.length} chips=${studioUi.styleChips} ratios=${JSON.stringify(presetsRes && presetsRes.ratios)}`);

  // 9. Экран «Модели»: локальный сервер и модель изображений.
  const navModels = await clickNav('Модели');
  check('навигация: пункт «Модели» найден', navModels === true);
  await sleep(500);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.seg__btn')].find((x) => x.textContent.trim() === 'Локально');
    if (b) b.click();
  })()`);
  await sleep(300);
  const modelsUi = await evalIn(`(() => {
    const t = document.body.innerText;
    return {
      provider: t.includes('Провайдер'),
      cloud: t.includes('Облако'),
      local: t.includes('Локально'),
      ollama: t.includes('Ollama'),
      openaiSeg: t.includes('OpenAI-совместимый'),
      address: t.includes('Адрес сервера'),
      imageModel: t.includes('Модель изображений'),
      loadImageModels: t.includes('Загрузить список'),
      usage: t.includes('Расход ИИ')
    };
  })()`);
  check('WP9/WP12: экран «Модели» — облако/локально, протокол, адрес, модель изображений, расход',
    modelsUi.provider && modelsUi.cloud && modelsUi.local && modelsUi.ollama &&
    modelsUi.openaiSeg && modelsUi.address && modelsUi.imageModel &&
    modelsUi.loadImageModels && modelsUi.usage, JSON.stringify(modelsUi));

  // 10. Промпты фазы 2 (критерий 10.1.7).
  const promptList = await evalIn(`window.api.prompts.list()`);
  const newKeys = ['sync_system', 'sync_task', 'import_concept_chunk', 'import_concept_reduce',
    'import_completeness_check', 'import_scenes_task', 'cover_task', 'cover_improve_task'];
  const oldKeys = ['chat_system', 'scene_style', 'scene_task', 'humanize', 'style_analysis_system',
    'style_analysis_task', 'edit_rewrite', 'edit_shorten', 'edit_continue', 'edit_improve', 'edit_check'];
  const keys = promptList.map((p) => p.key);
  // Критерий фазы 2 — присутствие её ключей (11 фазы 1 + 8 новых, включая
  // import_completeness_check из WP-D «импорт больших книг», 20.12.2026).
  // Фаза 3 (WP17) добавила narration_tag; локальная генерация (22.12.2026) —
  // image_translate (перевод описания для ComfyUI/FLUX) — всего в реестре 21.
  check('промпты: ключи фазы 2 в реестре (11 + 8 новых; + narration_tag и image_translate = 21)',
    promptList.length === 21 && newKeys.every((k) => keys.includes(k)) && oldKeys.every((k) => keys.includes(k)),
    `count=${promptList.length}`);

  const navSettings = await clickNav('Настройки');
  check('навигация: пункт «Настройки» найден', navSettings === true);
  await sleep(500);
  const promptsUi = await evalIn(`(() => {
    const t = document.body.innerText;
    const groups = [...document.querySelectorAll('.prompts-nav__group')].map((g) => g.textContent);
    return {
      section: t.includes('ИИ → Промпты'),
      sync: groups.some((g) => g.includes('Синхронизация')),
      import: groups.some((g) => g.includes('Импорт книги')),
      studio: groups.some((g) => g.includes('Арт-студия'))
    };
  })()`);
  check('UI: «Настройки → ИИ → Промпты» — группы «Синхронизация», «Импорт книги», «Арт-студия»',
    promptsUi.section && promptsUi.sync && promptsUi.import && promptsUi.studio,
    JSON.stringify(promptsUi));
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