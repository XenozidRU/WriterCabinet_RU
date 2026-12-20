// ============================================================================
// Самопроверка WP8 (ТЗ 5.1.12–5.1.13): настройки приложения, копия книги,
// экспорт (TXT/MD/FB2/EPUB), бэкапы и восстановление, журнал расхода.
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (appsettings.js, bookcopy.js, exporter.js,
// backups.js, ai/settings.js) на временной папке. Диалоги electron не
// проверяются: экспорт — с targetPath. Запуск: npm run smoke-wp8
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-wp8-smoke-'));
const assetsDir = path.join(tmpDir, 'assets');
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

let db;
try {
  db = require(path.join(root, 'src', 'main', 'db.js'));
  const appsettings = require(path.join(root, 'src', 'main', 'appsettings.js'));
  const bookcopy = require(path.join(root, 'src', 'main', 'bookcopy.js'));
  const exporter = require(path.join(root, 'src', 'main', 'exporter.js'));
  const backups = require(path.join(root, 'src', 'main', 'backups.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));

  const st = db.init(tmpDir);
  check('БД инициализирована (временная папка)', st.tables === 31, `таблиц: ${st.tables}`);
  const h = db.handle();
  fs.mkdirSync(assetsDir, { recursive: true });

  appsettings.configure({ db: h });
  bookcopy.configure({ db: h, assets: assetsDir });
  exporter.configure({ db: h, assets: assetsDir });
  backups.configure({ db: h, userDataDir: tmpDir });
  aiSettings.configure({ db: h });

  // ==========================================================================
  // 1. Настройки приложения (ТЗ 5.1.13)
  // ==========================================================================
  const def = appsettings.get();
  check(
    'настройки по умолчанию',
    def.theme === 'system' && def.language === 'ru' && def.map_scenes_as_list === 1 && def.plotlines_per_page === 2,
    JSON.stringify(def)
  );
  // Отладка №3: старое значение вне нового диапазона (10) → сброс к 2;
  // значение в диапазоне сохраняется.
  h.prepare('UPDATE app_settings SET plotlines_per_page = 10 WHERE id = 1').run();
  check('№3: старое значение 10 → сброшено к 2', appsettings.get().plotlines_per_page === 2);
  h.prepare('UPDATE app_settings SET plotlines_per_page = 4 WHERE id = 1').run();
  check('№3: значение 4 в диапазоне сохранено', appsettings.get().plotlines_per_page === 4);
  appsettings.save({ theme: 'dark', map_view: 'list', map_scenes_as_list: false, plotlines_per_page: 5 });
  const saved = appsettings.get();
  check(
    'сохранение темы/вида карты/линий на стр.',
    saved.theme === 'dark' && saved.map_view === 'list' && saved.map_scenes_as_list === 0 && saved.plotlines_per_page === 5
  );
  let rejected = 0;
  try { appsettings.save({ theme: 'rainbow' }); } catch { rejected++; }
  try { appsettings.save({ plotlines_per_page: 0 }); } catch { rejected++; }
  try { appsettings.save({ map_view: 'spiral' }); } catch { rejected++; }
  check('недопустимые значения отклонены (3/3)', rejected === 3);
  appsettings.save({ language: 'en' });
  check('язык не изменяется (только русский)', appsettings.get().language === 'ru');

  // ==========================================================================
  // 2. Тестовые данные книги: структура, концепция, мир, персонажи, стили
  // ==========================================================================
  const seriesId = h.prepare('INSERT INTO series (name) VALUES (?)').run('Серия А').lastInsertRowid;
  const bookId = Number(h.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)').run(seriesId, 'Окно в Союз').lastInsertRowid);

  h.prepare('INSERT INTO concept (book_id, genre, logline, setting) VALUES (?, ?, ?, ?)')
    .run(bookId, 'фантастика', 'Инженер открывает окно в другой мир.', 'Послеаварийная станция');

  const catId = Number(h.prepare('INSERT INTO world_category (book_id, name) VALUES (?, ?)').run(bookId, 'Локации').lastInsertRowid);
  h.prepare('INSERT INTO world_element (book_id, category_id, title, body, enabled, is_draft) VALUES (?, ?, ?, ?, 1, 0)')
    .run(bookId, catId, 'Станция «Заря»', 'Орбитальная станция, точка входа.');

  const charId = Number(h.prepare('INSERT INTO character (book_id, name, role, bio) VALUES (?, ?, ?, ?)')
    .run(bookId, 'Аня', 'протагонист', 'Инженер-механик.').lastInsertRowid);
  h.prepare('INSERT INTO attribute (character_id, title, body, enabled, is_draft) VALUES (?, ?, ?, 1, 0)')
    .run(charId, 'Характер', 'Упрямая, точная.');

  const char2Id = Number(h.prepare('INSERT INTO character (book_id, name, role) VALUES (?, ?, ?)')
    .run(bookId, 'Борис', 'наставник').lastInsertRowid);
  h.prepare('INSERT INTO relationship (book_id, from_char_id, to_char_id, type, label, color) VALUES (?, ?, ?, ?, ?, ?)')
    .run(bookId, charId, char2Id, 'наставничество', 'учитель', 'blue');

  const plId = Number(h.prepare('INSERT INTO plotline (book_id, name, description) VALUES (?, ?, ?)')
    .run(bookId, 'Главная линия', 'Путь Ани.').lastInsertRowid);
  const actId = Number(h.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)')
    .run(bookId, plId, 'Акт I').lastInsertRowid);
  const chId = Number(h.prepare('INSERT INTO chapter (book_id, act_id, title, synopsis, word_count) VALUES (?, ?, ?, ?, ?)')
    .run(bookId, actId, 'Первая глава', 'Знакомство со станцией.', 12).lastInsertRowid);
  const scText = 'Аня вошла в шлюз.\n\nДверь закрылась с гулким ударом. Станция дышала.';
  const scId = Number(h.prepare(
    'INSERT INTO scene (chapter_id, title, synopsis, content_json, content_text, word_count) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(chId, '1.1 Шлюз', 'Вход на станцию', '', scText, scText.split(/\s+/).length).lastInsertRowid);
  h.prepare('INSERT INTO key_point (book_id, chapter_id, plotline_id, title, description) VALUES (?, ?, ?, ?, ?)')
    .run(bookId, chId, plId, 'Первый переход', 'Аня делает первый шаг.');
  h.prepare('INSERT INTO scene_character (scene_id, character_id) VALUES (?, ?)').run(scId, charId);

  h.prepare('INSERT INTO style_sample (book_id, text) VALUES (?, ?)').run(bookId, 'Отрывок про станцию.');
  h.prepare('INSERT INTO style (book_id, name, prompt_body, source_sample_id) VALUES (?, ?, ?, ?)')
    .run(bookId, 'Мой стиль', 'Пиши сухо и точно.', 1);

  // Обложка: файл + запись + ссылка в книге.
  const coverRel = path.posix.join('covers', 'cover-test.png');
  fs.mkdirSync(path.join(assetsDir, 'covers'), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, coverRel), 'fake-png-bytes');
  const coverAssetId = Number(h.prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (?, 'cover', ?)")
    .run(bookId, coverRel).lastInsertRowid);
  h.prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(coverAssetId, bookId);

  // Чат — НЕ должен скопироваться в копию.
  const chatId = Number(h.prepare('INSERT INTO chat (book_id, title) VALUES (?, ?)').run(bookId, 'Чат Ани').lastInsertRowid);
  h.prepare("INSERT INTO message (chat_id, role, content) VALUES (?, 'user', 'Привет')").run(chatId);

  // Журнал расхода — для проверки usageAll/usageRecent.
  aiSettings.logUsage({ bookId, subsystem: 'chat', provider: 'openrouter', model: 'test-model', promptTokens: 100, completionTokens: 50, ok: true });
  aiSettings.logUsage({ bookId, subsystem: 'router', provider: 'ollama', model: 'local', promptTokens: 10, completionTokens: 5, ok: false });

  // ==========================================================================
  // 3. Копия книги (ТЗ 5.1.12)
  // ==========================================================================
  const copy = bookcopy.copyBook(bookId);
  check('копия создана с пометкой «(копия)»', copy.id > 0 && copy.title === 'Окно в Союз (копия)');
  check('копия в той же серии', copy.series_id === seriesId);
  check('копия унаследовала обложку', !!copy.cover_image_id && copy.cover_image_id !== coverAssetId);

  const countOf = (table, where, param) => h.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(param).n;
  check('концепция скопирована', h.prepare('SELECT logline FROM concept WHERE book_id = ?').get(copy.id)?.logline === 'Инженер открывает окно в другой мир.');
  check('категории мира скопированы', countOf('world_category', 'book_id = ?', copy.id) === 1);
  check('элементы мира скопированы', countOf('world_element', 'book_id = ?', copy.id) === 1);
  check('персонажи скопированы', countOf('character', 'book_id = ?', copy.id) === 2);
  check('атрибуты персонажей скопированы', countOf('attribute', 'character_id IN (SELECT id FROM character WHERE book_id = ?)', copy.id) === 1);
  check('связи скопированы', countOf('relationship', 'book_id = ?', copy.id) === 1);
  check('участники сцены скопированы', countOf('scene_character', 'scene_id IN (SELECT s.id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ?)', copy.id) === 1);
  check('структура скопирована (линии/акты/главы/сцены)',
    countOf('plotline', 'book_id = ?', copy.id) === 1 &&
    countOf('act', 'book_id = ?', copy.id) === 1 &&
    countOf('chapter', 'book_id = ?', copy.id) === 1 &&
    countOf('scene', 'chapter_id IN (SELECT id FROM chapter WHERE book_id = ?)', copy.id) === 1);
  const copySceneText = h.prepare(
    'SELECT s.content_text FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ?'
  ).get(copy.id)?.content_text;
  check('текст сцены в копии совпадает', copySceneText === scText);
  check('ключевые точки скопированы', countOf('key_point', 'book_id = ?', copy.id) === 1);
  check('стили скопированы', countOf('style', 'book_id = ?', copy.id) === 1);
  check('чаты НЕ копируются', countOf('chat', 'book_id = ?', copy.id) === 0);
  const copyCoverAbs = h.prepare('SELECT path FROM image_asset WHERE id = ?').get(copy.cover_image_id)?.path;
  check(
    'файл обложки копии существует на диске',
    !!copyCoverAbs && fs.existsSync(path.join(assetsDir, copyCoverAbs)),
    copyCoverAbs || 'нет пути'
  );

  // ==========================================================================
  // 4. Экспорт (ТЗ 5.1.12): TXT / MD / FB2 / EPUB, области книга/глава/сцена
  // ==========================================================================
  // Вторая сцена в той же главе — чтобы проверить, что экспорт сцены
  // не включает чужие сцены.
  h.prepare('INSERT INTO scene (chapter_id, title, content_text, word_count, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(chId, '1.2 Второй текст', 'Совсем другой текст сцены.', 3, 1);

  const docBook = exporter.collectDocument(bookId, { scope: 'book' });
  check('collectDocument: книга собрана', docBook.book.title === 'Окно в Союз' && docBook.plotlines[0].acts[0].chapters.length === 1);
  const chapters = docBook.plotlines[0].acts[0].chapters;
  check(
    'collectDocument: обе сцены внутри главы',
    chapters[0].scenes.length === 2 &&
      chapters[0].scenes.some((s) => s.text === scText) &&
      chapters[0].scenes.some((s) => s.text === 'Совсем другой текст сцены.')
  );

  const outDir = path.join(tmpDir, 'export');
  const mk = (name) => path.join(outDir, name);
  const run = async (name, format, scope, extra = {}) => {
    const res = await exporter.exportBook({ bookId, format, scope, targetPath: mk(name), ...extra });
    check(`экспорт ${name}: файл создан`, res.saved && fs.existsSync(res.path), `${res.bytes ?? 0} байт`);
    return res;
  };

  const txt = await run('book.txt', 'txt', 'book');
  const txtContent = fs.readFileSync(txt.path, 'utf8');
  check('TXT: содержит заголовок главы и текст сцены', txtContent.includes('Первая глава') && txtContent.includes('Дверь закрылась с гулким ударом.'));

  const md = await run('book.md', 'md', 'book');
  const mdContent = fs.readFileSync(md.path, 'utf8');
  check('MD: содержит заголовки # и текст', mdContent.includes('# ') && mdContent.includes('Аня вошла в шлюз.'));

  const fb2 = await run('book.fb2', 'fb2', 'book');
  const fb2Content = fs.readFileSync(fb2.path, 'utf8');
  check('FB2: корректная структура', fb2Content.includes('<FictionBook') && fb2Content.includes('<body>') && fb2Content.includes('</FictionBook>'));
  check('FB2: серия через sequence', fb2Content.includes('<sequence name="Серия А"/>'));
  check('FB2: текст сцены', fb2Content.includes('Дверь закрылась'));

  const epub = await run('book.epub', 'epub', 'book');
  const epubBuf = fs.readFileSync(epub.path);
  const sig = epubBuf.readUInt32LE(0);
  check('EPUB: сигнатура ZIP (PK\\x03\\x04)', sig === 0x04034b50);
  // Первый запись — mimetype (stored, имя сразу после 30-байтового заголовка).
  const nameLen = epubBuf.readUInt16LE(26);
  const firstEntry = epubBuf.subarray(30, 30 + nameLen).toString('utf8');
  const mimeData = epubBuf.subarray(30 + nameLen, 30 + nameLen + 20).toString('utf8');
  check('EPUB: mimetype первым и без сжатия', firstEntry === 'mimetype' && mimeData.startsWith('application/epub+zip'));
  const eocd = epubBuf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  check('EPUB: центральная директория (EOCD) присутствует', eocd > 0 && eocd < epubBuf.length);
  check('EPUB: файл нетривиального размера', epubBuf.length > 1000, `${epubBuf.length} байт`);

  // Области: глава и сцена.
  const chRes = await run('chapter.fb2', 'fb2', 'chapter', { chapterId: chId });
  const chContent = fs.readFileSync(chRes.path, 'utf8');
  check('экспорт главы: только её текст', chContent.includes('Первая глава') && chContent.includes('Дверь закрылась'));
  const scRes = await run('scene.txt', 'txt', 'scene', { sceneId: scId });
  const scContent = fs.readFileSync(scRes.path, 'utf8');
  check(
    'экспорт сцены: только её текст, без других сцен',
    scContent.includes('Аня вошла в шлюз.') && !scContent.includes('Совсем другой текст сцены.')
  );

  // ==========================================================================
  // 5. Журнал расхода (ТЗ 5.1.13)
  // ==========================================================================
  const all = aiSettings.usageAll();
  check('журнал расхода: 2 запроса', all.requests === 2 && all.ok_count === 1, JSON.stringify({ requests: all.requests, ok: all.ok_count }));
  check('журнал расхода: разбивка по книгам', all.byBook.length === 1 && all.byBook[0].book_title === 'Окно в Союз');
  check('журнал расхода: разбивка по подсистемам', all.bySubsystem.length === 2);
  const recent = aiSettings.usageRecent(10);
  check('журнал расхода: последние записи', recent.length === 2 && recent[0].subsystem === 'router');

  // ==========================================================================
  // 6. Бэкапы (ТЗ 5.1.13): создание, список, удаление, автобэкап, восстановление
  // ==========================================================================
  const b1 = await backups.createBackup('manual');
  check('ручной бэкап создан', b1.id > 0 && fs.existsSync(path.join(b1.path, 'library.db')));
  const list1 = backups.listBackups();
  check('список бэкапов содержит запись', list1.length === 1 && list1[0].exists === true);

  const b2 = await backups.createBackup('manual');
  backups.deleteBackup(b2.id);
  check('бэкап удалён (папка и запись)', !fs.existsSync(b2.path) && backups.listBackups().length === 1);

  const auto1 = await backups.maybeAutoBackup();
  check('автобэкап создан при первом запуске', !!auto1.created && auto1.created.kind === 'auto');
  const auto2 = await backups.maybeAutoBackup();
  check('повторный автобэкап пропущен (свежий)', auto2.skipped === 'recent');

  const status = backups.storageStatus();
  check(
    'статус хранилища',
    status.dbSizeBytes > 0 && status.autoEnabled === true && status.intervalDays === 7 && status.backups.length === 2,
    `бэкапов: ${status.backups.length}`
  );
  backups.setAutoSettings({ intervalDays: 3, keep: 5 });
  const status2 = backups.storageStatus();
  check('настройки автобэкапа сохранены', status2.intervalDays === 3 && status2.keep === 5);

  // Восстановление: меняем данные → бэкап уже есть → restore → applyPendingRestore
  // → повторное открытие БД показывает состояние на момент бэкапа.
  const markerBook = Number(h.prepare('INSERT INTO book (title) VALUES (?)').run('Лишняя книга до бэкапа').lastInsertRowid);
  const latest = backups.listBackups()[0]; // самый новый (id DESC)
  backups.restoreBackup(latest.id);
  check('восстановление подготовлено (маркер)', backups.storageStatus().pendingRestore === true);

  h.close();
  const applied = backups.applyPendingRestore();
  check('отложенное восстановление применено', !!applied && !!applied.safetyCopy);
  // «Следующий запуск»: db.init не вызываем (модуль помнит прошлое соединение) —
  // открываем восстановленный файл напрямую.
  const Database = require('better-sqlite3');
  const h2 = new Database(path.join(tmpDir, 'library.db'));
  check(
    'после восстановления «лишняя книга» исчезла',
    h2.prepare('SELECT COUNT(*) AS n FROM book WHERE id = ?').get(markerBook).n === 0
  );
  check(
    'после восстановления исходные данные на месте',
    h2.prepare('SELECT COUNT(*) AS n FROM book WHERE title = ?').get('Окно в Союз').n === 1
  );
  h2.close();
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  try {
    if (db && db.handle()) db.handle().close();
  } catch {
    /* уже закрыта */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* временная папка — не страшно */
  }
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
  if (!r.ok) failed++;
}
console.log(
  failed === 0
    ? `\nВсе проверки пройдены (${results.length}).`
    : `\nПровалено ${failed} из ${results.length} проверок.`
);
process.exit(failed === 0 ? 0 : 1);