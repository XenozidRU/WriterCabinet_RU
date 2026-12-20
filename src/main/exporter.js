'use strict';
// ============================================================================
// Экспорт книги (WP8, ТЗ 5.1.12; решение №3: TXT/MD/FB2/EPUB).
// Обход структуры: сюжетная линия → акт → глава → сцена (content_text).
// Рендереры: TXT (простой текст), MD (Markdown), FB2 (XML FictionBook 2.1),
// EPUB (свой минимальный ZIP-писатель: mimetype первым, container.xml,
// content.opf, nav.xhtml, toc.ncx, style.css) — без внешних зависимостей.
// Диалог сохранения — только в main-процессе (electron.dialog).
// Чистые функции (collectDocument/render*) не требуют electron — их проверяет
// scripts/smoke-wp8.mjs.
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const FORMATS = new Set(['txt', 'md', 'fb2', 'epub']);
const SCOPES = new Set(['book', 'chapter', 'scene']);

let dbh = null;
let assetsDir = null;

function configure({ db, assets }) {
  dbh = db;
  assetsDir = assets;
}

function requireReady() {
  if (!dbh) throw new Error('exporter: не настроен (configure не вызван)');
}

// --- Сбор документа ----------------------------------------------------------

const ROW_FIELDS = `
  c.id AS chapter_id, c.title AS chapter_title, c.synopsis AS chapter_synopsis,
  p.name AS plotline_name, p.sort_order AS pl_order, p.id AS plotline_id,
  a.name AS act_name, a.id AS act_id, a.sort_order AS act_order,
  s.id AS scene_id, s.title AS scene_title, s.content_text AS text, s.sort_order AS sc_order`;

/**
 * Собирает документ для экспорта.
 * scope: 'book' | 'chapter' | 'scene'; chapterId/sceneId — для соответствующих объёмов.
 * Возвращает { book, cover, plotlines: [{name, acts:[{name, chapters:[{title, scenes:[{title, text}]}]}]}] }.
 */
function collectDocument(bookId, opts = {}) {
  requireReady();
  const bid = Number(bookId);
  const scope = SCOPES.has(opts.scope) ? opts.scope : 'book';

  const book = dbh
    .prepare(
      `SELECT b.id, b.title, b.cover_image_id, s.name AS series_name
         FROM book b LEFT JOIN series s ON s.id = b.series_id
        WHERE b.id = ?`
    )
    .get(bid);
  if (!book) throw new Error('Книга не найдена');

  let rows;
  if (scope === 'chapter') {
    rows = dbh
      .prepare(
        `SELECT ${ROW_FIELDS}
           FROM chapter c
           JOIN act a ON a.id = c.act_id
           JOIN plotline p ON p.id = a.plotline_id
           LEFT JOIN scene s ON s.chapter_id = c.id
          WHERE c.id = ?
          ORDER BY s.sort_order, s.id`
      )
      .all(Number(opts.chapterId));
  } else if (scope === 'scene') {
    rows = dbh
      .prepare(
        `SELECT ${ROW_FIELDS}
           FROM scene s
           JOIN chapter c ON c.id = s.chapter_id
           JOIN act a ON a.id = c.act_id
           JOIN plotline p ON p.id = a.plotline_id
          WHERE s.id = ?`
      )
      .all(Number(opts.sceneId));
  } else {
    rows = dbh
      .prepare(
        `SELECT ${ROW_FIELDS}
           FROM chapter c
           JOIN act a ON a.id = c.act_id
           JOIN plotline p ON p.id = a.plotline_id
           LEFT JOIN scene s ON s.chapter_id = c.id
          WHERE c.book_id = ?
          ORDER BY p.sort_order, p.id, a.sort_order, a.id, c.sort_order, c.id, s.sort_order, s.id`
      )
      .all(bid);
  }

  // Сборка дерева plotline → act → chapter → scene.
  const plotlines = [];
  const plIndex = new Map();
  for (const r of rows) {
    let pl = plIndex.get(r.plotline_id);
    if (!pl) {
      pl = { name: r.plotline_name || '', acts: [] };
      plIndex.set(r.plotline_id, pl);
      plotlines.push(pl);
    }
    let act = pl.acts.find((x) => x._id === r.act_id);
    if (!act) {
      act = { _id: r.act_id, name: r.act_name || '', chapters: [] };
      pl.acts.push(act);
    }
    let ch = act.chapters.find((x) => x._id === r.chapter_id);
    if (!ch) {
      ch = { _id: r.chapter_id, title: r.chapter_title || '', scenes: [] };
      act.chapters.push(ch);
    }
    // LEFT JOIN без сцен даёт строку с NULL-полями сцены — сцену не добавляем.
    if (r.scene_id !== null && r.scene_id !== undefined) {
      ch.scenes.push({ title: r.scene_title || '', text: r.text ?? '' });
    }
  }

  const cover = readCover(book);
  return {
    book: { id: book.id, title: book.title, series_name: book.series_name || null },
    cover,
    plotlines: plotlines.map((pl) => ({
      name: pl.name,
      acts: pl.acts.map((a) => ({
        name: a.name,
        chapters: a.chapters.map((c) => ({
          title: c.title,
          scenes: c.scenes.map((s) => ({ title: s.title, text: s.text }))
        }))
      }))
    }))
  };
}

function readCover(book) {
  if (!book.cover_image_id || !assetsDir) return null;
  try {
    const row = dbh.prepare('SELECT path FROM image_asset WHERE id = ?').get(book.cover_image_id);
    if (!row) return null;
    const abs = path.resolve(assetsDir, row.path);
    if (!abs.startsWith(path.resolve(assetsDir)) || !fs.existsSync(abs)) return null;
    const ext = path.extname(abs).slice(1).toLowerCase() || 'jpg';
    return { data: fs.readFileSync(abs), ext };
  } catch {
    return null;
  }
}

// --- Общие помощники ---------------------------------------------------------

function paragraphsOf(text) {
  // Абзацы = блоки, разделённые пустыми строками; переносы внутри блока — пробелы.
  return String(text || '')
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function xmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function htmlEscape(s) {
  return xmlEscape(s);
}

function sanitizeFileName(name) {
  const s = String(name || '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s || 'книга';
}

// Обход документа коллбэком (plotline, act, chapter, chapterIndex, scene).
function forEachSection(doc, cb) {
  let chapterNo = 0;
  const multiPlotline = doc.plotlines.filter((p) => p.name).length > 1;
  for (const pl of doc.plotlines) {
    for (const act of pl.acts) {
      for (const ch of act.chapters) {
        chapterNo += 1;
        for (const sc of ch.scenes) cb({ pl, act, ch, sc, chapterNo, multiPlotline });
        if (ch.scenes.length === 0) cb({ pl, act, ch, sc: null, chapterNo, multiPlotline });
      }
    }
  }
}

// --- TXT ---------------------------------------------------------------------

function renderTxt(doc) {
  const out = [];
  out.push(doc.book.title);
  if (doc.book.series_name) out.push(`Серия: ${doc.book.series_name}`);
  out.push('');
  let lastPl = null;
  let lastAct = null;
  forEachSection(doc, ({ pl, act, ch, sc, chapterNo }) => {
    if (pl !== lastPl) {
      if (lastPl !== null) out.push('');
      if (pl.name) out.push(pl.name);
      lastPl = pl;
      lastAct = null;
    }
    if (act !== lastAct) {
      if (act.name) out.push(act.name);
      lastAct = act;
    }
    out.push('');
    out.push(`Глава ${chapterNo}. ${ch.title}`);
    out.push('-'.repeat(Math.min(60, `Глава ${chapterNo}. ${ch.title}`.length)));
    out.push('');
    if (sc) {
      if (sc.title) {
        out.push(sc.title);
        out.push('');
      }
      for (const p of String(sc.text || '').split(/\r?\n/)) out.push(p);
      out.push('');
    }
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

// --- Markdown ----------------------------------------------------------------

function renderMd(doc) {
  const out = [`# ${doc.book.title}`, ''];
  if (doc.book.series_name) out.push(`*Серия: «${doc.book.series_name}»*`, '');
  forEachSection(doc, ({ pl, act, ch, sc, chapterNo, multiPlotline }) => {
    if (multiPlotline && pl.name) out.push(`## ${pl.name}`, '');
    if (act.name) out.push(`### ${act.name}`, '');
    out.push(`#### Глава ${chapterNo}. ${ch.title}`, '');
    if (sc) {
      if (sc.title) out.push(`##### ${sc.title}`, '');
      for (const p of paragraphsOf(sc.text)) out.push(p, '');
    }
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

// --- FB2 ----------------------------------------------------------------------

function fb2Paragraphs(text) {
  return paragraphsOf(text)
    .map((p) => `<p>${xmlEscape(p)}</p>`)
    .join('\n');
}

function renderFb2(doc) {
  const title = xmlEscape(doc.book.title);
  const bodyParts = [];
  const openStack = [];

  const openSection = (titleHtml) => {
    bodyParts.push(`<section>${titleHtml ? `<title>${titleHtml}</title>` : ''}`);
    openStack.push(true);
  };
  const closeSection = () => {
    bodyParts.push('</section>');
    openStack.pop();
  };

  let lastPl = null;
  let lastAct = null;
  forEachSection(doc, ({ pl, act, ch, sc, chapterNo, multiPlotline }) => {
    if (pl !== lastPl) {
      if (lastPl !== null) closeSection();
      if (pl.name && multiPlotline) openSection(`<p>${xmlEscape(pl.name)}</p>`);
      lastPl = pl;
      lastAct = null;
    }
    if (act !== lastAct) {
      if (lastAct !== null && lastAct.name) closeSection();
      if (act.name) openSection(`<p>${xmlEscape(act.name)}</p>`);
      lastAct = act;
    }
    openSection(`<p>Глава ${chapterNo}. ${xmlEscape(ch.title)}</p>`);
    if (sc) {
      const inner = [];
      if (sc.title) inner.push(`<title><p>${xmlEscape(sc.title)}</p></title>`);
      const paras = fb2Paragraphs(sc.text);
      if (paras) inner.push(paras);
      bodyParts.push(`<section>${inner.join('')}</section>`);
    }
    closeSection();
  });
  // Закрыть незакрытые уровни (линия/акт).
  while (openStack.length) closeSection();

  const series = doc.book.series_name
    ? `\n<sequence name="${xmlEscape(doc.book.series_name)}"/>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.gribuser.ru/xml/fictionbook/2.0/l">
<description>
<title-info>
<book-title>${title}</book-title>${series}
<lang>ru</lang>
</title-info>
<document-info>
<program-used>Кабинет Кабира</program-used>
<date value="${new Date().toISOString().slice(0, 10)}">${new Date().toLocaleDateString('ru-RU')}</date>
</document-info>
</description>
<body>
${bodyParts.join('\n')}
</body>
</FictionBook>
`;
}

// --- EPUB: минимальный ZIP-писатель -------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: (((d.getFullYear() - 1980) & 0x7f) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

/**
 * Собирает ZIP-архив из записей [{ name, data: Buffer, stored?: boolean }].
 * Порядок записей сохраняется; stored=true — без сжатия (нужно для mimetype).
 */
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = dosTime(new Date());
  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const data = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data), 'utf8');
    const stored = !!ent.stored || data.length === 0;
    const comp = stored ? data : zlib.deflateRawSync(data, { level: 9 });
    const method = stored ? 0 : 8;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // флаг UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(now.time, 10);
    local.writeUInt16LE(now.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(now.time, 12);
    cd.writeUInt16LE(now.date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

const EPUB_CSS = `body { font-family: serif; line-height: 1.5; margin: 5%; }
h1, h2, h3 { font-family: sans-serif; line-height: 1.2; }
h1 { page-break-before: always; }
section > h1:first-child { page-break-before: avoid; }
p { margin: 0 0 0.75em 0; text-indent: 1.5em; }
h1 + p, h2 + p, h3 + p { text-indent: 0; }
`;

function renderEpub(doc) {
  const uid = `urn:uuid:kabir-${doc.book.id}-${Date.now()}`;
  const title = doc.book.title;

  // Тело книги: один XHTML-файл с секциями (глава → сцена).
  const bodyParts = [];
  const tocItems = []; // { level, title, href }
  let lastPl = null;
  let lastAct = null;
  let lastChapter = null;
  forEachSection(doc, ({ pl, act, ch, sc, chapterNo, multiPlotline }) => {
    if (multiPlotline && pl.name && pl !== lastPl) bodyParts.push(`<h2>${htmlEscape(pl.name)}</h2>`);
    if (act.name && act !== lastAct) bodyParts.push(`<h3>${htmlEscape(act.name)}</h3>`);
    if (ch !== lastChapter) {
      lastChapter = ch;
      lastPl = pl;
      lastAct = act;
      bodyParts.push(`<h1>Глава ${chapterNo}. ${htmlEscape(ch.title)}</h1>`);
      tocItems.push({ level: 1, title: `Глава ${chapterNo}. ${ch.title}`, href: 'text.xhtml' });
    }
    if (!sc) return;
    if (sc.title) bodyParts.push(`<h2>${htmlEscape(sc.title)}</h2>`);
    for (const p of paragraphsOf(sc.text)) bodyParts.push(`<p>${htmlEscape(p)}</p>`);
  });

  const hasCover = !!doc.cover;
  const coverHtml = hasCover
    ? `<div style="text-align:center;page-break-after:always;"><img src="cover.${doc.cover.ext}" alt="Обложка" style="max-width:100%;max-height:90%;"/></div>`
    : '';

  const textXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ru" xml:lang="ru">
<head><title>${htmlEscape(title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
${coverHtml}
<section epub:type="chapter">
${bodyParts.join('\n')}
</section>
</body>
</html>
`;

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ru" xml:lang="ru">
<head><title>Содержание</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<nav epub:type="toc" id="toc">
<h1>Содержание</h1>
<ol>
${tocItems.map((t) => `<li><a href="${t.href}">${htmlEscape(t.title)}</a></li>`).join('\n')}
</ol>
</nav>
</body>
</html>
`;

  const ncxPoints = tocItems
    .map(
      (t, i) => `<navPoint id="np-${i + 1}" playOrder="${i + 1}">
<navLabel><text>${htmlEscape(t.title)}</text></navLabel>
<content src="${t.href}"/>
</navPoint>`
    )
    .join('\n');

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head>
<meta name="dtb:uid" content="${uid}"/>
<meta name="dtb:depth" content="1"/>
</head>
<docTitle><text>${htmlEscape(title)}</text></docTitle>
<navMap>
${ncxPoints}
</navMap>
</ncx>
`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles>
<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles>
</container>
`;

  const manifestItems = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
    '<item id="text" href="text.xhtml" media-type="application/xhtml+xml"/>'
  ];
  const spineItems = ['<itemref idref="text"/>', '<itemref idref="nav" linear="no"/>'];
  if (hasCover) {
    manifestItems.push(`<item id="cover" href="cover.${doc.cover.ext}" media-type="image/${doc.cover.ext === 'jpg' ? 'jpeg' : doc.cover.ext}"/>`);
    spineItems.push('<itemref idref="cover" linear="no"/>');
  }

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" xml:lang="ru" unique-identifier="pub-id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="pub-id">${uid}</dc:identifier>
<dc:title>${htmlEscape(title)}</dc:title>
<dc:language>ru</dc:language>
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
</metadata>
<manifest>
${manifestItems.join('\n')}
</manifest>
<spine toc="ncx">
${spineItems.join('\n')}
</spine>
</package>
`;

  const entries = [
    { name: 'mimetype', data: 'application/epub+zip', stored: true },
    { name: 'META-INF/container.xml', data: containerXml },
    { name: 'OEBPS/content.opf', data: contentOpf },
    { name: 'OEBPS/nav.xhtml', data: navXhtml },
    { name: 'OEBPS/toc.ncx', data: tocNcx },
    { name: 'OEBPS/style.css', data: EPUB_CSS },
    { name: 'OEBPS/text.xhtml', data: textXhtml }
  ];
  if (hasCover) entries.push({ name: `OEBPS/cover.${doc.cover.ext}`, data: doc.cover.data });
  return buildZip(entries);
}

// --- Точка входа экспорта ------------------------------------------------------

const MIME = { txt: 'text/plain', md: 'text/markdown', fb2: 'text/xml', epub: 'epub' };
const EXT = { txt: 'txt', md: 'md', fb2: 'fb2', epub: 'epub' };

/** Рендерит документ в буфер указанного формата. */
function render(doc, format) {
  if (!FORMATS.has(format)) throw new Error('Неизвестный формат экспорта');
  if (format === 'txt') return Buffer.from(renderTxt(doc), 'utf8');
  if (format === 'md') return Buffer.from(renderMd(doc), 'utf8');
  if (format === 'fb2') return Buffer.from(renderFb2(doc), 'utf8');
  return renderEpub(doc);
}

function defaultFileName(doc, format, scope) {
  const base = scope === 'book' ? doc.book.title : doc.book.title;
  return `${sanitizeFileName(base)}.${EXT[format]}`;
}

/**
 * Полный экспорт: собрать → отрендерить → сохранить через диалог (main).
 * req: { bookId, format, scope, chapterId?, sceneId?, targetPath? }
 * targetPath — без диалога (используется тестами и автосохранением).
 */
async function exportBook(req) {
  requireReady();
  const format = FORMATS.has(req.format) ? req.format : 'txt';
  const scope = SCOPES.has(req.scope) ? req.scope : 'book';
  const doc = collectDocument(req.bookId, { scope, chapterId: req.chapterId, sceneId: req.sceneId });
  const data = render(doc, format);
  const fileName = defaultFileName(doc, format, scope);

  let targetPath = req.targetPath;
  if (!targetPath) {
    // Диалог сохранения — только в main-процессе (ТЗ 4.1).
    const { dialog, BrowserWindow } = require('electron');
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null;
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Экспорт книги',
      defaultPath: fileName,
      filters: [
        { name: format.toUpperCase(), extensions: [EXT[format]] },
        { name: 'Все файлы', extensions: ['*'] }
      ]
    });
    if (canceled || !filePath) return { saved: false, cancelled: true };
    targetPath = filePath;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, data);
  return { saved: true, path: targetPath, bytes: data.length, format, mime: MIME[format] };
}

function registerIpc(ipcMain) {
  ipcMain.handle('export:run', (_e, req) => exportBook(req || {}));
}

module.exports = {
  configure,
  collectDocument,
  render,
  renderTxt,
  renderMd,
  renderFb2,
  renderEpub,
  buildZip,
  crc32,
  paragraphsOf,
  sanitizeFileName,
  exportBook,
  registerIpc,
  FORMATS
};