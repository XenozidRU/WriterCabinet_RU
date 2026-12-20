'use strict';
// ============================================================================
// Настройки приложения (WP8, ТЗ 5.1.13): таблица app_settings (одна строка
// id = 1). Тема, язык (только русский), карта истории (сцены списком, линий
// на стр.), поведение рабочей области. Репозиторий по образцу library.js:
// configure({ db }), get(), save(data), registerIpc(ipcMain).
// ============================================================================

const THEMES = new Set(['light', 'dark', 'system']);
const MAP_VIEWS = new Set(['list', 'graph']);
// Отладка №3 (заказчик 16.12.2026): «Сюжетных линий на странице» — от 2 до 5, по умолчанию 2.
const PLOT_LINES_MIN = 2;
const PLOT_LINES_MAX = 5;
const PLOT_LINES_DEFAULT = 2;

/** Значение «линий на стр.»: в диапазоне 2–5. Старые значения вне диапазона
 * (например, 10 из старого диапазона 1–100) сбрасываются к значению по умолчанию. */
function normalizePlotlines(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v) || v < PLOT_LINES_MIN || v > PLOT_LINES_MAX) return PLOT_LINES_DEFAULT;
  return v;
}

let dbh = null;

function configure({ db }) {
  dbh = db;
}

function requireReady() {
  if (!dbh) throw new Error('appsettings: не настроен (configure не вызван)');
}

function defaults() {
  return {
    theme: 'system',
    language: 'ru',
    map_view: 'graph',
    map_scenes_as_list: 1,
    plotlines_per_page: PLOT_LINES_DEFAULT,
    workspace_behavior: 'auto'
  };
}

/** Текущие настройки (строку гарантированно создаёт схема). */
function get() {
  requireReady();
  const row = dbh.prepare('SELECT * FROM app_settings WHERE id = 1').get();
  if (!row) return defaults();
  return {
    theme: row.theme,
    language: row.language,
    map_view: row.map_view,
    map_scenes_as_list: row.map_scenes_as_list,
    plotlines_per_page: normalizePlotlines(row.plotlines_per_page),
    workspace_behavior: row.workspace_behavior
  };
}

/** Сохранение (только белые списки полей; значения валидируются). */
function save(data) {
  requireReady();
  const cur = get();
  const next = { ...cur };

  if (data.theme !== undefined) {
    if (!THEMES.has(data.theme)) throw new Error('Недопустимая тема');
    next.theme = data.theme;
  }
  if (data.map_view !== undefined) {
    if (!MAP_VIEWS.has(data.map_view)) throw new Error('Недопустимый вид карты истории');
    next.map_view = data.map_view;
  }
  if (data.map_scenes_as_list !== undefined) {
    next.map_scenes_as_list = data.map_scenes_as_list ? 1 : 0;
  }
  if (data.plotlines_per_page !== undefined) {
    const n = Math.round(Number(data.plotlines_per_page));
    if (!Number.isFinite(n) || n < PLOT_LINES_MIN || n > PLOT_LINES_MAX) {
      throw new Error(`Число линий на стр.: от ${PLOT_LINES_MIN} до ${PLOT_LINES_MAX}`);
    }
    next.plotlines_per_page = n;
  }
  if (data.workspace_behavior !== undefined) {
    // Значение по ТЗ 5.1.13: поведение рабочей области. Свободная строка
    // (пресеты UI), но ограничена длиной.
    const v = String(data.workspace_behavior || '').trim();
    next.workspace_behavior = v ? v.slice(0, 40) : 'auto';
  }
  // language не меняем: интерфейс только русский (ТЗ, решение №7).

  dbh
    .prepare(
      `UPDATE app_settings
          SET theme = ?, map_view = ?, map_scenes_as_list = ?,
              plotlines_per_page = ?, workspace_behavior = ?,
              updated_at = datetime('now')
        WHERE id = 1`
    )
    .run(next.theme, next.map_view, next.map_scenes_as_list, next.plotlines_per_page, next.workspace_behavior);
  return get();
}

function registerIpc(ipcMain) {
  ipcMain.handle('appsettings:get', () => get());
  ipcMain.handle('appsettings:save', (_e, data) => save(data));
}

module.exports = { configure, defaults, get, save, registerIpc, THEMES, MAP_VIEWS };