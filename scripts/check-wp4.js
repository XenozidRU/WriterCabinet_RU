'use strict';
// ============================================================================
// Сквозная самопроверка WP4 (ТЗ 5.1.2–5.1.4) под настоящим Electron.
// Запускает приложение с ВРЕМЕННОЙ библиотекой (userData переопределён до
// готовности приложения), проверяет:
//   1) рендерер смонтирован без ошибок;
//   2) preload-белый список видит пространства concept / world / characters;
//   3) полная IPC-цепочка через main-процесс: книга → концепция → мир →
//      персонажи → атрибуты → связь;
//   4) вкладка «Концепция» рендерит 8 полей и индикатор «Заполнено»;
//   5) вкладка «Основы мира» рендерит панель, чипы категорий и элементы;
//   6) вкладка «Персонажи и связи» рендерит счётчик и список персонажей.
// Запуск: npm run check-wp4 — требуется предварительный npm run build
// (окно грузит dist/renderer/index.html). Временная БД удаляется после проверки.
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-wp4-check-'));

// main.js жёстко фиксирует userData (%APPDATA%\kabir-cabinet) в момент
// require; переопределяем до готовности приложения, чтобы проверка не
// трогала рабочую библиотеку.
require('../src/main/main.js');
app.setPath('userData', tmpDir);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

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

  // 2. Пространства WP4 видны в белом списке preload.
  check(
    'window.api: пространства concept / world / characters',
    await evalIn(`['concept','world','characters'].every((k) => window.api && typeof window.api[k] === 'object')`)
  );

  // 3. Полная IPC-цепочка через main-процесс.
  const flow = await evalIn(`(async () => {
    const book = await window.api.library.createBook({ title: 'E2E-книга WP4', seriesId: null });
    await window.api.concept.save(book.id, { genre: 'Фэнтези', theme: 'Путь' });
    const conceptGet = await window.api.concept.get(book.id);
    const cat = await window.api.world.createCategory(book.id, 'Локации');
    await window.api.world.createElement(book.id, cat.id);
    const worldGet = await window.api.world.get(book.id);
    const chA = await window.api.characters.create(book.id);
    await window.api.characters.create(book.id, 'Наставник');
    const attr = await window.api.characters.createAttribute(chA.id);
    const rel = await window.api.characters.createRelationship({
      bookId: book.id, fromId: chA.id, toId: chA.id + 1, color: 'violet', label: 'наставник'
    });
    const relsA = await window.api.characters.relationshipsOf(chA.id);
    const chars = await window.api.characters.list(book.id);
    return {
      conceptFilled: conceptGet.filled,
      conceptPercent: conceptGet.percent,
      worldOk: worldGet.categories.length === 1 && worldGet.elements.length === 1 &&
        worldGet.elements[0].category_name === 'Локации' && worldGet.elements[0].title === 'Элемент 1',
      attrTitle: attr.title,
      relOk: relsA.length === 1 && relsA[0].other_name === 'Наставник' &&
        relsA[0].direction === 'out' && rel.from_name === 'Персонаж 1',
      charsOk: chars.length === 2 && chars.find((c) => c.id === chA.id).relationship_count === 1
    };
  })()`);
  check('IPC: концепция 2/8 (25%)', flow.conceptFilled === 2 && flow.conceptPercent === 25, `filled=${flow.conceptFilled}`);
  check('IPC: мир — категория, элемент, счётчик', flow.worldOk);
  check('IPC: атрибут персонажа «Атрибут 1»', flow.attrTitle === 'Атрибут 1', flow.attrTitle);
  check('IPC: связь A→B (other_name, направление)', flow.relOk);
  check('IPC: список персонажей со счётчиками', flow.charsOk);

  // 4. Перезагружаем библиотеку (список обновится) и открываем книгу через карточку.
  await win.webContents.reload();
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  await sleep(800);

  const opened = await evalIn(`(() => {
    const title = [...document.querySelectorAll('.book-card__title')]
      .find((b) => b.textContent.includes('E2E-книга WP4'));
    if (!title) return false;
    title.click();
    return true;
  })()`);
  check('книга открывается из библиотеки (клик по карточке)', opened);
  await sleep(400);

  // 5. Полоса вкладок со всеми разделами.
  const tabs = await evalIn(`[...document.querySelectorAll('.project-tabs__tab')].map((b) => b.textContent.trim())`);
  check(
    'полоса вкладок: все шесть разделов',
    ['Структура', 'Концепция', 'Основы мира', 'Персонажи и связи', 'Текст', 'Стили'].every((t) => tabs.includes(t)),
    tabs.join(' · ')
  );

  const clickTab = (label) =>
    evalIn(`(() => {
      const b = [...document.querySelectorAll('.project-tabs__tab')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
      if (!b) return false;
      b.click();
      return true;
    })()`);

  // 6. Вкладка «Концепция».
  await clickTab('Концепция');
  await sleep(300);
  check(
    'вкладка «Концепция»: 8 полей и индикатор «Заполнено»',
    await evalIn(
      `document.body.innerText.includes('Заполнено') && document.querySelectorAll('.concept-field__input').length === 8`
    )
  );

  // 7. Вкладка «Основы мира».
  await clickTab('Основы мира');
  await sleep(300);
  check(
    'вкладка «Основы мира»: панель, чип «Все», категория и элемент',
    await evalIn(`(() => {
      const t = document.body.innerText;
      return t.includes('+ Добавить элемент') && t.includes('Все') &&
        t.includes('Локации') && t.includes('Элемент 1') &&
        document.querySelectorAll('.world-element').length === 1;
    })()`)
  );

  // 8. Вкладка «Персонажи и связи».
  await clickTab('Персонажи и связи');
  await sleep(300);
  check(
    'вкладка «Персонажи и связи»: заголовок, кнопка, два персонажа',
    await evalIn(`(() => {
      const t = document.body.innerText;
      return t.includes('Персонажи') && t.includes('+ Добавить нового персонажа') &&
        t.includes('Персонаж 1') && t.includes('Наставник') &&
        document.querySelectorAll('.characters-list__item').length === 2;
    })()`)
  );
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