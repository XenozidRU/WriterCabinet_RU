'use strict';
// ============================================================================
// Генерация сцены и анализ стиля — WP6 (ТЗ 5.1.6, 5.1.7).
//
// Поток генерации («gen:start»):
//   1. сохранение выбранных сцен-референсов (scene_reference) и персонажей
//      (scene_character) целевой сцены;
//   2. контекст книги: context.buildBookContext (референсы и персонажи как
//      mentions, последние сцены) + промпт стиля, если выбран;
//   3. стриминг: каждый чанк → событие 'gen:chunk' {requestId, delta};
//   4. фаза «очеловечить» (тумблер): второй стриминг над результатом,
//      событие 'gen:phase' {requestId, phase: 'generate'|'humanize'};
//   5. сохранение в сцену: страховочный снимок старой версии (origin='manual'),
//      structure.saveScene (пересчёт слов + RAG-хук), снимок результата
//      (origin='ai_generation'); событие 'gen:done';
//   6. остановка («gen:stop»): частичный результат сохраняется;
//   7. ошибка: usage ok=0 + событие 'gen:error'.
//
// Анализ стиля («gen:analyze-style»): отрывок (≤ 40 000 знаков) → style_sample,
// стриминг «подробного промпта стиля», создание стиля в библиотеке.
//
// События шлются в окно через windowGetter; рендерер фильтрует по requestId.
// Модуль не зависит от Electron.
// ============================================================================

const providers = require('./providers');
const settings = require('./settings');
const contextRepo = require('../context');
const structure = require('../structure');
const styles = require('../styles');
const aiCore = require('./index');
const promptsRepo = require('../prompts');

/** Лимит комментария к генерации (ТЗ 5.1.6). */
const COMMENT_MAX_CHARS = 1000;

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** () => BrowserWindow | null */
let getWindow = null;
/** Адрес Ollama (переопределяется в тестах). */
let ollamaBaseUrl = null;
/** Активные стримы: requestId -> AbortController. */
const activeStreams = new Map();
let reqCounter = 0;

function configure({ db, windowGetter, ollamaBaseUrl: baseUrl }) {
  dbh = db;
  getWindow = windowGetter || null;
  ollamaBaseUrl = baseUrl || null;
}

function requireReady() {
  if (!dbh) throw new Error('Генерация ещё не настроена (generate.configure)');
}

function sendToWindow(channel, payload) {
  try {
    const win = getWindow ? getWindow() : null;
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  } catch {
    /* окно могло закрыться — не критично */
  }
}

function nextRequestId() {
  reqCounter += 1;
  return `gen-${Date.now()}-${reqCounter}`;
}

// --- Служебные запросы --------------------------------------------------------

function bookIdOfScene(sceneId) {
  const row = dbh
    .prepare(
      `SELECT c.book_id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE s.id = ?`
    )
    .get(Number(sceneId));
  return row ? row.book_id : null;
}

function sceneInfo(sceneId) {
  const scene = structure.getScene(sceneId);
  const chapter = dbh
    .prepare('SELECT id, title, synopsis FROM chapter WHERE id = ?')
    .get(scene.chapter_id);
  return { scene, chapter };
}

// --- Сцены-референсы и персонажи сцены (ТЗ 5.1.6) ------------------------------

function listReferenceScenes(sceneId) {
  requireReady();
  return dbh
    .prepare(
      `SELECT s.id, s.title, s.content_text, c.title AS chapter_title
       FROM scene_reference r
       JOIN scene s ON s.id = r.reference_id
       JOIN chapter c ON c.id = s.chapter_id
       WHERE r.scene_id = ?
       ORDER BY r.reference_id`
    )
    .all(Number(sceneId))
    .map((r) => ({
      id: r.id,
      title: r.title,
      chapter_title: r.chapter_title,
      excerpt: String(r.content_text || '').slice(0, 300)
    }));
}

function setReferenceScenes(sceneId, ids) {
  requireReady();
  const target = structure.getScene(sceneId);
  const bookId = bookIdOfScene(target.id);
  const list = Array.isArray(ids) ? [...new Set(ids.map(Number))] : [];
  for (const rid of list) {
    if (rid === target.id) throw new Error('Сцену нельзя добавить в референсы самой себе');
    const row = dbh
      .prepare(
        `SELECT s.id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE s.id = ?`
      )
      .get(rid);
    if (!row) throw new Error('Сцена-референс не найдена');
    if (bookIdOfScene(rid) !== bookId) {
      throw new Error('Сцена-референс должна быть из той же книги');
    }
  }
  dbh.transaction(() => {
    dbh.prepare('DELETE FROM scene_reference WHERE scene_id = ?').run(target.id);
    const ins = dbh.prepare('INSERT INTO scene_reference (scene_id, reference_id) VALUES (?, ?)');
    for (const rid of list) ins.run(target.id, rid);
  })();
  return listReferenceScenes(target.id);
}

function listSceneCharacters(sceneId) {
  requireReady();
  return dbh
    .prepare(
      `SELECT ch.id, ch.name
       FROM scene_character sc
       JOIN character ch ON ch.id = sc.character_id
       WHERE sc.scene_id = ?
       ORDER BY sc.character_id`
    )
    .all(Number(sceneId));
}

function setSceneCharacters(sceneId, ids) {
  requireReady();
  const target = structure.getScene(sceneId);
  const bookId = bookIdOfScene(target.id);
  // '[v9]' Участники сцены: персонажи книги ИЛИ персонажи серии книги.
  const seriesId = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bookId)?.series_id ?? null;
  const list = Array.isArray(ids) ? [...new Set(ids.map(Number))] : [];
  for (const cid of list) {
    const row = dbh
      .prepare(
        'SELECT id FROM character WHERE id = ? AND (book_id = ? OR (series_id = ? AND series_id IS NOT NULL))'
      )
      .get(cid, bookId, seriesId);
    if (!row) throw new Error('Персонаж не найден в этой книге или её серии');
  }
  dbh.transaction(() => {
    dbh.prepare('DELETE FROM scene_character WHERE scene_id = ?').run(target.id);
    const ins = dbh.prepare('INSERT INTO scene_character (scene_id, character_id) VALUES (?, ?)');
    for (const cid of list) ins.run(target.id, cid);
  })();
  return listSceneCharacters(target.id);
}

// --- «Определить контекст» (предпросмотр контекста генерации) ------------------

function contextPreview(sceneId) {
  requireReady();
  const scene = structure.getScene(sceneId);
  const bookId = bookIdOfScene(scene.id);
  if (!bookId) throw new Error('Сцена не привязана к книге');
  const { chapter } = sceneInfo(scene.id);
  const references = listReferenceScenes(scene.id);
  const characters = listSceneCharacters(scene.id);
  const mentions = [
    ...references.map((r) => ({ type: 'scene', id: r.id, name: r.title })),
    ...characters.map((c) => ({ type: 'character', id: c.id, name: c.name }))
  ];
  const ctx = contextRepo.buildBookContext(bookId, { mentions, recentScenes: 2 });
  return {
    bookId,
    scene: { id: scene.id, title: scene.title, synopsis: scene.synopsis },
    chapter: chapter ? { id: chapter.id, title: chapter.title } : null,
    references,
    characters,
    context: { sections: ctx.sections, estimatedTokens: ctx.estimatedTokens }
  };
}

// --- Сборка промпта генерации ---------------------------------------------------

function buildStyleSection(styleId, bookId) {
  if (!styleId) return null;
  const style = styles.getStyle(styleId);
  if (style.book_id !== bookId) throw new Error('Стиль принадлежит другой книге');
  const body = String(style.prompt_body || '').trim();
  if (!body) return null;
  return body;
}

function buildGenerateMessages({ ctx, styleBody, scene, chapter, comment }) {
  const sysParts = [ctx.systemPrompt];
  if (styleBody) {
    // WP7 (ТЗ 5.1.14): обёртка стиля — редактируемый промпт 'scene_style'.
    sysParts.push(promptsRepo.render('scene_style', { стиль: styleBody }));
  }
  // WP7: текст задания — редактируемый промпт 'scene_task' с плейсхолдерами.
  const sceneLines = [`Сцена: «${scene.title || 'без названия'}»`];
  if (scene.synopsis && scene.synopsis.trim()) sceneLines.push(`Синопсис сцены: ${scene.synopsis.trim()}`);
  const chapterLines = [];
  if (chapter) {
    chapterLines.push(`Глава: «${chapter.title || 'без названия'}»`);
    if (chapter.synopsis && chapter.synopsis.trim()) {
      chapterLines.push(`Краткое содержание главы: ${chapter.synopsis.trim()}`);
    }
  }
  const commentText = String(comment ?? '').trim();
  const task = promptsRepo.render('scene_task', {
    сцена: sceneLines.join('\n'),
    // Перевод строки в конце блока главы даёт пустую строку перед «Требования:».
    глава: chapterLines.length ? `${chapterLines.join('\n')}\n` : '',
    комментарий: commentText
      ? `\n\nПожелания автора к тексту (комментарий к заданию):\n${commentText}`
      : ''
  });
  return [
    { role: 'system', content: sysParts.join('\n\n') },
    { role: 'user', content: task }
  ];
}

// --- Сохранение результата в сцену ----------------------------------------------

function saveGeneratedToScene(sceneId, text, comment) {
  const scene = structure.getScene(sceneId);
  // Страховочный снимок текущего (ручного) текста — на случай отката.
  if (scene.content_text && scene.content_text.trim()) {
    dbh
      .prepare(
        `INSERT INTO scene_version (scene_id, content_json, content_text, origin, comment)
         VALUES (?, ?, ?, 'manual', 'Перед генерацией сцены (ИИ)')`
      )
      .run(scene.id, scene.content_json, scene.content_text);
  }
  const updated = structure.saveScene(scene.id, aiCore.textToTipTapJson(text), text);
  // Снимок результата — чтобы к нему можно было откатиться позже.
  dbh
    .prepare(
      `INSERT INTO scene_version (scene_id, content_json, content_text, origin, comment)
       VALUES (?, ?, ?, 'ai_generation', ?)`
    )
    .run(updated.id, updated.content_json, updated.content_text, comment || 'Результат генерации сцены');
  return updated;
}

// --- Модель с фолбэком Ollama (как в чате) ---------------------------------------

async function resolveModel(rp) {
  let model = rp.model;
  if (rp.provider === 'ollama' && !model) {
    const list = await providers.listOllamaModels({ baseUrl: ollamaBaseUrl });
    if (!list.length) {
      throw new Error('В Ollama нет моделей — установите, например: ollama pull llama3.2');
    }
    model = list[0].id || list[0].name;
  }
  return model;
}

// --- Генерация сцены ---------------------------------------------------------------

/**
 * Запуск генерации. req: {sceneId, referenceSceneIds?, characterIds?,
 * styleId?, humanize?, comment?}. Референсы/персонажи сохраняются сразу
 * (синхронная валидация); стриминг — в фоне. Возвращает {requestId}.
 */
function startGeneration(_event, req) {
  requireReady();
  const sceneId = Number(req && req.sceneId);
  if (!sceneId) throw new Error('Не выбрана сцена для генерации');
  const commentText = String((req && req.comment) || '');
  if (commentText.length > COMMENT_MAX_CHARS) {
    throw new Error(`Комментарий слишком длинный: ${commentText.length} знаков (лимит ${COMMENT_MAX_CHARS})`);
  }

  // Сохраняем выбранные референсы и персонажей (валидация — сразу).
  if (Array.isArray(req.referenceSceneIds)) setReferenceScenes(sceneId, req.referenceSceneIds);
  if (Array.isArray(req.characterIds)) setSceneCharacters(sceneId, req.characterIds);

  const requestId = nextRequestId();
  const ctrl = new AbortController();
  activeStreams.set(requestId, ctrl);

  runGeneration(requestId, ctrl, sceneId, req).catch((e) => {
    console.warn('Генерация сцены: ошибка:', e);
    sendToWindow('gen:error', { requestId, error: String((e && e.message) || 'Ошибка генерации') });
  });

  return { requestId, started: true };
}

async function runGeneration(requestId, ctrl, sceneId, req) {
  const { scene, chapter } = sceneInfo(sceneId);
  const bookId = bookIdOfScene(sceneId);
  let rp = null;
  let model = '';
  let phase = 'generate';
  let genText = '';
  let finalText = '';

  try {
    // 1. Контекст + промпты.
    const references = listReferenceScenes(sceneId);
    const characters = listSceneCharacters(sceneId);
    const mentions = [
      ...references.map((r) => ({ type: 'scene', id: r.id, name: r.title })),
      ...characters.map((c) => ({ type: 'character', id: c.id, name: c.name }))
    ];
    const ctx = contextRepo.buildBookContext(bookId, { mentions, recentScenes: 2 });
    const styleBody = buildStyleSection(req.styleId, bookId);
    const messages = buildGenerateMessages({ ctx, styleBody, scene, chapter, comment: req.comment });

    // 2. Провайдер и модель.
    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);

    // 3. Фаза «генерация».
    sendToWindow('gen:phase', { requestId, phase: 'generate' });
    const res1 = await providers.chatStream(
      {
        provider: rp.provider,
        apiKey: rp.apiKey,
        baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
        model,
        messages,
        reasoningLevel: rp.cfg.reasoning_level,
        signal: ctrl.signal
      },
      (delta) => {
        genText += delta;
        sendToWindow('gen:chunk', { requestId, delta });
      }
    );
    genText = res1.content || genText;

    // 4. Фаза «очеловечить» (по тумблеру).
    let humanized = '';
    const wantHumanize = Boolean(req.humanize) && genText.trim();
    if (wantHumanize) {
      phase = 'humanize';
      sendToWindow('gen:phase', { requestId, phase: 'humanize' });
      const humMessages = [
        { role: 'system', content: ctx.systemPrompt },
        {
          // WP7 (ТЗ 5.1.14): промпт очеловечивания — редактируемый 'humanize'.
          role: 'user',
          content: promptsRepo.render('humanize', { текст: genText })
        }
      ];
      const res2 = await providers.chatStream(
        {
          provider: rp.provider,
          apiKey: rp.apiKey,
          baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
          model,
          messages: humMessages,
          reasoningLevel: rp.cfg.reasoning_level,
          signal: ctrl.signal
        },
        (delta) => {
          humanized += delta;
          sendToWindow('gen:chunk', { requestId, delta });
        }
      );
      humanized = res2.content || humanized;
    }
    finalText = (humanized.trim() ? humanized : genText).trim();

    // 5. Сохранение в сцену + usage + done.
    let saved = false;
    if (finalText) {
      saveGeneratedToScene(sceneId, finalText);
      saved = true;
    }
    settings.logUsage({
      bookId,
      subsystem: 'scene_generation',
      provider: rp.provider,
      model,
      promptTokens: res1.promptTokens ?? providers.estimateTokens(messages.map((m) => m.content).join('\n')),
      completionTokens:
        res1.completionTokens ?? providers.estimateTokens(wantHumanize ? humanized || genText : genText),
      ok: true
    });
    sendToWindow('gen:done', { requestId, kind: 'scene_generation', sceneId, text: finalText, saved, stopped: false });
  } catch (e) {
    const aborted = ctrl.signal.aborted || /abort/i.test(String((e && e.message) || ''));
    // Лучший доступный текст: фаза humanize могла оборваться — берём результат генерации.
    const best = (finalText || (phase === 'humanize' ? genText : finalText) || genText).trim();
    if (aborted && best) {
      try {
        saveGeneratedToScene(sceneId, best, 'Прерванная генерация сцены');
        settings.logUsage({
          bookId: bookIdOfScene(sceneId),
          subsystem: 'scene_generation',
          provider: (rp && rp.provider) || 'openrouter',
          model: model || '',
          promptTokens: 0,
          completionTokens: providers.estimateTokens(best),
          ok: true
        });
        sendToWindow('gen:done', {
          requestId,
          kind: 'scene_generation',
          sceneId,
          text: best,
          saved: true,
          stopped: true
        });
        return;
      } catch (saveErr) {
        console.warn('Генерация: не удалось сохранить частичный результат:', saveErr);
      }
    }
    if (aborted) {
      sendToWindow('gen:done', {
        requestId,
        kind: 'scene_generation',
        sceneId,
        text: '',
        saved: false,
        stopped: true
      });
      return;
    }
    settings.logUsage({
      bookId: bookId || null,
      subsystem: 'scene_generation',
      provider: (rp && rp.provider) || 'openrouter',
      model: model || '',
      promptTokens: 0,
      completionTokens: 0,
      ok: false
    });
    sendToWindow('gen:error', {
      requestId,
      error: String((e && e.message) || 'Ошибка генерации')
    });
  } finally {
    activeStreams.delete(requestId);
  }
}

function stopGeneration(requestId) {
  const ctrl = activeStreams.get(String(requestId));
  if (ctrl) ctrl.abort();
  return { stopped: Boolean(ctrl) };
}

// --- Анализ стиля по отрывку (ТЗ 5.1.7) ------------------------------------------

function startStyleAnalysis(_event, req) {
  requireReady();
  const bookId = Number(req && req.bookId);
  if (!bookId) throw new Error('Не указана книга');
  const text = String((req && req.text) || '').trim();
  if (!text) throw new Error('Вставьте отрывок для анализа');
  if (text.length > styles.SAMPLE_MAX_CHARS) {
    throw new Error(`Отрывок слишком длинный: ${text.length} знаков (лимит ${styles.SAMPLE_MAX_CHARS})`);
  }
  const sample = styles.addSample(bookId, text);
  const requestId = nextRequestId();
  const ctrl = new AbortController();
  activeStreams.set(requestId, ctrl);

  runStyleAnalysis(requestId, ctrl, bookId, text, sample.id, req.name).catch((e) => {
    console.warn('Анализ стиля: ошибка:', e);
    sendToWindow('gen:error', { requestId, error: String((e && e.message) || 'Ошибка анализа стиля') });
  });

  return { requestId, started: true };
}

async function runStyleAnalysis(requestId, ctrl, bookId, text, sampleId, name) {
  let rp = null;
  let model = '';
  try {
    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);

    // WP7 (ТЗ 5.1.14): промпты анализа стиля — редактируемые (ТЗ 5.1.7).
    const messages = [
      { role: 'system', content: promptsRepo.render('style_analysis_system') },
      { role: 'user', content: promptsRepo.render('style_analysis_task', { отрывок: text }) }
    ];

    const res = await providers.chatStream(
      {
        provider: rp.provider,
        apiKey: rp.apiKey,
        baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
        model,
        messages,
        reasoningLevel: rp.cfg.reasoning_level,
        signal: ctrl.signal
      },
      (delta) => sendToWindow('gen:chunk', { requestId, delta })
    );

    let finalText = (res.content || '').trim();
    if (!finalText) throw new Error('Анализ стиля не вернул текст');

    // Новый стиль в библиотеке: имя от пользователя либо «Анализ стиля N».
    let title = String(name ?? '').trim();
    if (!title) {
      const count = dbh.prepare('SELECT COUNT(*) AS n FROM style WHERE book_id = ?').get(bookId).n;
      let n = count + 1;
      while (dbh.prepare('SELECT 1 FROM style WHERE book_id = ? AND name = ?').get(bookId, `Анализ стиля ${n}`)) n++;
      title = `Анализ стиля ${n}`;
    }
    const style = styles.createStyle(bookId, title, { promptBody: finalText, sourceSampleId: sampleId });

    settings.logUsage({
      bookId,
      subsystem: 'style_analysis',
      provider: rp.provider,
      model,
      promptTokens: res.promptTokens ?? providers.estimateTokens(messages.map((m) => m.content).join('\n')),
      completionTokens: res.completionTokens ?? providers.estimateTokens(finalText),
      ok: true
    });
    sendToWindow('gen:done', {
      requestId,
      kind: 'style_analysis',
      styleId: style.id,
      text: finalText,
      stopped: false
    });
  } catch (e) {
    const aborted = ctrl.signal.aborted || /abort/i.test(String((e && e.message) || ''));
    settings.logUsage({
      bookId,
      subsystem: 'style_analysis',
      provider: (rp && rp.provider) || 'openrouter',
      model: model || '',
      promptTokens: 0,
      completionTokens: 0,
      ok: false
    });
    if (aborted) {
      sendToWindow('gen:done', { requestId, kind: 'style_analysis', text: '', stopped: true });
    } else {
      sendToWindow('gen:error', {
        requestId,
        error: String((e && e.message) || 'Ошибка анализа стиля')
      });
    }
  } finally {
    activeStreams.delete(requestId);
  }
}

// --- IPC ----------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('gen:start', (event, req) => startGeneration(event, req));
  ipcMain.handle('gen:stop', (_e, requestId) => stopGeneration(requestId));
  ipcMain.handle('gen:context', (_e, sceneId) => contextPreview(sceneId));
  ipcMain.handle('gen:refs', (_e, sceneId) => listReferenceScenes(sceneId));
  ipcMain.handle('gen:refs-set', (_e, sceneId, ids) => setReferenceScenes(sceneId, ids));
  ipcMain.handle('gen:chars', (_e, sceneId) => listSceneCharacters(sceneId));
  ipcMain.handle('gen:chars-set', (_e, sceneId, ids) => setSceneCharacters(sceneId, ids));
  ipcMain.handle('gen:analyze-style', (event, req) => startStyleAnalysis(event, req));
}

module.exports = {
  configure,
  registerIpc,
  startGeneration,
  stopGeneration,
  contextPreview,
  listReferenceScenes,
  setReferenceScenes,
  listSceneCharacters,
  setSceneCharacters,
  startStyleAnalysis,
  COMMENT_MAX_CHARS
};