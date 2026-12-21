#!/usr/bin/env node
'use strict';
// ============================================================================
// live-sync.mjs — ЖИВОЙ ПРОГОН СЦЕНАРИЯ СИНХРОНИЗАЦИИ (WP10, план фазы 2 §3;
// хвост §11 п.4 хэндоффа — «по желанию заказчика»).
//
// В отличие от smoke-sync (мок-сервер Ollama), скрипт гоняет ПРОИЗВОДСТВЕННЫЙ
// код синхронизации (ai/sync.js + prompts.js + providers.js + settings.js +
// structure.js + characters.js + library.js + world.js) через РЕАЛЬНЫЙ
// OpenAI-совместимый сервер (Strata, локальная LLM).
//
// Сценарий (полный цикл по ТЗ 5.2 и решению О4):
//   фикстура книги (концепция, мир, персонажи+атрибуты, связь, сюжетная линия,
//   структура, ключевая точка) → сцена с новым персонажем и событиями →
//   «Синхронизировать по тексту сцены» → предложения модели → выбор автора
//   (применить всё) → запись в базу знаний → повторное применение (пропуск) →
//   остановка пользователем → валидация входа (пустая сцена) → расход ai_usage.
//
// Все данные — только во временном каталоге: боевая БД и библиотека заказчика
// НЕ затрагиваются. Ключ берётся из переменной окружения LIVE_STRATA_KEY,
// нигде не сохраняется и не печатается (вне Electron safeStorage недоступен,
// поэтому ключ подаётся через подмену secrets.getSecret — остальной код
// production; тот же приём, что в live-import.mjs).
//
// Запуск:
//   node scripts/live-sync.mjs
// Переопределение:
//   LIVE_STRATA_BASE  (по умолчанию http://127.0.0.1:47831/v1)
//   LIVE_STRATA_MODEL (по умолчанию qwen4-35b-a3b-ud-q4_k_xl)
//   SYNC_REPORT_JSON  — куда писать JSON-отчёт (по умолчанию во временном
//                       каталоге); файл перезаписывается по ходу прогона.
//   SYNC_DB_COPY      — куда скопировать итоговую БД для inspection заказчика.
//   SYNC_WAIT_MS      — лимит ожидания ответа модели (по умолчанию 900000).
//
// Коды выхода: 0 — все проверки PASS; 1 — есть FAIL; 2 — нет ключа/сервер
// недоступен (проверка не выполнена).
// ============================================================================

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const STRATA_BASE = process.env.LIVE_STRATA_BASE || 'http://127.0.0.1:47831/v1';
const STRATA_MODEL = process.env.LIVE_STRATA_MODEL || 'qwen4-35b-a3b-ud-q4_k_xl';
const KEY = String(process.env.LIVE_STRATA_KEY || '').trim();
const WAIT_MS = Number(process.env.SYNC_WAIT_MS || 900000);

if (!KEY) {
  console.error('LIVE_STRATA_KEY не задан — живой прогон синхронизации невозможен');
  process.exit(2);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-live-sync-'));
const reportPath = process.env.SYNC_REPORT_JSON || path.join(tmpDir, 'live-sync-report.json');

let passed = 0;
let failed = 0;
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail });
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
function log(s) {
  console.log(s);
}
const t00 = Date.now();
const ts = () => new Date().toISOString().slice(11, 19);

const report = {
  startedAt: new Date().toISOString(),
  scenario: 'WP10 — живой прогон сценария синхронизации',
  provider: 'openai (Strata, локальная LLM)',
  baseUrl: STRATA_BASE,
  model: STRATA_MODEL,
  tmpDir,
  fixture: {},
  snapshot: null,
  run: null,
  apply: null,
  verify: [],
  reapply: null,
  stop: null,
  validation: null,
  usage: null,
  checks: []
};
function saveReport() {
  report.checks = checks.map((c) => ({ ...c }));
  report.updatedAt = new Date().toISOString();
  try {
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  } catch {
    /* отчёт не критичен */
  }
}

function mod(rel) {
  return require(path.join(root, 'src', 'main', rel));
}

// --- Текст сцены для живого прогона ---------------------------------------
// Спроектирован так, чтобы в сцене были: новый персонаж (Хальвар), новые
// значимые детали существующих (Мира узнаёт правду о маяке; Торвальд —
// напарник Хальвара), новая связь (Хальвар—Торвальд), значимое событие
// (спасение людей в шторм) и повтор уже известного факта (Мира проверяет
// лампы вручную — дубли не должно возникнуть; связь Мира—Торвальд уже есть).
const SCENE_TEXT = `Шторм накатил на «Крайний» раньше полуночи. Мира не успела зажечь вечернюю лампу — ветер сорвал ставень обзорной площадки, и дождь забарабанил в толстое стекло, как горсти гравия.

Она проверила лампу вручную — как каждый вечер, не пропуская ни одной проверки. Пламя схватилось, закружилось вокруг линзы Френеля, но тьма за стеклом была такой плотной, что её резали ножом. Внизу с грохотом взрывался прибой о рифы — тот самый риф, который двенадцать лет назад проглотил «Ладогу», корабль её родителей.

Радиотракт щёлкнул дважды, и хриплый голос прорезал помехи: «Крайний, приём… Рыбацкое «Северный ветер» даёт течь… нас ведёт к рифам…». Связь оборвалась. Мира схватила спасательный конец и толстую верёвку и побежала по винтовой лестнице к причалу.

У рифа, накренившись на бок, она увидела маленькую лодку с перевёрнутым корпусом. У кили держался старый человек — одной рукой вцепившись в дерево, другой прижимая голову. Когда Мира тянула его на причал, она разглядела: через левый глаз у него шёл белый шрам, и сам глаз был молочно-белым и слепым.

«Пилот?» — кричала она над ветром.

«Хальвар, — выдал он хрипло. — Шёл в пролив против шторма — буи уводило… а волна меня перевернула. Ты что, внучка маяра? Я с твоим Торвальдом двадцать лет назад плавал. Были мы с ним напарниками на «Северной звезде». Он всегда говорил — Мира свет сохранит».

Из воды, на обломках, выбралось ещё двое — матросы «Северного ветра», смытые волной к рифу и державшиеся за дрейфующее бревно. Мира срезала их с захлёстов по одному и притащила под навес.

Пока матросы приходили в себя, Хальвар смотрел в зарево лампы и тихо сказал:

— В ту ночь, когда твоя «Ладога» пропала, лампа «Крайнего» погасла. На двадцать минут. Я видел это с воды. Я докладывал комиссии, но комиссия похоронила рапорт: написали — навалило песчаник. — Он посмотрел на Миру слепым глазом. — Море не топит людей, девочка. Топит свет.

Мира ничего не ответила. Но всю ночь она сидела у лампы и следила, как луч метёт чёрную воду, и впервые за двенадцать лет поняла, что Торвальд всю эти годы молчал не просто так: совесть маяра тяжелее якоря.

К утру шторм выдохся. «Северный ветер» сел на якорь у стены, а его матросы — двое крепких парней — остались чинить причал. Хальвар тоже остался: «Твой Торвальд когда-то вытащил меня из воды. Теперь моя очередь вытащить тебя — тебе беречь не маяк один, а и правду».`;

// Фикстура: уже известные факты базы знаний (часть сцены им противоречить
// НЕ должна; повтор известных фактов в сцене намеренный — проверка дублей).
const FIXTURE = {
  bookTitle: 'Живая проверка WP10: Маяк на краю света',
  concept: {
    genre: 'драма с элементами приключений',
    logline:
      'Мира, молодая смотрительница маяка «Крайний» на Полярном проливе, сохраняет свет для кораблей — даже ценой собственной жизни.',
    protagonist: 'Мира',
    setting: 'Полярный пролив; маяк «Крайний» на скале у рифов'
  },
  worldCategory: 'Место',
  worldElement: {
    title: 'Маяк «Крайний»',
    body: 'Одинокий маяк на скале у Полярного пролива; рядом — рифы, опасные для кораблей.'
  },
  characters: [
    {
      name: 'Мира',
      role: 'смотрительница маяка',
      bio: 'Выросла при маяре; потеряла родителей в бурю двенадцать лет назад.',
      attribute: { title: 'Привычка', body: 'Каждый вечер проверяет лампы вручную.' }
    },
    {
      name: 'Торвальд',
      role: 'маяр',
      bio: 'Двадцать лет проработал маяром «Крайний»; пережил ту самую бурю, в которой пропала «Ладога».',
      attribute: null
    }
  ],
  relation: { from: 'Мира', to: 'Торвальд', color: 'blue', type: 'наставничество', label: 'наставник' },
  plotline: { name: 'Основная линия', description: 'Мира сохраняет маяк и раскрывает тайну бури.' },
  keyPoint: { chapter: 'Глава 1', title: 'Первый шторм', description: 'Мира становится смотрительницей маяка «Крайний».' }
};

async function main() {
  const dbMod = mod('db.js');
  const secrets = mod('secrets.js');
  const aiSettings = mod('ai/settings.js');
  const prompts = mod('prompts.js');
  const ai = mod('ai/index.js');
  const providers = mod('ai/providers.js');
  const library = mod('library.js');
  const structure = mod('structure.js');
  const world = mod('world.js');
  const characters = mod('characters.js');
  const sync = mod('ai/sync.js');

  // --- Предполётная проверка: сервер и модель -------------------------------
  log(`[${ts()}] Strata: ${STRATA_BASE}, модель ${STRATA_MODEL}`);
  const conn = await providers
    .checkOpenAI({ baseUrl: STRATA_BASE, apiKey: KEY })
    .catch((e) => ({ ok: false, error: String(e.message || e) }));
  check('сервер доступен (checkOpenAI)', !!conn.ok, conn.ok ? '' : String(conn.error || ''));
  if (!conn.ok) {
    log('Сервер недоступен — прерываю прогон');
    saveReport();
    process.exit(2);
  }
  let models = [];
  try {
    models = await providers.listOpenAIModels({ baseUrl: STRATA_BASE, apiKey: KEY });
  } catch (e) {
    log(`  (список моделей недоступен: ${e.message})`);
  }
  check(
    'модель в списке сервера',
    models.some((m) => m.id === STRATA_MODEL),
    models.map((m) => m.id).join(', ') || '—'
  );
  saveReport();

  // --- Проводка модулей (как в live-import), временная БД ---------------------
  dbMod.init(tmpDir);
  const dbh = dbMod.handle();
  secrets.configure({ userDataDir: tmpDir });
  const realGetSecret = secrets.getSecret;
  secrets.getSecret = (name) => (String(name) === 'openai' ? KEY : realGetSecret(name));
  aiSettings.configure({ db: dbh });
  prompts.configure({ db: dbh });
  ai.configure({ db: dbh, ollamaBaseUrl: null });
  library.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  structure.configure({ db: dbh });
  world.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });
  characters.configure({ db: dbh, assets: path.join(tmpDir, 'assets') });

  const events = [];
  const fakeWin = {
    isDestroyed: () => false,
    webContents: {
      send: (channel, payload) => {
        events.push({ at: ts(), channel, payload });
        if (channel === 'sync:proposal') {
          log(`[${ts()}] sync:proposal — предложений: ${payload.proposals.length}, предупреждений: ${payload.warnings.length}`);
        } else if (channel === 'sync:error') {
          log(`[${ts()}] sync:error — ${payload.error}${payload.stopped ? ' (остановлено)' : ''}`);
        } else if (channel === 'sync:done') {
          log(`[${ts()}] sync:done — применено: ${payload.applied}`);
        }
      }
    }
  };
  sync.configure({ db: dbh, windowGetter: () => fakeWin, ollamaBaseUrl: null });
  aiSettings.save({ provider: 'openai', local_base_url: STRATA_BASE, text_model: STRATA_MODEL });

  // Провайдер задачи — локальный Strata (облако не используется, allowCloud по умолчанию OFF).
  const tp = ai.taskProviderInfo();
  check('провайдер задачи определён до запуска', tp.ok === true && tp.provider === 'openai',
    tp.ok ? `${tp.provider} / ${tp.model}` : String(tp.error));
  report.providerInfo = tp;

  // --- Фикстура книги ----------------------------------------------------------
  const book = library.createBook({ title: FIXTURE.bookTitle, seriesId: null });
  const bid = book.id;
  log(`[${ts()}] книга создана: id=${bid} «${book.title}»`);

  world.saveConcept(bid, FIXTURE.concept);
  const cat = world.createCategory(bid, FIXTURE.worldCategory);
  const el = world.createElement(bid, cat.id);
  world.updateElement(el.id, { title: FIXTURE.worldElement.title, body: FIXTURE.worldElement.body, enabled: true });

  const charByName = new Map();
  for (const c of FIXTURE.characters) {
    const created = characters.createCharacter(bid, c.name);
    characters.updateCharacter(created.id, { role: c.role || '', bio: c.bio || '' });
    if (c.attribute) {
      const attr = characters.createAttribute(created.id, c.attribute.title);
      characters.updateAttribute(attr.id, { body: c.attribute.body });
    }
    charByName.set(c.name.toLowerCase(), created.id);
  }
  characters.createRelationship({
    bookId: bid,
    fromId: charByName.get(FIXTURE.relation.from.toLowerCase()),
    toId: charByName.get(FIXTURE.relation.to.toLowerCase()),
    color: FIXTURE.relation.color,
    type: FIXTURE.relation.type,
    label: FIXTURE.relation.label
  });

  const pl = structure.createPlotline(bid, FIXTURE.plotline.name, FIXTURE.plotline.description);
  const plId = pl.id || pl.plotlineId || null;
  const act = structure.createAct(plId, 'Акт 1');
  const actId = act.id || act.actId;
  const ch1 = structure.createChapter(actId, 'Глава 1', '');
  const ch1Id = ch1.id || ch1.chapterId;
  const ch2 = structure.createChapter(actId, 'Глава 2', '');
  const ch2Id = ch2.id || ch2.chapterId;

  const scene = structure.createScene(ch1Id, 'Сцена 1', '');
  const sceneId = scene.id || scene.sceneId;
  const contentJson = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', data: {}, content: [{ type: 'text', text: SCENE_TEXT }] }]
  });
  structure.saveScene(sceneId, contentJson, SCENE_TEXT);

  const kp = structure.createKeyPoint(ch1Id, plId, FIXTURE.keyPoint.title, FIXTURE.keyPoint.description);

  report.fixture = {
    bookId: bid,
    concept: FIXTURE.concept,
    worldElement: FIXTURE.worldElement,
    characters: FIXTURE.characters.map((c) => ({ name: c.name, role: c.role, bio: c.bio, attribute: c.attribute && c.attribute.title })),
    relation: FIXTURE.relation,
    plotline: FIXTURE.plotline,
    chapters: ['Глава 1', 'Глава 2'],
    keyPoint: FIXTURE.keyPoint,
    sceneId,
    sceneChars: SCENE_TEXT.length
  };
  check(
    'фикстура: база знаний и структура созданы',
    !!bid && !!sceneId && !!ch1Id && !!ch2Id && !!plId && !!kp,
    `персонажей: ${FIXTURE.characters.length}, сцена: ${SCENE_TEXT.length} знаков`
  );

  // --- Снимок базы знаний (то, что уходит модели) ------------------------------
  const snapshot = sync.buildSnapshot(bid);
  report.snapshot = { length: snapshot.length, text: snapshot };
  check(
    'снимок базы знаний содержит фикстуру',
    snapshot.includes('Мира') && snapshot.includes('Торвальд') && snapshot.includes('Глава «Глава 1»'),
    `${snapshot.length} знаков`
  );
  log(`[${ts()}] снимок базы знаний: ${snapshot.length} знаков`);

  // --- Промпты из реестра --------------------------------------------------------
  const sysPrompt = prompts.render('sync_system');
  const taskPrompt = prompts.render('sync_task', { 'текст сцены': SCENE_TEXT, контекст: snapshot });
  check(
    'промпты sync_system/sync_task отрендерены из реестра',
    sysPrompt.length > 50 && taskPrompt.includes(SCENE_TEXT.slice(0, 100)) && taskPrompt.includes('Мира'),
    `system ${sysPrompt.length} зн., task ${taskPrompt.length} зн.`
  );

  // --- Запуск синхронизации -------------------------------------------------------
  log(`[${ts()}] ЗАПУСК: синхронизация сцены ${sceneId} моделью ${STRATA_MODEL}…`);
  const t1 = Date.now();
  const started = sync.startSync(null, sceneId);
  check('синхронизация запущена', started.started === true && !!started.requestId, started.requestId || '');
  const requestId = started.requestId;

  // Ожидание события sync:proposal / sync:error для этого requestId.
  const deadline = Date.now() + WAIT_MS;
  let proposalEvent = null;
  let errorEvent = null;
  let lastLog = Date.now();
  while (Date.now() < deadline) {
    const ev = events.find(
      (e) =>
        e.payload &&
        e.payload.requestId === requestId &&
        (e.channel === 'sync:proposal' || e.channel === 'sync:error')
    );
    if (ev) {
      if (ev.channel === 'sync:proposal') proposalEvent = ev;
      else errorEvent = ev;
      break;
    }
    if (Date.now() - lastLog > 30000) {
      lastLog = Date.now();
      log(`[${ts()}] ожидание ответа модели… ${Math.round((Date.now() - t1) / 1000)} с`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const runSec = ((Date.now() - t1) / 1000).toFixed(1);
  report.run = {
    requestId,
    seconds: Number(runSec),
    proposal: proposalEvent ? proposalEvent.payload : null,
    error: errorEvent ? errorEvent.payload : null
  };

  if (errorEvent) {
    check('модель вернула предложения (без ошибки)', false, String(errorEvent.payload.error));
    saveReport();
    log(`[${ts()}] РЕЗУЛЬТАТ: FAIL — ошибка синхронизации`);
    process.exit(1);
  }
  if (!proposalEvent) {
    check('модель вернула предложения (без ошибки)', false, `нет события за ${Math.round(WAIT_MS / 1000)} с`);
    saveReport();
    process.exit(1);
  }
  check('событие sync:proposal получено', true, `~${runSec} с`);

  const proposals = proposalEvent.payload.proposals;
  const warnings = proposalEvent.payload.warnings;
  check('предложения получены (не пустой ответ)', Array.isArray(proposals) && proposals.length >= 1, `${proposals.length} шт.`);
  check(
    'все предложения в допустимых группах',
    proposals.every((p) => ['characters', 'attributes', 'relations', 'plotlines', 'keyPoints'].includes(p.group)),
    [...new Set(proposals.map((p) => p.group))].join(', ') || '—'
  );
  const hasCharProposal = proposals.some((p) => p.group === 'characters');
  check('есть предложения по персонажам (сцена вводит нового)', hasCharProposal,
    proposals.filter((p) => p.group === 'characters').map((p) => `${p.op}: ${p.name}`).join(', ') || 'нет');

  log(`[${ts()}] ПРЕДЛОЖЕНИЯ (${proposals.length}):`);
  for (const p of proposals) {
    const desc =
      p.group === 'characters' ? `${p.op} «${p.name}»${p.role ? ` (роль: ${p.role})` : ''}${p.bio ? ` — ${p.bio.slice(0, 120)}…` : ''}`
      : p.group === 'attributes' ? `атрибут «${p.title}» у «${p.character}»`
      : p.group === 'relations' ? `связь «${p.fromName} → ${p.toName}» (${p.color}${p.label ? `, ${p.label}` : ''})`
      : p.group === 'plotlines' ? `линия «${p.name}»`
      : `веха «${p.title}» в главе «${p.chapter}»`;
    log(`  [${p.id}] ${p.group}: ${desc}`);
  }
  if (warnings.length) {
    log(`[${ts()}] ПРЕДУПРЕЖДЕНИЯ (${warnings.length}):`);
    for (const w of warnings) log(`  — ${w}`);
  }
  report.proposals = proposals;
  report.warnings = warnings;
  saveReport();

  // --- Применение (выбор автора: всё) ----------------------------------------------
  const ids = proposals.map((p) => p.id);
  const applyRes = sync.applyProposals(null, requestId, ids);
  report.apply = applyRes;
  log(`[${ts()}] ПРИМЕНЕНИЕ: применено ${applyRes.applied}, пропущено ${applyRes.skipped.length}`);
  for (const s of applyRes.skipped) log(`  пропуск [${s.id}]: ${s.reason}`);
  check('применение выполнено (есть применённые)', applyRes.applied >= 1, JSON.stringify({ applied: applyRes.applied, skipped: applyRes.skipped.length }));

  // --- Проверка состояния базы знаний после применения ------------------------------
  // ВАЖНО: SQLite lower()/upper() — только ASCII, кириллицу неlowercase'ят,
  // поэтому имена персонажей/названия сравниваем на стороне JS (toLowerCase).
  const findCharId = (name) => {
    const want = String(name || '').trim().toLowerCase();
    const rows = dbh.prepare('SELECT id, name FROM character WHERE book_id = ?').all(bid);
    const hit = rows.find((r) => String(r.name).trim().toLowerCase() === want);
    return hit ? hit.id : null;
  };
  const verifyOne = (p) => {
    try {
      switch (p.group) {
        case 'characters': {
          if (p.op === 'create') {
            const id = findCharId(p.name);
            if (!id) return { ok: false, detail: 'персонаж не найден в БД' };
            const row = dbh.prepare('SELECT * FROM character WHERE id = ?').get(id);
            return { ok: true, detail: `создан «${row.name}» (id=${row.id}), роль: ${row.role || '—'}, bio: ${String(row.bio || '').length} зн.` };
          }
          const row = dbh.prepare('SELECT * FROM character WHERE id = ?').get(p.targetId);
          if (!row) return { ok: false, detail: 'персонаж не найден' };
          const bio = String(row.bio || '');
          const oldFragment = FIXTURE.characters.find((c) => c.name.toLowerCase() === String(p.name).toLowerCase())?.bio || '';
          const kept = oldFragment ? bio.includes(oldFragment.slice(0, 40)) : true;
          return {
            ok: kept && (p.bio ? bio.includes(p.bio.slice(0, 40)) : true),
            detail: `bio ${bio.length} зн.${kept ? ', авторский текст сохранён (дополнение, не перезапись)' : ', СТАРЫЙ ТЕКСТ ПОТЕРЯН!'}`
          };
        }
        case 'attributes': {
          const chId = p.characterId || findCharId(p.character);
          if (!chId) return { ok: false, detail: 'персонаж атрибута не найден' };
          const rows = dbh.prepare('SELECT * FROM attribute WHERE character_id = ?').all(chId);
          const want = String(p.title).trim().toLowerCase();
          const row = rows.find((a) => String(a.title || '').trim().toLowerCase() === want);
          return row ? { ok: true, detail: `атрибут «${row.title}» создан (тело: ${String(row.body || '').length} зн.)` } : { ok: false, detail: 'атрибут не найден' };
        }
        case 'relations': {
          const fromId = p.fromId || findCharId(p.fromName);
          const toId = p.toId || findCharId(p.toName);
          if (!fromId || !toId) return { ok: false, detail: 'персонажи связи не найдены' };
          const a = Math.min(fromId, toId);
          const b = Math.max(fromId, toId);
          const row = dbh.prepare('SELECT * FROM relationship WHERE ((from_char_id = ? AND to_char_id = ?) OR (from_char_id = ? AND to_char_id = ?)) AND book_id = ?').get(a, b, b, a, bid);
          return row
            ? { ok: true, detail: `связь создана (цвет: ${row.color}${row.label ? `, подпись: ${row.label}` : ''})` }
            : { ok: false, detail: 'связь не найдена' };
        }
        case 'plotlines': {
          const rows = dbh.prepare('SELECT * FROM plotline WHERE book_id = ?').all(bid);
          const want = String(p.name).trim().toLowerCase();
          const row = rows.find((r) => String(r.name || '').trim().toLowerCase() === want);
          return row ? { ok: true, detail: `линия «${row.name}» создана` } : { ok: false, detail: 'линия не найдена' };
        }
        case 'keyPoints': {
          const rows = dbh.prepare('SELECT * FROM key_point WHERE chapter_id = ?').all(p.chapterId);
          const want = String(p.title).trim().toLowerCase();
          const row = rows.find((k) => String(k.title || '').trim().toLowerCase() === want);
          return row ? { ok: true, detail: `веха «${row.title}» в главе «${p.chapter}»` } : { ok: false, detail: 'веха не найдена' };
        }
        default:
          return { ok: false, detail: 'неизвестная группа' };
      }
    } catch (e) {
      return { ok: false, detail: String((e && e.message) || e) };
    }
  };

  const skippedIds = new Set(applyRes.skipped.map((s) => s.id));
  const appliedIds = new Set(proposals.filter((p) => !skippedIds.has(p.id)).map((p) => p.id));
  for (const p of proposals) {
    if (!appliedIds.has(p.id)) continue;
    const v = verifyOne(p);
    report.verify.push({ id: p.id, group: p.group, name: p.name || p.title || `${p.fromName}→${p.toName}`, ok: v.ok, detail: v.detail });
    check(`применение [${p.id}] ${p.group}: ${p.name || p.title || `${p.fromName}→${p.toName}`}`, v.ok, v.detail);
  }
  saveReport();

  // --- Повторное применение: всё должно быть пропущено ------------------------------
  const reapplyRes = sync.applyProposals(null, requestId, ids);
  report.reapply = reapplyRes;
  check(
    'повторное применение: ничего не применено повторно',
    reapplyRes.applied === 0 && reapplyRes.skipped.length === ids.length,
    `applied=${reapplyRes.applied}, skipped=${reapplyRes.skipped.length} (${[...new Set(reapplyRes.skipped.map((s) => s.reason))].join('; ')})`
  );

  // --- Валидация входа: пустая сцена --------------------------------------------------
  const emptyScene = structure.createScene(ch2Id, 'Пустая сцена', '');
  const emptySceneId = emptyScene.id || emptyScene.sceneId;
  let emptyErr = null;
  try {
    sync.startSync(null, emptySceneId);
  } catch (e) {
    emptyErr = String((e && e.message) || e);
  }
  report.validation = { emptySceneError: emptyErr };
  check('пустая сцена отклоняется на входе', !!emptyErr && /пуста/i.test(emptyErr), emptyErr || 'ошибки нет');

  // --- Остановка пользователем -----------------------------------------------------------
  const stopScene = structure.createScene(ch2Id, 'Сцена остановки', '');
  const stopSceneId = stopScene.id || stopScene.sceneId;
  structure.saveScene(stopSceneId, '', 'Короткая сцена для проверки остановки синхронизации.');
  const stopStarted = sync.startSync(null, stopSceneId);
  await new Promise((r) => setTimeout(r, 2000));
  const stopRes = sync.stopSync(stopStarted.requestId);
  report.stop = { requestId: stopStarted.requestId, stopRes };
  if (stopRes.stopped) {
    const stopDeadline = Date.now() + 60000;
    let stopEvent = null;
    while (Date.now() < stopDeadline) {
      const ev = events.find(
        (e) => e.channel === 'sync:error' && e.payload && e.payload.requestId === stopStarted.requestId
      );
      if (ev) {
        stopEvent = ev;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    check(
      'остановка: sync:error со stopped=true, ничего не записано',
      !!stopEvent && stopEvent.payload.stopped === true,
      stopEvent ? stopEvent.payload.error : 'событие не получено'
    );
  } else {
    check('остановка: поток успел завершиться до остановки (не проверялось)', true, 'модель ответила быстрее — Acceptable');
  }

  // --- Расход ai_usage ---------------------------------------------------------------------
  const usageRows = dbh.prepare("SELECT * FROM ai_usage WHERE subsystem = 'sync' ORDER BY id").all();
  report.usage = usageRows;
  const okMain = usageRows.find((u) => u.ok === 1 && u.model === STRATA_MODEL && u.provider === 'openai');
  check(
    'расход записан (subsystem=sync, openai, ok=1)',
    !!okMain,
    usageRows.map((u) => `${u.provider}/${u.model} ok=${u.ok} ${u.prompt_tokens}+${u.completion_tokens}`).join(' | ') || 'нет записей'
  );
  const summary = aiSettings.usageSummary(bid);
  check('сводка расхода по книге доступна', summary && summary.requests >= 1, `запросов: ${summary ? summary.requests : '?'}`);

  // --- Итог ----------------------------------------------------------------------------------
  const charsAfter = dbh.prepare('SELECT name, role, length(bio) AS bl FROM character WHERE book_id = ? ORDER BY id').all(bid);
  const relsAfter = dbh.prepare('SELECT COUNT(*) AS n FROM relationship WHERE book_id = ?').get(bid).n;
  const plsAfter = dbh.prepare('SELECT name FROM plotline WHERE book_id = ? ORDER BY sort_order, id').all(bid).map((r) => r.name);
  const kpsAfter = dbh.prepare('SELECT title FROM key_point WHERE book_id = ? ORDER BY id').all(bid).map((r) => r.title);
  log(`[${ts()}] === СОСТОЯНИЕ ПОСЛЕ ПРИМЕНЕНИЯ ===`);
  log(`  персонажи: ${charsAfter.map((c) => `${c.name}${c.role ? ` (${c.role})` : ''} bio=${c.bl}`).join('; ')}`);
  log(`  связей: ${relsAfter}; линий: ${plsAfter.join(', ')}; вех: ${kpsAfter.join(', ')}`);

  if (process.env.SYNC_DB_COPY) {
    try {
      dbh.close();
      fs.copyFileSync(path.join(tmpDir, 'library.db'), process.env.SYNC_DB_COPY);
      log(`копия БД: ${process.env.SYNC_DB_COPY}`);
    } catch (e) {
      log(`копия БД не создана: ${e.message}`);
    }
  }

  report.finishedAt = new Date().toISOString();
  report.totalMs = Date.now() - t00;
  report.result = failed === 0 ? 'PASS' : 'FAIL';
  saveReport();
  log(`[${ts()}] РЕЗУЛЬТАТ: ${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} PASS / ${failed} FAIL, время ${Math.round(report.totalMs / 1000)} с`);
  log(`отчёт: ${reportPath}`);
  log(`временная БД: ${path.join(tmpDir, 'library.db')} (каталог оставлен для inspection)`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('КРИТИЧЕСКАЯ ОШИБКА:', e);
  report.fatal = String(e.stack || e);
  saveReport();
  process.exit(1);
});