'use strict';
// ============================================================================
// Самопроверка меню (S0.5, критерий приёмки: «в меню нет английских надписей»).
// Запуск: npm run check-menu — под Electron, окно не открывается.
// ============================================================================

const { app, Menu } = require('electron');
const { menuTemplate } = require('../src/main/menu');

function fail(msg) {
  console.error('check-menu: FAIL —', msg);
  app.exit(1);
}

// 1. Шаблон валиден: buildFromTemplate не бросает исключение.
const template = menuTemplate({ onAbout: () => {} });
try {
  Menu.buildFromTemplate(template);
} catch (e) {
  fail('шаблон меню невалиден: ' + e.message);
}

// 2. Обязательная структура (план, S0.5).
const expected = {
  Файл: ['Выход'],
  Вид: ['Перезагрузить', 'Полноэкранный режим', 'Панель разработчика'],
  Справка: ['О программе']
};
for (const [top, items] of Object.entries(expected)) {
  const section = template.find((t) => t.label === top);
  if (!section) fail(`нет меню «${top}»`);
  const labels = (section.submenu || []).map((i) => i.label);
  for (const it of items) {
    if (!labels.includes(it)) fail(`в меню «${top}» нет пункта «${it}»`);
  }
}
const topLabels = template.map((t) => t.label).join(' · ');
if (topLabels !== 'Файл · Вид · Справка') fail(`неожиданный верхний уровень: ${topLabels}`);

// 3. Ни одной латинской буквы в надписях (критерий приёмки).
const latin = /[A-Za-z]/;
(function walk(items, where) {
  for (const it of items) {
    if (latin.test(it.label || '')) fail(`английская надпись: «${it.label}» (${where})`);
    if (it.submenu) walk(it.submenu, `${where} → ${it.label}`);
  }
})(template, 'корень');

console.log('check-menu: PASS — Файл · Вид · Справка, надписи только на русском');
app.exit(0);