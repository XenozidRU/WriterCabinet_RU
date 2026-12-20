'use strict';
// ============================================================================
// Меню приложения (S0.5): только на русском (решение №7, ТЗ 7.2).
// Файл · Вид · Справка. «О программе» сообщает рендереру открыть диалог.
// Шаблон вынесен в чистую функцию — его же проверяет scripts/check-menu.js.
// ============================================================================

const { Menu } = require('electron');

// Чистый шаблон меню. options.onAbout — колбэк пункта «О программе».
function menuTemplate(options = {}) {
  const { onAbout } = options;
  return [
    {
      label: 'Файл',
      submenu: [
        { label: 'Выход', role: 'close', accelerator: 'CmdOrCtrl+Q' }
      ]
    },
    {
      label: 'Вид',
      submenu: [
        { label: 'Перезагрузить', role: 'reload', accelerator: 'CmdOrCtrl+R' },
        { label: 'Полноэкранный режим', role: 'togglefullscreen' },
        { label: 'Панель разработчика', role: 'toggleDevTools', accelerator: 'CmdOrCtrl+Shift+I' }
      ]
    },
    {
      label: 'Справка',
      submenu: [
        { label: 'О программе', click: () => onAbout?.() }
      ]
    }
  ];
}

// Устанавливает меню приложения. getWindow — геттер актуального окна
// (окно может пересоздаваться); send о «О программе» уходит рендереру.
function installApplicationMenu(getWindow, options = {}) {
  const template = menuTemplate({
    onAbout: () => {
      const win = getWindow();
      if (win && !win.isDestroyed()) win.webContents.send('menu:about');
    }
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

module.exports = { menuTemplate, installApplicationMenu };