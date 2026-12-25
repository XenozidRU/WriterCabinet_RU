// ============================================================================
// Самопроверка «Копирование карточек между книгой и циклом» (решение №30).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/characters.js, world.js,
// structure.js, context.js, import.js) на временной БД:
//   • копирование персонажей книга→цикл и цикл→книга (атрибуты, портрет,
//     независимость копии, ошибки дубликата имени с учётом Ё/регистра);
//   • копирование элементов мира (авто-создание категории в области цели);
//   • копирование событий (сюжетных линий) книга↔цикл;
//   • затенение: книжная карточка с тем же именем скрывает серийную в
//     listCharactersForBook и в контексте ИИ книги;
//   • позаказный выбор черновика applyDraft(items): write/toSeries/skip/fill/
//     replace, авто-категории цикла, result.series; обратная совместимость
//     со старым групповым selection; draftMatches.
// Запуск: npm run smoke-copy-scopes
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-copy-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

let db;
try {
  db = require(path.join(root, 'src', 'main', 'db.js'));
  const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const prompts = require(path.join(root, 'src', 'main', 'prompts.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const characters = require(path.join(root, 'src', 'main', 'characters.js'));
  const world = require(path.join(root, 'src', 'main', 'world.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const context = require(path.join(root, 'src', 'main', 'context.js'));
  const imp = require(path.join(root, 'src', 'main', 'import.js'));

  const assets = path.join(tmpDir, 'assets');
  db.init(tmpDir);
  const dbh = db.handle();
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbh });
  prompts.configure({ db: dbh });
  library.configure({ db: dbh, assets });
  characters.configure({ db: dbh, assets });
  world.configure({ db: dbh, assets });
  structure.configure({ db: dbh });
  context.configure({ db: dbh });
  imp.configure({ db: dbh, windowGetter: () => null, ollamaBaseUrl: 'http://127.0.0.1:1' });

  const series = library.createSeries('Окно в Союз');
  const b1 = library.createBook({ title: 'Книга 1', seriesId: series.id });
  const b2 = library.createBook({ title: 'Книга 2', seriesId: series.id });
  check('серия и две книги созданы', series.id > 0 && b1.series_id === series.id);

  // --- Персонаж: книга → цикл --------------------------------------------------
  const hero = characters.createCharacter(b1.id, 'Иван Кольцов');
  characters.updateCharacter(hero.id, { role: 'следопыт', bio: 'Книжная биография.' });
  const at1 = characters.createAttribute(hero.id, 'Прошлое');
  characters.updateAttribute(at1.id, { body: 'Сирота.' });
  const at2 = characters.createAttribute(hero.id, 'Привычка');
  characters.updateAttribute(at2.id, { body: 'Свистит на ходу.' });
  // Портрет: фиктивный файл в assets + строка image_asset.
  fs.mkdirSync(path.join(assets, `book_${b1.id}`), { recursive: true });
  const portraitRel = `book_${b1.id}/portrait-src.png`;
  fs.writeFileSync(path.join(assets, portraitRel), 'PNGDATA');
  const imgId = dbh
    .prepare('INSERT INTO image_asset (book_id, kind, path) VALUES (?, ?, ?)')
    .run(b1.id, 'portrait', portraitRel).lastInsertRowid;
  dbh.prepare('UPDATE character SET portrait_image_id = ? WHERE id = ?').run(imgId, hero.id);

  const heroCopy = characters.copyCharacterToSeries(hero.id);
  check('копия персонажа в цикл создана (book_id NULL)', heroCopy.series_id === series.id && heroCopy.book_id === null);
  check('копия сохраняет роль/био', heroCopy.role === 'следопыт' && heroCopy.bio === 'Книжная биография.');
  const copyAttrs = characters.listAttributes(heroCopy.id);
  check('атрибуты скопированы (2)', copyAttrs.length === 2, `получено: ${copyAttrs.length}`);
  const origAttrs = characters.listAttributes(hero.id);
  check('у оригинала атрибуты на месте', origAttrs.length === 2);
  check(
    'портрет скопирован отдельным ассетом',
    heroCopy.portrait_image_id != null &&
      heroCopy.portrait_image_id !== imgId &&
      dbh.prepare('SELECT book_id, path FROM image_asset WHERE id = ?').get(heroCopy.portrait_image_id).book_id === null
  );
  const copyImgRow = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(heroCopy.portrait_image_id);
  check('файл портрета-копии существует', fs.existsSync(path.resolve(assets, copyImgRow.path)), copyImgRow.path);

  // Независимость копии: правка копии не трогает оригинал.
  characters.updateCharacter(heroCopy.id, { bio: 'Цикловая биография.' });
  check(
    'копия независима: оригинал не изменён',
    characters.getCharacter(hero.id).bio === 'Книжная биография.'
  );

  // Дубликат имени в цикле (с учётом регистра/пробелов/Ё).
  const dupHero = characters.createCharacter(b1.id, 'иван  кольцов');
  let err = null;
  try {
    characters.copyCharacterToSeries(dupHero.id);
  } catch (e) {
    err = e;
  }
  check('дубликат имени в цикле отклонён', !!err && /уже есть персонаж/.test(err.message), err && err.message);
  characters.deleteCharacter(dupHero.id);

  // --- Персонаж: цикл → книга ---------------------------------------------------
  const sChar = characters.copySeriesCharacterToBook(heroCopy.id, b2.id);
  check('копия серийного персонажа в книгу 2 создана', sChar.book_id === b2.id && sChar.series_id === null);
  check('атрибуты перенесены в книжную копию', characters.listAttributes(sChar.id).length === 2);
  err = null;
  try {
    characters.copySeriesCharacterToBook(heroCopy.id, b2.id);
  } catch (e) {
    err = e;
  }
  check('дубликат имени в книге отклонён', !!err && /В книге уже есть персонаж/.test(err.message), err && err.message);
  err = null;
  try {
    characters.copySeriesCharacterToBook(heroCopy.id, b1.id);
  } catch (e) {
    err = e;
  }
  check(
    'книга с дубликатом (нормализация) отклонена',
    !!err && /В книге уже есть персонаж/.test(err.message),
    err && err.message
  );

  // --- Мир: цикл → книга (авто-категория) ----------------------------------------
  const sCat = world.createSeriesCategory(series.id, 'География');
  const sEl = world.createSeriesElement(series.id, sCat.id);
  world.updateElement(sEl.id, { title: 'Река Смути', body: 'Граница трёх земель.' });
  const elCopy = world.copySeriesElementToBook(sEl.id, b1.id);
  check('элемент мира скопирован в книгу', elCopy.book_id === b1.id && elCopy.title === 'Река Смути');
  const b1Cats = world.listCategories(b1.id);
  check(
    'категория «География» авто-создана в книге',
    b1Cats.some((c) => c.name === 'География'),
    `категории: ${b1Cats.map((c) => c.name).join(', ')}`
  );
  const b1El = world.listElements(b1.id).find((e) => e.title === 'Река Смути');
  check('элемент лежит в авто-категории книги', !!b1El && b1El.category_id === b1Cats.find((c) => c.name === 'География').id);
  err = null;
  try {
    world.copySeriesElementToBook(sEl.id, b1.id);
  } catch (e) {
    err = e;
  }
  check('дубликат элемента в книге отклонён', !!err && /уже есть/.test(err.message), err && err.message);

  // Мир: книга → цикл (обратное направление; другой элемент, чтобы не дубликат).
  const b1Cat = world.listCategories(b1.id).find((c) => c.name === 'География');
  const mtn = world.createElement(b1.id, b1Cat.id);
  world.updateElement(mtn.id, { title: 'Гора Крит', body: 'Спящий вулкан.' });
  const elToSeries = world.copyElementToSeries(mtn.id);
  check('элемент книги скопирован в цикл', elToSeries.series_id === series.id && elToSeries.title === 'Гора Крит');
  check(
    'категория цикла переиспользована по имени',
    elToSeries.category_id === sCat.id,
    `cat=${elToSeries.category_id} vs ${sCat.id}`
  );
  err = null;
  try {
    world.copyElementToSeries(mtn.id);
  } catch (e) {
    err = e;
  }
  check('дубликат элемента в цикле отклонён', !!err && /В цикле уже есть элемент/.test(err.message), err && err.message);

  // --- События (plotline): книга ↔ цикл -------------------------------------------
  const pl = structure.createPlotline(b1.id, 'Путь героя', 'Становление.');
  structure.createAct(pl.id); // акты НЕ копируются
  const plCopy = structure.copyPlotlineToSeries(pl.id);
  check('событие скопировано в цикл', plCopy.series_id === series.id && plCopy.name === 'Путь героя');
  check(
    'акты не копируются (у серийного события их нет)',
    dbh.prepare('SELECT COUNT(*) c FROM act WHERE plotline_id = ?').get(plCopy.id).c === 0
  );
  err = null;
  try {
    structure.copyPlotlineToSeries(pl.id);
  } catch (e) {
    err = e;
  }
  check('дубликат события в цикле отклонён', !!err && /уже есть/.test(err.message), err && err.message);
  const plBack = structure.copySeriesPlotlineToBook(plCopy.id, b2.id);
  check('событие цикла скопировано в книгу 2', dbh.prepare('SELECT book_id FROM plotline WHERE id = ?').get(plBack.id).book_id === b2.id);
  err = null;
  try {
    structure.copySeriesPlotlineToBook(plCopy.id, b1.id);
  } catch (e) {
    err = e;
  }
  check('дубликат события в книге отклонён', !!err && /уже есть/.test(err.message), err && err.message);

  // --- Затенение: книжная карточка скрывает одноимённую серийную ------------------
  const shCharS = characters.createSeriesCharacter(series.id, 'Тень');
  characters.updateCharacter(shCharS.id, { bio: 'SERIESBIO' });
  const shCharB = characters.createCharacter(b1.id, 'тень');
  characters.updateCharacter(shCharB.id, { bio: 'BOOKBIO' });
  const forBook = characters.listCharactersForBook(b1.id);
  check(
    'listCharactersForBook: затенённый серийный персонаж скрыт',
    forBook.some((c) => c.id === shCharB.id) && !forBook.some((c) => c.id === shCharS.id),
    `id: ${forBook.map((c) => c.id).join(',')}`
  );
  const shElS = world.createSeriesElement(series.id, sCat.id);
  world.updateElement(shElS.id, { title: 'Река Смути', body: 'SERIESBODY' });
  const shPlS = structure.createSeriesPlotline(series.id, 'Путь героя', 'SERIESDESC');
  const ctxText = (bookId) => context.buildBookContext(bookId).systemPrompt;
  const ctx = ctxText(b1.id);
  check('контекст ИИ: книжная карточка видна', ctx.includes('BOOKBIO'));
  check('контекст ИИ: затенённый серийный персонаж скрыт', !ctx.includes('SERIESBIO'));
  check('контекст ИИ: затенённый серийный элемент скрыт', !ctx.includes('SERIESBODY'));
  check('контекст ИИ: затенённое серийное событие скрыто', !ctx.includes('SERIESDESC'));
  // Не затеняется: у книги 2 нет своей «Тени» — серийная остаётся видна.
  const ctx2 = ctxText(b2.id);
  check('без книжного двойника серийная карточка видна', ctx2.includes('SERIESBIO'));

  // --- Черновик: позаказный выбор (items) ------------------------------------------
  const b3 = library.createBook({ title: 'Книга 3', seriesId: series.id });
  const draft = {
    concept: { logline: 'Про зонды.' },
    categories: [
      {
        name: 'Техника',
        elements: [
          { title: 'Зонд-7', body: 'Аппарат дальней разведки.' },
          { title: 'Купол', body: 'Городской купол.' }
        ]
      }
    ],
    characters: [
      { name: 'Вера', role: 'инженер', bio: 'Ведёт зонды.' },
      { name: 'Гость', role: 'иностранец', bio: 'Прибывший со станции.' },
      { name: 'Молчун', role: '', bio: 'Не попадает никуда.' }
    ],
    plotlines: [{ name: 'Сигнал', description: 'Помехи на частоте.' }]
  };
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(`import.draft.${b3.id}`, JSON.stringify(draft));

  // Предварительно: в цикле уже есть «Гость» (пустое поле role) и событие «Сигнал».
  const guestS = characters.createSeriesCharacter(series.id, 'гость');
  characters.updateCharacter(guestS.id, { bio: 'Цикловая био гостя.' });
  const sigS = structure.createSeriesPlotline(series.id, 'Сигнал', 'Прежнее описание.');

  const matches = imp.draftMatches(b3.id);
  check('draftMatches: seriesId указан', matches && matches.seriesId === series.id);
  check(
    'draftMatches: пометка inSeries у совпавшего',
    matches.characters.some((c) => c.name === 'Гость' && c.inSeries && !c.inBook) &&
      matches.characters.every((c) => c.name !== 'Вера' || (!c.inBook && !c.inSeries)) &&
      matches.plotlines.some((p) => p.name === 'Сигнал' && p.inSeries),
    JSON.stringify(matches && matches.characters)
  );
  check('draftMatches: плоский список элементов', matches && matches.elements.length === 2);

  const applied = imp.applyDraft(b3.id, {
    concept: true,
    items: {
      characters: [
        { write: true, toSeries: true },            // Вера: и в книгу, и в цикл
        { write: false, toSeries: true, seriesMode: 'fill' }, // Гость: только дополнить цикл
        { write: false, toSeries: false }           // Молчун: пропущен
      ],
      elements: [
        { write: true, toSeries: true },            // Зонд-7: в книгу и в цикл
        { write: true, toSeries: false }            // Купол: только в книгу
      ],
      plotlines: [{ write: false, toSeries: true, seriesMode: 'replace' }] // Сигнал: замена в цикле
    }
  });
  check('items: персонаж создан в книге', applied.characters === 1, `characters: ${applied.characters}`);
  check('items: персонаж создан в цикле (Вера)', applied.series.characters === 1, `series.characters: ${applied.series.characters}`);
  check('items: цикл дополнен по совпадению (Гость, fill)', applied.series.updated.characters === 1);
  check('items: «Молчун» не попал никуда', !characters.listCharacters(b3.id).some((c) => c.name === 'Молчун'));
  check('items: «Гость» не создан в книге', !characters.listCharacters(b3.id).some((c) => c.name === 'Гость'));
  const guestRow = characters.getCharacter(guestS.id);
  check('fill-режим цикла: пустая роль заполнена, био дописана', guestRow.role === 'иностранец' && /Прибывший со станции\./.test(guestRow.bio) && /Цикловая био гостя\./.test(guestRow.bio), guestRow.bio);
  check('items: категория цикла авто-создана', applied.series.categories === 1, `series.categories: ${applied.series.categories}`);
  check('items: элементы: 2 в книгу, 1 в цикл', applied.elements === 2 && applied.series.elements === 1, `book: ${applied.elements}, series: ${applied.series.elements}`);
  check('items: событие заменено в цикле (replace)', applied.series.updated.plotlines === 1);
  const sigRow = dbh.prepare('SELECT description FROM plotline WHERE id = ?').get(sigS.id);
  check('replace: описание цикла перезаписано', sigRow.description === 'Помехи на частоте.', sigRow.description);
  check('items: в книгу событие НЕ создано', !dbh.prepare('SELECT id FROM plotline WHERE book_id = ?').get(b3.id));
  check('items: old-счётчики цикла не сломали skipped', Array.isArray(applied.skipped));

  // Независимость: книжный «Зонд-7» и цикловой — разные строки.
  const zBook = world.listElements(b3.id).find((e) => e.title === 'Зонд-7');
  const zSeries = world.listSeriesElements(series.id).find((e) => e.title === 'Зонд-7');
  check('копия элемента независима', !!zBook && !!zSeries && zBook.id !== zSeries.id);

  // --- Обратная совместимость: старый групповой выбор -----------------------------
  const b4 = library.createBook({ title: 'Книга 4', seriesId: series.id });
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(`import.draft.${b4.id}`, JSON.stringify(draft));
  const legacy = imp.applyDraft(b4.id, { concept: true, world: true, characters: true, plotlines: true });
  check(
    'legacy: книжные дубли не плодятся (Вера/Гость совпали с карточками цикла)',
    legacy.characters === 1 && legacy.elements === 2 && legacy.plotlines === 1,
    JSON.stringify({ c: legacy.characters, e: legacy.elements, p: legacy.plotlines, u: legacy.updated })
  );
  check(
    'legacy: в книге только «Молчун»',
    characters.listCharacters(b4.id).length === 1 && characters.listCharacters(b4.id)[0].name === 'Молчун'
  );
  check('legacy: в цикл через items ничего не добавлено', legacy.series.characters === 0 && legacy.series.elements === 0 && legacy.series.plotlines === 0);

  // --- Копирование не трогает оригиналы (книга остаётся в книге) -------------------
  check('оригинал события книги на месте', !!dbh.prepare('SELECT id FROM plotline WHERE id = ?').get(pl.id));
  check('оригинал персонажа книги на месте', !!characters.getCharacter(hero.id));

  check('integrity_check', db.handle().pragma('integrity_check', { simple: true }) === 'ok');
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack);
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
