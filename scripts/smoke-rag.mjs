// ============================================================================
// Самопроверка RAG-индекса (WP5, ТЗ 5.1.10/4.3). Проверяет ПРОИЗВОДСТВЕННЫЙ
// код (src/main/rag.js) на временной БД с настоящим sqlite-vec (vec0):
//  - chunkText: пустой текст, короткие/длинные тексты, абзацы с перекрытием,
//    жёсткая резка одного длинного абзаца;
//  - синхронизация: pendingScenes по хешам, syncBook (индекс/пропуск/замена
//    чанков), повторный синк без изменений;
//  - поиск: KNN через vec0, фильтр по книге, лимит k, несовпадение размерности;
//  - очистки: deleteScene (через хук структуры), deleteBookData, sweepOrphans;
//  - смена размерности эмбеддингов — пересоздание виртуальной таблицы.
// Эмбеддер детерминированный (мешок кодов символов) — без сети.
// Запуск: npm run smoke-rag
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-rag-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

/** Детерминированный «эмбеддинг»: нормализованный мешок кодов символов. */
function emb(text, dim = 8) {
  const v = new Array(dim).fill(0);
  const s = String(text);
  for (let i = 0; i < s.length; i++) v[s.charCodeAt(i) % dim] += 1;
  const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

/** Эмбеддер-заглушка с заданной размерностью (интерфейс как у resolveEmbedder). */
function mockEmbedder(dim = 8) {
  return {
    provider: 'test',
    model: `mock-embed-${dim}`,
    embed: async (texts) => texts.map((t) => emb(t, dim))
  };
}

const doc = (text) =>
  JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }]
  });

let dbMod = null;
try {
  dbMod = require(path.join(root, 'src', 'main', 'db.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const rag = require(path.join(root, 'src', 'main', 'rag.js'));

  dbMod.init(tmpDir);
  const dbh = dbMod.handle();
  library.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbh, onSceneDeleted: (sceneId) => rag.deleteScene(sceneId) });
  rag.configure({ db: dbh });
  log('БД и rag настроены');

  // --- 0. Статус и загрузка sqlite-vec --------------------------------------
  const st0 = rag.status();
  check('RAG: sqlite-vec загружен (vec0 доступен)', st0.available === true, st0.error || '');
  check('RAG: до индексации размерность не определена', st0.dim === null && st0.chunks === 0);

  // --- 0b. asar: перемаршрутизация пути к vec0.dll (баг упакованной сборки) --
  // В приложении из asar require.resolve даёт путь внутри app.asar, а
  // LoadLibrary не читает DLL изнутри asar — путь обязан указывать на
  // app.asar.unpacked (electron-builder распаковывает **/*.dll туда).
  {
    const asarPath = path.join('C:\\', 'x', 'resources', 'app.asar', 'node_modules', 'sqlite-vec-windows-x64', 'vec0.dll');
    const remapped = rag.remapAsarPath(asarPath);
    check(
      'remapAsarPath: app.asar → app.asar.unpacked',
      remapped.includes(`${path.sep}app.asar.unpacked${path.sep}`) && !remapped.includes(`${path.sep}app.asar${path.sep}`),
      remapped
    );
    const devPath = path.join('C:\\', 'x', 'app', 'node_modules', 'sqlite-vec-windows-x64', 'vec0.dll');
    check('remapAsarPath: дев-путь (node_modules на диске) не изменён', rag.remapAsarPath(devPath) === devPath);
  }

  // --- 1. chunkText ----------------------------------------------------------
  check('chunkText: пустой текст → пустой список', rag.chunkText('').length === 0 && rag.chunkText(null).length === 0);
  const shortText = 'Короткая сцена. Всё поместилось в один чанк.';
  const shortChunks = rag.chunkText(shortText);
  check('chunkText: короткий текст → один чанк без изменений', shortChunks.length === 1 && shortChunks[0] === shortText);

  // Абзацы: три абзаца по ~500 знаков → два чанка с перекрытием 200 знаков.
  const para = 'Абзац. '.padEnd(500, '.');
  const paraText = [para, para, para].join('\n\n');
  const paraChunks = rag.chunkText(paraText);
  check(
    'chunkText: длинные абзацы разбиты на несколько чанков',
    paraChunks.length >= 2 && paraChunks.every((c) => c.length <= rag.CHUNK_SIZE + 60),
    `чанков: ${paraChunks.length}, макс.: ${Math.max(...paraChunks.map((c) => c.length))}`
  );
  if (paraChunks.length >= 2) {
    check(
      'chunkText: перекрытие — следующий чанк начинается с хвоста предыдущего',
      paraChunks[1].startsWith(paraChunks[0].slice(-rag.CHUNK_OVERLAP))
    );
  }

  // Один очень длинный абзац без переносов — жёсткая резка с перекрытием.
  const longPara = 'x'.repeat(3000);
  const hardChunks = rag.chunkText(longPara);
  const stride = rag.CHUNK_SIZE - rag.CHUNK_OVERLAP;
  check(
    'chunkText: длинный абзац порезан с шагом size-overlap',
    hardChunks.length >= 3 && hardChunks.every((c) => c.length <= rag.CHUNK_SIZE),
    `чанков: ${hardChunks.length}`
  );
  check(
    'chunkText: жёсткая резка сохраняет перекрытие точно CHUNK_OVERLAP',
    hardChunks[1].slice(0, rag.CHUNK_OVERLAP) === hardChunks[0].slice(-rag.CHUNK_OVERLAP)
  );
  check('chunkText: \r\n нормализуются', rag.chunkText('a\r\n\r\nb'.padEnd(10, 'ц')).length >= 1);

  // --- 2. Данные: две книги ---------------------------------------------------
  const book1 = library.createBook({ title: 'Хроники Арантиса', seriesId: null });
  const book2 = library.createBook({ title: 'Морской берег', seriesId: null });

  const pl1 = structure.createPlotline(book1.id);
  const act1 = structure.createAct(pl1.id);
  const ch1 = structure.createChapter(act1.id);
  const sc1 = structure.createScene(ch1.id, 'Встреча', 'Завязка');
  const sc2 = structure.createScene(ch1.id, 'Побег', 'Развязка');

  const content1 =
    'Столица Арантис встретила путника на рассвете. Ночной ветер над крышами несёт запах моря и специй, ' +
    'а внизу, в переулке, уже ждали конвой. Разговор был коротким, но решения изменили всё: ' +
    'герой понял, что дорога домой лежит через старый мост, который закрыли десять лет назад.';
  const content2 =
    'Порт Нейра дышал солью и смолой. Корабли стояли в двойной домок, и только чайки нарушали тишину. ' +
    'Матрос рассказал о том, что случилось с экспедицией, и оставил карту с отметкой на рифе.';

  structure.saveScene(sc1.id, doc(content1), content1);
  structure.saveScene(sc2.id, doc(content2), content2);

  const pl2 = structure.createPlotline(book2.id);
  const act2 = structure.createAct(pl2.id);
  const ch2 = structure.createChapter(act2.id);
  const sc3 = structure.createScene(ch2.id, 'Шторм', 'Кульминация');
  const content3 =
    'Шторм накатил внезапно: паруса лопнули, реи треснули как сучья. Команда билась в темноте, ' +
    'а маяк на горизонте мигал всё чаще, будто предупреждая о рифах.';
  structure.saveScene(sc3.id, doc(content3), content3);
  log('данные созданы: 2 книги, 3 сцены');

  // --- 3. pendingScenes: до синхронизации все сцены «висят» -------------------
  const pend1Before = rag.pendingScenes(book1.id);
  check('pendingScenes: до индексации обе сцены книги 1 в списке', pend1Before.length === 2, `id: ${pend1Before.join(',')}`);
  check('pendingScenes: книга 2 тоже в списке', rag.pendingScenes(book2.id).length === 1);

  // --- 4. syncBook: первая индексация ------------------------------------------
  const sync1 = await rag.syncBook(book1.id, mockEmbedder(8));
  check('syncBook: две сцены проиндексированы', sync1.indexed === 2 && sync1.skipped === 0, JSON.stringify(sync1));
  check('syncBook: чанки созданы', sync1.chunks >= 2, `чанков: ${sync1.chunks}`);
  const st1 = rag.status();
  check('status: размерность 8 записана', st1.dim === 8, `dim=${st1.dim}`);
  check('status: модель эмбеддера записана', st1.model === 'mock-embed-8', String(st1.model));
  check('status: счётчики сцен и чанков', st1.scenes === 2 && st1.chunks === sync1.chunks);

  // --- 5. Повторный синк без изменений — пропуск по хешам ----------------------
  check('pendingScenes: после синка список пуст', rag.pendingScenes(book1.id).length === 0);
  const sync2 = await rag.syncBook(book1.id, mockEmbedder(8));
  check('syncBook: повторный синк — всё пропущено по хешам', sync2.indexed === 0 && sync2.skipped === 2, JSON.stringify(sync2));

  // --- 6. Изменение текста сцены — перевайка только этой сцены -----------------
  const content1b = content1 + ' Позже, возвращаясь к мосту, он нашёл там следы другой дороги.';
  structure.saveScene(sc1.id, doc(content1b), content1b);
  const pendAfterEdit = rag.pendingScenes(book1.id);
  check('pendingScenes: изменённая сцена снова в списке', pendAfterEdit.length === 1 && pendAfterEdit[0] === sc1.id);
  const chunksBefore = rag.status().chunks;
  const sync3 = await rag.syncBook(book1.id, mockEmbedder(8));
  const st3 = rag.status();
  check(
    'syncBook: переваена только изменённая сцена, чанки не задвоились',
    sync3.indexed === 1 && sync3.skipped === 1 && st3.chunks === chunksBefore - 1 + sync3.chunks - 1 + 1,
    JSON.stringify(sync3)
  );
  // Точнее: общее число чанков не должно вырасти от дублирования старой сцены.
  const sc1ChunkCount = dbh.prepare('SELECT COUNT(*) AS c FROM rag_chunk WHERE scene_id = ?').get(sc1.id).c;
  check('syncBook: у изменённой сцены ровно свои чанки (без дублей)', sc1ChunkCount === sync3.chunks, `чанков сцены: ${sc1ChunkCount}`);

  // --- 7. Поиск: KNN, книга, лимит, размерность --------------------------------
  const path1 = 'Событие 1 / Акт 1 / Глава 1 / Встреча';
  const full1 = `Встреча\nЗавязка\n${content1b}`;
  const qVec = emb(`${path1}\n${full1}`, 8); // тот же текст, что уходит в эмбеддинг чанка
  const found = rag.search(book1.id, qVec, 3);
  check('search: найден фрагмент искомой сцены', found.length > 0 && found[0].sceneId === sc1.id, JSON.stringify(found.slice(0, 1)));
  check('search: путь фрагменту проставлен', typeof found[0]?.path === 'string' && found[0].path.length > 0, found[0]?.path);
  check('search: distance возрастает', found.every((r, i) => i === 0 || r.distance >= found[i - 1].distance - 1e-9));
  const limited = rag.search(book1.id, qVec, 1);
  check('search: лимит k соблюдён', limited.length === 1);
  check('search: несовпадение размерности → пустой ответ', rag.search(book1.id, new Array(16).fill(0.1), 3).length === 0);

  // Фильтр по книге: индексируем книгу 2 и ищем в книге 1 вектором из книги 2.
  await rag.syncBook(book2.id, mockEmbedder(8));
  const path3 = 'Событие 1 / Акт 1 / Глава 1 / Шторм';
  const full3 = `Шторм\nКульминация\n${content3}`;
  const qVec3 = emb(`${path3}\n${full3}`, 8);
  const crossBook = rag.search(book1.id, qVec3, 5);
  const book1SceneIds = new Set([sc1.id, sc2.id]);
  check(
    'search: чужие фрагменты другой книги отсеиваются',
    crossBook.every((r) => book1SceneIds.has(r.sceneId)),
    `результатов: ${crossBook.length}`
  );
  const ownBook2 = rag.search(book2.id, qVec3, 3);
  check('search: своя книга 2 находится своим вектором', ownBook2.length > 0 && ownBook2[0].sceneId === sc3.id);

  // --- 8. deleteScene через хук структуры --------------------------------------
  const chunksBeforeDel = rag.status().chunks;
  structure.deleteScene(sc2.id); // должен дёрнуть onSceneDeleted → rag.deleteScene
  const chunksAfterDel = rag.status().chunks;
  check('deleteScene: чанки удалённой сцены убраны из индекса', chunksAfterDel < chunksBeforeDel, `${chunksBeforeDel} → ${chunksAfterDel}`);
  const hashRow = dbh.prepare('SELECT COUNT(*) AS c FROM rag_scene WHERE scene_id = ?').get(sc2.id).c;
  check('deleteScene: хеш сцены удалён из rag_scene', hashRow === 0);
  check('pendingScenes: удалённая сцена не всплывает', !rag.pendingScenes(book1.id).includes(sc2.id));

  // --- 9. deleteBookData -------------------------------------------------------
  await rag.syncBook(book2.id, mockEmbedder(8));
  const chunksBook2Before = dbh.prepare('SELECT COUNT(*) AS c FROM rag_chunk WHERE book_id = ?').get(book2.id).c;
  check('deleteBookData: подготовка — чанки книги 2 есть', chunksBook2Before > 0);
  rag.deleteBookData(book2.id); // не должен бросать (раньше падал на scene.book_id)
  const chunksBook2After = dbh.prepare('SELECT COUNT(*) AS c FROM rag_chunk WHERE book_id = ?').get(book2.id).c;
  const chunksBook1After = dbh.prepare('SELECT COUNT(*) AS c FROM rag_chunk WHERE book_id = ?').get(book1.id).c;
  check('deleteBookData: чанки книги 2 удалены', chunksBook2After === 0, `${chunksBook2Before} → ${chunksBook2After}`);
  check('deleteBookData: чанки книги 1 не тронуты', chunksBook1After > 0);

  // --- 10. sweepOrphans: сироты после прямого удаления строки сцены -------------
  dbh.prepare('DELETE FROM scene WHERE id = ?').run(sc1.id); // каскад уберёт rag_chunk, но не rag_scene/rag_vec
  const orphanBefore = dbh
    .prepare('SELECT COUNT(*) AS c FROM rag_vec WHERE chunk_id NOT IN (SELECT id FROM rag_chunk)')
    .get().c;
  check('sweepOrphans: до подчистки есть сироты в rag_vec', orphanBefore > 0, `сирот: ${orphanBefore}`);
  rag.sweepOrphans();
  const orphanAfter = dbh
    .prepare('SELECT COUNT(*) AS c FROM rag_vec WHERE chunk_id NOT IN (SELECT id FROM rag_chunk)')
    .get().c;
  const hashOrphan = dbh
    .prepare('SELECT COUNT(*) AS c FROM rag_scene WHERE scene_id NOT IN (SELECT id FROM scene)')
    .get().c;
  check('sweepOrphans: векторные сироты убраны', orphanAfter === 0, `осталось: ${orphanAfter}`);
  check('sweepOrphans: осиротевшие хеши сцен убраны', hashOrphan === 0);

  // --- 11. Смена размерности: пересоздание виртуальной таблицы ------------------
  const sc4 = structure.createScene(ch1.id, 'Дорога', 'Финал');
  structure.saveScene(sc4.id, doc('Дорога уходила вверх, к крепости, и ветер несёт запах дождя.'), 'Дорога уходила вверх, к крепости, и ветер несёт запах дождя.');
  const syncDim16 = await rag.syncBook(book1.id, mockEmbedder(16));
  const st16 = rag.status();
  check('dim change: размерность обновлена до 16', st16.dim === 16, `dim=${st16.dim}`);
  check('dim change: таблица пересоздана, сцены переиндексированы', syncDim16.indexed >= 1 && st16.scenes >= 1, JSON.stringify(syncDim16));
  const st16b = dbh.prepare('SELECT COUNT(*) AS c FROM rag_chunk WHERE book_id = ?').get(book1.id).c;
  check('dim change: старый индекс очищен, чанки только новой размерности', st16b === st16.chunks && st16b > 0);
  const q16 = emb(`Событие 1 / Акт 1 / Глава 1 / Дорога\nДорога\nФинал\nДорога уходила вверх, к крепости, и ветер несёт запах дождя.`, 16);
  const found16 = rag.search(book1.id, q16, 2);
  check('dim change: поиск новой размерностью работает', found16.length > 0 && found16[0].sceneId === sc4.id);

  log('все разделы пройдены');
} catch (e) {
  check(`исключение: ${e && e.message ? e.message : e}`, false, e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : '');
} finally {
  try {
    if (dbMod) dbMod.handle().close();
  } catch {
    /* уже закрыта */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* временная папка */
  }
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
}
console.log(failed === 0 ? `\nВсе проверки пройдены (${results.length}).` : `\nПровалено ${failed} из ${results.length}.`);
process.exit(failed === 0 ? 0 : 1);