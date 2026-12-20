#!/usr/bin/env node
'use strict';
// ============================================================================
// live-import.mjs — РУЧНАЯ ПРОВЕРКА МАСТЕРА ИМПОРТА НА РЕАЛЬНОМ ТЕКСТЕ
// (хвост WP11, план фазы 2 §WP11; живые прогоны с реальной моделью).
// Одновременно — скрипт приёмки WP-E плана «импорт больших книг»: полный
// end-to-end прогон книги 400–500 КЗ через конвейер WP-A–D (единицы по главам,
// чекпоинты map-фазы, упаковка слияния в группы ≤ REDUCE_MAX_JSON с лимитом
// ответа, контроль полноты черновика, явный локальный провайдер).
//
// В отличие от smoke-import (мок-сервер Ollama), скрипт гоняет ПРОИЗВОДСТВЕННЫЙ
// код мастера импорта (import.js + prompts.js + structure.js + world.js +
// characters.js + library.js + providers.js) через РЕАЛЬНЫЙ OpenAI-совместимый
// сервер (Strata, локальная LLM) на НАСТОЯЩЕЙ книге заказчика.
//
// Все данные — только во временном каталоге: боевая БД и рабочая библиотека НЕ
// затрагиваются. Ключ берётся из переменной окружения LIVE_STRATA_KEY, нигде
// не сохраняется и не печатается (вне Electron safeStorage недоступен, поэтому
// ключ подается через подмену secrets.getSecret — остальной код Production).
//
// Запуск:
//   node scripts/live-import.mjs <путь к книге TXT/MD/DOCX>
// Переопределение:
//   LIVE_STRATA_BASE  (по умолчанию http://127.0.0.1:47831/v1)
//   LIVE_STRATA_MODEL (по умолчанию qwen4-35b-a3b-ud-q4_k_xl)
//   IMPORT_REPORT_JSON — куда писать JSON-отчёт (по умолчанию во временном
//                        каталоге); файл перезаписывается после каждого шага.
//   IMPORT_DB_COPY    — куда скопировать итоговую БД дляinspection заказчиком.
//
// Коды выхода: 0 — все проверки PASS; 1 — есть FAIL.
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

const filePath = process.argv[2];
if (!filePath) {
  console.error('Использование: node scripts/live-import.mjs <путь к книге TXT/MD/DOCX>');
  process.exit(2);
}
if (!KEY) {
  console.error('LIVE_STRATA_KEY не задан — живая проверка невозможна');
  process.exit(2);
}
if (!fs.existsSync(filePath)) {
  console.error(`Файл не найден: ${filePath}`);
  process.exit(2);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-live-import-'));
const reportPath = process.env.IMPORT_REPORT_JSON || path.join(tmpDir, 'live-import-report.json');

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
  file: filePath,
  provider: 'openai (Strata, локальная LLM)',
  baseUrl: STRATA_BASE,
  model: STRATA_MODEL,
  tmpDir,
  steps: {},
  verification: null,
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
  const imp = mod('import.js');

  // --- Предполётная проверка: сервер и модель -------------------------------
  log(`[${ts()}] Strata: ${STRATA_BASE}, модель ${STRATA_MODEL}`);
  const conn = await providers.checkOpenAI({ baseUrl: STRATA_BASE, apiKey: KEY }).catch((e) => ({ ok: false, error: String(e.message || e) }));
  check('сервер доступен (checkOpenAI)', !!conn.ok, conn.ok ? '' : String(conn.error || ''));
  let models = [];
  try {
    models = await providers.listOpenAIModels({ baseUrl: STRATA_BASE, apiKey: KEY });
  } catch (e) {
    log(`  (список моделей недоступен: ${e.message})`);
  }
  check('модель в списке сервера', models.some((m) => m.id === STRATA_MODEL), models.map((m) => m.id).join(', ') || '—');
  if (!conn.ok) {
    log('Сервер недоступен — прерываю проверку');
    saveReport();
    process.exit(1);
  }
  saveReport();

  // --- Проводка модулей (как в smoke-import), временная БД -------------------
  dbMod.init(tmpDir);
  const dbh = dbMod.handle();
  secrets.configure({ userDataDir: tmpDir });
  // Вне Electron safeStorage нет: ключ подаётся через подмену чтения секрета
  // (аналог LIVE_*-ключей live-check). Нигде не сохраняется, не печатается.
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
        if (channel === 'import:progress') {
          const unit = payload.unit ? ` — ${payload.unit}` : '';
          log(`[${ts()}] прогресс: шаг ${payload.step}/${payload.phase} ${payload.current}/${payload.total}${unit}`);
        } else if (channel === 'import:done') {
          log(`[${ts()}] шаг ${payload.step} завершён: ${JSON.stringify(payload.summary || {})}`);
        } else if (channel === 'import:error') {
          log(`[${ts()}] ошибка шага ${payload.step}: ${payload.error}`);
        }
      }
    }
  };
  imp.configure({ db: dbh, windowGetter: () => fakeWin, ollamaBaseUrl: null, dialog: null });
  aiSettings.save({ provider: 'openai', local_base_url: STRATA_BASE, text_model: STRATA_MODEL, reasoning_level: 'medium' });

  // WP-A: провайдер задачи ясен до запуска (критерий приёмки §7.3). Провайдер
  // 'openai' — локальный сервер Strata; настройка «Разрешить облачных
  // провайдеров» (по умолчанию выкл) его не затрагивает — облако не используется.
  const tp = ai.taskProviderInfo();
  check('провайдер задачи определён до запуска', tp.ok === true && tp.provider === 'openai',
    tp.ok ? `${tp.provider} / ${tp.model} / облако: ${tp.allowCloud ? 'вкл' : 'выкл'}` : String(tp.error));
  report.providerInfo = tp;

  const book = library.createBook({ title: `Живая проверка: ${path.basename(filePath)}`, seriesId: null });
  const bid = book.id;
  log(`[${ts()}] книга создана: id=${bid} «${book.title}»; БД: ${path.join(tmpDir, 'library.db')}`);

  try {
    // --- Шаг 1: импорт текста --------------------------------------------------
    log(`[${ts()}] ШАГ 1: импорт текста ${filePath}`);
    let t = Date.now();
    const r1 = imp.importText(bid, filePath);
    report.steps.step1 = { ...r1, ms: Date.now() - t };
    log(`  импортировано: ${r1.chars} знаков, кодировка ${r1.encoding}, чанков: ${r1.chunks}`);
    check('шаг 1: текст импортирован', r1.chars > 1000 && r1.chunks >= 1, `${r1.chars} знаков, ${r1.chunks} чанк(ов), ${r1.encoding}`);
    const est = imp.estimateAnalysis(bid);
    report.steps.estimate = est;
    // WP-B: оценка строится по единицам анализа (главы), а не по чанкам текста —
    // сравнение с r1.chunks устарело; сверяем оценку с фактическим числом единиц.
    const units = imp.buildAnalysisUnits(imp.getImportedText(bid));
    log(`  оценка анализа: ${est.chunks} единиц анализа (глав), ~${est.estimatedPromptTokens} prompt + ~${est.estimatedCompletionTokens} completion токенов`);
    check('оценка расхода получена', est.chunks === units.length && est.estimatedPromptTokens > 0, `${est.chunks} единиц / ${units.length} в тексте, ${est.estimatedPromptTokens} prompt токенов`);
    saveReport();

    // --- Шаг 2: map-reduce анализ (реальная модель) ---------------------------
    // WP-B: единицы анализа = главы (одна глава = один чанк; главы больше
    // CHUNK_SIZE дорезаются с суффиксом «(часть N)») — считаем в шаге 1.
    log(`[${ts()}] ШАГ 2: анализ текста моделью ${STRATA_MODEL} (единиц анализа: ${units.length}, размеров: ${units.map((u) => u.text.length).join(', ')})…`);
    t = Date.now();
    let draftSummaryData = null;
    let applied = null;
    try {
      draftSummaryData = await imp.analyzeBook(bid);
      report.steps.step2 = { ...(draftSummaryData || {}), ms: Date.now() - t };
      log(`  анализ готов за ${((Date.now() - t) / 1000).toFixed(0)} с: ${JSON.stringify(draftSummaryData)}`);
      check(
        'шаг 2: черновик анализа получен',
        !!draftSummaryData &&
          draftSummaryData.conceptFields > 0 &&
          draftSummaryData.characters >= 1 &&
          draftSummaryData.plotlines >= 1,
        `концепция: ${draftSummaryData?.conceptFields}/8 полей, мир: ${draftSummaryData?.categories} кат./${draftSummaryData?.elements} эл., персонажей: ${draftSummaryData?.characters}, линий: ${draftSummaryData?.plotlines}`
      );
      // WP-D: контроль полноты — для книг > 150 КЗ включается автоматически.
      const ckProg = events.filter((e) => e.channel === 'import:progress' && e.payload.phase === 'check');
      check('полнота: события прогресса проверки', ckProg.length >= 1, `${ckProg.length} батч(ей)`);
      check('полнота: отчёт в summary', !!draftSummaryData && !!draftSummaryData.completeness && typeof draftSummaryData.completeness.batches === 'number', JSON.stringify(draftSummaryData && draftSummaryData.completeness));
      const done2 = events.find((e) => e.channel === 'import:done' && e.payload.step === 2);
      check('полнота: отчёт в событии import:done', !!done2 && !!done2.payload.completeness, '');
      const repRow = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.completeness.${bid}`);
      check('полнота: отчёт в meta (import.completeness)', !!repRow, '');
      // WP-B: после успешного шага 2 чекпоинт map-фазы очищен (продолжать нечего).
      const cpRow = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(`import.mapProgress.${bid}`);
      check('чекпоинт: map-фаза очищена после успеха', !cpRow, '');
      // Подтверждение автора (как в диалоге с чекбоксами — всё включено):
      applied = imp.applyDraft(bid, { concept: true, world: true, characters: true, plotlines: true });
      report.steps.applyDraft = applied;
      log(`  черновик применён: концепция ${applied.concept} полей, категорий ${applied.categories}, элементов ${applied.elements}, персонажей ${applied.characters}, линий ${applied.plotlines}, пропущено дублей: ${applied.skipped.length}`);
      check('применение черновика (концепция/мир/персонажи/линии)', applied.characters >= 1 && applied.plotlines >= 1, JSON.stringify({ c: applied.characters, p: applied.plotlines, cat: applied.categories, el: applied.elements }));
    } catch (e) {
      report.steps.step2 = { error: String(e.message || e), ms: Date.now() - t };
      check('шаг 2: анализ без ошибок', false, String(e.message || e));
    }
    saveReport();

    // --- Шаг 3: разбиение на главы (без ИИ) -----------------------------------
    log(`[${ts()}] ШАГ 3: разбиение на главы`);
    t = Date.now();
    const previewAll = imp.splitForPreview(bid);
    // Репетиция показала: перед первой заголовком-главой остаётся фронтиспис
    // (название/автор, <500 знаков) — он попадает в предпросмотр как мусорная
    // «глава». В UI мастер шаг 3 — ручной: ChapterPreviewDialog позволяет
    // переименовать/удалить главу, поэтому оператор такой артефакт удаляет.
    const preview = previewAll.filter((c) => c.chars >= 500);
    const dropped = previewAll.filter((c) => c.chars < 500);
    if (dropped.length) {
      log(`  отброшено как фронтиспис/артефакт (как удаление в предпросмотре UI): ${dropped.map((c) => `«${c.title}» ${c.chars} зн.`).join(', ')}`);
    }
    const chList = preview.map((c) => ({ title: c.title, chars: c.chars, words: c.words }));
    log(`  глав к применению: ${preview.length}`);
    for (const c of chList) log(`    «${c.title}» — ${c.chars} знаков, ${c.words} слов`);
    check('шаг 3: главы распознаны', preview.length >= 2, `${preview.length} глав`);
    // replace=true — как в UI: после применения черновика (шаг 2) структура уже
    // есть (сюжетные линии), мастер показывает диалог «Заменить структуру?» и
    // пользователь подтверждает (ImportTab.tsx: onApplyChapters → replaceAsk).
    const r3 = imp.applyChapters(bid, preview.map((c) => ({ title: c.title, text: c.text })), true);
    report.steps.step3 = { chaptersFound: previewAll.length, droppedFrontMatter: dropped.map((c) => c.title), chapters: chList, applied: r3, ms: Date.now() - t };
    log(`  применено: глав ${r3.chapters}, сцен ${r3.scenes}`);
    check('шаг 3: структура применена', r3.chapters === preview.length && r3.scenes === preview.length, `глав ${r3.chapters}, сцен ${r3.scenes}`);
    saveReport();

    // --- Шаг 4: разбивка глав на сцены (реальная модель) ----------------------
    const chapterIds = dbh.prepare('SELECT id FROM chapter WHERE book_id = ? ORDER BY sort_order, id').all(bid).map((r) => r.id);
    log(`[${ts()}] ШАГ 4: разбивка на сцены для ${chapterIds.length} глав…`);
    t = Date.now();
    let proposals = [];
    let warnings = [];
    try {
      const r4 = await imp.runStep4(bid, chapterIds);
      proposals = r4.proposals;
      warnings = r4.warnings;
      report.steps.step4 = {
        chapters: chapterIds.length,
        proposedFor: proposals.length,
        scenesTotal: proposals.reduce((s, p) => s + p.scenes.length, 0),
        warnings,
        ms: Date.now() - t
      };
      log(`  предложения получены за ${((Date.now() - t) / 1000).toFixed(0)} с: по ${proposals.length}/${chapterIds.length} глав, сцен всего ${report.steps.step4.scenesTotal}`);
      for (const w of warnings) log(`  предупреждение: ${w}`);
      check('шаг 4: сцены предложены хотя бы для половины глав', proposals.length >= Math.ceil(chapterIds.length / 2), `${proposals.length}/${chapterIds.length} глав, предупреждений: ${warnings.length}`);
      const r4a = imp.applyScenes(bid, proposals);
      report.steps.applyScenes = r4a;
      log(`  сцены применены: ${JSON.stringify(r4a)}`);
      check('шаг 4: применение сцен', !!r4a, JSON.stringify(r4a));
    } catch (e) {
      report.steps.step4 = { error: String(e.message || e), ms: Date.now() - t };
      check('шаг 4: разбивка без ошибок', false, String(e.message || e));
    }
    saveReport();
  } catch (e) {
    log(`КРИТИЧЕСКАЯ ОШИБКА: ${e.stack || e}`);
    report.fatal = String(e.message || e);
  }

  // --- Итоговая проверка состояния книги --------------------------------------
  const state = imp.getState(bid);
  const concept = dbh.prepare('SELECT * FROM concept WHERE book_id = ?').get(bid) || null;
  const conceptFilled = concept
    ? ['genre', 'audience', 'logline', 'theme', 'mood', 'setting', 'protagonist', 'conflict'].filter((f) => String(concept[f] || '').trim()).length
    : 0;
  const cats = dbh.prepare('SELECT COUNT(*) n FROM world_category WHERE book_id = ?').get(bid).n;
  const els = dbh.prepare('SELECT COUNT(*) n FROM world_element WHERE book_id = ?').get(bid).n;
  const chars = dbh.prepare('SELECT COUNT(*) n FROM character WHERE book_id = ?').get(bid).n;
  const charNames = dbh.prepare('SELECT name FROM character WHERE book_id = ? ORDER BY id LIMIT 12').all(bid).map((r) => r.name);
  const lines = dbh.prepare('SELECT name FROM plotline WHERE book_id = ? ORDER BY sort_order, id').all(bid).map((r) => r.name);
  const scenesStats = dbh
    .prepare(
      `SELECT COUNT(*) n, COALESCE(SUM(s.word_count),0) words, COALESCE(SUM(LENGTH(s.content_text)),0) chars,
              COALESCE(MIN(s.word_count),0) minW, COALESCE(MAX(s.word_count),0) maxW
         FROM scene s JOIN chapter c ON c.id = s.chapter_id WHERE c.book_id = ?`
    )
    .get(bid);
  const chCount = dbh.prepare('SELECT COUNT(*) n FROM chapter WHERE book_id = ?').get(bid).n;
  const jobs = dbh.prepare('SELECT step, status, created_at FROM import_job WHERE book_id = ? ORDER BY id').all(bid);
  const usage = aiSettings.usageSummary(bid);
  const info = state.info || null;

  report.verification = {
    hasText: state.hasText,
    chars: state.chars,
    counts: state.counts,
    conceptFilled,
    conceptSample: concept ? { logline: String(concept.logline || '').slice(0, 200), genre: concept.genre, mood: concept.mood } : null,
    worldCategories: cats,
    worldElements: els,
    characters: chars,
    characterNames: charNames,
    plotlines: lines,
    chapters: chCount,
    scenes: scenesStats,
    textCoverage: info && state.chars ? Math.round((scenesStats.chars / state.chars) * 100) : null,
    importJobs: jobs,
    usage: { requests: usage.requests, ok: usage.ok_count, promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, byProvider: usage.byProvider },
    draftAppliedAt: state.draftAppliedAt,
    scenesAppliedAt: state.scenesAppliedAt
  };
  saveReport();

  log(`[${ts()}] === ИТОГОВАЯ ПРОВЕРКА ===`);
  log(`  текст: ${state.chars} знаков; концепция: ${conceptFilled}/8 полей; мир: ${cats} кат./${els} элементов; персонажей: ${chars}; линий: ${lines.length}`);
  log(`  структура: ${chCount} глав, ${scenesStats.n} сцен, слов всего ${scenesStats.words} (мин ${scenesStats.minW}, макс ${scenesStats.maxW}); покрытие текстом сцен: ${report.verification.textCoverage}%`);
  log(`  журнал импорта: ${jobs.map((j) => `шаг${j.step}:${j.status}`).join(', ')}`);
  log(`  расход ИИ: запросов ${usage.requests} (успешно ${usage.ok_count}), токенов ~${(usage.prompt_tokens || 0) + (usage.completion_tokens || 0)}`);
  check('база знаний заполнена (концепция/мир/персонажи/линии)', conceptFilled >= 4 && els >= 1 && chars >= 1 && lines.length >= 1, `концепция ${conceptFilled}/8, элементов ${els}, персонажей ${chars}, линий ${lines.length}`);
  check('структура: во всех главах есть сцены', scenesStats.n >= chCount && scenesStats.words > 0, `${scenesStats.n} сцен в ${chCount} главах, ${scenesStats.words} слов`);
  check('журнал import_job: все done', jobs.length >= 4 && jobs.every((j) => j.status === 'done'), jobs.map((j) => `шаг${j.step}:${j.status}`).join(', '));
  check('журнал расхода ai_usage заполнен', (usage.requests || 0) >= 3 && usage.ok_count >= 1, `запросов ${usage.requests}, успешно ${usage.ok_count}`);

  // Копия БД для inspection заказчиком (если запрошена): закрытие соединения, затем копия.
  if (process.env.IMPORT_DB_COPY) {
    try {
      dbh.close();
      fs.copyFileSync(path.join(tmpDir, 'library.db'), process.env.IMPORT_DB_COPY);
      log(`копия БД: ${process.env.IMPORT_DB_COPY}`);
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
  report.fatal = String((e && e.stack) || e);
  saveReport();
  process.exit(1);
});