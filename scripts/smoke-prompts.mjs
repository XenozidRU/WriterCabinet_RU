// ============================================================================
// Самопроверка хранилища промптов и ум-редактирования (WP7, ТЗ 5.1.9, 5.1.14).
// Проверяет ПРОИЗВОДСТВЕННЫЙ код (src/main/prompts.js, src/main/ai/smartedit.js,
// src/main/structure.js — версии с origin) на временной БД и ЛОКАЛЬНОМ мок-сервере
// Ollama (NDJSON). Сеть наружу не нужна.
//
// Покрыто: реестр промптов и рендер с плейсхолдерами, сохранение/сброс с
// валидацией (пустой, слишком длинный, неизвестный плейсхолдер, обязательный
// плейсхолдер), хранение в meta, ум-редактирование (стриминг, остановка с
// частичным результатом, учёт расхода, кастомный промпт операции),
// версии сцены с origin 'ai_edit'.
//
// Запуск: npm run smoke-prompts
// ============================================================================

import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-prompts-smoke-'));
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });
const log = (m) => console.error(`[шаг] ${m}`);

// --- Мок-сервер Ollama (NDJSON) ----------------------------------------------
const lastRequests = { chat: null };

const server = http.createServer((req, res) => {
  const url = req.url || '';
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let json = {};
    try {
      json = body ? JSON.parse(body) : {};
    } catch {
      /* тело не JSON — мок не сломается */
    }
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (url === '/api/tags' && req.method === 'GET') {
      return sendJson(200, { models: [{ name: 'mock-model', size: 1234 }, { name: 'slow-model', size: 9 }] });
    }
    if (url === '/api/chat' && req.method === 'POST') {
      lastRequests.chat = json;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const write = (obj) => res.write(JSON.stringify(obj) + '\n');
      const finish = () => {
        write({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 40, eval_count: 8 });
        res.end();
      };

      // slow-model: первый чанк сразу, затем долгие паузы — для теста отмены.
      if (json.model === 'slow-model') {
        write({ message: { role: 'assistant', content: 'Долгий ' }, done: false });
        const timer = setTimeout(() => {
          write({ message: { role: 'assistant', content: 'текст' }, done: false });
          const t2 = setTimeout(finish, 1500);
          res.on('close', () => {
            if (!res.writableEnded) clearTimeout(t2);
          });
        }, 1500);
        res.on('close', () => {
          if (!res.writableEnded) clearTimeout(timer);
        });
        return;
      }

      const deltas = ['Новый ', 'текст'];
      let i = 0;
      const timer = setInterval(() => {
        if (i < deltas.length) {
          write({ message: { role: 'assistant', content: deltas[i] }, done: false });
          i++;
        } else {
          clearInterval(timer);
          finish();
        }
      }, 5);
      res.on('close', () => {
        if (!res.writableEnded) clearInterval(timer);
      });
      return;
    }

    sendJson(404, { error: 'not found' });
  });
});

// --- Перехват событий окна -----------------------------------------------------
const events = [];
const fakeWin = {
  isDestroyed: () => false,
  webContents: {
    send: (channel, payload) => {
      events.push({ ch: channel, payload });
    }
  }
};

function waitEvent(ch, pred, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      const ev = events.find((e) => e.ch === ch && pred(e.payload));
      if (ev) {
        clearInterval(iv);
        clearTimeout(t);
        resolve(ev.payload);
      }
    }, 20);
    const t = setTimeout(() => {
      clearInterval(iv);
      reject(new Error(`таймаут ожидания события ${ch}`));
    }, timeoutMs);
  });
}

let dbMod = null;
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${server.address().port}`;
  log(`мок-сервер: ${mockUrl}`);

  const dbMod_ = require(path.join(root, 'src', 'main', 'db.js'));
  dbMod = dbMod_;
  const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));
  const aiSettings = require(path.join(root, 'src', 'main', 'ai', 'settings.js'));
  const ai = require(path.join(root, 'src', 'main', 'ai', 'index.js'));
  const prompts = require(path.join(root, 'src', 'main', 'prompts.js'));
  const library = require(path.join(root, 'src', 'main', 'library.js'));
  const structure = require(path.join(root, 'src', 'main', 'structure.js'));
  const smartedit = require(path.join(root, 'src', 'main', 'ai', 'smartedit.js'));

  // ==========================================================================
  // 1. Подготовка БД и модулей
  // ==========================================================================
  dbMod.init(tmpDir);
  log('БД: инициализирована');
  secrets.configure({ userDataDir: tmpDir });
  aiSettings.configure({ db: dbMod.handle() });
  prompts.configure({ db: dbMod.handle() });
  ai.configure({ db: dbMod.handle(), ollamaBaseUrl: mockUrl });
  library.configure({ db: dbMod.handle(), assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbMod.handle() });
  smartedit.configure({ db: dbMod.handle(), windowGetter: () => fakeWin, ollamaBaseUrl: mockUrl });
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });
  log('модули: настроены');

  // Фикстуры: книга и сцена с текстом.
  const book = library.createBook({ title: 'Книга для промптов', seriesId: null });
  const pl = structure.createPlotline(book.id, 'Линия');
  const act = structure.createAct(pl.id, 'Акт');
  const ch = structure.createChapter(act.id, 'Глава');
  const sc = structure.createScene(ch.id, 'Сцена');
  structure.saveScene(sc.id, JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ИСХОДНЫЙ ТЕКСТ СЦЕНЫ.' }] }] }), 'ИСХОДНЫЙ ТЕКСТ СЦЕНЫ.');

  // ==========================================================================
  // 2. Реестр промптов и рендер
  // ==========================================================================
  log('промпты: реестр и рендер');
  const all = prompts.list();
  check('промпты: в реестре 21 шаблон', all.length === 21, `получено ${all.length}`);
  check(
    'промпты: у каждого есть поля и changed=false',
    all.every(
      (p) =>
        p.key && p.title && p.group && p.description && Array.isArray(p.placeholders) && Array.isArray(p.required) &&
        typeof p.body === 'string' && p.body.trim() && typeof p.defaults === 'string' && p.changed === false
    )
  );
  check('промпты: ключи пяти операций ум-редактирования присутствуют',
    ['edit_rewrite', 'edit_shorten', 'edit_continue', 'edit_improve', 'edit_check'].every((k) => all.some((p) => p.key === k)));
  check('промпты: ключи синхронизации WP10 присутствуют',
    ['sync_system', 'sync_task'].every((k) => all.some((p) => p.key === k)));
  check('промпты: ключи импорта WP11 присутствуют',
    ['import_concept_chunk', 'import_concept_reduce', 'import_scenes_task'].every((k) => all.some((p) => p.key === k)));
  check('промпты: ключ контроля полноты WP-D присутствует',
    all.some((p) => p.key === 'import_completeness_check'));
  const cpRender = prompts.render('import_completeness_check', {
    'черновик': '{"concept":{}}',
    'результаты': '[{"characters":[]}]'
  });
  check('import_completeness_check: плейсхолдеры подставлены, маркеры на месте',
    cpRender.includes('== Черновик ==') && cpRender.includes('{"concept":{}}') && !cpRender.includes('{черновик}'));
  check('промпты: группа «Импорт книги» у промптов импорта',
    all.filter((p) => p.key.startsWith('import_')).every((p) => p.group === 'Импорт книги'));
  check('промпты: ключи арт-студии WP12 присутствуют',
    ['cover_task', 'cover_improve_task'].every((k) => all.some((p) => p.key === k)));
  check('промпты: ключ перевода image_translate присутствует (22.12.2026)',
    all.some((p) => p.key === 'image_translate'));
  check('промпты: группа «Арт-студия» у промптов WP12',
    all.filter((p) => ['cover_task', 'cover_improve_task', 'image_translate'].includes(p.key)).every((p) => p.group === 'Арт-студия'));
  check('промпты: ключ нарезки озвучки WP17 присутствует',
    all.some((p) => p.key === 'narration_tag'));
  check('промпты: группа «Озвучка» у промпта WP17',
    all.filter((p) => p.key === 'narration_tag').every((p) => p.group === 'Озвучка'));

  check('chat_system: рендер без плейсхолдеров содержит роль', prompts.render('chat_system').includes('Кабинет Кабира'));
  check('humanize: {текст} подставлен', prompts.render('humanize', { текст: 'ЖИВОЙ ТЕКСТ' }).includes('ЖИВОЙ ТЕКСТ'));
  const taskRender = prompts.render('scene_task', { сцена: 'СЦЕНА-А', глава: '', комментарий: '' });
  check(
    'scene_task: пустые глава/комментарий свёрнуты, плейсхолдеров нет',
    taskRender.includes('СЦЕНА-А') && !taskRender.includes('{') && !/\n{3,}/.test(taskRender)
  );
  check('scene_style: {стиль} подставлен', prompts.render('scene_style', { стиль: 'ГОЛОС АВТОРА' }).includes('ГОЛОС АВТОРА'));
  check('edit_check: {текст} подставлен', prompts.render('edit_check', { текст: 'ФРАГМЕНТ' }).includes('ФРАГМЕНТ'));

  // ==========================================================================
  // 3. Сохранение, валидация, сброс, хранение в meta
  // ==========================================================================
  log('промпты: сохранение и валидация');
  let emptyErr = false;
  try {
    prompts.save('humanize', '   ');
  } catch (e) {
    emptyErr = /пустым/.test(e.message);
  }
  check('сохранение: пустой промпт отклонён', emptyErr);

  let longErr = false;
  try {
    prompts.save('humanize', 'а'.repeat(20001));
  } catch (e) {
    longErr = /слишком длинный/.test(e.message);
  }
  check('сохранение: промпт свыше лимита отклонён', longErr);

  let unknownErr = '';
  try {
    prompts.save('humanize', 'Очеловечить {текст} и {неизвестный}');
  } catch (e) {
    unknownErr = e.message;
  }
  check(
    'сохранение: неизвестный плейсхолдер отклонён с перечнем допустимых',
    /Неизвестный плейсхолдер: \{неизвестный\}/.test(unknownErr) && /текст/.test(unknownErr),
    unknownErr
  );

  let unknownKeyErr = false;
  try {
    prompts.save('no_such_key', 'текст');
  } catch (e) {
    unknownKeyErr = /Неизвестный промпт/.test(e.message);
  }
  check('сохранение: неизвестный ключ отклонён', unknownKeyErr);

  prompts.save('humanize', 'ОЧЕЛОВЕЧЬ ЭТО: {текст}');
  const humanizeRow = dbMod.handle().prepare("SELECT value FROM meta WHERE key = 'prompt.humanize'").get();
  check('сохранение: строка prompt.humanize в таблице meta', !!humanizeRow && humanizeRow.value === 'ОЧЕЛОВЕЧЬ ЭТО: {текст}');
  check('сохранение: list() помечает изменённый', prompts.list().find((p) => p.key === 'humanize').changed === true);
  check('сохранение: getBody возвращает новый текст', prompts.getBody('humanize') === 'ОЧЕЛОВЕЧЬ ЭТО: {текст}');
  check('сохранение: render использует новый текст', prompts.render('humanize', { текст: 'X' }).startsWith('ОЧЕЛОВЕЧЬ ЭТО: X'));

  // Обязательный плейсхолдер удалён из шаблона → значение добавляется в конец.
  prompts.save('edit_rewrite', 'Переписывай фрагмент.');
  const appended = prompts.render('edit_rewrite', { текст: 'ХВОСТ' });
  check(
    'рендер: удалённый обязательный плейсхолдер добавлен в конец',
    appended.endsWith('ХВОСТ') && appended.includes('Переписывай фрагмент.')
  );

  prompts.reset('humanize');
  const humanizeAfter = prompts.list().find((p) => p.key === 'humanize');
  check('сброс: changed=false и текст по умолчанию', humanizeAfter.changed === false && humanizeAfter.body === humanizeAfter.defaults);
  const metaAfterReset = dbMod.handle().prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'prompt.humanize'").get();
  check('сброс: строка meta удалена', metaAfterReset.n === 0);

  // ==========================================================================
  // 4. Ум-редактирование: валидация
  // ==========================================================================
  log('ум-редактирование: валидация');
  let opErr = false;
  try {
    smartedit.startEdit(null, { sceneId: sc.id, op: 'translate', text: 'текст' });
  } catch {
    opErr = true;
  }
  check('ум-редактирование: неизвестная операция отклонена', opErr);

  let emptySelErr = false;
  try {
    smartedit.startEdit(null, { sceneId: sc.id, op: 'rewrite', text: '   ' });
  } catch {
    emptySelErr = true;
  }
  check('ум-редактирование: пустое выделение отклонено', emptySelErr);

  let noSceneErr = false;
  try {
    smartedit.startEdit(null, { sceneId: 999999, op: 'rewrite', text: 'текст' });
  } catch {
    noSceneErr = true;
  }
  check('ум-редактирование: несуществующая сцена отклонена', noSceneErr);

  let tooLongErr = false;
  try {
    smartedit.startEdit(null, { sceneId: sc.id, op: 'rewrite', text: 'а'.repeat(40001) });
  } catch {
    tooLongErr = true;
  }
  check('ум-редактирование: выделение свыше 40 000 знаков отклонено', tooLongErr);

  // ==========================================================================
  // 5. Ум-редактирование: полный поток
  // ==========================================================================
  log('ум-редактирование: стриминг');
  const start1 = smartedit.startEdit(null, { sceneId: sc.id, op: 'rewrite', text: 'ИСХОДНЫЙ ТЕКСТ СЦЕНЫ.' });
  const chunk1 = await waitEvent('smart:chunk', (p) => p.requestId === start1.requestId);
  check('ум-редактирование: чанк стрима получен', !!chunk1.delta);
  const done1 = await waitEvent('smart:done', (p) => p.requestId === start1.requestId);
  check('ум-редактирование: готово, текст собран', done1.text === 'Новый текст' && done1.stopped === false, done1.text);
  check('ум-редактирование: операция передана', done1.op === 'rewrite');

  const sentContent = lastRequests.chat && lastRequests.chat.messages ? lastRequests.chat.messages.at(-1).content : '';
  check(
    'ум-редактирование: модели отправлен промпт операции с текстом',
    sentContent === prompts.render('edit_rewrite', { текст: 'ИСХОДНЫЙ ТЕКСТ СЦЕНЫ.' })
  );

  const usage1 = dbMod
    .handle()
    .prepare("SELECT COUNT(*) AS n, book_id FROM ai_usage WHERE subsystem = 'smart_edit' AND ok = 1")
    .get();
  check('ум-редактирование: расход записан (subsystem smart_edit)', usage1.n >= 1, `строк: ${usage1.n}`);

  // Кастомный промпт операции используется при отправке.
  prompts.save('edit_shorten', 'СОКРАТИ ДОРОЖЕ: {текст}');
  const start2 = smartedit.startEdit(null, { sceneId: sc.id, op: 'shorten', text: 'ДОЛГИЙ ФРАГМЕНТ' });
  await waitEvent('smart:done', (p) => p.requestId === start2.requestId);
  const sentContent2 = lastRequests.chat && lastRequests.chat.messages ? lastRequests.chat.messages.at(-1).content : '';
  check('ум-редактирование: кастомный промпт операции применён', sentContent2 === 'СОКРАТИ ДОРОЖЕ: ДОЛГИЙ ФРАГМЕНТ', sentContent2.slice(0, 60));
  prompts.reset('edit_shorten');

  // Сцена не меняется основным процессом (сохраняет редактор).
  const sceneAfter = structure.getScene(sc.id);
  check('ум-редактирование: сцена не изменена основным процессом', sceneAfter.content_text.includes('ИСХОДНЫЙ ТЕКСТ СЦЕНЫ.'));

  // ==========================================================================
  // 6. Ум-редактирование: остановка с частичным результатом
  // ==========================================================================
  log('ум-редактирование: остановка');
  aiSettings.save({ provider: 'ollama', text_model: 'slow-model' });
  const start3 = smartedit.startEdit(null, { sceneId: sc.id, op: 'improve', text: 'МЕДЛЕННЫЙ ФРАГМЕНТ' });
  await waitEvent('smart:chunk', (p) => p.requestId === start3.requestId);
  const stopRes = smartedit.stopEdit(start3.requestId);
  check('ум-редактирование: stopEdit принял запрос', stopRes.stopped === true);
  const done3 = await waitEvent('smart:done', (p) => p.requestId === start3.requestId, 25000);
  check('ум-редактирование: частичный результат с stopped=true', done3.stopped === true && done3.text === 'Долгий', done3.text);
  aiSettings.save({ provider: 'ollama', text_model: 'mock-model' });

  // ==========================================================================
  // 7. Версии сцены: origin ум-редактирования
  // ==========================================================================
  log('версии: origin');
  const v1 = structure.saveSceneVersion(sc.id, 'Перед ум-редактированием', 'ai_edit');
  check('версии: origin ai_edit сохранён', v1.origin === 'ai_edit', v1.origin);
  const v2 = structure.saveSceneVersion(sc.id, 'Проверка', 'неизвестный');
  check('версии: неизвестный origin → manual', v2.origin === 'manual', v2.origin);
  const v3 = structure.saveSceneVersion(sc.id, 'Проверка');
  check('версии: origin по умолчанию → manual', v3.origin === 'manual', v3.origin);
  const origins = dbMod
    .handle()
    .prepare('SELECT origin FROM scene_version WHERE scene_id = ? ORDER BY id')
    .all(sc.id)
    .map((r) => r.origin);
  check('версии: CHECK-ограничение допускает ai_edit', origins.includes('ai_edit'));

  log('завершён');
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  server.close();
  if (dbMod && dbMod.handle) {
    try {
      dbMod.handle().close();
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