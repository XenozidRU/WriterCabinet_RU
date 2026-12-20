'use strict';
// ============================================================================
// Мастер подготовки озвучки — WP17 (план фазы 3 §3, ТЗ 5.3).
//
// Три шага (вкладка «Озвучка» книги, по образцу мастера «Импорт»):
//   Шаг 1. Выбор персонажей книги для озвучки (мультивыбор; голоса задаются
//          на вкладке «Персонажи и связи» — WP16). Сохраняется в meta.
//   Шаг 2. Нарезка главы: ИИ разбивает текст главы на сегменты
//          «повествование/диалог» с говорящим (промпт реестра 'narration_tag',
//          строгий JSON + толерантный разбор + одна повторная попытка).
//          Результат — черновик в meta; в базу (audio_segment) запись только
//          после явного подтверждения автора (решение №15, как в импорте).
//   Шаг 3. Группировка записанных сегментов под лимит модели TTS
//          (по умолчанию ~10 000 символов на запрос — eleven-multilingual).
//          Группы сохраняются в meta; генерация — WP18.
//
// Длинный текст главы режется на фрагменты по границам сцен (≤ CHUNK_MAX
// знаков на запрос, как выделение в ум-редактировании); прогресс — событием
// 'narration:progress'. Ошибка/остановка — 'narration:error'.
// Расход пишется в ai_usage (subsystem 'narration', схема v6).
//
// Модуль не зависит от Electron.
// ============================================================================

const providers = require('./ai/providers');
const settings = require('./ai/settings');
const promptsRepo = require('./prompts');
const charactersRepo = require('./characters');
const aiCore = require('./ai/index');
const { extractJson } = require('./ai/sync'); // единая реализация толерантного разбора

/** Лимит текста одного запроса к модели (знаков) — как SCENE_MAX_CHARS в sync. */
const CHUNK_MAX = 40000;
/** Максимальная длина сегмента (знаков): чуть ниже лимита audio.MAX_TEXT. */
const SEGMENT_MAX = 90000;
/** Лимит группировки по умолчанию (символов на запрос TTS; eleven-multilingual — ~10 000). */
const GROUP_LIMIT_DEFAULT = 10000;
const GROUP_LIMIT_MIN = 1000;
const GROUP_LIMIT_MAX = 100000;
/** Журнал: сколько записей хранить на книгу. */
const JOURNAL_LIMIT = 150;

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** () => BrowserWindow | null */
let getWindow = null;
/** Адрес Ollama (переопределяется в тестах). */
let ollamaBaseUrl = null;
/** Активные стримы: requestId -> AbortController. */
const activeStreams = new Map();
/** Активные нарезки: `${bookId}:${chapterId}` -> requestId (одна на глава). */
const chapterActive = new Map();
let reqCounter = 0;

function configure({ db, windowGetter, ollamaBaseUrl: baseUrl }) {
  dbh = db;
  getWindow = windowGetter || null;
  ollamaBaseUrl = baseUrl || null;
}

function requireReady() {
  if (!dbh) throw new Error('Мастер озвучки ещё не настроен (narration.configure)');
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
  return `narration-${Date.now()}-${reqCounter}`;
}

function normStr(v, max = 4000) {
  const s = String(v ?? '').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function requireBook(bookId) {
  const bid = Number(bookId);
  if (!Number.isFinite(bid) || !dbh.prepare('SELECT id FROM book WHERE id = ?').get(bid)) {
    throw new Error('Книга не найдена');
  }
  return bid;
}

function requireChapter(bid, chapterId) {
  const cid = Number(chapterId);
  const ch = dbh
    .prepare('SELECT c.id, c.title, c.book_id, a.name AS act_name FROM chapter c JOIN act a ON a.id = c.act_id WHERE c.id = ?')
    .get(cid);
  if (!ch) throw new Error('Глава не найдена');
  if (ch.book_id !== bid) throw new Error('Глава не принадлежит книге');
  return ch;
}

// --- meta: состояние мастера ---------------------------------------------------------------

const charsKey = (bid) => `narration.chars.${bid}`;
const draftKey = (bid, cid) => `narration.draft.${bid}.${cid}`;
const journalKey = (bid) => `narration.log.${bid}`;
const groupsKey = (bid) => `narration.groups.${bid}`;

function metaGet(key) {
  const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function metaSet(key, value) {
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function readJson(key, fallback) {
  const raw = metaGet(key);
  if (raw == null) return fallback;
  try {
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

/** Журнал шагов мастера (новые записи сверху). */
function journal(bid, text, level = 'info') {
  const entries = readJson(journalKey(bid), []);
  entries.unshift({ at: new Date().toISOString(), text: normStr(text, 500), level });
  if (entries.length > JOURNAL_LIMIT) entries.length = JOURNAL_LIMIT;
  metaSet(journalKey(bid), JSON.stringify(entries));
}

function readDraft(bid, cid) {
  return readJson(draftKey(bid, cid), null);
}

// --- Шаг 1: персонажи для озвучки ----------------------------------------------------------

function getSelectedCharacterIds(bid) {
  const arr = readJson(charsKey(bid), []);
  return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isFinite(n)) : [];
}

function setCharacters(_event, bookId, ids) {
  requireReady();
  const bid = requireBook(bookId);
  const wanted = Array.isArray(ids) ? ids.map(Number).filter((n) => Number.isFinite(n)) : [];
  // Валидация: каждый id — персонаж этой книги.
  const valid = new Set(
    dbh.prepare('SELECT id FROM character WHERE book_id = ?').all(bid).map((r) => r.id)
  );
  const bad = wanted.filter((id) => !valid.has(id));
  if (bad.length) throw new Error('В списке есть персонажи, не принадлежащие книге');
  const uniq = [...new Set(wanted)];
  metaSet(charsKey(bid), JSON.stringify(uniq));
  journal(bid, uniq.length
    ? `Шаг 1: для озвучки выбрано персонажей: ${uniq.length}`
    : 'Шаг 1: выбор персонажей очищен (будут использованы все персонажи книги)', 'info');
  return { count: uniq.length, ids: uniq };
}

// --- Шаг 2: нарезка главы (ИИ) ------------------------------------------------------------

/** Текст главы = конкатенация сцен (как в импорте, import.js). */
function chapterText(chapterId) {
  const rows = dbh
    .prepare('SELECT content_text FROM scene WHERE chapter_id = ? ORDER BY sort_order, id')
    .all(Number(chapterId));
  return rows.map((r) => String(r.content_text || '')).filter((t) => t.trim());
}

/**
 * Разбивка списка текстов сцен на фрагменты ≤ max знаков: сначала по границам
 * сцен; одна слишком длинная сцена режется по границам абзацев (пустая строка),
 * при необходимости — жёстко по max знаков.
 * @param {string[]} sceneTexts
 * @param {number} max
 * @returns {string[]}
 */
function splitIntoChunks(sceneTexts, max) {
  const texts = sceneTexts.map((t) => String(t || '').trim()).filter(Boolean);
  const total = texts.reduce((n, t) => n + t.length + 2, 0);
  if (!texts.length) return [];
  if (total <= max) return [texts.join('\n\n')];

  const chunks = [];
  let cur = [];
  let curLen = 0;
  const flush = () => {
    if (cur.length) chunks.push(cur.join('\n\n'));
    cur = [];
    curLen = 0;
  };
  const pushPiece = (piece) => {
    if (curLen + piece.length > max && cur.length) flush();
    cur.push(piece);
    curLen += piece.length + 2;
  };

  for (const t of texts) {
    if (t.length <= max) {
      pushPiece(t);
      continue;
    }
    // Длинная сцена: абзацы, затем жёсткая резка.
    flush();
    for (const para of t.split(/\n\s*\n/)) {
      const pt = para.trim();
      if (!pt) continue;
      if (pt.length <= max) {
        pushPiece(pt);
      } else {
        for (let i = 0; i < pt.length; i += max) pushPiece(pt.slice(i, i + max));
      }
    }
  }
  flush();
  return chunks;
}

/** Имя(lower) → персонаж книги; для распознавания говорящих. */
function buildCharMap(bid) {
  const chars = charactersRepo.listCharacters(bid);
  const map = new Map();
  for (const c of chars) map.set(String(c.name).trim().toLowerCase(), c);
  return map;
}

/** Список персонажей для промпта (выбранные на шаге 1 либо все персонажи книги). */
function buildCharacterList(bid) {
  const selected = getSelectedCharacterIds(bid);
  const chars = charactersRepo.listCharacters(bid);
  const pool = selected.length ? chars.filter((c) => selected.includes(c.id)) : chars;
  if (!pool.length) return '(персонажи не заданы)';
  return pool.map((c) => `- ${c.name}${c.role ? ` (${String(c.role).trim()})` : ''}`).join('\n');
}

/**
 * Нормализация ответа модели: сегменты приводятся к виду для черновика.
 * Неизвестный тип → 'narration' (+предупреждение); диалог с неизвестным
 * говорящим остаётся диалогом без персонажа (+предупреждение); пустые
 * сегменты отбрасываются.
 * @param {object} raw распознанный JSON-ответ модели
 * @param {Map<string, object>} charMap
 */
function normalizeSegments(raw, charMap) {
  const warnings = [];
  const arr = Array.isArray(raw && raw.segments) ? raw.segments : [];
  const out = [];
  const seenWarn = new Set();
  const warn = (msg) => {
    if (!seenWarn.has(msg)) {
      seenWarn.add(msg);
      warnings.push(msg);
    }
  };
  for (const s of arr) {
    let text = normStr(s && s.text, SEGMENT_MAX).trim();
    if (!text) continue;
    if (text.length > SEGMENT_MAX) {
      text = text.slice(0, SEGMENT_MAX);
      warn('Слишком длинный сегмент обрезан до допустимой длины');
    }
    const kindRaw = s && s.kind;
    let kind = kindRaw === 'dialogue' ? 'dialogue' : 'narration';
    if (kindRaw != null && kindRaw !== 'narration' && kindRaw !== 'dialogue') {
      warn('Неизвестный тип сегмента — отнесён к повествованию');
    }
    let characterId = null;
    let voiceId = null;
    let voiceName = '';
    let characterName = null;
    if (kind === 'dialogue') {
      const name = normStr(s && s.character, 200).trim();
      if (!name) {
        warn('Есть реплика без указания говорящего — назначьте персонажа вручную');
      } else {
        const ch = charMap.get(name.toLowerCase());
        if (ch) {
          characterId = ch.id;
          characterName = ch.name;
          voiceId = ch.voice_id != null ? ch.voice_id : null;
          voiceName = String(ch.voice_name || '');
        } else {
          characterName = name;
          warn(`Неизвестный персонаж в диалоге: «${name}» — сегмент останется без персонажа`);
        }
      }
    }
    out.push({ kind, text, character: characterName, characterId, voiceId, voiceName });
  }
  return { segments: out, warnings };
}

/** Слияние соседних сегментов одного типа и говорящего. */
function mergeSegments(segs) {
  const out = [];
  for (const s of segs) {
    const prev = out[out.length - 1];
    if (prev && prev.kind === s.kind && prev.characterId === s.characterId) {
      prev.text = `${prev.text}\n${s.text}`;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** Модель с фолбэком Ollama (как в ум-редактировании и синхронизации). */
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

const RETRY_HINT =
  'Твой ответ не распознан как JSON. Верни СТРОГО JSON-объект вида ' +
  '{"segments":[{"kind":"narration","text":"...","character":null},' +
  '{"kind":"dialogue","text":"...","character":"Имя"}]} — ' +
  'без markdown-ограждения, без пояснений и без текста до или после JSON.';

async function runTag(requestId, ctrl, bid, cid) {
  let rp = null;
  let model = '';
  let usageLogged = false;
  try {
    const ch = requireChapter(bid, cid);
    const sceneTexts = chapterText(cid);
    const fullText = sceneTexts.join('\n\n');
    if (!fullText.trim()) throw new Error('Глава пуста — сначала напишите текст сцены');

    const chunks = splitIntoChunks(sceneTexts, CHUNK_MAX);
    if (!chunks.length) throw new Error('Текст главы пуст');
    const charList = buildCharacterList(bid);
    const charMap = buildCharMap(bid);

    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);

    const streamOpts = {
      provider: rp.provider,
      apiKey: rp.apiKey,
      baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
      model,
      reasoningLevel: rp.cfg.reasoning_level,
      signal: ctrl.signal
    };
    const logAttempt = (res, ok, chunkText) => {
      settings.logUsage({
        bookId: bid,
        subsystem: 'narration',
        provider: rp.provider,
        model,
        promptTokens: res.promptTokens ?? providers.estimateTokens(chunkText),
        completionTokens: res.completionTokens ?? providers.estimateTokens(res.content || ''),
        ok
      });
      usageLogged = true;
    };

    const allSegments = [];
    const warnings = [];
    for (let i = 0; i < chunks.length; i++) {
      if (ctrl.signal.aborted) throw new Error('Остановлено');
      sendToWindow('narration:progress', {
        requestId,
        bookId: bid,
        chapterId: cid,
        phase: 'chunk',
        current: i + 1,
        total: chunks.length,
        message:
          chunks.length > 1
            ? `Анализирую фрагмент ${i + 1} из ${chunks.length}…`
            : 'Анализирую текст главы…'
      });

      const task = promptsRepo.render('narration_tag', {
        'текст главы': chunks[i],
        персонажи: charList
      });
      let messages = [{ role: 'user', content: task }];

      // Попытка 1.
      let res = await providers.chatStream({ ...streamOpts, messages }, () => {});
      let raw = extractJson(res.content);
      logAttempt(res, !!raw, task);

      // Попытка 2: при неразборчивом ответе — одна с уточнением.
      if (!raw) {
        messages = [
          ...messages,
          { role: 'assistant', content: String(res.content || '').slice(0, 4000) },
          { role: 'user', content: RETRY_HINT }
        ];
        res = await providers.chatStream({ ...streamOpts, messages }, () => {});
        raw = extractJson(res.content);
        logAttempt(res, !!raw, RETRY_HINT);
        if (!raw) {
          throw new Error(
            `Модель не вернула корректный JSON-ответ (фрагмент ${i + 1} из ${chunks.length}) — попробуй ещё раз`
          );
        }
      }

      const part = normalizeSegments(raw, charMap);
      allSegments.push(...part.segments);
      warnings.push(...part.warnings);
    }

    const merged = mergeSegments(allSegments);
    if (!merged.length) throw new Error('Модель не вернула ни одного сегмента — попробуй ещё раз');

    const draft = {
      createdAt: new Date().toISOString(),
      appliedAt: null,
      sourceChars: fullText.length,
      chunks: chunks.length,
      segments: merged,
      warnings: [...new Set(warnings)]
    };
    metaSet(draftKey(bid, cid), JSON.stringify(draft));
    journal(
      bid,
      `Шаг 2: глава «${ch.title}» — нарезка готова: ${merged.length} сегментов` +
        (chunks.length > 1 ? ` (${chunks.length} фрагмента)` : '') +
        (draft.warnings.length ? `, предупреждений: ${draft.warnings.length}` : ''),
      'info'
    );
    sendToWindow('narration:tagged', {
      requestId,
      bookId: bid,
      chapterId: cid,
      segments: merged,
      warnings: draft.warnings
    });
  } catch (e) {
    const aborted = ctrl.signal.aborted || /остановлено|abort/i.test(String((e && e.message) || ''));
    if (!usageLogged) {
      // Остановка пользователем — не сбой учёта (как в ум-редактировании).
      settings.logUsage({
        bookId: bid,
        subsystem: 'narration',
        provider: (rp && rp.provider) || 'openrouter',
        model: model || '',
        promptTokens: 0,
        completionTokens: 0,
        ok: aborted ? true : false
      });
    }
    if (aborted) {
      sendToWindow('narration:error', {
        requestId,
        bookId: bid,
        chapterId: cid,
        error: 'Нарезка остановлена',
        stopped: true
      });
      journal(bid, `Шаг 2: нарезка главы остановлена`, 'warn');
    } else {
      sendToWindow('narration:error', {
        requestId,
        bookId: bid,
        chapterId: cid,
        error: String((e && e.message) || 'Ошибка нарезки')
      });
      journal(bid, `Шаг 2: ошибка нарезки: ${String((e && e.message) || 'неизвестная ошибка')}`, 'error');
    }
  } finally {
    activeStreams.delete(requestId);
    chapterActive.delete(`${bid}:${cid}`);
  }
}

/**
 * Запуск нарезки главы. Возвращает {requestId, started}. Сегменты придут
 * событием 'narration:tagged'; в базу ничего не записывается до подтверждения.
 */
function startTag(_event, bookId, chapterId) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  const key = `${bid}:${ch.id}`;
  if (chapterActive.has(key)) {
    throw new Error('Нарезка этой главы уже выполняется — дождитесь окончания или остановите');
  }
  const sceneTexts = chapterText(ch.id);
  if (!sceneTexts.join('\n\n').trim()) {
    throw new Error('Глава пуста — сначала напишите текст сцены');
  }

  const requestId = nextRequestId();
  const ctrl = new AbortController();
  activeStreams.set(requestId, ctrl);
  chapterActive.set(key, requestId);

  journal(bid, `Шаг 2: начата нарезка главы «${ch.title}»`, 'info');
  runTag(requestId, ctrl, bid, ch.id).catch((e) => {
    console.warn('Нарезка озвучки: ошибка:', e);
    sendToWindow('narration:error', {
      requestId,
      bookId: bid,
      chapterId: ch.id,
      error: String((e && e.message) || 'Ошибка нарезки')
    });
  });

  return { requestId, started: true };
}

function stopTag(requestId) {
  const ctrl = activeStreams.get(String(requestId));
  if (!ctrl) return { stopped: false };
  ctrl.abort();
  return { stopped: true };
}

// --- Шаг 2 (применение): запись сегментов в книгу ------------------------------------------

/**
 * Записать черновик нарезки в audio_segment главы (после подтверждения автора).
 * Существующие сегменты главы заменяются. ids — индексы сегментов черновика
 * (частичное применение); без ids записываются все.
 * @returns {{applied: number, replaced: number}}
 */
function applyTags(_event, bookId, chapterId, ids) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  const draft = readDraft(bid, ch.id);
  if (!draft || !Array.isArray(draft.segments)) {
    throw new Error('Черновик нарезки не найден — выполните нарезку главы заново');
  }
  let chosen = draft.segments;
  if (Array.isArray(ids) && ids.length) {
    const wanted = new Set(ids.map(Number).filter((n) => Number.isFinite(n)));
    chosen = draft.segments.filter((_, i) => wanted.has(i));
    if (!chosen.length) throw new Error('Не выбрано ни одного сегмента');
  }
  if (!chosen.length) throw new Error('В черновике нет сегментов');

  const existing = dbh
    .prepare('SELECT COUNT(*) AS c FROM audio_segment WHERE chapter_id = ?')
    .get(ch.id).c;

  const ins = dbh.prepare(
    `INSERT INTO audio_segment (book_id, chapter_id, sort_order, kind, character_id, text, voice_id, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')`
  );
  dbh.exec('BEGIN');
  try {
    dbh.prepare('DELETE FROM audio_segment WHERE chapter_id = ?').run(ch.id);
    chosen.forEach((s, i) => {
      let characterId = s.characterId != null ? Number(s.characterId) : null;
      let voiceId = null;
      if (characterId != null) {
        // Персонаж мог быть удалён с нарезки — проверяем при записи.
        const chr = dbh.prepare('SELECT id, voice_id FROM character WHERE id = ?').get(characterId);
        if (chr) {
          characterId = chr.id;
          voiceId = chr.voice_id != null ? chr.voice_id : null;
        } else {
          characterId = null;
        }
      }
      ins.run(
        bid,
        ch.id,
        i,
        s.kind === 'dialogue' ? 'dialogue' : 'narration',
        characterId,
        String(s.text || ''),
        voiceId
      );
    });
    dbh.exec('COMMIT');
  } catch (e) {
    try { dbh.exec('ROLLBACK'); } catch { /* транзакция могла уже откатиться */ }
    throw new Error(`Запись сегментов не удалась: ${e.message}`);
  }

  draft.appliedAt = new Date().toISOString();
  metaSet(draftKey(bid, ch.id), JSON.stringify(draft));
  journal(
    bid,
    `Шаг 2: глава «${ch.title}» — записано сегментов: ${chosen.length}` +
      (existing ? ` (заменено прежних: ${existing})` : ''),
    'info'
  );
  return { applied: chosen.length, replaced: existing };
}

/** Удалить все сегменты главы (пересмотр нарезки; подтверждение — в интерфейсе). */
function clearSegments(_event, bookId, chapterId) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  const info = dbh.prepare('DELETE FROM audio_segment WHERE chapter_id = ?').run(ch.id);
  journal(
    bid,
    `Шаг 2: глава «${ch.title}» — сегменты удалены (${info.changes})`,
    'warn'
  );
  return { deleted: info.changes };
}

// --- Шаг 3: группировка сегментов под лимит модели -------------------------------------------

function normalizeLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return GROUP_LIMIT_DEFAULT;
  return Math.min(GROUP_LIMIT_MAX, Math.max(GROUP_LIMIT_MIN, Math.round(n)));
}

/**
 * Собрать группы сегментов выбранных глав под лимит символов на запрос TTS.
 * Группы не пересекают границу глав; сегмент длиннее лимита — отдельная группа
 * (с предупреждением). Результат сохраняется в meta (для WP18 — генерации).
 * @returns {{limit: number, groups: object[], warnings: string[]}}
 */
function buildGroups(_event, bookId, chapterIds, limit) {
  requireReady();
  const bid = requireBook(bookId);
  const lim = normalizeLimit(limit);

  let chapters;
  if (Array.isArray(chapterIds) && chapterIds.length) {
    const ids = [...new Set(chapterIds.map(Number).filter((n) => Number.isFinite(n)))];
    if (!ids.length) throw new Error('Не выбрана ни одна глава');
    const ph = ids.map(() => '?').join(',');
    chapters = dbh
      .prepare(
        `SELECT c.id, c.title FROM chapter c WHERE c.book_id = ? AND c.id IN (${ph}) ORDER BY c.sort_order, c.id`
      )
      .all(bid, ...ids);
    const found = new Set(chapters.map((c) => c.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new Error('Некоторые главы не найдены в книге');
  } else {
    chapters = dbh
      .prepare('SELECT c.id, c.title FROM chapter c WHERE c.book_id = ? ORDER BY c.sort_order, c.id')
      .all(bid);
  }

  const warnings = [];
  const groups = [];
  let totalSegments = 0;
  for (const ch of chapters) {
    const segs = dbh
      .prepare('SELECT id, text FROM audio_segment WHERE chapter_id = ? ORDER BY sort_order, id')
      .all(ch.id);
    totalSegments += segs.length;
    let group = null;
    const flush = () => {
      if (group && group.segmentIds.length) {
        groups.push({
          index: groups.length + 1,
          chapterId: ch.id,
          chapterTitle: ch.title,
          segmentIds: group.segmentIds,
          chars: group.chars,
          oversized: !!group.oversized
        });
      }
      group = null;
    };
    for (const s of segs) {
      const len = String(s.text || '').length;
      if (len > lim) {
        flush();
        groups.push({
          index: groups.length + 1,
          chapterId: ch.id,
          chapterTitle: ch.title,
          segmentIds: [s.id],
          chars: len,
          oversized: true
        });
        warnings.push(
          `Сегмент №${s.id} главы «${ch.title}» длиннее лимита (${len} > ${lim}) — вынесен в отдельную группу`
        );
        continue;
      }
      if (!group) group = { segmentIds: [], chars: 0, oversized: false };
      if (group.chars + len > lim) flush(), (group = { segmentIds: [], chars: 0, oversized: false });
      group.segmentIds.push(s.id);
      group.chars += len;
    }
    flush();
  }

  if (!totalSegments) {
    throw new Error('В выбранных главах нет записанных сегментов — сначала выполните шаг 2');
  }

  const payload = {
    createdAt: new Date().toISOString(),
    limit: lim,
    groups,
    warnings
  };
  metaSet(groupsKey(bid), JSON.stringify(payload));
  journal(
    bid,
    `Шаг 3: собрано групп: ${groups.length} (лимит ${lim} знаков, сегментов: ${totalSegments})`,
    'info'
  );
  return { limit: lim, groups, warnings };
}

// --- Состояние мастера для интерфейса -------------------------------------------------------

/** Черновик нарезки главы (полный: сегменты + предупреждения) или null. */
function getDraft(_event, bookId, chapterId) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  return readDraft(bid, ch.id);
}

function getState(_event, bookId) {
  requireReady();
  const bid = requireBook(bookId);

  const characters = charactersRepo.listCharacters(bid).map((c) => ({
    id: c.id,
    name: c.name,
    role: c.role || '',
    voice_id: c.voice_id != null ? c.voice_id : null,
    voice_name: String(c.voice_name || '')
  }));

  const chapters = dbh
    .prepare(
      `SELECT c.id, c.title, a.name AS act_name,
              (SELECT COUNT(*) FROM scene WHERE chapter_id = c.id) AS scene_count,
              (SELECT COALESCE(SUM(LENGTH(content_text)), 0) FROM scene WHERE chapter_id = c.id) AS char_count,
              (SELECT COUNT(*) FROM audio_segment WHERE chapter_id = c.id) AS segment_count
         FROM chapter c JOIN act a ON a.id = c.act_id
        WHERE c.book_id = ?
        ORDER BY c.sort_order, c.id`
    )
    .all(bid)
    .map((ch) => {
      const d = readDraft(bid, ch.id);
      return {
        ...ch,
        draft: d
          ? {
              createdAt: d.createdAt,
              appliedAt: d.appliedAt ?? null,
              segment_count: Array.isArray(d.segments) ? d.segments.length : 0,
              warnings: Array.isArray(d.warnings) ? d.warnings.length : 0
            }
          : null
      };
    });

  const groupsRaw = readJson(groupsKey(bid), null);
  const groups =
    groupsRaw && Array.isArray(groupsRaw.groups)
      ? { createdAt: groupsRaw.createdAt, limit: groupsRaw.limit, groups: groupsRaw.groups, warnings: groupsRaw.warnings || [] }
      : null;

  return {
    characters,
    selectedCharacterIds: getSelectedCharacterIds(bid),
    chapters,
    journal: readJson(journalKey(bid), []),
    groups,
    limits: {
      groupDefault: GROUP_LIMIT_DEFAULT,
      groupMin: GROUP_LIMIT_MIN,
      groupMax: GROUP_LIMIT_MAX,
      chunkMax: CHUNK_MAX
    }
  };
}

// --- IPC ----------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('narration:state', (_e, bookId) => getState(null, bookId));
  ipcMain.handle('narration:get-draft', (_e, bookId, chapterId) => getDraft(null, bookId, chapterId));
  ipcMain.handle('narration:set-characters', (e, bookId, ids) => setCharacters(e, bookId, ids));
  ipcMain.handle('narration:tag', (e, bookId, chapterId) => startTag(e, bookId, chapterId));
  ipcMain.handle('narration:stop-tag', (_e, requestId) => stopTag(requestId));
  ipcMain.handle('narration:apply-tags', (e, bookId, chapterId, ids) => applyTags(e, bookId, chapterId, ids));
  ipcMain.handle('narration:clear-segments', (e, bookId, chapterId) => clearSegments(e, bookId, chapterId));
  ipcMain.handle('narration:build-groups', (e, bookId, chapterIds, limit) => buildGroups(e, bookId, chapterIds, limit));
}

module.exports = {
  configure,
  registerIpc,
  getState,
  getDraft,
  setCharacters,
  startTag,
  stopTag,
  applyTags,
  clearSegments,
  buildGroups,
  splitIntoChunks,
  normalizeSegments,
  mergeSegments,
  CHUNK_MAX,
  SEGMENT_MAX,
  GROUP_LIMIT_DEFAULT
};