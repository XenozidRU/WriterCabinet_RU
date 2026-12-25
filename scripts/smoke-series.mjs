// ============================================================================
// Самопроверка «серийной базы знаний» (v9). Проверяет ПРОИЗВОДСТВЕННЫЙ код
// (src/main/characters.js, world.js, structure.js, library.js, context.js)
// на временной БД: серийные персонажи/мир/сюжетные линии/связи, область
// «ровно одна» (книга XOR серия), отклонение смешанных связей book↔series,
// триггер обратной связи и частичный уникальный индекс в области серии,
// listCharactersForBook (книга + серия, книга первыми), seriesStats,
// каскад при удалении серии (серийные уходят, книжные остаются), inclusion
// серийного слоя в контекст ИИ книги. Запуск: npm run smoke-series
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-series-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

let db;
try {
  db = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const characters = require(path.join(root, 'src', 'main', 'characters.js'));
  const world = require(path.join(root, 'src', 'main', 'world.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const context = require(path.join(root, 'src', 'main', 'context.js'));

  const st = db.init(tmpDir);
  check('БД инициализирована (v9)', st.tables > 0, `таблиц: ${st.tables}`);
  check('user_version = 9', db.handle().pragma('user_version', { simple: true }) === 9);

  const assets = path.join(tmpDir, 'assets');
  library.configure({ db: db.handle(), assets });
  characters.configure({ db: db.handle(), assets });
  world.configure({ db: db.handle(), assets });
  structure.configure({ db: db.handle() });
  context.configure({ db: db.handle() });

  // --- Серия и книги ---------------------------------------------------------
  const series = library.createSeries('Окно в Союз');
  const b1 = library.createBook({ title: 'Книга 1', seriesId: series.id });
  const b2 = library.createBook({ title: 'Книга 2', seriesId: series.id });
  const bSolo = library.createBook({ title: 'Вне серии', seriesId: null });
  check('серия и книги созданы', series.id > 0 && b1.series_id === series.id && b2.series_id === series.id);

  // --- Серийные персонажи ----------------------------------------------------
  const sivcov = characters.createSeriesCharacter(series.id, 'Аркадий Петрович Сивцов');
  const maria = characters.createSeriesCharacter(series.id, 'Мария');
  check(
    'серийный персонаж создан (book_id NULL, series_id задан)',
    sivcov.series_id === series.id && sivcov.book_id === null,
    `series_id=${sivcov.series_id}, book_id=${sivcov.book_id}`
  );
  const sChars = characters.listSeriesCharacters(series.id);
  check('listSeriesCharacters: 2 серийных персонажа', sChars.length === 2, `получено: ${sChars.length}`);

  // Книжный персонаж с тем же именем — отдельная карточка (не дубль серийного).
  const bookChar = characters.createCharacter(b1.id, 'Аркадий Петрович Сивцов');
  check('книжный персонаж создан', bookChar.book_id === b1.id && bookChar.series_id === null);
  const b1Chars = characters.listCharacters(b1.id);
  check('listCharacters книги: только книжные (1)', b1Chars.length === 1, `получено: ${b1Chars.length}`);

  // --- listCharactersForBook: книга + серия, книга первыми; затенение (№30) ----
  const forBook = characters.listCharactersForBook(b1.id);
  check(
    'listCharactersForBook: книжный + 1 серийный (Сивцов затенён) = 2',
    forBook.length === 2,
    `получено: ${forBook.length}`
  );
  check(
    'затенение: одноимённый серийный персонаж скрыт из списка книги',
    !forBook.some((c) => c.id === sivcov.id) && forBook.some((c) => c.id === maria.id)
  );
  check(
    'listCharactersForBook: книжный персонаж первый',
    forBook[0]?.id === bookChar.id,
    `первый: ${forBook[0]?.name} (book_id=${forBook[0]?.book_id})`
  );
  const forSolo = characters.listCharactersForBook(bSolo.id);
  check('listCharactersForBook книги без серии: пусто', forSolo.length === 0, `получено: ${forSolo.length}`);

  // --- Серийные связи: валидация области -------------------------------------
  const rel = characters.createRelationship({
    seriesId: series.id,
    fromId: sivcov.id,
    toId: maria.id,
    label: 'наставник',
    color: 'blue'
  });
  check('серийная связь создана', rel.id > 0 && rel.series_id === series.id);

  let threw = false;
  try {
    characters.createRelationship({ seriesId: series.id, fromId: maria.id, toId: sivcov.id });
  } catch {
    threw = true;
  }
  check('триггер: обратная серийная связь отклонена', threw);

  threw = false;
  try {
    characters.createRelationship({ seriesId: series.id, fromId: sivcov.id, toId: maria.id });
  } catch {
    threw = true;
  }
  check('уникальный индекс серии: дубль отклонён', threw);

  // Смешанная связь книга↔серия отклонена (оба персонажа должны быть в одной области).
  threw = false;
  try {
    characters.createRelationship({ seriesId: series.id, fromId: sivcov.id, toId: bookChar.id });
  } catch {
    threw = true;
  }
  check('смешанная связь серия↔книга отклонена', threw);

  threw = false;
  try {
    characters.createRelationship({ bookId: b1.id, seriesId: series.id, fromId: sivcov.id, toId: maria.id });
  } catch {
    threw = true;
  }
  check('связь «и книга, и серия» отклонена', threw);

  const sRels = characters.listSeriesRelationships(series.id);
  check('listSeriesRelationships: 1 серийная связь', sRels.length === 1, `получено: ${sRels.length}`);

  // Книжная связь по-прежнему работает (два книжных персонажа).
  const bookChar2 = characters.createCharacter(b1.id, 'Свидетель');
  const bookRel = characters.createRelationship({ bookId: b1.id, fromId: bookChar.id, toId: bookChar2.id, label: 'видел' });
  check('книжная связь создана', bookRel.id > 0 && bookRel.book_id === b1.id);

  // --- Серийный мир -----------------------------------------------------------
  const cat = world.createSeriesCategory(series.id, 'Локации');
  const el = world.createSeriesElement(series.id, cat.id);
  check('серийная категория и элемент созданы', cat.series_id === series.id && el.series_id === series.id);
  const sWorld = world.getSeriesWorld(series.id);
  check(
    'getSeriesWorld: 1 категория, 1 элемент',
    sWorld.categories.length === 1 && sWorld.elements.length === 1,
    `кат=${sWorld.categories.length}, эл=${sWorld.elements.length}`
  );
  const bWorld = world.getWorld(b1.id);
  check('книжный мир отдельен от серийного (пуст)', bWorld.categories.length === 0 && bWorld.elements.length === 0);

  // --- Серийные сюжетные линии (без актов) -----------------------------------
  const spl = structure.createSeriesPlotline(series.id, 'Линия цикла', 'сквозная суть');
  check('серийная линия создана', spl.id > 0 && spl.series_id === series.id);
  const sPls = structure.listSeriesPlotlines(series.id);
  check('listSeriesPlotlines: 1 линия', sPls.length === 1, `получено: ${sPls.length}`);
  structure.updatePlotline(spl.id, 'Линия цикла II', 'обновлено');
  const sPls2 = structure.listSeriesPlotlines(series.id);
  check('updatePlotline работает для серийной линии', sPls2[0]?.name === 'Линия цикла II', `имя: ${sPls2[0]?.name}`);

  // --- seriesStats ------------------------------------------------------------
  const stats = library.seriesStats(series.id);
  check(
    'seriesStats: персонажи=2, категории=1, элементы=1, линии=1, связи=1',
    stats.characters === 2 && stats.categories === 1 && stats.elements === 1 && stats.plotlines === 1 && stats.relationships === 1,
    JSON.stringify(stats)
  );

  // --- Контекст ИИ книги включает серийный слой ------------------------------
  const ctx1 = context.buildBookContext(b1.id);
  const secNames = ctx1.sections.map((s) => s.name);
  check(
    'контекст книги 1: есть «Серийная база знаний»',
    secNames.some((n) => n.startsWith('Серийная база знаний')),
    secNames.join(' | ')
  );
  check(
    'контекст книги 1: есть «другие книги серии»',
    secNames.some((n) => n.includes('другие книги')),
    secNames.join(' | ')
  );
  const ctx2 = context.buildBookContext(b2.id);
  check(
    'контекст книги 2: серийный слой также присутствует',
    ctx2.sections.some((n) => n.name.startsWith('Серийная база знаний'))
  );
  const ctxSolo = context.buildBookContext(bSolo.id);
  check(
    'контекст книги вне серии: серийного слоя нет',
    !ctxSolo.sections.some((n) => n.name.startsWith('Серийная база знаний'))
  );

  // --- Схема: CHECK «ровно одна область» и триггер обратной связи (прямой SQL) --
  // Прямые INSERT обходят репозиторий — проверяются сами ограничения схемы.
  const dbh = db.handle();
  let schemaThrew = false;
  try {
    dbh.prepare("INSERT INTO character (name) VALUES ('без области')").run();
  } catch {
    schemaThrew = true;
  }
  check('CHECK: персонаж ни с книгой, ни с серией — отклонён', schemaThrew);

  schemaThrew = false;
  try {
    dbh.prepare('INSERT INTO character (book_id, series_id, name) VALUES (?, ?, ?)').run(b1.id, series.id, 'обе области');
  } catch {
    schemaThrew = true;
  }
  check('CHECK: персонаж и с книгой, и с серией — отклонён', schemaThrew);

  schemaThrew = false;
  let scId = null;
  try {
    scId = Number(dbh.prepare('INSERT INTO character (series_id, name) VALUES (?, ?)').run(series.id, 'только серия').lastInsertRowid);
  } catch {
    schemaThrew = true;
  }
  check('CHECK: персонаж только серии — разрешён', !schemaThrew && scId != null);
  if (scId != null) dbh.prepare('DELETE FROM character WHERE id = ?').run(scId);

  // Триггер обратной связи (прямой SQL): ребро maria→sivcov в серии — дубль
  // существующего sivcov→maria, отклоняется триггером (уникальный индекс на
  // эту пару не срабатывает — порядок другой).
  schemaThrew = false;
  try {
    dbh.prepare('INSERT INTO relationship (series_id, from_char_id, to_char_id) VALUES (?, ?, ?)').run(series.id, maria.id, sivcov.id);
  } catch {
    schemaThrew = true;
  }
  check('триггер: обратное серийное ребро отклонено (прямой SQL)', schemaThrew);

  // --- Удаление серии: каскад на серийные, книжные целы ----------------------
  const s2 = library.createSeries('Вторая серия');
  const b2s2 = library.createBook({ title: 'Книга второй серии', seriesId: s2.id });
  const s2char = characters.createSeriesCharacter(s2.id, 'Персонаж второй серии');
  const s2cat = world.createSeriesCategory(s2.id, 'Категория');
  world.createSeriesElement(s2.id, s2cat.id);
  structure.createSeriesPlotline(s2.id, 'Линия', '');
  library.deleteSeries(s2.id);
  let s2Gone = false;
  try {
    characters.listSeriesCharacters(s2.id);
  } catch {
    s2Gone = true;
  }
  check('после удаления серии: серия недоступна (listSeriesCharacters бросает)', s2Gone);
  check(
    'после удаления серии: её серийные персонажи удалены каскадом',
    db.handle().prepare('SELECT COUNT(*) c FROM character WHERE series_id = ?').get(s2.id).c === 0
  );
  check(
    'после удаления серии: книга сохранена (series_id → NULL)',
    db.handle().prepare('SELECT series_id FROM book WHERE id = ?').get(b2s2.id).series_id === null,
    `series_id=${db.handle().prepare('SELECT series_id FROM book WHERE id = ?').get(b2s2.id).series_id}`
  );
  check(
    'после удаления серии: книжные персонажи книги 1 на месте',
    characters.listCharacters(b1.id).length === 2,
    `персонажей: ${characters.listCharacters(b1.id).length}`
  );
  check(
    'после удаления серии: книга первой серии не тронута (series_id остался)',
    db.handle().prepare('SELECT series_id FROM book WHERE id = ?').get(b1.id).series_id === series.id
  );
  check(
    'после удаления серии: другая серия («Окно в Союз») не затронута — её персонажи на месте',
    db.handle().prepare('SELECT COUNT(*) c FROM character WHERE series_id = ?').get(series.id).c === 2
  );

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