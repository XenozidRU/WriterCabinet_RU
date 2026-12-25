'use strict';
// ============================================================================
// Сборка контекста книги для ИИ-чата (WP5, ТЗ 5.1.10, 4.3).
// Источники: концепция (8 полей), основы мира (включённые элементы),
// персонажи + атрибуты + связи, структура (линии→акты→главы→сцены), текст
// последних сцен, упомянутые @сцен#персонажи, найденные RAG-фрагменты.
// Модуль не зависит от Electron.
// ============================================================================

const { estimateTokens } = require('./ai/providers');
const promptsRepo = require('./prompts');

let dbh = null;

function configure({ db }) {
  dbh = db;
}

function requireReady() {
  if (!dbh) throw new Error('context: не настроен (configure не вызван)');
}

/** Обрезка текста до max знаков с маркером. */
function clip(text, max) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

// '[v10] Копирование карточек (решение №30)': нормализация имени для затенения
// серийной карточки книжной (реестр, Ё→Е, пробелы — как import.normName).
function normKey(value) {
  return String(value ?? '')
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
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

/** Путь сцены: «Линия / Акт / Глава» (для заголовков фрагментов RAG). */
function scenePath(sceneId) {
  return dbh
    .prepare(
      `SELECT pl.name AS plotline, a.name AS act, c.title AS chapter, s.title AS scene
         FROM scene s
         JOIN chapter c ON c.id = s.chapter_id
         JOIN act a ON a.id = c.act_id
         JOIN plotline pl ON pl.id = a.plotline_id
        WHERE s.id = ?`
    )
    .get(Number(sceneId));
}

/**
 * Собирает системный промпт книги.
 * @param {number} bookId
 * @param {object} opts {
 *   mentions?: [{type:'scene'|'character', id:number, name?:string}],
 *   ragResults?: [{content: string, path: string}],
 *   recentScenes?: number   // сколько последних сцен включать целиком (по умолчанию 3)
 * }
 * @returns {{systemPrompt: string, estimatedTokens: number, sections: Array, ragUsed: boolean}}
 */
function buildBookContext(bookId, opts = {}) {
  requireReady();
  const bid = Number(bookId);
  const mentions = Array.isArray(opts.mentions) ? opts.mentions : [];
  const ragResults = Array.isArray(opts.ragResults) ? opts.ragResults : [];
  const recentScenes = Number.isFinite(opts.recentScenes) ? opts.recentScenes : 3;

  const sections = []; // {name, text}
  const book = dbh.prepare('SELECT id, title, series_id FROM book WHERE id = ?').get(bid);
  if (!book) throw new Error('Книга не найдена');

  // 1. Концепция книги ------------------------------------------------------
  const concept = dbh.prepare('SELECT * FROM concept WHERE book_id = ?').get(bid);
  if (concept) {
    const lines = CONCEPT_FIELDS.filter(([f]) => String(concept[f] || '').trim()).map(
      ([f, label]) => `- ${label}: ${clip(concept[f], 400)}`
    );
    if (lines.length) sections.push({ name: 'Концепция книги', text: lines.join('\n') });
  }

  // 1b. '[v9] Серийная база знаний': другие книги серии + общие сущности серии.
  if (book.series_id != null) {
    const series = dbh.prepare('SELECT name FROM series WHERE id = ?').get(book.series_id);
    if (series) {
      const otherBooks = dbh
        .prepare(
          `SELECT b.title, c.logline
             FROM book b LEFT JOIN concept c ON c.book_id = b.id
            WHERE b.series_id = ? AND b.id <> ?
            ORDER BY b.id`
        )
        .all(book.series_id, bid);
      if (otherBooks.length) {
        const lines = otherBooks.map(
          (b) => `- ${b.title}${b.logline ? `: ${clip(b.logline, 300)}` : ''}`
        );
        sections.push({ name: `Серия «${series.name}» — другие книги`, text: lines.join('\n') });
      }

      // '[v10] Решение №30': книжная карточка затеняет серийную с тем же
      // нормализованным именем — в контексте сущность показывается один раз.
      const shadowChars = new Set(
        dbh.prepare('SELECT name FROM character WHERE book_id = ?').all(bid).map((r) => normKey(r.name))
      );
      const shadowEls = new Set(
        dbh.prepare('SELECT title FROM world_element WHERE book_id = ?').all(bid).map((r) => normKey(r.title))
      );
      const shadowLines = new Set(
        dbh.prepare('SELECT name FROM plotline WHERE book_id = ?').all(bid).map((r) => normKey(r.name))
      );
      const sChars = dbh
        .prepare('SELECT id, name, role, bio FROM character WHERE series_id = ? ORDER BY sort_order, id')
        .all(book.series_id)
        .filter((c) => !shadowChars.has(normKey(c.name)));
      const sEls = dbh
        .prepare(
          `SELECT we.title, we.body, wc.name AS category
             FROM world_element we
             LEFT JOIN world_category wc ON wc.id = we.category_id
            WHERE we.series_id = ? AND we.enabled = 1
            ORDER BY we.sort_order, we.id
            LIMIT 20`
        )
        .all(book.series_id)
        .filter((e) => !shadowEls.has(normKey(e.title)));
      const sLines = dbh
        .prepare('SELECT name, description FROM plotline WHERE series_id = ? ORDER BY sort_order, id')
        .all(book.series_id)
        .filter((l) => !shadowLines.has(normKey(l.name)));
      const sRels = dbh
        .prepare(
          `SELECT ca.name AS a, cb.name AS b, r.label, r.type
             FROM relationship r
             JOIN character ca ON ca.id = r.from_char_id
             JOIN character cb ON cb.id = r.to_char_id
            WHERE r.series_id = ?
            LIMIT 40`
        )
        .all(book.series_id);

      const parts = [];
      if (sChars.length) {
        const attrStmt = dbh.prepare(
          'SELECT title, body FROM attribute WHERE character_id = ? AND enabled = 1 ORDER BY sort_order, id LIMIT 8'
        );
        parts.push('Персонажи серии:');
        for (const c of sChars) {
          let s = `- ${c.name}${c.role ? ` (${c.role})` : ''}${c.bio ? `: ${clip(c.bio, 500)}` : ''}`;
          for (const a of attrStmt.all(c.id)) s += `\n  · ${a.title || 'Атрибут'}: ${clip(a.body, 300)}`;
          parts.push(s);
        }
      }
      if (sEls.length) {
        parts.push('Мир серии:');
        for (const e of sEls) {
          parts.push(`- [${e.category || 'Мир'}] ${e.title || 'Без названия'}: ${clip(e.body, 500)}`);
        }
      }
      if (sLines.length) {
        parts.push('Сквозные события цикла:');
        for (const l of sLines) {
          parts.push(`- ${l.name || 'Без названия'}${l.description ? `: ${clip(l.description, 500)}` : ''}`);
        }
      }
      if (sRels.length) {
        parts.push('Связи серийных персонажей:');
        for (const r of sRels) parts.push(`- ${r.a} — ${r.label || r.type || 'связан(а)'} — ${r.b}`);
      }
      if (parts.length) {
        sections.push({
          name: `Серийная база знаний «${series.name}» (общая для всех книг цикла)`,
          text: parts.join('\n')
        });
      }
    }
  }

  // 2. Основы мира (только включённые в контекст элементы) -------------------
  const worldEls = dbh
    .prepare(
      `SELECT we.title, we.body, wc.name AS category
         FROM world_element we
         LEFT JOIN world_category wc ON wc.id = we.category_id
        WHERE we.book_id = ? AND we.enabled = 1
        ORDER BY we.sort_order, we.id
        LIMIT 20`
    )
    .all(bid);
  if (worldEls.length) {
    const lines = worldEls.map((e) => `- [${e.category || 'Мир'}] ${e.title || 'Без названия'}: ${clip(e.body, 500)}`);
    sections.push({ name: 'Основы мира', text: lines.join('\n') });
  }

  // 3. Персонажи + атрибуты --------------------------------------------------
  const chars = dbh
    .prepare('SELECT id, name, role, bio FROM character WHERE book_id = ? ORDER BY sort_order, id')
    .all(bid);
  if (chars.length) {
    const attrStmt = dbh.prepare(
      'SELECT title, body FROM attribute WHERE character_id = ? AND enabled = 1 ORDER BY sort_order, id LIMIT 8'
    );
    const lines = chars.map((c) => {
      let s = `- ${c.name}${c.role ? ` (${c.role})` : ''}${c.bio ? `: ${clip(c.bio, 500)}` : ''}`;
      const attrs = attrStmt.all(c.id);
      for (const a of attrs) s += `\n  · ${a.title || 'Атрибут'}: ${clip(a.body, 300)}`;
      return s;
    });
    sections.push({ name: 'Персонажи', text: lines.join('\n') });
  }

  // 4. Связи персонажей -------------------------------------------------------
  const rels = dbh
    .prepare(
      `SELECT ca.name AS a, cb.name AS b, r.label, r.type
         FROM relationship r
         JOIN character ca ON ca.id = r.from_char_id
         JOIN character cb ON cb.id = r.to_char_id
        WHERE r.book_id = ?
        LIMIT 40`
    )
    .all(bid);
  if (rels.length) {
    const lines = rels.map((r) => `- ${r.a} — ${r.label || r.type || 'связан(а)'} — ${r.b}`);
    sections.push({ name: 'Связи персонажей', text: lines.join('\n') });
  }

  // 5. Структура истории (компактно) ------------------------------------------
  const structure = dbh
    .prepare(
      `SELECT pl.name AS plotline, a.name AS act, c.id AS chapter_id, c.title AS chapter,
              c.synopsis AS chapter_synopsis,
              s.id AS scene_id, s.title AS scene, s.synopsis AS scene_synopsis, s.word_count
         FROM plotline pl
         JOIN act a ON a.plotline_id = pl.id
         JOIN chapter c ON c.act_id = a.id
         LEFT JOIN scene s ON s.chapter_id = c.id
        WHERE pl.book_id = ?
        ORDER BY pl.sort_order, pl.id, a.sort_order, a.id, c.sort_order, c.id, s.sort_order, s.id`
    )
    .all(bid);
  if (structure.length) {
    const lines = [];
    let curPlot = null;
    let curAct = null;
    let curCh = null;
    for (const r of structure) {
      if (r.plotline !== curPlot) {
        lines.push(`## Линия: ${r.plotline || 'Без названия'}`);
        curPlot = r.plotline;
        curAct = null;
        curCh = null;
      }
      if (r.act !== curAct) {
        lines.push(`  ### Акт: ${r.act || '—'}`);
        curAct = r.act;
        curCh = null;
      }
      if (r.chapter_id !== curCh) {
        const syn = r.chapter_synopsis ? ` — ${clip(r.chapter_synopsis, 200)}` : '';
        lines.push(`    Глава: ${r.chapter || 'Без названия'}${syn}`);
        curCh = r.chapter_id;
      }
      if (r.scene_id) {
        const syn = r.scene_synopsis ? ` — ${clip(r.scene_synopsis, 200)}` : '';
        lines.push(`      Сцена: ${r.scene || 'Без названия'}${syn} (${r.word_count} слов)`);
      }
    }
    sections.push({ name: 'Структура истории', text: lines.join('\n') });
  }

  // 6. Текст последних сцен (целиком, с обрезкой) ------------------------------
  if (recentScenes > 0) {
    const recent = dbh
      .prepare(
        `SELECT s.id, s.title, s.content_text, c.title AS chapter
           FROM scene s
           JOIN chapter c ON c.id = s.chapter_id
          WHERE c.book_id = ?
          ORDER BY s.updated_at DESC, s.id DESC
          LIMIT ?`
      )
      .all(bid, recentScenes);
    if (recent.length) {
      const lines = recent.map((s) => {
        const p = scenePath(s.id);
        const head = `### Сцена: ${s.title || 'Без названия'} (${p?.chapter || 'глава'})`;
        return `${head}\n${clip(s.content_text, 6000) || '(пусто)'}`;
      });
      sections.push({ name: 'Последние сцены (полный текст)', text: lines.join('\n\n') });
    }
  }

  // 7. Упомянутые сцены (@сцена) — полный текст --------------------------------
  const mentionedSceneIds = new Set();
  const mentionedCharIds = new Set();
  for (const m of mentions) {
    if (m.type === 'scene' && m.id != null) mentionedSceneIds.add(Number(m.id));
    if (m.type === 'character' && m.id != null) mentionedCharIds.add(Number(m.id));
  }
  if (mentionedSceneIds.size) {
    const lines = [];
    for (const sid of mentionedSceneIds) {
      const s = dbh.prepare('SELECT id, title, content_text FROM scene WHERE id = ?').get(sid);
      if (!s) continue;
      const p = scenePath(sid);
      lines.push(
        `### Упомянута сцена: ${s.title || 'Без названия'} (${[p?.plotline, p?.act, p?.chapter].filter(Boolean).join(' / ')})\n${clip(s.content_text, 8000) || '(пусто)'}`
      );
    }
    if (lines.length) sections.push({ name: 'Упомянутые сцены', text: lines.join('\n\n') });
  }
  if (mentionedCharIds.size) {
    const lines = [];
    for (const cid of mentionedCharIds) {
      // '[v9]' Упомянутый персонаж может быть серийным (book_id OR series_id).
      const c = dbh
        .prepare(
          `SELECT name, role, bio FROM character
            WHERE id = ? AND (book_id = ? OR (series_id = ? AND series_id IS NOT NULL))`
        )
        .get(cid, bid, book.series_id);
      if (c) lines.push(`- ${c.name}${c.role ? ` (${c.role})` : ''}: ${clip(c.bio, 600) || 'без описания'}`);
    }
    if (lines.length) sections.push({ name: 'Упомянутые персонажи', text: lines.join('\n') });
  }

  // 8. RAG-фрагменты ------------------------------------------------------------
  if (ragResults.length) {
    const lines = ragResults.map((r, i) => `### Фрагмент ${i + 1}${r.path ? ` (${r.path})` : ''}\n${clip(r.content, 1400)}`);
    sections.push({ name: 'Найденные в книге фрагменты (RAG)', text: lines.join('\n\n') });
  }

  // Сборка системного промпта ------------------------------------------------------
  // WP7 (ТЗ 5.1.14): роль ИИ-ассистента — редактируемый промпт 'chat_system'
  // («Настройки → ИИ → Промпты»); без configure() используется образец.
  const header = promptsRepo.render('chat_system');

  let prompt = header;
  for (const s of sections) {
    prompt += `\n\n== ${s.name} ==\n${s.text}`;
  }

  return {
    systemPrompt: prompt,
    estimatedTokens: estimateTokens(prompt),
    sections: sections.map((s) => ({ name: s.name, chars: s.text.length })),
    ragUsed: ragResults.length > 0
  };
}

module.exports = { configure, buildBookContext, scenePath, clip, normKey };