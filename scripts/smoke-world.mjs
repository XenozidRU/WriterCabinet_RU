// ============================================================================
// Самопроверка репозиториев WP4: «Концепция», «Основы мира», «Персонажи и
// связи» (src/main/world.js + src/main/characters.js, ТЗ 5.1.2–5.1.4).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код на временной БД:
//   концепция — ленивое создание строки, заполненность N/8 и percent, ready;
//   мир — категории (CRUD, элементы остаются при удалении категории),
//        элементы (автонумерация, обновление, drag-сортировка, удаление);
//   персонажи — автонумерация «Персонаж N», атрибуты «Атрибут N»,
//        связи (одно ребро A→B, отказ на дубль в обратную сторону и на
//        само-связь, удаление виден у обоих), каскады при удалении;
//   каскад удаления книги.
// Запуск: npm run smoke-world
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-world-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

let db;
try {
  db = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const world = require(path.join(root, 'src', 'main', 'world.js'));
  const characters = require(path.join(root, 'src', 'main', 'characters.js'));

  const st = db.init(tmpDir);
  check('БД инициализирована (временная папка)', st.tables === 31, `таблиц: ${st.tables}`);

  const assets = path.join(tmpDir, 'assets');
  library.configure({ db: db.handle(), assets });
  world.configure({ db: db.handle(), assets });
  characters.configure({ db: db.handle(), assets });

  const book = library.createBook({ title: 'Мой роман', seriesId: null });

  // --- Концепция (ТЗ 5.1.2) ---------------------------------------------------
  let concept = world.getConcept(book.id);
  check(
    'концепция: пустая при первом запросе (8 полей, 0%)',
    concept.filled === 0 && concept.total === 8 && concept.percent === 0 && !concept.ready &&
      world.CONCEPT_FIELDS.every((f) => concept.fields[f] === '')
  );

  concept = world.saveConcept(book.id, { genre: 'Фэнтези' });
  check('концепция: частичное сохранение (1 из 8, 13%)', concept.filled === 1 && concept.percent === 13, `percent = ${concept.percent}`);

  concept = world.saveConcept(book.id, { theme: '   ' });
  check('концепция: пробелы не считаются заполнением', concept.filled === 1);

  concept = world.saveConcept(book.id, {
    audience: 'Подростки',
    logline: 'Юный маг спасает библиотеку',
    theme: 'Дружба',
    mood: 'Светлое',
    setting: 'Парящие острова',
    protagonist: 'Ася',
    conflict: 'Империя тьмы'
  });
  check('концепция: все 8 полей → 100%, «Концепция готова»', concept.filled === 8 && concept.percent === 100 && concept.ready);

  // --- Основы мира: категории (ТЗ 5.1.3) ---------------------------------------
  const cat1 = world.createCategory(book.id, 'Локации');
  const cat2 = world.createCategory(book.id, 'Фракции');
  check('категории: создание с явным именем', cat1.name === 'Локации' && cat2.name === 'Фракции', `${cat1.name} / ${cat2.name}`);

  let emptyCatRejected = false;
  try {
    world.createCategory(book.id, '   ');
  } catch {
    emptyCatRejected = true;
  }
  check('категории: пустое имя отклонено', emptyCatRejected);

  const renamed = world.renameCategory(cat2.id, 'Гильдии');
  check('категории: переименование', renamed.name === 'Гильдии');

  // --- Основы мира: элементы ----------------------------------------------------
  const el1 = world.createElement(book.id, cat1.id);
  const el2 = world.createElement(book.id);
  const el3 = world.createElement(book.id, cat1.id);
  check('элементы: автонумерация «Элемент N»', el1.title === 'Элемент 1' && el2.title === 'Элемент 2' && el3.title === 'Элемент 3');
  check('элементы: категория проставлена / «Нет» по умолчанию', el1.category_id === cat1.id && el2.category_id === null && el3.category_name === 'Локации');

  const upd = world.updateElement(el1.id, { title: 'Столица', body: 'Город на вершине скалы', enabled: true, is_draft: false });
  check('элементы: обновление заголовка/описания/статуса', upd.title === 'Столица' && upd.body === 'Город на вершине скалы' && upd.enabled === true && upd.is_draft === false);

  let wdata = world.getWorld(book.id);
  check('getWorld: 2 категории + 3 элемента', wdata.categories.length === 2 && wdata.elements.length === 3);
  check('getWorld: счётчик элементов в категории', wdata.categories.find((c) => c.id === cat1.id).element_count === 2);

  // drag-сортировка: разворот порядка
  world.reorderElements(book.id, [el3.id, el2.id, el1.id]);
  wdata = world.getWorld(book.id);
  check(
    'элементы: reorder меняет порядок (sort_order)',
    wdata.elements.map((e) => e.id).join(',') === [el3.id, el2.id, el1.id].join(','),
    wdata.elements.map((e) => e.title).join(' → ')
  );

  let badReorder = false;
  try {
    world.reorderElements(book.id, [el1.id, el2.id]); // не полный список
  } catch {
    badReorder = true;
  }
  check('элементы: неполный список при reorder отклонён', badReorder);

  // Удаление категории: элементы остаются, категория → «Нет» (FK SET NULL).
  world.deleteCategory(cat1.id);
  wdata = world.getWorld(book.id);
  const el1after = wdata.elements.find((e) => e.id === el1.id);
  check(
    'категория удалена: элементы остались, категория — «Нет»',
    wdata.categories.length === 1 && wdata.elements.length === 3 && el1after.category_id === null && el1after.category_name === null
  );

  world.deleteElement(el3.id);
  wdata = world.getWorld(book.id);
  check('элемент удалён', wdata.elements.length === 2 && !wdata.elements.some((e) => e.id === el3.id));

  // --- Персонажи (ТЗ 5.1.4) ------------------------------------------------------
  const chA = characters.createCharacter(book.id);
  const chB = characters.createCharacter(book.id);
  const chC = characters.createCharacter(book.id, 'Антагонист');
  check('персонажи: автонумерация «Персонаж N» + своё имя', chA.name === 'Персонаж 1' && chB.name === 'Персонаж 2' && chC.name === 'Антагонист');

  let chars = characters.listCharacters(book.id);
  check('персонажи: список с счётчиками', chars.length === 3 && chars.every((c) => c.attribute_count === 0 && c.relationship_count === 0));

  const chAupd = characters.updateCharacter(chA.id, { name: 'Ася', role: 'Главная героиня', bio: 'Дочь кузнеца' });
  check('персонажи: имя/роль/описание обновлены', chAupd.name === 'Ася' && chAupd.role === 'Главная героиня' && chAupd.bio === 'Дочь кузнеца');

  let emptyNameRejected = false;
  try {
    characters.updateCharacter(chB.id, { name: '   ' });
  } catch {
    emptyNameRejected = true;
  }
  check('персонажи: пустое имя отклонено', emptyNameRejected);

  // --- Атрибуты -------------------------------------------------------------------
  const at1 = characters.createAttribute(chA.id);
  const at2 = characters.createAttribute(chA.id, 'Характер');
  check('атрибуты: автонумерация «Атрибут N» + своё имя', at1.title === 'Атрибут 1' && at2.title === 'Характер');

  const atUpd = characters.updateAttribute(at1.id, { title: 'Детство', body: 'Выросла в горах', enabled: true, is_draft: false });
  check('атрибуты: обновление', atUpd.title === 'Детство' && atUpd.body === 'Выросла в горах' && atUpd.enabled === true && atUpd.is_draft === false);

  let attrs = characters.listAttributes(chA.id);
  check('атрибуты: список персонажа', attrs.length === 2);

  chars = characters.listCharacters(book.id);
  check('персонажи: attribute_count в списке', chars.find((c) => c.id === chA.id).attribute_count === 2);

  // --- Связи ------------------------------------------------------------------------
  const rel = characters.createRelationship({ bookId: book.id, fromId: chA.id, toId: chB.id, color: 'rose', type: 'семья', label: 'сёстры' });
  check('связь: создана A→B с цветом и подписью', rel.from_char_id === chA.id && rel.to_char_id === chB.id && rel.color === 'rose' && rel.from_name === 'Ася' && rel.to_name === 'Персонаж 2');

  let relsA = characters.listCharacterRelationships(chA.id);
  let relsB = characters.listCharacterRelationships(chB.id);
  check('связь: видна у обоих персонажей', relsA.length === 1 && relsB.length === 1);
  check('связь: направления out/in и other_name', relsA[0].direction === 'out' && relsA[0].other_name === 'Персонаж 2' && relsB[0].direction === 'in' && relsB[0].other_name === 'Ася');

  chars = characters.listCharacters(book.id);
  check('персонажи: relationship_count в списке', chars.find((c) => c.id === chA.id).relationship_count === 1 && chars.find((c) => c.id === chB.id).relationship_count === 1);

  // Дубль в обратную сторону — отказ.
  let reverseRejected = false;
  try {
    characters.createRelationship({ bookId: book.id, fromId: chB.id, toId: chA.id });
  } catch {
    reverseRejected = true;
  }
  check('связь: дубль B→A отклонён (уже есть A→B)', reverseRejected);

  // Само-связь — отказ.
  let selfRejected = false;
  try {
    characters.createRelationship({ bookId: book.id, fromId: chA.id, toId: chA.id });
  } catch {
    selfRejected = true;
  }
  check('связь: само-связь отклонена', selfRejected);

  // Триггер-страховка: прямая вставка обратной связи в БД должна упасть.
  let triggerBlocked = false;
  try {
    db.handle()
      .prepare('INSERT INTO relationship (book_id, from_char_id, to_char_id) VALUES (?, ?, ?)')
      .run(book.id, chB.id, chA.id);
  } catch {
    triggerBlocked = true;
  }
  check('связь: триггер blocked обратное дублирование в БД', triggerBlocked);

  // Удаление связи — исчезает у обоих.
  characters.deleteRelationship(rel.id);
  relsA = characters.listCharacterRelationships(chA.id);
  relsB = characters.listCharacterRelationships(chB.id);
  check('связь: удаление видно у обоих персонажей', relsA.length === 0 && relsB.length === 0);

  // --- Каскад удаления персонажа ------------------------------------------------------
  characters.createRelationship({ bookId: book.id, fromId: chC.id, toId: chA.id, color: 'scarlet' });
  characters.deleteAttribute(at2.id);
  characters.deleteCharacter(chC.id);
  attrs = characters.listAttributes(chA.id);
  check('каскад: атрибуты удалённого персонажа исчезли (у A остался 1)', attrs.length === 1 && attrs[0].id === at1.id);
  check('каскад: связи удалённого персонажа исчезли', characters.listRelationships(book.id).length === 0);
  check('каскад: персонаж удалён из списка', !characters.listCharacters(book.id).some((c) => c.id === chC.id));

  // --- Каскад удаления книги -----------------------------------------------------------
  const book2 = library.createBook({ title: 'Вторая книга', seriesId: null });
  world.saveConcept(book2.id, { genre: 'Детектив' });
  world.createCategory(book2.id, 'Локации');
  world.createElement(book2.id);
  characters.createCharacter(book2.id);
  library.deleteBook(book2.id);
  check(
    'каскад книги: концепция/мир/персонажи удалены',
    db.handle().prepare('SELECT COUNT(*) AS c FROM concept WHERE book_id = ?').get(book2.id).c === 0 &&
      db.handle().prepare('SELECT COUNT(*) AS c FROM world_element WHERE book_id = ?').get(book2.id).c === 0 &&
      db.handle().prepare('SELECT COUNT(*) AS c FROM world_category WHERE book_id = ?').get(book2.id).c === 0 &&
      db.handle().prepare('SELECT COUNT(*) AS c FROM character WHERE book_id = ?').get(book2.id).c === 0 &&
      db.handle().prepare('SELECT COUNT(*) AS c FROM relationship WHERE book_id = ?').get(book2.id).c === 0
  );
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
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