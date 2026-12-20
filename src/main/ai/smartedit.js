'use strict';
// ============================================================================
// Ум-редактирование — WP7 (ТЗ 5.1.9).
//
// Операции над выделенным фрагментом текста в редакторе:
//   rewrite   — переписать;
//   shorten   — сократить;
//   continue  — продолжить;
//   improve   — улучшить;
//   check     — проверка (правки прямо в тексте).
//
// Промпт каждой операции берётся из хранилища промптов (ключи edit_*,
// ТЗ 5.1.14), поэтому все пять операций настраиваются пользователем.
//
// Поток («smart:start»):
//   1. валидация (операция,fragment ≤ SELECT_MAX_CHARS);
//   2. провайдер и модель — как в генерации (resolveChatProvider + фолбэк
//      списка моделей Ollama);
//   3. стриминг: чанк → событие 'smart:chunk' {requestId, delta};
//   4. результат → 'smart:done' {requestId, op, text, stopped};
//      ошибка → 'smart:error' {requestId, error};
//   5. остановка («smart:stop»): частичный результат приходит в 'smart:done'
//      с stopped=true; usage пишется в ai_usage (subsystem 'smart_edit').
//
// Сцену основной процесс НЕ сохраняет: результат вставляет и сохраняет
// редактор (со снимками версий) — так страховочный снимок и снимок результата
// остаются в одной транзакции пользовательского потока.
//
// Модуль не зависит от Electron.
// ============================================================================

const providers = require('./providers');
const settings = require('./settings');
const promptsRepo = require('../prompts');
const structure = require('../structure');
const aiCore = require('./index');

/** Операция → ключ шаблона в хранилище промптов. */
const OPS = {
  rewrite: 'edit_rewrite',
  shorten: 'edit_shorten',
  continue: 'edit_continue',
  improve: 'edit_improve',
  check: 'edit_check'
};

/** Лимит выделенного фрагмента (знаков). */
const SELECT_MAX_CHARS = 40000;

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
  if (!dbh) throw new Error('AI-редактирование ещё не настроено (smartedit.configure)');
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
  return `edit-${Date.now()}-${reqCounter}`;
}

function bookIdOfScene(sceneId) {
  const row = dbh
    .prepare(
      `SELECT c.book_id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE s.id = ?`
    )
    .get(Number(sceneId));
  return row ? row.book_id : null;
}

/** Модель с фолбэком Ollama (как в генерации). */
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

async function runEdit(requestId, ctrl, sceneId, op, text) {
  let rp = null;
  let model = '';
  let partial = '';
  const bookId = bookIdOfScene(sceneId);
  try {
    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);

    const content = promptsRepo.render(OPS[op], { текст: text });
    const messages = [{ role: 'user', content }];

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
      (delta) => {
        partial += delta;
        sendToWindow('smart:chunk', { requestId, delta });
      }
    );

    const finalText = (res.content || partial || '').trim();
    if (!finalText) throw new Error('Модель не вернула текст');

    settings.logUsage({
      bookId,
      subsystem: 'smart_edit',
      provider: rp.provider,
      model,
      promptTokens: res.promptTokens ?? providers.estimateTokens(content),
      completionTokens: res.completionTokens ?? providers.estimateTokens(finalText),
      ok: true
    });
    sendToWindow('smart:done', { requestId, op, text: finalText, stopped: false });
  } catch (e) {
    const aborted = ctrl.signal.aborted || /abort/i.test(String((e && e.message) || ''));
    settings.logUsage({
      bookId,
      subsystem: 'smart_edit',
      provider: (rp && rp.provider) || 'openrouter',
      model: model || '',
      promptTokens: 0,
      completionTokens: 0,
      ok: !aborted ? false : true
    });
    if (aborted) {
      // частичный результат — пользователю на решение (принять/отбросить)
      sendToWindow('smart:done', { requestId, op, text: partial.trim(), stopped: true });
    } else {
      sendToWindow('smart:error', {
        requestId,
        error: String((e && e.message) || 'Ошибка AI-редактирования')
      });
    }
  } finally {
    activeStreams.delete(requestId);
  }
}

/**
 * Запуск ум-редактирования. req: {sceneId, op, text}. Возвращает {requestId}.
 */
function startEdit(_event, req) {
  requireReady();
  const op = String((req && req.op) || '');
  if (!OPS[op]) throw new Error(`Неизвестная операция AI-редактирования: ${op}`);
  const sceneId = Number(req && req.sceneId);
  if (!sceneId) throw new Error('Не выбрана сцена для AI-редактирования');
  const text = String((req && req.text) || '');
  if (!text.trim()) throw new Error('Выделение пусто — нечего редактировать');
  if (text.length > SELECT_MAX_CHARS) {
    throw new Error(
      `Выделение слишком длинное: ${text.length} знаков (лимит ${SELECT_MAX_CHARS})`
    );
  }
  // Сцена должна существовать (bookId нужен для учёта токенов).
  structure.getScene(sceneId);

  const requestId = nextRequestId();
  const ctrl = new AbortController();
  activeStreams.set(requestId, ctrl);

  runEdit(requestId, ctrl, sceneId, op, text).catch((e) => {
    console.warn('AI-редактирование: ошибка:', e);
    sendToWindow('smart:error', {
      requestId,
      error: String((e && e.message) || 'Ошибка ум-редактирования')
    });
  });

  return { requestId, started: true };
}

function stopEdit(requestId) {
  const ctrl = activeStreams.get(String(requestId));
  if (!ctrl) return { stopped: false };
  ctrl.abort();
  return { stopped: true };
}

// --- IPC ----------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('smart:start', (event, req) => startEdit(event, req));
  ipcMain.handle('smart:stop', (_e, requestId) => stopEdit(requestId));
}

module.exports = {
  configure,
  registerIpc,
  startEdit,
  stopEdit,
  OPS,
  SELECT_MAX_CHARS
};