'use strict';
// ============================================================================
// Сквозная самопроверка WP5 (ТЗ 5.1.10, 4.3) под настоящим Electron.
// Запускает приложение с ВРЕМЕННОЙ библиотекой (userData переопределён до
// готовности приложения), проверяет:
//   1) рендерер смонтирован без ошибок;
//   2) preload-белый список видит весь namespace «ai» (22 метода);
//   3) полная IPC-цепочка через main-процесс: книга → концепция → настройки ИИ →
//      чаты (создание, память 10–50, переименование, очистка) → структура →
//      RAG-статус → usage;
//   4) правая колонка «ИИ-чат» в рабочей области книги: панель, история,
//      слайдер памяти, подсказки, поле ввода;
//   5) диалог «Подключение» открывается и закрывается;
//   6) кнопка «ИИ-чат» в верхней панели сворачивает/разворачивает колонку;
//   7) автодополнение @сцена в поле ввода;
//   8) ошибка запроса (нет ключа OpenRouter) показывается в панели чата.
// Запуск: npm run check-wp5 — требуется предварительный npm run build
// (окно грузит dist/renderer/index.html). Временная БД удаляется после проверки.
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-wp5-check-'));

// main.js жёстко фиксирует userData (%APPDATA%\kabir-cabinet) в момент
// require; переопределяем до готовности приложения, чтобы проверка не
// трогала рабочую библиотеку.
require('../src/main/main.js');
app.setPath('userData', tmpDir);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

const AI_METHODS = [
  'getSettings', 'saveSettings', 'setKey', 'deleteKey', 'listModels', 'checkProvider',
  'usage', 'listChats', 'createChat', 'renameChat', 'deleteChat', 'clearHistory',
  'listMessages', 'setMemory', 'send', 'stop', 'onChunk', 'onDone', 'onError',
  'insertIntoScene', 'ragStatus', 'ragReindex'
];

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

  // 1. Рендерер смонтирован.
  check(
    'рендерер смонтирован (root не пуст)',
    await evalIn(`(document.querySelector('#root')?.children.length || 0) > 0`)
  );

  // 2. Namespace «ai» виден в белом списке preload.
  check(
    'window.api.ai: все 22 метода WP5',
    await evalIn(`(() => {
      const ai = window.api && window.api.ai;
      if (!ai) return false;
      return ${JSON.stringify(AI_METHODS)}.every((k) => typeof ai[k] === 'function');
    })()`)
  );

  // 3. Полная IPC-цепочка через main-процесс.
  const flow = await evalIn(`(async () => {
    const ai = window.api.ai;
    const book = await window.api.library.createBook({ title: 'E2E-книга WP5', seriesId: null });
    await window.api.concept.save(book.id, { logline: 'Герой ищет дом.' });

    // Настройки ИИ: значения по умолчанию, сохранение, валидация.
    const def = await ai.getSettings();
    const saved = await ai.saveSettings({ provider: 'ollama', reasoning_level: 'high' });
    let memoryErr = '';
    const chat = await ai.createChat(book.id);
    await ai.setMemory(chat.id, 30);
    try { await ai.setMemory(chat.id, 5); } catch (e) { memoryErr = e.message || String(e); }
    const renamed = await ai.renameChat(chat.id, 'Тестовый чат');

    // Структура: сюжет → акт → глава → сцена с текстом.
    const pl = await window.api.structure.createPlotline(book.id, 'Основная линия');
    const act = await window.api.structure.createAct(pl.id, 'Акт 1');
    const ch = await window.api.structure.createChapter(act.id, 'Глава 1');
    const sc = await window.api.structure.createScene(ch.id, 'Встреча');
    await window.api.structure.saveScene(sc.id, JSON.stringify({ type: 'doc', content: [] }), 'Первая встреча героя.');

    const chats = await ai.listChats(book.id);
    const msgs = await ai.listMessages(chat.id);
    const usage = await ai.usage(book.id);
    const rag = await ai.ragStatus();
    // Возвращаем провайдера openrouter: отправка без ключа должна дать ошибку.
    await ai.saveSettings({ provider: 'openrouter' });

    return {
      defOk: def && def.config && def.config.provider === 'openrouter' && def.config.reasoning_level === 'medium',
      savedOk: saved.provider === 'ollama' && saved.reasoning_level === 'high',
      memoryOk: memoryErr.includes('10–50'),
      titleOk: renamed.title === 'Тестовый чат',
      chatsOk: chats.length === 1 && chats[0].title === 'Тестовый чат' && chats[0].memoryMessages === 30 &&
        chats[0].messageCount === 0,
      msgsOk: Array.isArray(msgs) && msgs.length === 0,
      usageOk: usage && usage.requests === 0,
      ragOk: rag && typeof rag.available === 'boolean' && typeof rag.chunks === 'number',
      sceneOk: sc && sc.id > 0
    };
  })()`);
  check('IPC: настройки по умолчанию (openrouter, medium)', flow.defOk);
  check('IPC: сохранение настроек (ollama, high)', flow.savedOk);
  check('IPC: память чата — 30 принято, 5 отклонено (10–50)', flow.memoryOk);
  check('IPC: переименование чата «Тестовый чат»', flow.titleOk);
  check('IPC: список чатов со счётчиком сообщений', flow.chatsOk);
  check('IPC: история сообщений пуста', flow.msgsOk);
  check('IPC: usage — 0 запросов', flow.usageOk);
  check('IPC: rag:status — объект со статусом', flow.ragOk);

  // 4. Открываем книгу из библиотеки и проверяем панель чата.
  await win.webContents.reload();
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  await sleep(900);

  const opened = await evalIn(`(() => {
    const title = [...document.querySelectorAll('.book-card__title')]
      .find((b) => b.textContent.includes('E2E-книга WP5'));
    if (!title) return false;
    title.click();
    return true;
  })()`);
  check('книга открывается из библиотеки (клик по карточке)', opened);
  await sleep(700); // панель чата создаёт/загружает чат автоматически

  const panel = await evalIn(`(() => {
    const chat = document.querySelector('.chat');
    if (!chat) return { ok: false };
    const t = chat.innerText;
    return {
      ok: true,
      header: t.includes('Новый чат') && t.includes('История') && t.includes('Подключение'),
      title: chat.querySelector('.chat__title')?.textContent.trim() === 'Тестовый чат',
      hints: !!chat.querySelector('.chat__hints') && t.includes('Память'),
      slider: (() => {
        const s = chat.querySelector('.chat__memory input[type="range"]');
        return s && s.min === '10' && s.max === '50';
      })(),
      composer: !!chat.querySelector('.chat__input') && !!chat.querySelector('.chat__composer-actions .btn'),
      empty: t.includes('Начните диалог')
    };
  })()`);
  check('панель «ИИ-чат»: заголовок, кнопки, слайдер 10–50, поле ввода', panel.ok && panel.header && panel.slider && panel.composer);
  check('панель «ИИ-чат»: текущий чат «Тестовый чат», подсказки, пустое состояние', panel.title && panel.hints && panel.empty, `title=${panel.title} hints=${panel.hints} empty=${panel.empty}`);

  // 5. Диалог «Подключение».
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.chat__header button')].find((x) => x.textContent.trim() === 'Подключение');
    if (b) b.click();
  })()`);
  await sleep(300);
  const connOpen = await evalIn(`!!document.querySelector('.conn') && document.body.innerText.includes('Подключение к ИИ')`);
  check('диалог «Подключение» открывается', connOpen);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.modal button')].find((x) => x.textContent.trim() === 'Закрыть');
    if (b) b.click();
  })()`);
  await sleep(300);
  check('диалог «Подключение» закрывается', await evalIn(`!document.querySelector('.conn')`));

  // 6. Сворачивание/разворачивание правой колонки.
  const toggle = await evalIn(`(() => {
    const b = [...document.querySelectorAll('.project-topbar button')].find((x) => x.textContent.trim() === 'ИИ-чат');
    if (!b) return null;
    b.click();
    return true;
  })()`);
  await sleep(300);
  const hidden = await evalIn(`!document.querySelector('.chat')`);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.project-topbar button')].find((x) => x.textContent.trim() === 'ИИ-чат');
    if (b) b.click();
  })()`);
  await sleep(300);
  const shown = await evalIn(`!!document.querySelector('.chat')`);
  check('кнопка «ИИ-чат» сворачивает и разворачивает колонку', toggle === true && hidden && shown, `hidden=${hidden} shown=${shown}`);

  // 7. Автодополнение @сцена.
  await evalIn(`(() => {
    const ta = document.querySelector('.chat__input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '@В');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);
  const ac = await evalIn(`(() => {
    const items = [...document.querySelectorAll('.chat__autocomplete-item')];
    return { count: items.length, hasScene: items.some((i) => i.textContent.includes('Встреча')) };
  })()`);
  check('автодополнение: «@В» предлагает сцену «Встреча»', ac.count > 0 && ac.hasScene, `items=${ac.count}`);
  // Сбрасываем поле.
  await evalIn(`(() => {
    const ta = document.querySelector('.chat__input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  // 8. Ошибка запроса без ключа OpenRouter показывается в панели.
  await evalIn(`(() => {
    const ta = document.querySelector('.chat__input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Привет, как продвигается сюжет?');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);
  await evalIn(`(() => {
    const b = document.querySelector('.chat__composer-actions .btn');
    if (b) b.click();
  })()`);
  await sleep(2500);
  const errShown = await evalIn(`(() => {
    const e = document.querySelector('.chat__error');
    return e ? e.textContent.trim() : '';
  })()`);
  check('отправка без ключа показывает ошибку в панели чата', errShown.length > 0, errShown.slice(0, 80));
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
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    /* временная папка — не страшно */
  }
  app.exit(failed === 0 ? 0 : 1);
});