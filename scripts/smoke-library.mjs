// ============================================================================
// Самопроверка репозитория «Библиотека и книги» (WP2, ТЗ 5.1.1; WP13 — обложки серий).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/library.js) на временной БД:
// создание/переименование/удаление серий и книг, перенос книги, сохранение
// книг при удалении серии, удаление книги с каскадом и очисткой файлов
// обложек, readImage. WP13: обложки серий (set/reset/замена, освобождение
// «сирот», сохранение общих ассетов, ошибки). Диалог выбора обложки
// (electron) не проверяется. Запуск: npm run smoke-library
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-lib-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

let db;
try {
  db = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));

  const st = db.init(tmpDir);
  check('БД инициализирована (временная папка)', st.tables === 31, `таблиц: ${st.tables}`);

  library.configure({ db: db.handle(), assets: path.join(tmpDir, 'assets') });

  // --- Серии: создание и валидация ---
  const s1 = library.createSeries('Хроники Изумрудного города');
  check('серия создана', s1?.id > 0 && s1.name === 'Хроники Изумрудного города');
  const s2 = library.createSeries('Вторая серия');

  let emptyRejected = false;
  try {
    library.createSeries('   ');
  } catch {
    emptyRejected = true;
  }
  check('пустое название серии отклонено', emptyRejected);

  // --- Книги: создание с серией и без ---
  const b1 = library.createBook({ title: 'Окно в Союз', seriesId: s1.id });
  const b2 = library.createBook({ title: 'Отдельная книга', seriesId: null });
  check('книга в серии создана', b1?.series_name === 'Хроники Изумрудного города');
  check('книга без серии создана', b2?.series_name === null);

  let badSeriesRejected = false;
  try {
    library.createBook({ title: 'Лишняя', seriesId: 99999 });
  } catch {
    badSeriesRejected = true;
  }
  check('несуществующая серия отклонена', badSeriesRejected);

  // --- Список ---
  const lib = library.listLibrary();
  check(
    'listLibrary: 2 серии, 2 книги',
    lib.series.length === 2 && lib.books.length === 2,
    `серий=${lib.series.length}, книг=${lib.books.length}`
  );
  check('book_count серии верен', lib.series.find((s) => s.id === s1.id)?.book_count === 1);

  // --- Переименование ---
  library.renameSeries(s1.id, 'Новое имя серии');
  library.renameBook(b1.id, 'Окно в Союз II');
  const lib2 = library.listLibrary();
  check(
    'переименование серии сохранено',
    lib2.series.find((s) => s.id === s1.id)?.name === 'Новое имя серии'
  );
  check('переименование книги сохранено', lib2.books.find((b) => b.id === b1.id)?.title === 'Окно в Союз II');

  // --- Перенос книги в другую серию ---
  library.moveBook(b1.id, s2.id);
  const lib3 = library.listLibrary();
  check('книга перенесена в другую серию', lib3.books.find((b) => b.id === b1.id)?.series_id === s2.id);

  // --- Удаление серии: книги сохраняются (решение схемы №4) ---
  library.deleteSeries(s2.id);
  const lib4 = library.listLibrary();
  const b1after = lib4.books.find((b) => b.id === b1.id);
  check(
    'после удаления серии книга сохранена (series_id → NULL)',
    b1after !== undefined && b1after.series_id === null,
    b1after ? `series_id = ${b1after.series_id}` : 'книга пропала'
  );
  check('после удаления серии осталась 1 серия', lib4.series.length === 1);

  // --- Обложка: запись ассета, readImage, очистка файла при удалении книги ---
  const assetsDir = path.join(tmpDir, 'assets');
  const assetRel = path.posix.join('covers', 'test-cover.png');
  const assetAbs = path.join(assetsDir, assetRel);
  fs.mkdirSync(path.dirname(assetAbs), { recursive: true });
  fs.writeFileSync(assetAbs, 'test-cover');

  const b3 = library.createBook({ title: 'Книга с обложкой', seriesId: null });
  const h = db.handle();
  const info = h
    .prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (?, 'cover', ?)")
    .run(b3.id, assetRel);
  h.prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(info.lastInsertRowid, b3.id);

  const dataUrl = library.readImage(info.lastInsertRowid);
  check(
    'readImage возвращает data URL',
    typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png;base64,'),
    dataUrl ? `длина ${dataUrl.length}` : 'null'
  );

  library.deleteBook(b3.id);
  check('книга удалена', library.listLibrary().books.every((b) => b.id !== b3.id));
  check('после удаления книги файл обложки удалён с диска', !fs.existsSync(assetAbs));

  // --- WP13: обложки серий (план фаза 2 §3, решение О5) ---

  // Создаёт файл-обложку и запись image_asset; book_id = null → «сирота».
  const mkCoverAsset = (name, bookId = null) => {
    const rel = path.posix.join('covers', name);
    const abs = path.join(assetsDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `cover-${name}`);
    const hh = db.handle();
    const inf = hh
      .prepare("INSERT INTO image_asset (book_id, kind, path) VALUES (?, 'cover', ?)")
      .run(bookId, rel);
    return { id: Number(inf.lastInsertRowid), abs };
  };
  const seriesCoverOf = (sid) =>
    library.listLibrary().series.find((s) => s.id === sid)?.cover_image_id ?? null;
  const assetRow = (aid) => db.handle().prepare('SELECT id FROM image_asset WHERE id = ?').get(aid);

  // 1. Установка обложки серии + чтение через readImage.
  const s3 = library.createSeries('Серия для обложек');
  const a1 = mkCoverAsset('series-a.png');
  const r1 = library.setSeriesCover(s3.id, a1.id);
  check('setSeriesCover возвращает ассет', r1.coverImageId === a1.id);
  check('series.cover_image_id сохранён', seriesCoverOf(s3.id) === a1.id);
  const duSeries = library.readImage(a1.id);
  check(
    'readImage: обложка серии читается',
    typeof duSeries === 'string' && duSeries.startsWith('data:image/png;base64,'),
    duSeries ? `длина ${duSeries.length}` : 'null'
  );

  // 2. Замена обложки: старая «сирота» удаляется (запись + файл), новая остаётся.
  const a2 = mkCoverAsset('series-b.png');
  library.setSeriesCover(s3.id, a2.id);
  check('обложка серии заменена', seriesCoverOf(s3.id) === a2.id);
  check('старая обложка-сирота: запись удалена', assetRow(a1.id) === undefined);
  check('старая обложка-сирота: файл удалён', !fs.existsSync(a1.abs));
  check('новая обложка на месте', fs.existsSync(a2.abs));

  // 3. Сброс: связь снимается, запись и файл остаются (аналог сброса у книги).
  library.resetSeriesCover(s3.id);
  check('resetSeriesCover: связь снята', seriesCoverOf(s3.id) === null);
  check('после сброса запись и файл остаются', assetRow(a2.id) !== undefined && fs.existsSync(a2.abs));

  // 4. Ассет книги как обложка серии: при удалении серии файл НЕ удаляется.
  const b4 = library.createBook({ title: 'Книга с общей обложкой', seriesId: null });
  const a3 = mkCoverAsset('shared-cover.png', b4.id);
  db.handle().prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(a3.id, b4.id);
  const s4 = library.createSeries('Серия с общей обложкой');
  library.setSeriesCover(s4.id, a3.id);
  library.deleteSeries(s4.id);
  check('обложка книги как обложка серии: файл сохранён после удаления серии', fs.existsSync(a3.abs));
  check(
    'обложка книги как обложка серии: связь книги не тронута',
    db.handle().prepare('SELECT cover_image_id FROM book WHERE id = ?').get(b4.id).cover_image_id === a3.id
  );

  // 5. Удаление серии удаляет её обложку-сироту (запись + файл).
  const s5 = library.createSeries('Серия с обложкой-сиротой');
  const a4 = mkCoverAsset('orphan-cover.png');
  library.setSeriesCover(s5.id, a4.id);
  library.deleteSeries(s5.id);
  check('deleteSeries: обложка-сирота удалена (запись)', assetRow(a4.id) === undefined);
  check('deleteSeries: обложка-сирота удалена (файл)', !fs.existsSync(a4.abs));

  // 6. Удаление книги: общий ассет чистится каскадом, связь серии гаснет (FK).
  const b5 = library.createBook({ title: 'Книга для проверки FK', seriesId: null });
  const a5 = mkCoverAsset('fk-cover.png', b5.id);
  db.handle().prepare('UPDATE book SET cover_image_id = ? WHERE id = ?').run(a5.id, b5.id);
  const s6 = library.createSeries('Серия для проверки FK');
  library.setSeriesCover(s6.id, a5.id);
  library.deleteBook(b5.id);
  check(
    'удаление книги: связь обложки серии погашена (FK SET NULL)',
    db.handle().prepare('SELECT cover_image_id FROM series WHERE id = ?').get(s6.id).cover_image_id === null
  );
  check('удаление книги: общий файл обложки удалён', !fs.existsSync(a5.abs));

  // 7. Ошибки.
  let errSeries = false;
  let errAsset = false;
  let errDelSeries = false;
  try {
    library.setSeriesCover(99999, a1.id);
  } catch {
    errSeries = true;
  }
  try {
    library.setSeriesCover(s3.id, 99999);
  } catch {
    errAsset = true;
  }
  try {
    library.deleteSeries(99999);
  } catch {
    errDelSeries = true;
  }
  check('setSeriesCover: несуществующая серия отклонена', errSeries);
  check('setSeriesCover: несуществующее изображение отклонено', errAsset);
  check('deleteSeries: несуществующая серия отклонена', errDelSeries);
} catch (e) {
  check(`исключение: ${e.message}`, false);
} finally {
  if (db && db.handle()) {
    try {
      db.handle().close();
    } catch {
      /* уже закрыта */
    }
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