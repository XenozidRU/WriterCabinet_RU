// ============================================================================
// Самопроверка репозитория «Структура и редактор» (WP3, ТЗ 5.1.5/5.1.8).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/structure.js) на временной БД:
// дерево линий/актов/глав/сцен, вехи, drag-and-drop (sort_order), перенос
// сцены между главами, автосохранение текста и счётчики слов, «Продолжить»
// (getLastScene), версии сцены со страховочным снимком, каскадное удаление.
// Запуск: npm run smoke-structure
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-structure-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

const doc = (text) =>
  JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }]
  });

let db;
try {
  db = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));

  const st = db.init(tmpDir);
  check('БД инициализирована (временная папка)', st.tables === 31, `таблиц: ${st.tables}`);

  library.configure({ db: db.handle(), assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: db.handle() });

  // --- Подготовка: книга и базовая цепочка --------------------------------
  const book = library.createBook({ title: 'Мой роман', seriesId: null });

  const pl1 = structure.createPlotline(book.id);
  check('сюжетная линия создана с именем по умолчанию', pl1.name === 'Линия 1', pl1.name);

  const act1 = structure.createAct(pl1.id);
  check('акт создан с именем по умолчанию', act1.name === 'Акт 1', act1.name);

  const ch1 = structure.createChapter(act1.id);
  const ch2 = structure.createChapter(act1.id);
  check('главы созданы с номерами по умолчанию', ch1.title === 'Глава 1' && ch2.title === 'Глава 2', `${ch1.title} / ${ch2.title}`);

  const sc1 = structure.createScene(ch1.id);
  const sc2 = structure.createScene(ch1.id);
  check('сцены созданы с номерами по умолчанию', sc1.title === 'Сцена 1' && sc2.title === 'Сцена 2');

  // --- Дерево: вложенность --------------------------------------------------
  let tree = structure.getBookStructure(book.id);
  const chapter1 = tree.plotlines[0].acts[0].chapters[0];
  check(
    'дерево: 1 линия → 1 акт → 2 главы',
    tree.plotlines.length === 1 &&
      tree.plotlines[0].acts.length === 1 &&
      tree.plotlines[0].acts[0].chapters.length === 2
  );
  check('дерево: в первой главе 2 сцены', chapter1.scenes.length === 2);
  check('дерево: превью сцен — пустое до сохранения текста', chapter1.scenes.every((s) => !s.preview));

  // --- Автосохранение: текст, счётчики слов --------------------------------
  const saved1 = structure.saveScene(sc1.id, doc('Привет мир. Как дела?'), 'Привет мир. Как дела?');
  check('saveScene: слово посчитано (4)', saved1.word_count === 4, `word_count = ${saved1.word_count}`);
  const saved2 = structure.saveScene(sc2.id, doc('Ещё текст сцены'), 'Ещё текст сцены');
  check('saveScene: вторая сцена (3 слова)', saved2.word_count === 3);

  tree = structure.getBookStructure(book.id);
  const ch1view = tree.plotlines[0].acts[0].chapters[0];
  check(
    'дерево: word_count главы = сумма слов сцен',
    ch1view.word_count === 7,
    `word_count главы = ${ch1view.word_count}`
  );
  check(
    'дерево: превью сцены = первые 80 знаков текста',
    ch1view.scenes[0].preview === 'Привет мир. Как дела?'
  );
  check('дерево: char_count сцены посчитан', ch1view.scenes[0].char_count === 21);

  // --- Переупорядочивание (drag-and-drop) -----------------------------------
  structure.reorderItems('scene', ch1.id, [sc2.id, sc1.id]);
  tree = structure.getBookStructure(book.id);
  const orderAfter = tree.plotlines[0].acts[0].chapters[0].scenes.map((s) => s.id);
  check('reorderItems: порядок сцен изменён', orderAfter[0] === sc2.id && orderAfter[1] === sc1.id);

  let badReorderRejected = false;
  try {
    structure.reorderItems('scene', ch1.id, [sc1.id]); // неполный список
  } catch {
    badReorderRejected = true;
  }
  check('reorderItems: неполный список отклонён', badReorderRejected);

  // --- Перенос сцены в другую главу ----------------------------------------
  structure.moveScene(sc2.id, ch2.id);
  const moved = structure.getScene(sc2.id);
  check('moveScene: сцена перенесена в главу 2', moved.chapter_id === ch2.id);
  tree = structure.getBookStructure(book.id);
  const ch1after = tree.plotlines[0].acts[0].chapters[0];
  const ch2after = tree.plotlines[0].acts[0].chapters[1];
  check(
    'moveScene: счётчики слов глав пересчитаны',
    ch1after.word_count === 4 && ch2after.word_count === 3,
    `гл1 = ${ch1after.word_count}, гл2 = ${ch2after.word_count}`
  );

  // --- Ключевые точки («вехи») ---------------------------------------------
  const kp = structure.createKeyPoint(ch1.id, pl1.id, 'Завязка');
  check('веха создана', kp.title === 'Завязка' && kp.plotline_id === pl1.id);

  // Вторая линия со своей цепочкой — для проверки привязки линии при переносе.
  const pl2 = structure.createPlotline(book.id, 'Любовная линия');
  const act2 = structure.createAct(pl2.id);
  const ch3 = structure.createChapter(act2.id);
  structure.moveKeyPoint(kp.id, ch3.id);
  const kpMoved = db.handle().prepare('SELECT chapter_id, plotline_id FROM key_point WHERE id = ?').get(kp.id);
  check(
    'moveKeyPoint: глава и сюжетная линия обновлены вместе',
    kpMoved.chapter_id === ch3.id && kpMoved.plotline_id === pl2.id,
    `chapter = ${kpMoved.chapter_id}, plotline = ${kpMoved.plotline_id}`
  );

  // --- «Продолжить»: последняя обновлённая сцена ----------------------------
  // Триггеры проставляют updated_at с точностью до секунды (datetime('now')),
  // поэтому между двумя обновлениями сцены выдерживаем реальный интервал —
  // в жизни пользователь редактирует сцены с интервалом более секунды.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  structure.saveScene(sc1.id, doc('Привет мир. Как дела? Переписали.'), 'Привет мир. Как дела? Переписали.');
  const last = structure.getLastScene(book.id);
  check('getLastScene: возвращает последнюю обновлённую сцену', last?.id === sc1.id, last ? `id = ${last.id}` : 'null');

  // --- Версии сцены: снимок и откат ----------------------------------------
  const version1 = structure.saveSceneVersion(sc1.id, 'Первая редакция');
  check('saveSceneVersion: версия создана', version1.id > 0 && version1.origin === 'manual');

  structure.saveScene(sc1.id, doc('Совсем другой текст сцены'), 'Совсем другой текст сцены');
  const beforeRestore = structure.getScene(sc1.id);
  check('сцена изменена до отката', beforeRestore.content_text === 'Совсем другой текст сцены');

  const restored = structure.restoreSceneVersion(version1.id);
  check('restoreSceneVersion: текст восстановлен', restored.content_text === 'Привет мир. Как дела? Переписали.');
  check('restoreSceneVersion: слово посчитано заново', restored.word_count === 5, `word_count = ${restored.word_count}`);

  const versions = structure.listSceneVersions(sc1.id);
  const safety = versions.find((v) => v.origin === 'restore');
  check(
    'перед откатом создан страховочный снимок',
    versions.length === 2 && !!safety && safety.comment === 'Перед откатом',
    `версий: ${versions.length}`
  );

  // --- Каскадное удаление ---------------------------------------------------
  structure.deleteScene(sc1.id);
  tree = structure.getBookStructure(book.id);
  const sceneGone = tree.plotlines.every(
    (pl) => pl.acts.every((a) => a.chapters.every((ch) => ch.scenes.every((s) => s.id !== sc1.id)))
  );
  check('deleteScene: сцена удалена из дерева', sceneGone);
  check(
    'deleteScene: версии сцены удалены каскадом',
    db.handle().prepare('SELECT COUNT(*) AS c FROM scene_version WHERE scene_id = ?').get(sc1.id).c === 0
  );

  structure.deletePlotline(pl2.id);
  tree = structure.getBookStructure(book.id);
  check(
    'deletePlotline: каскад — линия, акт, глава и сцены удалены',
    tree.plotlines.length === 1 && tree.plotlines[0].acts.length === 1
  );
  check(
    'deletePlotline: каскад дошёл до сцен',
    db.handle().prepare('SELECT COUNT(*) AS c FROM scene').get().c === 1
  );

  // --- Валидация ------------------------------------------------------------
  let emptyTitleRejected = false;
  try {
    structure.updateScene(sc2.id, '   ', '');
  } catch {
    emptyTitleRejected = true;
  }
  check('updateScene: пустое имя отклонено', emptyTitleRejected);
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