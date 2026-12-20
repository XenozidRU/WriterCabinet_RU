'use strict';
// ============================================================================
// Сквозная самопроверка WP8 (ТЗ 5.1.11–5.1.13, приёмка 10.8–10.11) под
// настоящим Electron. Запускает приложение с ВРЕМЕННОЙ библиотекой (userData
// переопределён до готовности приложения), проверяет:
//   1) рендерер смонтирован без ошибок;
//   2) preload-белый список видит WP8-namespace: appsettings (get/save),
//      backups (7 методов), exportBook, copyBook, ai.usageAll/usageRecent;
//   3) полная IPC-цепочка через main-процесс: книга → настройки приложения →
//      бэкап (создание/список/статус/удаление) → копия книги → журнал расхода →
//      экспорт TXT на диск (targetPath, без диалога);
//   4) рабочая область книги: кнопки «Экспорт» и «Создать копию», диалог
//      «Экспорт» открывается с заголовком книги и закрывается, диалог копии
//      открывается и закрывается;
//   5) экран «Модели» отрисован (провайдер, уровень рассуждений, расход);
//   6) экран «Настройки» отрисован (тема, карта истории, хранилище и бэкапы).
// Запуск: npm run check-wp8 — требуется предварительный npm run build
// (окно грузит dist/renderer/index.html). Временная БД удаляется после проверки.
// ============================================================================

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-wp8-check-'));
const exportPath = path.join(tmpDir, 'export-kniga.txt');

// main.js жёстко фиксирует userData (%APPDATA%\kabir-cabinet) в момент
// require; переопределяем до готовности приложения, чтобы проверка не
// трогала рабочую библиотеку и не создавала реальный автобэкап.
require('../src/main/main.js');
app.setPath('userData', tmpDir);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

const BACKUP_METHODS = ['create', 'list', 'delete', 'restore', 'status', 'setAuto', 'openFolder'];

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

  // Ждёт появления текста в теле (асинхронная загрузка экрана).
  const waitText = async (text, timeoutMs = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const found = await evalIn(`document.body.innerText.includes(${JSON.stringify(text)})`);
      if (found) return true;
      await sleep(150);
    }
    return false;
  };

  // Клик по пункту боковой панели с точным текстом.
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

  // 2. WP8-namespace видны в белом списке preload.
  check(
    'window.api.appsettings: get/save',
    await evalIn(`(() => {
      const a = window.api && window.api.appsettings;
      return !!a && typeof a.get === 'function' && typeof a.save === 'function';
    })()`)
  );
  check(
    `window.api.backups: все ${BACKUP_METHODS.length} методов WP8`,
    await evalIn(`(() => {
      const b = window.api && window.api.backups;
      if (!b) return false;
      return ${JSON.stringify(BACKUP_METHODS)}.every((k) => typeof b[k] === 'function');
    })()`)
  );
  check(
    'window.api.exportBook и window.api.copyBook',
    await evalIn(`typeof window.api.exportBook === 'function' && typeof window.api.copyBook === 'function'`)
  );
  check(
    'window.api.ai: usageAll/usageRecent',
    await evalIn(`(() => {
      const ai = window.api && window.api.ai;
      return !!ai && typeof ai.usageAll === 'function' && typeof ai.usageRecent === 'function';
    })()`)
  );

  // 3. Полная IPC-цепочка через main-процесс.
  const flow = await evalIn(`(async () => {
    const out = {};
    // Книга для проверки.
    const book = await window.api.library.createBook({ title: 'E2E-книга WP8', seriesId: null });
    out.bookId = book.id;

    // Настройки приложения: значения по умолчанию → сохранение → чтение обратно.
    const def = await window.api.appsettings.get();
    out.defTheme = def && def.theme;
    const saved = await window.api.appsettings.save({ theme: 'dark', map_view: 'list', plotlines_per_page: 4 });
    out.savedTheme = saved.theme;
    out.savedMapView = saved.map_view;
    out.savedPerPage = saved.plotlines_per_page;

    // Бэкап: создание → список → статус → удаление.
    const bk = await window.api.backups.create('manual');
    out.backupId = bk && bk.id;
    const list = await window.api.backups.list();
    out.backupInList = list.some((r) => r.id === bk.id && r.exists === true);
    const status = await window.api.backups.status();
    out.statusBackups = status.backups.length;
    out.statusAuto = typeof status.autoEnabled === 'boolean';
    const del = await window.api.backups.delete(bk.id);
    out.backupDeleted = del.deleted === bk.id;
    const listAfter = await window.api.backups.list();
    out.backupGone = !listAfter.some((r) => r.id === bk.id);

    // Копия книги.
    const copy = await window.api.copyBook(book.id);
    out.copyId = copy.id;
    out.copyTitle = copy.title;
    const books = await window.api.library.list();
    out.copyInLibrary = books.books.some((b) => b.id === copy.id);

    // Журнал расхода.
    out.usageAll = await window.api.ai.usageAll();
    out.usageRecent = await window.api.ai.usageRecent(5);

    // Экспорт TXT на диск (targetPath — без диалога).
    const exp = await window.api.exportBook({
      bookId: book.id, format: 'txt', scope: 'book', targetPath: ${JSON.stringify(exportPath)}
    });
    out.exportSaved = exp.saved;
    out.exportBytes = exp.bytes;
    out.exportFormat = exp.format;
    return out;
  })()`);

  check('IPC: настройки приложения по умолчанию (тема system)', flow.defTheme === 'system', `theme=${flow.defTheme}`);
  check('IPC: сохранение/чтение настроек (dark, list, 25)',
    flow.savedTheme === 'dark' && flow.savedMapView === 'list' && flow.savedPerPage === 25,
    `theme=${flow.savedTheme} map=${flow.savedMapView} per=${flow.savedPerPage}`);
  check('IPC: бэкап создан (есть id)', !!flow.backupId);
  check('IPC: бэкап в списке, файл на месте', flow.backupInList);
  check('IPC: статус хранилища (бэкапы ≥ 1, autoEnabled — булево)',
    flow.statusBackups >= 1 && flow.statusAuto, `backups=${flow.statusBackups} auto=${flow.statusAuto}`);
  check('IPC: бэкап удалён и исчез из списка', flow.backupDeleted && flow.backupGone);
  check('IPC: копия книги создана «E2E-книга WP8 (копия)»',
    flow.copyId && flow.copyTitle === 'E2E-книга WP8 (копия)', `title=${flow.copyTitle}`);
  check('IPC: копия появилась в библиотеке', flow.copyInLibrary);
  check('IPC: журнал расхода — usageAll объект, usageRecent массив',
    flow.usageAll && typeof flow.usageAll === 'object' && Array.isArray(flow.usageRecent));
  check('IPC: экспорт TXT сохранён (saved, bytes > 0)',
    flow.exportSaved === true && flow.exportBytes > 0, `bytes=${flow.exportBytes}`);

  // Файл экспорта действительно на диске (проверяем в main-процессе).
  check('экспорт: файл создан на диске и не пуст',
    fs.existsSync(exportPath) && fs.statSync(exportPath).size > 0);

  // 4. Рабочая область книги: перезагрузка → открыть книгу → кнопки и диалоги.
  await win.webContents.reload();
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  await sleep(900);

  const opened = await evalIn(`(() => {
    const title = [...document.querySelectorAll('.book-card__title')]
      .find((b) => b.textContent.trim() === 'E2E-книга WP8');
    if (!title) return false;
    title.click();
    return true;
  })()`);
  check('книга открывается из библиотеки (клик по карточке)', opened);
  await sleep(700);

  const topbar = await evalIn(`(() => {
    const btns = [...document.querySelectorAll('.project-topbar button')].map((b) => b.textContent.trim());
    return { export: btns.includes('Экспорт'), copy: btns.includes('Создать копию') };
  })()`);
  check('панель проекта: кнопки «Экспорт» и «Создать копию»', topbar.export && topbar.copy,
    `export=${topbar.export} copy=${topbar.copy}`);

  // Диалог «Экспорт» открывается с заголовком книги и закрывается.
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.project-topbar button')].find((x) => x.textContent.trim() === 'Экспорт');
    if (b) b.click();
  })()`);
  await sleep(400);
  const dlg = await evalIn(`(() => {
    const m = document.querySelector('.modal');
    return m ? { open: true, title: (m.querySelector('.modal__title') || {}).textContent || '' } : { open: false, title: '' };
  })()`);
  check('диалог «Экспорт» открывается с заголовком книги',
    dlg.open && dlg.title.includes('E2E-книга WP8'), `title=${dlg.title}`);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.modal button')].find((x) => x.textContent.trim() === 'Отмена');
    if (b) b.click();
  })()`);
  await sleep(300);
  check('диалог «Экспорт» закрывается', await evalIn(`!document.querySelector('.modal')`));

  // Диалог «Создать копию» открывается и закрывается (сама копия проверена выше в IPC).
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.project-topbar button')].find((x) => x.textContent.trim() === 'Создать копию');
    if (b) b.click();
  })()`);
  await sleep(400);
  const confirmDlg = await evalIn(`(() => {
    const m = document.querySelector('.modal');
    return m ? { open: true, title: (m.querySelector('.modal__title') || {}).textContent || '' } : { open: false, title: '' };
  })()`);
  check('диалог «Создать копию» открывается',
    confirmDlg.open && confirmDlg.title.includes('Создать копию книги'), `title=${confirmDlg.title}`);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.modal button')].find((x) => x.textContent.trim() === 'Отмена');
    if (b) b.click();
  })()`);
  await sleep(300);
  check('диалог «Создать копию» закрывается', await evalIn(`!document.querySelector('.modal')`));

  // 5. Экран «Модели».
  const navModels = await clickNav('Модели');
  check('навигация: пункт «Модели» найден', navModels === true);
  const modelsLoaded = await waitText('Провайдер');
  const models = await evalIn(`(() => {
    const t = document.body.innerText;
    return {
      h1: !!document.querySelector('.screen h1') && t.includes('Модели'),
      provider: t.includes('Провайдер'),
      reasoning: t.includes('Уровень рассуждений'),
      usage: t.includes('Расход ИИ')
    };
  })()`);
  check('экран «Модели» отрисован (провайдер, рассуждения, расход)',
    modelsLoaded && models.h1 && models.provider && models.reasoning && models.usage,
    `loaded=${modelsLoaded} ${JSON.stringify(models)}`);

  // 6. Экран «Настройки».
  const navSettings = await clickNav('Настройки');
  check('навигация: пункт «Настройки» найден', navSettings === true);
  const settingsLoaded = await waitText('Тема оформления');
  const settings = await evalIn(`(() => {
    const t = document.body.innerText;
    return {
      h1: t.includes('Настройки'),
      theme: t.includes('Тема оформления'),
      map: t.includes('Карта истории'),
      storage: t.includes('Хранилище и бэкапы')
    };
  })()`);
  check('экран «Настройки» отрисован (тема, карта истории, хранилище)',
    settingsLoaded && settings.h1 && settings.theme && settings.map && settings.storage,
    `loaded=${settingsLoaded} ${JSON.stringify(settings)}`);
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