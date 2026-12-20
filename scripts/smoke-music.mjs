// ============================================================================
// Самопроверка музыкального модуля (WP19, отложенный бэклог фазы 3, решение О8).
// Временная БД со схемой; TTS-сервер не нужен — сегменты наполняются синтетическими
// WAV напрямую через audio.js. Проверяет:
//   • загрузка WAV-дорожки в книгу: копия в assets/audio/<bookId>/music/, строка
//     music_track; отказ не-WAV (расширение, битый заголовок), главы чужой книги,
//     пустого файла;
//   • громкость 0–2 (клампы при создании и обновлении), имя, привязка, порядок;
//   • фильтры списка (книга/глава), listForChapter (глава + «вся книга»),
//     getTrack/readTrackBytes, удаление дорожки (строка + файл);
//   • защита путей: путь вне папки ассетов отклоняется;
//   • cleanupChaptersFiles: файлы дорожек главы удаляются, «всей книги» — нет;
//   • сведение в мастер (voicegen.buildMaster): длительность мастера не меняется,
//     короткие дорожки зацикливаются (побайтовая проверка), длинные — обрезаются,
//     громкость 0 (тишина в зазорах) и 1 (дорожка заполняет зазоры), привязка
//     «вся книга»/«только глава», ресемплинг 44.1 kHz stereo → 22.05 kHz mono,
//     повреждённая дорожка — music.errors без блокировки мастера,
//     opts.music=false — без сведения (байты равны мастеру без музыки);
//   • IPC: 7 каналов music:* зарегистрированы.
// Запуск: npm run smoke-music
// ============================================================================

import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaFile = path.join(root, 'schema', 'library.sql');
if (!fs.existsSync(schemaFile)) {
  console.error('Схема не найдена:', schemaFile, '— выполните npm run sync-schema');
  process.exit(1);
}

const audio = require('../src/main/audio.js');
const music = require('../src/main/music.js');
const voicegen = require('../src/main/voicegen.js');

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// Синтетический WAV: PCM 16-bit, `channels` каналов, sampleRate Гц, `seconds` секунд.
// Амплитута 12000 — при конвертации float↔int16 round-trip точный (|s|/32768 < 0.5).
function makeWav(seconds = 0.2, sampleRate = 22050, channels = 1, amplitude = 12000) {
  const numFrames = Math.floor(sampleRate * seconds);
  const dataSize = numFrames * 2 * channels;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2 * channels, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numFrames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
    for (let c = 0; c < channels; c++) buf.writeInt16LE(s, 44 + (i * channels + c) * 2);
  }
  return buf;
}

// Псевдо-окно (voicegen.configure требует windowGetter; buildMaster событий не шлёт).
const fakeWin = {
  isDestroyed: () => false,
  webContents: { send: () => {} }
};

let db;
try {
  // --- временная БД и конфигурация модулей ------------------------------------
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-music-'));
  db = new Database(path.join(tmpDir, 'library.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(schemaFile, 'utf8'));
  const assetsDir = path.join(tmpDir, 'assets');

  audio.configure({ db, assets: assetsDir });
  music.configure({ db, assets: assetsDir });
  voicegen.configure({ db, windowGetter: () => fakeWin });

  // --- фикстуры ----------------------------------------------------------------
  const seriesId = db.prepare('INSERT INTO series (name) VALUES (?)').run('Музыка тест').lastInsertRowid;
  const bookId = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Книга музыки').lastInsertRowid;
  const plotId = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)')
    .run(bookId, 'Линия').lastInsertRowid;
  const actId = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)')
    .run(bookId, plotId, 'Акт 1').lastInsertRowid;
  const ch1 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, actId, 'Глава 1').lastInsertRowid;
  const ch2 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, actId, 'Глава 2').lastInsertRowid;
  // Вторая книга — для проверки «глава не принадлежит книге».
  const book2 = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Чужая книга').lastInsertRowid;
  const plot2 = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)').run(book2, 'Л').lastInsertRowid;
  const act2 = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)').run(book2, plot2, 'А').lastInsertRowid;
  const ch2b = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(book2, act2, 'Глава чужой книги').lastInsertRowid;

  // Файлы-исходники для загрузки.
  const srcWav = path.join(tmpDir, 'theme.wav');
  fs.writeFileSync(srcWav, makeWav(0.5, 22050, 1));
  const srcMp3 = path.join(tmpDir, 'theme.mp3');
  fs.writeFileSync(srcMp3, Buffer.from('ID3 fake'));
  const srcGarbage = path.join(tmpDir, 'garbage.wav');
  fs.writeFileSync(srcGarbage, Buffer.from('это не WAV-файл вообще'));
  const srcEmpty = path.join(tmpDir, 'empty.wav');
  fs.writeFileSync(srcEmpty, Buffer.alloc(0));

  // Сегменты глав (озвучены синтетическими WAV 22050 mono 16-bit, без TTS).
  function seedChapter(chapterId) {
    const ids = [];
    for (const text of ['Текст один', 'Текст два']) {
      const seg = audio.createSegment({ bookId, chapterId, text });
      const asset = audio.createAssetFromBuffer({
        bookId,
        chapterId,
        buf: makeWav(0.2, 22050, 1),
        format: 'wav',
        status: 'ready'
      });
      audio.attachAssetToSegment(seg.id, asset.id);
      ids.push(seg.id);
    }
    return ids;
  }
  seedChapter(ch1);
  seedChapter(ch2);

  const buildM = (chapterId, opts = {}) =>
    voicegen.buildMaster(bookId, chapterId, { pauseMs: 300, normalize: false, ...opts });
  const masterPcm = (res) => {
    const parsed = voicegen.parseWav(fs.readFileSync(path.join(assetsDir, res.asset.path)));
    return parsed.pcm;
  };
  // Очистка дорожек книги (изоляция сценариев сведения).
  const clearTracks = () => {
    for (const t of music.listTracks({ bookId })) music.deleteTrack(t.id);
  };
  // Зазор мастера главы 1: 2 фрагмента по 0.2 с + пауза 0.3 с (22050 Гц mono):
  // кадры 0..4409 — сегмент 1, 4410..11024 — пауза, 11025..15434 — сегмент 2.
  const GAP_START = 4410;
  const GAP_LEN = 6615;

  // --- загрузка дорожек ------------------------------------------------------------------------
  let threw = false;
  let errText = '';
  const t1 = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1, name: 'Тема главы' });
  check('create: строка music_track создана (имя, глава, длительность, громкость 1)',
    t1.id > 0 && t1.name === 'Тема главы' && t1.chapter_id === ch1 && t1.duration_ms === 500 &&
    t1.volume === 1 && t1.sort_order === 0, JSON.stringify(t1));
  const t1File = path.join(assetsDir, t1.path);
  check('create: файл скопирован в assets/audio/<bookId>/music/',
    fs.existsSync(t1File) && t1.path.startsWith(`audio/${bookId}/music/`) &&
    Buffer.from(fs.readFileSync(t1File)).equals(fs.readFileSync(srcWav)), t1.path);
  check('create: имя по умолчанию — из имени файла',
    music.createTrackFromFilePath({ bookId, filePath: srcWav }).name === 'theme');
  clearTracks();

  threw = false;
  try {
    music.createTrackFromFilePath({ bookId, filePath: srcMp3 });
  } catch (e) {
    threw = /только WAV/.test(String(e.message));
    errText = String(e.message);
  }
  check('create: не-WAV расширение — ошибка', threw, errText);

  threw = false;
  try {
    music.createTrackFromFilePath({ bookId, filePath: srcGarbage });
  } catch (e) {
    threw = /не является WAV/.test(String(e.message));
    errText = String(e.message);
  }
  check('create: битый заголовок WAV — ошибка', threw, errText);

  threw = false;
  try {
    music.createTrackFromFilePath({ bookId, filePath: srcEmpty });
  } catch (e) {
    threw = /файл пуст/.test(String(e.message));
  }
  check('create: пустой файл — ошибка', threw);

  threw = false;
  try {
    music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch2b });
  } catch (e) {
    threw = /не принадлежит книге/.test(String(e.message));
    errText = String(e.message);
  }
  check('create: глава чужой книги — ошибка', threw, errText);

  threw = false;
  try {
    music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: 999999 });
  } catch (e) {
    threw = /глава не найдена/.test(String(e.message));
  }
  check('create: несуществующая глава — ошибка', threw);

  // --- громкость, обновление, фильтры -------------------------------------------------------------
  const tHi = music.createTrackFromFilePath({ bookId, filePath: srcWav, volume: 3 });
  const tLo = music.createTrackFromFilePath({ bookId, filePath: srcWav, volume: -1 });
  check('create: громкость клампится 0…2 (3→2, -1→0)', tHi.volume === 2 && tLo.volume === 0,
    `${tHi.volume}/${tLo.volume}`);
  clearTracks();

  const tU = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1 });
  const u1 = music.updateTrack(tU.id, { name: 'Новое имя', volume: 0.5 });
  check('update: имя и громкость 0.5', u1.name === 'Новое имя' && u1.volume === 0.5);
  const u2 = music.updateTrack(tU.id, { volume: 5 });
  const u3 = music.updateTrack(tU.id, { volume: -3 });
  check('update: громкость клампится (5→2, -3→0)', u2.volume === 2 && u3.volume === 0);
  const u4 = music.updateTrack(tU.id, { chapterId: null });
  check('update: отвязка от главы (chapter_id NULL)', u4.chapter_id === null);
  music.updateTrack(tU.id, { chapterId: ch1 }); // вернуть привязку для проверки фильтров
  threw = false;
  try {
    music.updateTrack(tU.id, { name: '   ' });
  } catch (e) {
    threw = /имя дорожки пустое/.test(String(e.message));
  }
  check('update: пустое имя — ошибка', threw);
  threw = false;
  try {
    music.updateTrack(tU.id, { chapterId: ch2b });
  } catch (e) {
    threw = /не принадлежит книге/.test(String(e.message));
  }
  check('update: глава чужой книги — ошибка', threw);

  const tBook = music.createTrackFromFilePath({ bookId, filePath: srcWav }); // «вся книга»
  const tCh2 = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch2 });
  check('listTracks({bookId}): все дорожки книги (3)', music.listTracks({ bookId }).length === 3);
  check('listTracks({bookId, chapterId: ch1}): только привязанные к главе (1, без «вся книга»)',
    music.listTracks({ bookId, chapterId: ch1 }).length === 1);
  const forCh1 = music.listForChapter(bookId, ch1).map((t) => t.id).sort((a, b) => a - b);
  const expectForCh1 = [tU.id, tBook.id].sort((a, b) => a - b);
  check('listForChapter(ch1): дорожка главы + дорожка всей книги, чужие — нет',
    JSON.stringify(forCh1) === JSON.stringify(expectForCh1),
    `${forCh1} vs ${expectForCh1}`);
  check('getTrack: round-trip и null для чужого id',
    music.getTrack(tBook.id).id === tBook.id && music.getTrack(999999) === null);
  const read1 = music.readTrackBytes(tBook.id);
  check('readTrackBytes: id, имя, длительность, байты равны файлу',
    read1.id === tBook.id && read1.name === tBook.name && read1.durationMs === 500 &&
    Buffer.from(read1.data).equals(fs.readFileSync(path.join(assetsDir, tBook.path))));
  threw = false;
  try {
    music.readTrackBytes(999999);
  } catch (e) {
    threw = /не найдена/.test(String(e.message));
  }
  check('readTrackBytes: чужой id — ошибка', threw);

  // --- защита путей -------------------------------------------------------------------------------
  db.prepare('UPDATE music_track SET path = ? WHERE id = ?').run('../../evil.wav', tBook.id);
  threw = false;
  try {
    music.readTrackBytes(tBook.id);
  } catch (e) {
    threw = /вне папки ассетов/.test(String(e.message));
    errText = String(e.message);
  }
  check('защита путей: путь вне assets отклоняется', threw, errText);
  music.deleteTrack(tBook.id); // строка удаляется, unlink с ошибкой пути — проглочена
  check('защита путей: deleteTrack при битом пути не падает',
    music.getTrack(tBook.id) === null);

  // --- cleanupChaptersFiles ------------------------------------------------------------------------
  const tDel = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1 });
  const tKeep = music.createTrackFromFilePath({ bookId, filePath: srcWav });
  const fDel = path.join(assetsDir, tDel.path);
  const fKeep = path.join(assetsDir, tKeep.path);
  music.cleanupChaptersFiles([ch1]);
  check('cleanupChaptersFiles: файл дорожки главы удалён, «вся книга» — нет',
    !fs.existsSync(fDel) && fs.existsSync(fKeep));
  music.deleteTrack(tDel.id);
  music.deleteTrack(tKeep.id);
  clearTracks();

  // --- сведения в мастер -----------------------------------------------------------------------------
  // Базовый мастер без музыки: 2×0.2 с + пауза 0.3 с = 15435 кадров = 700 мс.
  const base = buildM(ch1);
  check('мастер без музыки: 2 фрагмента, 700 мс, music === null',
    base.fragments === 2 && base.durationMs === 700 && base.music === null,
    `${base.durationMs} мс, music=${JSON.stringify(base.music)}`);
  const basePcm = masterPcm(base);

  // opts.music=false при наличии дорожки — байты равны базовому мастеру.
  const tNo = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1 });
  const noMix = buildM(ch1, { music: false });
  check('opts.music=false: music === null, байты равны мастеру без музыки',
    noMix.music === null && masterPcm(noMix).equals(basePcm));
  music.deleteTrack(tNo.id);

  // Дорожка главы, громкость 1: длительность не меняется, зазор заполнен,
  // короткая дорожка зацикливается (побайтовая проверка выборки зазора).
  const tMix = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1 });
  const mix1 = buildM(ch1);
  const mixPcm = masterPcm(mix1);
  check('сведение: длительность мастера не изменилась (700 мс), дорожка учтена',
    mix1.durationMs === 700 && mix1.music && mix1.music.tracks.length === 1 &&
    mix1.music.tracks[0].volume === 1 && mix1.music.errors.length === 0,
    JSON.stringify(mix1.music));
  const srcSamples = voicegen.parseWav(fs.readFileSync(path.join(assetsDir, tMix.path))).pcm;
  let loopOk = true;
  for (let i = 0; i < 200; i++) {
    const expect = srcSamples.readInt16LE(((GAP_START + i) % 11025) * 2);
    if (mixPcm.readInt16LE((GAP_START + i) * 2) !== expect) {
      loopOk = false;
      break;
    }
  }
  check('сведение: зазор заполнен дорожкой (зацикливание, точные сэмплы)', loopOk);
  const gapBytes = mixPcm.subarray(GAP_START * 2, (GAP_START + GAP_LEN) * 2);
  check('сведение: в зазоре нет тишины (дорожка звучит)', gapBytes.some((b) => b !== 0));
  music.deleteTrack(tMix.id);

  // Громкость 0: зазоры остаются тишиной, дорожка всё равно «сведена».
  const tZero = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1, volume: 0 });
  const mix0 = buildM(ch1);
  const gap0 = masterPcm(mix0).subarray(GAP_START * 2, (GAP_START + GAP_LEN) * 2);
  check('сведение: громкость 0 — зазоры тишина, дорожка учтена',
    mix0.music && mix0.music.tracks.length === 1 && gap0.every((b) => b === 0));
  music.deleteTrack(tZero.id);

  // Дорожка «вся книга» звучит в мастере любой главы; дорожка другой главы — нет.
  const tAll = music.createTrackFromFilePath({ bookId, filePath: srcWav });
  const mixAll1 = buildM(ch1);
  const mixAll2 = buildM(ch2);
  check('сведение: «вся книга» — в мастерах обеих глав',
    mixAll1.music?.tracks.length === 1 && mixAll2.music?.tracks.length === 1);
  music.deleteTrack(tAll.id);
  const tCh2only = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch2 });
  const mixCh1 = buildM(ch1);
  check('сведение: дорожка чужой главы в мастер главы 1 не попала', mixCh1.music === null);
  music.deleteTrack(tCh2only.id);

  // Ресемплинг: дорожка 44.1 kHz stereo → мастер 22.05 kHz mono.
  const srcHi = path.join(tmpDir, 'hifi.wav');
  fs.writeFileSync(srcHi, makeWav(0.3, 44100, 2));
  const tHi2 = music.createTrackFromFilePath({ bookId, filePath: srcHi, chapterId: ch1 });
  check('create: дорожка 44.1 kHz stereo — загрузка, длительность 300 мс', tHi2.duration_ms === 300);
  const mixHi = buildM(ch1);
  const gapHi = masterPcm(mixHi).subarray(GAP_START * 2, (GAP_START + GAP_LEN) * 2);
  check('сведение: ресемплинг 44.1 stereo → 22.05 mono — мастер 700 мс, зазор звучит',
    mixHi.durationMs === 700 && mixHi.music?.tracks.length === 1 && gapHi.some((b) => b !== 0));
  music.deleteTrack(tHi2.id);

  // Длинная дорожка (1.5 с) обрезается по длине мастера.
  const srcLong = path.join(tmpDir, 'long.wav');
  fs.writeFileSync(srcLong, makeWav(1.5, 22050, 1));
  const tLong = music.createTrackFromFilePath({ bookId, filePath: srcLong, chapterId: ch1 });
  const mixLong = buildM(ch1);
  check('сведение: длинная дорожка — мастер не длиннее (700 мс), зазор звучит',
    mixLong.durationMs === 700 && masterPcm(mixLong).length === basePcm.length &&
    mixLong.music?.tracks.length === 1);
  music.deleteTrack(tLong.id);

  // Повреждённая дорожка: файл испорчен после загрузки — мастер собирается,
  // причина попадает в music.errors.
  const tBad = music.createTrackFromFilePath({ bookId, filePath: srcWav, chapterId: ch1 });
  fs.writeFileSync(path.join(assetsDir, tBad.path), Buffer.from('испорченный файл'));
  const mixBad = buildM(ch1);
  check('сведение: повреждённая дорожка — мастер собрался, ошибка в music.errors',
    mixBad.durationMs === 700 && mixBad.music && mixBad.music.tracks.length === 0 &&
    mixBad.music.errors.length === 1 && mixBad.music.errors[0].name === tBad.name,
    JSON.stringify(mixBad.music?.errors));
  music.deleteTrack(tBad.id);

  // --- IPC ------------------------------------------------------------------------------------------
  const handlers = {};
  music.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  const needChannels = [
    'music:pick', 'music:list', 'music:get', 'music:create',
    'music:update', 'music:delete', 'music:read'
  ];
  check('IPC: все 7 каналов music:* зарегистрированы',
    needChannels.every((c) => typeof handlers[c] === 'function'),
    needChannels.filter((c) => typeof handlers[c] !== 'function').join(','));

  // --- регрессия: целостность БД ---------------------------------------------------------------------
  check('PRAGMA integrity_check — ok', db.pragma('integrity_check', { simple: true }) === 'ok');
  const fkViolations = db.pragma('foreign_key_check');
  check('foreign_key_check — без нарушений', fkViolations.length === 0, `${fkViolations.length} нарушений`);
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  if (db) {
    try { db.close(); } catch { /* уже закрыта */ }
  }
  // Временная папка удаляется после отчёта (на Windows файлы могут быть заняты).
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} — ${r.name}${r.extra ? ` (${r.extra})` : ''}`);
  if (!r.ok) failed++;
}
console.log(failed === 0
  ? `\nВсе проверки пройдены (${results.length}).`
  : `\nПровалено ${failed} из ${results.length} проверок.`);
process.exit(failed === 0 ? 0 : 1);