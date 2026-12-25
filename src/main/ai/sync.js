'use strict';
// ============================================================================
// Синхронизация по тексту сцены — WP10 (план фазы 2 §3, ТЗ 5.2).
//
// Сверка текста сцены с базой знаний книги: концепция, основы мира, персонажи,
// их атрибуты, связи, сюжетные линии и ключевые точки. Модель возвращает
// предложения по обновлению в строгом JSON; приложение НЕ записывает ничего
// без явного выбора автора (решение О4).
//
// Поток («sync:start»):
//   1. валидация (сцена существует, текст непустой, ≤ SCENE_MAX_CHARS);
//   2. снимок базы знаний книги (без текстов сцен — сцена и так в запросе);
//   3. провайдер и модель — как в ум-редактировании (resolveChatProvider +
//      фолбэк списка моделей Ollama);
//   4. ответ модели — строгий JSON; толерантный разбор (снять markdown-
//      ограждение, вырезать сбалансированный объект); при неразборчивом
//      ответе — одна повторная попытка с уточнением;
//   5. валидация предложений по текущей базе (персонажи существуют либо
//      создаются в этом же ответе, палитра цветов связей, главы и сюжетные
//      линии ключевых точек существуют, дубли отклоняются);
//   6. событие 'sync:proposal' {requestId, sceneId, proposals, warnings};
//      ошибка → 'sync:error' {requestId, error, stopped?}.
//
// Применение («sync:apply») — только по явному выбору автора:
//   новые сущности создаются; существующие только дополняются (без
//   перезаписи); результат → 'sync:done' {requestId, applied, skipped}.
//
// Остановка («sync:stop»): 'sync:error' с stopped=true, ничего не записывается.
// Расход пишется в ai_usage (subsystem 'sync'); остановка пользователем —
// ok=true (как в ум-редактировании).
//
// Модуль не зависит от Electron.
// ============================================================================

const providers = require('./providers');
const settings = require('./settings');
const promptsRepo = require('../prompts');
const structure = require('../structure');
const charactersRepo = require('../characters');
const aiCore = require('./index');

/** Лимит текста сцены (знаков) — как выделение в ум-редактировании. */
const SCENE_MAX_CHARS = 40000;

/** Палитра цветов связей (справочная; недопустимый цвет → 'neutral'). */
const COLOR_PALETTE = new Set(charactersRepo.RELATION_COLORS || []);

/** Порядок групп: персонажи первыми — к ним ссылаются атрибуты и связи. */
const GROUP_ORDER = ['characters', 'attributes', 'relations', 'plotlines', 'keyPoints'];

/** @type {import('better-sqlite3').Database | null} */
let dbh = null;
/** () => BrowserWindow | null */
let getWindow = null;
/** Адрес Ollama (переопределяется в тестах). */
let ollamaBaseUrl = null;
/** Активные стримы: requestId -> AbortController. */
const activeStreams = new Map();
/** Неприменённые предложения: requestId -> запись (см. rememberProposals). */
const pendingProposals = new Map();
const PENDING_LIMIT = 20;
let reqCounter = 0;

function configure({ db, windowGetter, ollamaBaseUrl: baseUrl }) {
  dbh = db;
  getWindow = windowGetter || null;
  ollamaBaseUrl = baseUrl || null;
}

function requireReady() {
  if (!dbh) throw new Error('Синхронизация ещё не настроена (sync.configure)');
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
  return `sync-${Date.now()}-${reqCounter}`;
}

function bookIdOfScene(sceneId) {
  const row = dbh
    .prepare(`SELECT c.book_id FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE s.id = ?`)
    .get(Number(sceneId));
  return row ? row.book_id : null;
}

/** Модель с фолбэком Ollama (как в ум-редактировании). */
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

// --- Снимок базы знаний ---------------------------------------------------------------

function clip(text, max) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

const CONCEPT_FIELDS = [
  ['genre', 'Жанр'],
  ['audience', 'Целевая аудитория'],
  ['logline', 'Логлайн'],
  ['theme', 'Тема'],
  ['mood', 'Настроение/Тон'],
  ['setting', 'Сеттинг'],
  ['protagonist', 'Протагонист'],
  ['conflict', 'Конфликт/Антагонист']
];

/**
 * Компактный снимок базы знаний книги для запроса синхронизации.
 * В отличие от buildBookContext (он для чата и включает последние сцены),
 * здесь текстов сцен нет — сцена уже передаётся отдельно — зато есть список
 * глав и ключевые точки.
 * @returns {string}
 */
function buildSnapshot(bookId) {
  const sections = [];

  const concept = dbh.prepare('SELECT * FROM concept WHERE book_id = ?').get(bookId);
  if (concept) {
    const lines = CONCEPT_FIELDS.filter(([f]) => String(concept[f] || '').trim()).map(
      ([f, label]) => `- ${label}: ${clip(concept[f], 300)}`
    );
    if (lines.length) sections.push({ name: 'Концепция книги', text: lines.join('\n') });
  }

  // '[v9] Серийная база знаний': общие сущности серии — модель должна
  // дополнять их, а не создавать дубли в книге. Компактно: только названия.
  const snapSeriesId = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bookId)?.series_id ?? null;
  if (snapSeriesId != null) {
    // '[v10] Решение №30': книжная карточка затеняет серийную с тем же именем —
    // в снимке серии перечисляются только сущности без книжной тёзки.
    const shadowChars = new Set(
      dbh.prepare('SELECT name FROM character WHERE book_id = ?').all(bookId).map((r) => normTitle(r.name))
    );
    const shadowEls = new Set(
      dbh.prepare('SELECT title FROM world_element WHERE book_id = ?').all(bookId).map((r) => normTitle(r.title))
    );
    const shadowLines = new Set(
      dbh.prepare('SELECT name FROM plotline WHERE book_id = ?').all(bookId).map((r) => normTitle(r.name))
    );
    const sChars = dbh
      .prepare('SELECT name, role FROM character WHERE series_id = ? ORDER BY sort_order, id')
      .all(snapSeriesId)
      .filter((c) => !shadowChars.has(normTitle(c.name)));
    const sEls = dbh
      .prepare('SELECT title FROM world_element WHERE series_id = ? AND enabled = 1 ORDER BY sort_order, id LIMIT 15')
      .all(snapSeriesId)
      .filter((e) => !shadowEls.has(normTitle(e.title)));
    const sLines = dbh
      .prepare('SELECT name FROM plotline WHERE series_id = ? ORDER BY sort_order, id')
      .all(snapSeriesId)
      .filter((p) => !shadowLines.has(normTitle(p.name)));
    const parts = [];
    if (sChars.length) parts.push(`Персонажи серии: ${sChars.map((c) => c.name + (c.role ? ` (${c.role})` : '')).join(', ')}`);
    if (sEls.length) parts.push(`Мир серии: ${sEls.map((e) => e.title || 'Без названия').join(', ')}`);
    if (sLines.length) parts.push(`Сквозные события цикла: ${sLines.map((p) => p.name || 'Без названия').join(', ')}`);
    if (parts.length) {
      parts.push('Эти сущности уже есть в базе серии — не предлагай их повторно; если нужно дополнить — используй точное имя из списка.');
      sections.push({ name: 'Серийная база знаний (общая для всех книг цикла)', text: parts.join('\n') });
    }
  }

  const worldEls = dbh
    .prepare(
      `SELECT we.title, we.body, wc.name AS category
         FROM world_element we
         LEFT JOIN world_category wc ON wc.id = we.category_id
        WHERE we.book_id = ? AND we.enabled = 1
        ORDER BY we.sort_order, we.id LIMIT 15`
    )
    .all(bookId);
  if (worldEls.length) {
    sections.push({
      name: 'Основы мира',
      text: worldEls
        .map((e) => `- [${e.category || 'Мир'}] ${e.title || 'Без названия'}: ${clip(e.body, 400)}`)
        .join('\n')
    });
  }

  const chars = dbh
    .prepare('SELECT id, name, role, bio FROM character WHERE book_id = ? ORDER BY sort_order, id')
    .all(bookId);
  if (chars.length) {
    const attrStmt = dbh.prepare(
      'SELECT title, body FROM attribute WHERE character_id = ? ORDER BY sort_order, id LIMIT 8'
    );
    const lines = chars.map((c) => {
      let s = `- ${c.name}${c.role ? ` (${c.role})` : ''}${c.bio ? `: ${clip(c.bio, 700)}` : ''}`;
      for (const a of attrStmt.all(c.id)) {
        s += `\n  · ${a.title || 'Атрибут'}: ${clip(a.body, 300)}`;
      }
      return s;
    });
    sections.push({ name: 'Персонажи', text: lines.join('\n') });
  }

  const rels = dbh
    .prepare(
      `SELECT ca.name AS a, cb.name AS b, r.label, r.type
         FROM relationship r
         JOIN character ca ON ca.id = r.from_char_id
         JOIN character cb ON cb.id = r.to_char_id
        WHERE r.book_id = ? LIMIT 40`
    )
    .all(bookId);
  if (rels.length) {
    sections.push({
      name: 'Связи персонажей',
      text: rels.map((r) => `- ${r.a} — ${r.label || r.type || 'связан(а)'} — ${r.b}`).join('\n')
    });
  }

  const pls = dbh
    .prepare('SELECT name, description FROM plotline WHERE book_id = ? ORDER BY sort_order, id')
    .all(bookId);
  if (pls.length) {
    sections.push({
      name: 'События',
      text: pls
        .map((p) => `- ${p.name || 'Без названия'}${p.description ? `: ${clip(p.description, 300)}` : ''}`)
        .join('\n')
    });
  }

  // Список глав (без текстов): названия глав попадают в запрос, иначе модель
  // знает их только через существующие ключевые точки и может промахнуться
  // (наблюдение живого прогона WP10, 22.12.2026).
  const chapters = dbh
    .prepare(
      `SELECT c.title
         FROM chapter c JOIN act a ON a.id = c.act_id
        WHERE c.book_id = ?
        ORDER BY a.sort_order, c.sort_order, c.id LIMIT 60`
    )
    .all(bookId);
  if (chapters.length) {
    sections.push({
      name: 'Главы книги',
      text: chapters.map((c) => `- ${c.title || 'Без названия'}`).join('\n')
    });
  }

  const kps = dbh
    .prepare(
      `SELECT c.title AS chapter, k.title, k.description
         FROM key_point k JOIN chapter c ON c.id = k.chapter_id
        WHERE k.book_id = ? ORDER BY k.id LIMIT 40`
    )
    .all(bookId);
  if (kps.length) {
    sections.push({
      name: 'Ключевые точки',
      text: kps
        .map(
          (k) =>
            `- Глава «${k.chapter || 'Без названия'}»: ${k.title || 'Веха'}${
              k.description ? ` — ${clip(k.description, 300)}` : ''
            }`
        )
        .join('\n')
    });
  }

  if (!sections.length) return '(база знаний пуста)';
  return sections.map((s) => `== ${s.name} ==\n${s.text}`).join('\n\n');
}

// --- Разбор ответа модели --------------------------------------------------------------

/**
 * Починка типичных дефектов JSON-фрагмента в длинных ответах модели (WP-E):
 * висячие запятые перед закрывающими скобками и сырые управляющие символы
 * внутри строковых значений (JSON их запрещает, и JSON.parse падает).
 * Обход учитывает строковые литералы: запятые и управляющие символы внутри
 * них не трогаются. Возвращает новую строку; дефектов нет — исходную.
 * @param {string} src
 * @returns {string}
 */
function repairJsonText(src) {
  const s = String(src || '');
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        esc = false;
        out += ch;
      } else if (ch === '\\') {
        esc = true;
        out += ch;
      } else if (ch === '"') {
        inStr = false;
        out += ch;
      } else if (ch < ' ') {
        // Сырой управляющий символ внутри строки — экранируем.
        if (ch === '\n') out += '\\n';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\t') out += '\\t';
        else out += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      // Висячая запятая: пропускаем, если после пробелов идёт } или ].
      let j = i + 1;
      while (j < s.length && (s[j] === ' ' || s[j] === '\n' || s[j] === '\r' || s[j] === '\t')) j++;
      if (j < s.length && (s[j] === '}' || s[j] === ']')) continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Разбор JSON-объекта из фрагмента с одной попыткой починки (repairJsonText).
 * @param {string} slice
 * @returns {object | null}
 */
function parseObjectSlice(slice) {
  try {
    const obj = JSON.parse(slice);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch {
    /* первый проход не разобрал */
  }
  const repaired = repairJsonText(slice);
  if (repaired !== slice) {
    try {
      const obj = JSON.parse(repaired);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {
      /* починка не помогла */
    }
  }
  return null;
}

/**
 * Толерантное извлечение JSON-объекта из ответа модели: снимает markdown-
 * ограждение, вырезает первый сбалансированный объект (учитывая строки и
 * экранирование кавычек), при неудаче пробует починить типичные дефекты.
 * Возвращает объект или null.
 * @param {string} text
 * @returns {object | null}
 */
function extractJson(text) {
  const s = String(text || '');
  const candidates = [];
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1].trim()) candidates.push(fenced[1]);
  candidates.push(s);
  for (const src of candidates) {
    const start = src.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const obj = parseObjectSlice(src.slice(start, i + 1));
          if (obj) return obj;
          break;
        }
      }
    }
  }
  return null;
}

function normStr(v, max = 4000) {
  const s = String(v ?? '').trim();
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Нормализация названия для сравнения дублей: trim + lowercase.
 * Сравнение выполняется на стороне JS: SQL lower() в SQLite работает только
 * с ASCII и кириллицу не приводит к нижнему регистру, из-за чего проверка
 * дублей атрибутов/вех в applyProposals молча не срабатывала (наблюдение
 * живого прогона WP10, 22.12.2026). Держать в синхроне с нормализацией в
 * buildLookups/normalizeProposals (там та же trim+toLowerCase).
 * @param {unknown} s
 * @returns {string}
 */
function normTitle(s) {
  return String(s ?? '').trim().toLowerCase();
}

// --- Валидация предложений -------------------------------------------------------------

/** Справочники текущей базы знаний книги для валидации предложений.
 * '[v9]' Включает также ПЕРСОНАЖЕЙ СЕРИИ книги: предложения по ним —
 * дополнение существующих сущностей, а не создание дублей в книге.
 * При совпадении имён приоритет у книжного персонажа. */
function buildLookups(bookId) {
  const seriesId = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bookId)?.series_id ?? null;
  const charSql = 'SELECT id, name, role, bio, book_id, series_id FROM character';
  const chars =
    seriesId != null
      ? dbh.prepare(`${charSql} WHERE series_id = ? ORDER BY id`).all(seriesId)
          .concat(dbh.prepare(`${charSql} WHERE book_id = ? ORDER BY id`).all(bookId))
      : dbh.prepare(`${charSql} WHERE book_id = ? ORDER BY id`).all(bookId);
  const charByName = new Map();
  for (const c of chars) charByName.set(String(c.name).trim().toLowerCase(), c);
  const attrsByChar = new Map();
  if (chars.length) {
    const attrStmt = dbh.prepare('SELECT character_id, title FROM attribute WHERE character_id = ?');
    for (const c of chars) {
      attrsByChar.set(
        c.id,
        new Set(attrStmt.all(c.id).map((a) => String(a.title || '').trim().toLowerCase()))
      );
    }
  }
  // '[v9]' Дубли связей: рёбра книги + рёбра серии.
  const rels =
    seriesId != null
      ? dbh
          .prepare('SELECT from_char_id, to_char_id FROM relationship WHERE book_id = ? OR series_id = ?')
          .all(bookId, seriesId)
      : dbh
          .prepare('SELECT from_char_id, to_char_id FROM relationship WHERE book_id = ?')
          .all(bookId);
  const relPairs = new Set(
    rels.map(
      (r) => `${Math.min(r.from_char_id, r.to_char_id)}:${Math.max(r.from_char_id, r.to_char_id)}`
    )
  );
  const plotlines = dbh.prepare('SELECT id, name FROM plotline WHERE book_id = ?').all(bookId);
  const plotByName = new Map(
    plotlines.map((p) => [String(p.name || '').trim().toLowerCase(), p])
  );
  const chapters = dbh
    .prepare('SELECT c.id, c.title, a.plotline_id FROM chapter c JOIN act a ON a.id = c.act_id WHERE c.book_id = ?')
    .all(bookId);
  const chapByName = new Map();
  for (const c of chapters) {
    const key = String(c.title || '').trim().toLowerCase();
    if (key && !chapByName.has(key)) chapByName.set(key, c);
  }
  const kpTitles = new Set(
    dbh
      .prepare('SELECT chapter_id, title FROM key_point WHERE book_id = ?')
      .all(bookId)
      .map((k) => `${k.chapter_id}:${String(k.title || '').trim().toLowerCase()}`)
  );
  return { seriesId, charByName, attrsByChar, relPairs, plotByName, chapByName, kpTitles };
}

/**
 * Валидация и нормализация ответа модели: предложения приводятся к общему
 * виду, отклоняются то, что невозможно применить (неизвестные персонажи и
 * главы, дубли), сомнительное — в warnings для автора.
 * @param {object} raw распознанный JSON-ответ модели
 * @param {number} bookId
 * @returns {{proposals: object[], warnings: string[]}}
 */
function normalizeProposals(raw, bookId) {
  const look = buildLookups(bookId);
  const proposals = [];
  const warnings = [];
  let n = 0;
  const nextId = () => `p${++n}`;
  /** Создаваемые в этом же ответе персонажи: имя(lower) -> предложение. */
  const pendingCreates = new Map();
  /** Дубли внутри ответа: ключи атрибутов и связей. */
  const attrSeen = new Set();
  const relSeen = new Set();

  const arr = (v) => (Array.isArray(v) ? v : []);
  const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  const resolveChar = (name) => {
    const key = normStr(name, 100).toLowerCase();
    if (!key) return null;
    if (look.charByName.has(key)) return { kind: 'existing', char: look.charByName.get(key) };
    if (pendingCreates.has(key)) return { kind: 'pending', key };
    return null;
  };

  // --- Персонажи ---------------------------------------------------------------------
  for (const item of arr(raw.characters)) {
    const o = asObj(item);
    if (!o) {
      warnings.push('Персонаж: некорректный элемент в ответе — пропущен.');
      continue;
    }
    const name = normStr(o.name, 100);
    if (!name) {
      warnings.push('Персонаж: пустое имя — пропущен.');
      continue;
    }
    const key = name.toLowerCase();
    const role = normStr(o.role, 200);
    const bio = normStr(o.bio, 4000);
    const existing = look.charByName.get(key);
    if (existing) {
      if (!role && !bio) continue; // нечего дополнять
      proposals.push({
        id: nextId(),
        group: 'characters',
        op: 'update',
        name: existing.name,
        targetId: existing.id,
        role,
        bio
      });
      continue;
    }
    if (pendingCreates.has(key)) {
      // дубль в ответе модели — дополняем первое предложение о том же имени
      const p = pendingCreates.get(key);
      if (role && !p.role) p.role = role;
      if (bio && !p.bio) p.bio = bio;
      continue;
    }
    if (!role && !bio) {
      warnings.push(`Персонаж «${name}»: модель не указала ни роль, ни описание — пропущен.`);
      continue;
    }
    const p = { id: nextId(), group: 'characters', op: 'create', name, role, bio };
    proposals.push(p);
    pendingCreates.set(key, p);
  }

  // --- Атрибуты ------------------------------------------------------------------------
  for (const item of arr(raw.attributes)) {
    const o = asObj(item);
    if (!o) {
      warnings.push('Атрибут: некорректный элемент — пропущен.');
      continue;
    }
    const charName = normStr(o.character, 100);
    const title = normStr(o.title, 200);
    const body = normStr(o.body, 4000);
    if (!charName || !title || !body) {
      warnings.push('Атрибут: не хватает имени персонажа, названия или текста — пропущен.');
      continue;
    }
    const r = resolveChar(charName);
    if (!r) {
      warnings.push(`Атрибут «${title}»: персонаж «${charName}» не найден в книге — пропущен.`);
      continue;
    }
    const charKey = r.kind === 'existing' ? `id:${r.char.id}` : `new:${r.key}`;
    const dupKey = `${charKey}:${title.toLowerCase()}`;
    if (attrSeen.has(dupKey)) {
      warnings.push(`Атрибут «${title}» у персонажа «${charName}» повторяется в ответе — пропущен.`);
      continue;
    }
    if (r.kind === 'existing' && look.attrsByChar.get(r.char.id)?.has(title.toLowerCase())) {
      warnings.push(`Атрибут «${title}» у персонажа «${charName}» уже есть — пропущен.`);
      continue;
    }
    attrSeen.add(dupKey);
    proposals.push({
      id: nextId(),
      group: 'attributes',
      op: 'create',
      character: charName,
      characterId: r.kind === 'existing' ? r.char.id : null,
      characterNew: r.kind === 'pending',
      title,
      body
    });
  }

  // --- Связи ----------------------------------------------------------------------------
  for (const item of arr(raw.relations)) {
    const o = asObj(item);
    if (!o) {
      warnings.push('Связь: некорректный элемент — пропущена.');
      continue;
    }
    const fromName = normStr(o.from, 100);
    const toName = normStr(o.to, 100);
    if (!fromName || !toName) {
      warnings.push('Связь: не хватает имён персонажей — пропущена.');
      continue;
    }
    if (fromName.toLowerCase() === toName.toLowerCase()) {
      warnings.push(`Связь «${fromName} → ${toName}»: персонаж не может быть связан сам с собой — пропущена.`);
      continue;
    }
    const rf = resolveChar(fromName);
    const rt = resolveChar(toName);
    if (!rf || !rt) {
      const missing = !rf ? fromName : toName;
      warnings.push(
        `Связь «${fromName} → ${toName}»: персонаж «${missing}» не найден в книге — пропущена.`
      );
      continue;
    }
    // '[v9]' Область связи: оба конца серийные → связь серии; иначе книжная.
    // Смешанная связь (книга↔серия) вне MVP — пропускаем с предупреждением.
    const rfSeries = rf.kind === 'existing' && rf.char.series_id != null;
    const rtSeries = rt.kind === 'existing' && rt.char.series_id != null;
    if (rfSeries !== rtSeries) {
      warnings.push(
        `Связь «${fromName} → ${toName}»: персонажи из разных областей (книга и серия) — пока не поддерживается, пропущена.`
      );
      continue;
    }
    let dup = false;
    if (rf.kind === 'existing' && rt.kind === 'existing') {
      const a = Math.min(rf.char.id, rt.char.id);
      const b = Math.max(rf.char.id, rt.char.id);
      if (look.relPairs.has(`${a}:${b}`)) dup = true;
    }
    const pairKey = [fromName, toName].map((s) => s.toLowerCase()).sort().join('|');
    if (relSeen.has(pairKey)) dup = true;
    if (dup) {
      warnings.push(`Связь «${fromName} → ${toName}» уже есть — пропущена.`);
      continue;
    }
    relSeen.add(pairKey);
    let color = String(o.color ?? '').trim().toLowerCase();
    if (!COLOR_PALETTE.has(color)) color = 'neutral';
    proposals.push({
      id: nextId(),
      group: 'relations',
      op: 'create',
      fromName,
      toName,
      fromId: rf.kind === 'existing' ? rf.char.id : null,
      toId: rt.kind === 'existing' ? rt.char.id : null,
      characterNew: rf.kind === 'pending' || rt.kind === 'pending',
      seriesScope: rf.kind === 'existing' && rfSeries && rt.kind === 'existing' && rtSeries,
      color,
      type: normStr(o.type, 100),
      label: normStr(o.label, 100)
    });
  }

  // --- Сюжетные линии ---------------------------------------------------------------------
  for (const item of arr(raw.plotlines)) {
    const o = asObj(item);
    if (!o) {
      warnings.push('Событие: некорректный элемент — пропущено.');
      continue;
    }
    const name = normStr(o.name, 200);
    if (!name) {
      warnings.push('Событие: пустое название — пропущено.');
      continue;
    }
    if (look.plotByName.has(name.toLowerCase())) {
      warnings.push(`Событие «${name}» уже есть — пропущено.`);
      continue;
    }
    proposals.push({
      id: nextId(),
      group: 'plotlines',
      op: 'create',
      name,
      description: normStr(o.description, 2000)
    });
    // дубль внутри этого же ответа
    look.plotByName.set(name.toLowerCase(), { id: null, name });
  }

  // --- Ключевые точки ----------------------------------------------------------------------
  for (const item of arr(raw.keyPoints)) {
    const o = asObj(item);
    if (!o) {
      warnings.push('Ключевая точка: некорректный элемент — пропущена.');
      continue;
    }
    const chapterName = normStr(o.chapter, 200);
    const title = normStr(o.title, 200) || 'Веха';
    const description = normStr(o.description, 2000);
    if (!chapterName) {
      warnings.push(`Ключевая точка «${title}»: не указана глава — пропущена.`);
      continue;
    }
    const ch = look.chapByName.get(chapterName.toLowerCase());
    if (!ch) {
      warnings.push(
        `Ключевая точка «${title}»: глава «${chapterName}» не найдена в книге — пропущена.`
      );
      continue;
    }
    const dupKey = `${ch.id}:${title.toLowerCase()}`;
    if (look.kpTitles.has(dupKey)) {
      warnings.push(`Ключевая точка «${title}» уже есть в главе «${ch.title}» — пропущена.`);
      continue;
    }
    proposals.push({
      id: nextId(),
      group: 'keyPoints',
      op: 'create',
      chapter: ch.title,
      chapterId: ch.id,
      title,
      description
    });
    look.kpTitles.add(dupKey);
  }

  return { proposals, warnings };
}

// --- Хранилище предложений -----------------------------------------------------------------

function rememberProposals(requestId, entry) {
  pendingProposals.set(requestId, { ...entry, createdAt: Date.now() });
  while (pendingProposals.size > PENDING_LIMIT) {
    const oldest = pendingProposals.keys().next().value;
    pendingProposals.delete(oldest);
  }
}

// --- Поток ---------------------------------------------------------------------------------

const RETRY_HINT =
  'Твой ответ не распознан как JSON. Верни СТРОГО JSON-объект с ключами characters, attributes, ' +
  'relations, plotlines, keyPoints — без markdown-ограждения, без пояснений и без текста до или ' +
  'после JSON.';

async function runSync(requestId, ctrl, sceneId, sceneText) {
  let rp = null;
  let model = '';
  let bookId = null;
  let usageLogged = false;
  try {
    bookId = bookIdOfScene(sceneId);
    rp = aiCore.resolveChatProvider();
    model = await resolveModel(rp);

    const snapshot = buildSnapshot(bookId);
    const system = promptsRepo.render('sync_system');
    const task = promptsRepo.render('sync_task', { 'текст сцены': sceneText, контекст: snapshot });
    let messages = [
      { role: 'system', content: system },
      { role: 'user', content: task }
    ];

    const streamOpts = {
      provider: rp.provider,
      apiKey: rp.apiKey,
      baseUrl: rp.provider === 'ollama' ? ollamaBaseUrl : rp.baseUrl,
      model,
      reasoningLevel: rp.cfg.reasoning_level,
      signal: ctrl.signal
    };
    const logAttempt = (res, ok) => {
      settings.logUsage({
        bookId,
        subsystem: 'sync',
        provider: rp.provider,
        model,
        promptTokens:
          res.promptTokens ?? providers.estimateTokens(messages.map((m) => m.content).join('\n')),
        completionTokens: res.completionTokens ?? providers.estimateTokens(res.content || ''),
        ok
      });
      usageLogged = true;
    };

    // Попытка 1.
    let res = await providers.chatStream({ ...streamOpts, messages }, () => {});
    let raw = extractJson(res.content);
    logAttempt(res, !!raw);

    // Попытка 2: при неразборчивом ответе — одна с уточнением.
    if (!raw) {
      messages = [
        ...messages,
        { role: 'assistant', content: String(res.content || '').slice(0, 4000) },
        { role: 'user', content: RETRY_HINT }
      ];
      res = await providers.chatStream({ ...streamOpts, messages }, () => {});
      raw = extractJson(res.content);
      logAttempt(res, !!raw);
      if (!raw) throw new Error('Модель не вернула корректный JSON-ответ — попробуй ещё раз');
    }

    const { proposals, warnings } = normalizeProposals(raw, bookId);
    rememberProposals(requestId, {
      bookId,
      sceneId: Number(sceneId),
      proposals,
      warnings
    });
    sendToWindow('sync:proposal', {
      requestId,
      sceneId: Number(sceneId),
      proposals,
      warnings
    });
  } catch (e) {
    const aborted = ctrl.signal.aborted || /abort/i.test(String((e && e.message) || ''));
    if (!usageLogged) {
      // Остановка пользователем — не сбой учёта (как в ум-редактировании).
      settings.logUsage({
        bookId,
        subsystem: 'sync',
        provider: (rp && rp.provider) || 'openrouter',
        model: model || '',
        promptTokens: 0,
        completionTokens: 0,
        ok: aborted ? true : false
      });
    }
    if (aborted) {
      sendToWindow('sync:error', { requestId, error: 'Синхронизация остановлена', stopped: true });
    } else {
      sendToWindow('sync:error', {
        requestId,
        error: String((e && e.message) || 'Ошибка синхронизации')
      });
    }
  } finally {
    activeStreams.delete(requestId);
  }
}

/**
 * Запуск синхронизации сцены с базой знаний. Возвращает {requestId, started}.
 * Предложения придут событием 'sync:proposal'; ничего не записывается.
 */
function startSync(_event, sceneId) {
  requireReady();
  const sid = Number(sceneId);
  if (!sid) throw new Error('Не выбрана сцена для синхронизации');
  const scene = structure.getScene(sid); // бросает «Сцена не найдена»
  const text = String(scene.content_text || '').trim();
  if (!text) throw new Error('Сцена пуста — сначала напишите текст сцены');
  if (text.length > SCENE_MAX_CHARS) {
    throw new Error(`Текст сцены слишком длинный: ${text.length} знаков (лимит ${SCENE_MAX_CHARS})`);
  }

  const requestId = nextRequestId();
  const ctrl = new AbortController();
  activeStreams.set(requestId, ctrl);

  runSync(requestId, ctrl, sid, text).catch((e) => {
    console.warn('Синхронизация: ошибка:', e);
    sendToWindow('sync:error', {
      requestId,
      error: String((e && e.message) || 'Ошибка синхронизации')
    });
  });

  return { requestId, started: true };
}

function stopSync(requestId) {
  const ctrl = activeStreams.get(String(requestId));
  if (!ctrl) return { stopped: false };
  ctrl.abort();
  return { stopped: true };
}

// --- Применение (только по явному выбору автора — решение О4) ----------------------------

/**
 * Применить выбранные предложения. Новые сущности создаются; существующие
 * персонажи только дополняются (роль — если пуста, биография — дописывается),
 * атрибуты и связи с дублями пропускаются. Порядок групп важен: персонажи
 * первыми, к ним ссылаются атрибуты и связи.
 * @returns {{applied: number, skipped: {id: string, reason: string}[]}}
 */
function applyProposals(_event, requestId, ids) {
  requireReady();
  const rid = String(requestId || '');
  const entry = pendingProposals.get(rid);
  if (!entry) throw new Error('Предложения не найдены — запустите синхронизацию заново');
  const wanted = new Set(Array.isArray(ids) ? ids.map(String) : []);
  const chosen = entry.proposals.filter((p) => wanted.has(p.id));
  if (!chosen.length) throw new Error('Не выбрано ни одного предложения');

  const bookId = entry.bookId;
  // '[v9]' Серия книги — для сопоставления существующих персонажей и связей.
  const entrySeriesId = dbh.prepare('SELECT series_id FROM book WHERE id = ?').get(bookId)?.series_id ?? null;
  const applied = [];
  const skipped = [];
  /** Созданные в этом применении персонажи: имя(lower) -> id. */
  const createdCharIds = new Map();

  const ordered = [...chosen].sort(
    (a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group)
  );

  for (const p of ordered) {
    try {
      if (p.applied) {
        skipped.push({ id: p.id, reason: 'уже применено' });
        continue;
      }
      switch (p.group) {
        case 'characters': {
          if (p.op === 'update') {
            // '[v9]' Персонаж может быть серийным персонажем серии этой книги.
            const cur = dbh
              .prepare(
                'SELECT role, bio FROM character WHERE id = ? AND (book_id = ? OR (series_id = ? AND series_id IS NOT NULL))'
              )
              .get(p.targetId, bookId, entrySeriesId);
            if (!cur) {
              skipped.push({ id: p.id, reason: 'персонаж не найден в книге или его серии' });
              continue;
            }
            const patch = {};
            if (p.role && !String(cur.role || '').trim()) patch.role = p.role;
            if (p.bio) {
              const oldBio = String(cur.bio || '').trim();
              patch.bio = oldBio ? `${oldBio}\n\n${p.bio}` : p.bio;
            }
            if (!Object.keys(patch).length) {
              skipped.push({ id: p.id, reason: 'роль уже заполнена' });
              continue;
            }
            charactersRepo.updateCharacter(p.targetId, patch);
            applied.push(p.id);
          } else {
            const created = charactersRepo.createCharacter(bookId, p.name);
            if (p.role || p.bio) {
              charactersRepo.updateCharacter(created.id, { role: p.role || '', bio: p.bio || '' });
            }
            createdCharIds.set(String(p.name).trim().toLowerCase(), created.id);
            applied.push(p.id);
          }
          continue;
        }
        case 'attributes': {
          let charId = p.characterId;
          if (!charId) charId = createdCharIds.get(String(p.character).trim().toLowerCase());
          if (!charId) {
            skipped.push({
              id: p.id,
              reason: 'персонаж не создан (отметьте предложение о персонаже)'
            });
            continue;
          }
          // Вторая линия защиты от дублей: сравнение на стороне JS (см. normTitle) —
          // SQL lower() не работает с кириллицей.
          const wantTitle = normTitle(p.title);
          const dup = dbh
            .prepare('SELECT title FROM attribute WHERE character_id = ?')
            .all(charId)
            .some((a) => normTitle(a.title) === wantTitle);
          if (dup) {
            skipped.push({ id: p.id, reason: 'атрибут с таким названием уже есть' });
            continue;
          }
          const attr = charactersRepo.createAttribute(charId, p.title);
          if (p.body) charactersRepo.updateAttribute(attr.id, { body: p.body });
          applied.push(p.id);
          continue;
        }
        case 'relations': {
          let fromId = p.fromId;
          let toId = p.toId;
          if (!fromId) fromId = createdCharIds.get(String(p.fromName).trim().toLowerCase());
          if (!toId) toId = createdCharIds.get(String(p.toName).trim().toLowerCase());
          if (!fromId || !toId) {
            skipped.push({ id: p.id, reason: 'персонажи связи не созданы' });
            continue;
          }
          try {
            // '[v9]' Область связи определяется фактическими областями
            // персонажей на момент применения: оба серийные → связь серии;
            // иначе книжная; смешанные — пропуск.
            const cf = dbh.prepare('SELECT book_id, series_id FROM character WHERE id = ?').get(fromId);
            const ct = dbh.prepare('SELECT book_id, series_id FROM character WHERE id = ?').get(toId);
            if (cf && ct && cf.series_id != null && cf.series_id === ct.series_id) {
              charactersRepo.createRelationship({
                seriesId: cf.series_id,
                fromId,
                toId,
                color: p.color,
                type: p.type,
                label: p.label
              });
            } else if (cf && ct && Number(cf.book_id) === Number(bookId) && Number(ct.book_id) === Number(bookId)) {
              charactersRepo.createRelationship({
                bookId,
                fromId,
                toId,
                color: p.color,
                type: p.type,
                label: p.label
              });
            } else {
              skipped.push({ id: p.id, reason: 'персонажи из разных областей (книга/серия)' });
              continue;
            }
            applied.push(p.id);
          } catch (e) {
            skipped.push({ id: p.id, reason: String((e && e.message) || 'связь не создана') });
          }
          continue;
        }
        case 'plotlines': {
          structure.createPlotline(bookId, p.name, p.description);
          applied.push(p.id);
          continue;
        }
        case 'keyPoints': {
          const ch = dbh
            .prepare('SELECT id FROM chapter WHERE id = ? AND book_id = ?')
            .get(p.chapterId, bookId);
          if (!ch) {
            skipped.push({ id: p.id, reason: 'глава не найдена' });
            continue;
          }
          // Вторая линия защиты от дублей: сравнение на стороне JS (см. normTitle) —
          // SQL lower() не работает с кириллицей.
          const wantKp = normTitle(p.title);
          const dup = dbh
            .prepare('SELECT title FROM key_point WHERE chapter_id = ?')
            .all(p.chapterId)
            .some((k) => normTitle(k.title) === wantKp);
          if (dup) {
            skipped.push({ id: p.id, reason: 'такая веха уже есть в главе' });
            continue;
          }
          const act = dbh
            .prepare('SELECT a.plotline_id FROM chapter c JOIN act a ON a.id = c.act_id WHERE c.id = ?')
            .get(p.chapterId);
          structure.createKeyPoint(
            p.chapterId,
            act ? act.plotline_id : null,
            p.title,
            p.description
          );
          applied.push(p.id);
          continue;
        }
        default:
          skipped.push({ id: p.id, reason: 'неизвестная группа' });
      }
    } catch (e) {
      skipped.push({ id: p.id, reason: String((e && e.message) || 'ошибка применения') });
    }
  }

  for (const p of entry.proposals) {
    if (applied.includes(p.id)) p.applied = true;
  }
  const result = { applied: applied.length, skipped };
  sendToWindow('sync:done', { requestId: rid, ...result });
  return result;
}

// --- IPC ----------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('sync:start', (event, sceneId) => startSync(event, sceneId));
  ipcMain.handle('sync:stop', (_e, requestId) => stopSync(requestId));
  ipcMain.handle('sync:apply', (event, requestId, ids) => applyProposals(event, requestId, ids));
}

module.exports = {
  configure,
  registerIpc,
  startSync,
  stopSync,
  applyProposals,
  buildSnapshot,
  extractJson,
  normalizeProposals,
  SCENE_MAX_CHARS
};