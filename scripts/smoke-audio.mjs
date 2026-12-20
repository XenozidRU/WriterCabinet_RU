// ============================================================================
// Самопроверка аудиослоя (WP14, план фазы 3). Создаёт временную БД со схемой
// v5 и временную папку assets и проверяет:
//   • wavDurationMs — длительность WAV из RIFF-заголовка (мусор → 0);
//   • ассеты: запись файла в assets/audio/<bookId>/, имя файла (включая
//     санитизацию), защита от выхода из папки ассетов, чтение байтов,
//     обновление, удаление (файл + запись);
//   • сегменты: создание (порядок, тип), ошибки (пустой текст, чужая глава),
//     список, обновление, перестановка, привязка ассета, удаление;
//   • хук structure.onChaptersDeleting: удаление главы/акта/линии чистит
//     файлы их ассетов (строки сносит каскад FK);
//   • cleanupBookFiles: удаление папки книги;
//   • WP16 голоса: CRUD, уникальность имён в пределах области, глобальные
//     голоса, маппинг «персонаж → голос» (чужая книга — ошибка), SET NULL при
//     удалении голоса, каскад при удалении книги, voice_name у персонажей.
// Запуск: npm run smoke-audio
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
const structure = require('../src/main/structure.js');
const voices = require('../src/main/voices.js');
const characters = require('../src/main/characters.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabir-audio-'));
const dbFile = path.join(tmpDir, 'library.db');
const assetsDir = path.join(tmpDir, 'assets');

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra });

// Синтетический WAV: PCM 16-bit, `channels` каналов, sampleRate Гц,
// длительность `seconds` секунд. Возвращает Buffer с корректным RIFF.
function makeWav(seconds = 0.5, sampleRate = 22050, channels = 1) {
  const numSamples = Math.floor(sampleRate * seconds);
  const dataSize = numSamples * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // размер чанка fmt
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); // byteRate
  buf.writeUInt16LE(channels * 2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000);
    for (let c = 0; c < channels; c++) buf.writeInt16LE(v, 44 + (i * channels + c) * 2);
  }
  return buf;
}

let db;
try {
  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(schemaFile, 'utf8'));
  audio.configure({ db, assets: assetsDir });

  // Фикстура: серия → книга → линия → акт1 (главы 1, 2) + акт2 (глава 3).
  const seriesId = db.prepare('INSERT INTO series (name) VALUES (?)').run('Аудио тест').lastInsertRowid;
  const bookId = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Книга для аудио').lastInsertRowid;
  const plotId = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)')
    .run(bookId, 'Линия').lastInsertRowid;
  const act1 = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)')
    .run(bookId, plotId, 'Акт 1').lastInsertRowid;
  const act2 = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)')
    .run(bookId, plotId, 'Акт 2').lastInsertRowid;
  const ch1 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, act1, 'Глава 1').lastInsertRowid;
  const ch2 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, act1, 'Глава 2').lastInsertRowid;
  const ch3 = db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)')
    .run(bookId, act2, 'Глава 3').lastInsertRowid;
  const charId = db.prepare('INSERT INTO character (book_id, name, role) VALUES (?, ?, ?)')
    .run(bookId, 'Герой', 'Протагонист').lastInsertRowid;

  // --- wavDurationMs --------------------------------------------------------
  check('wavDurationMs: WAV 0.5 с 22050 Гц моно → 500 мс', audio.wavDurationMs(makeWav(0.5)) === 500,
    `получено ${audio.wavDurationMs(makeWav(0.5))}`);
  check('wavDurationMs: WAV 1 с 44100 Гц стерео → 1000 мс', audio.wavDurationMs(makeWav(1, 44100, 2)) === 1000);
  check('wavDurationMs: мусор → 0', audio.wavDurationMs(Buffer.from('это не wav-файл вообще')) === 0);
  check('wavDurationMs: пустой буфер → 0', audio.wavDurationMs(Buffer.alloc(0)) === 0);

  // --- ассеты ---------------------------------------------------------------
  const wav1 = makeWav(0.5);
  const asset1 = audio.createAssetFromBuffer({
    bookId, chapterId: ch1, buf: wav1, voice: 'test-voice', model: 'test-model', status: 'ready'
  });
  const file1 = path.join(assetsDir, asset1.path);
  check('createAsset: файл записан в assets/audio/<bookId>/', fs.existsSync(file1), asset1.path);
  check('createAsset: длительность распознана из заголовка (500 мс)', asset1.duration_ms === 500,
    `duration_ms=${asset1.duration_ms}`);
  check('createAsset: поля строки (статус/провайдер/голос/модель)',
    asset1.status === 'ready' && asset1.provider === 'cloud' &&
    asset1.voice === 'test-voice' && asset1.model === 'test-model');
  check('createAsset: путь в БД относительный', !path.isAbsolute(asset1.path), asset1.path);

  const asset2 = audio.createAssetFromBuffer({ bookId, chapterId: ch1, buf: wav1, fileName: 'сегмент_1.wav' });
  check('createAsset: произвольное имя файла сохранено', asset2.path.endsWith('сегмент_1.wav'), asset2.path);
  check('createAsset: пробелы/спецсимволы имени санитизированы',
    !/[\\/:*?"<>|]/.test(path.basename(asset2.path)) && fs.existsSync(path.join(assetsDir, asset2.path)));

  const asset3 = audio.createAssetFromBuffer({ bookId, chapterId: ch1, buf: wav1, fileName: '../../evil.wav' });
  const evilBasename = path.basename(asset3.path);
  check('createAsset: попытка путевая инъекция в имени — файл внутри папки книги',
    !evilBasename.includes('/') && !evilBasename.includes('\\') &&
    fs.existsSync(path.join(assetsDir, asset3.path)),
    evilBasename);

  const asset4 = audio.createAssetFromBuffer({ bookId: null, chapterId: null, buf: wav1 });
  check('createAsset: ассет без книги — папка audio/0/', fs.existsSync(path.join(assetsDir, asset4.path)));

  let threw = false;
  try { audio.createAssetFromBuffer({ bookId: 999999, buf: wav1 }); } catch { threw = true; }
  check('createAsset: несуществующая книга — ошибка', threw);
  threw = false;
  try { audio.createAssetFromBuffer({ bookId, buf: Buffer.alloc(0) }); } catch { threw = true; }
  check('createAsset: пустой буфер — ошибка', threw);
  threw = false;
  try { audio.createAssetFromBuffer({ bookId, chapterId: 999999, buf: wav1 }); } catch { threw = true; }
  check('createAsset: несуществующая глава — ошибка', threw);

  // listAssets с фильтром.
  const listBook = audio.listAssets({ bookId });
  check('listAssets: фильтр по книге возвращает её ассеты',
    listBook.length === 3 && listBook.every((a) => a.book_id === bookId), `найдено ${listBook.length}`);
  const listChapter = audio.listAssets({ chapterId: ch1 });
  check('listAssets: фильтр по главе', listChapter.length === 3, `найдено ${listChapter.length}`);

  // readAssetBytes.
  const read1 = audio.readAssetBytes(asset1.id);
  check('readAsset: байты равны исходному WAV',
    read1.data instanceof Uint8Array && read1.data.length === wav1.length &&
    Buffer.from(read1.data).equals(wav1), `длина ${read1.data.length}`);

  // updateAsset.
  const upd1 = audio.updateAsset(asset1.id, { status: 'failed', inputChars: 120 });
  check('updateAsset: статус и input_chars обновлены',
    upd1.status === 'failed' && upd1.input_chars === 120);
  threw = false;
  try { audio.updateAsset(asset1.id, { chapterId: 999999 }); } catch { threw = true; }
  check('updateAsset: несуществующая глава — ошибка', threw);
  threw = false;
  try { audio.updateAsset(asset1.id, { status: 'bad' }); } catch { threw = true; }
  check('updateAsset: недопустимый статус — ошибка', threw);

  // Защита от пути вне папки ассетов: подставляем вредоносный path напрямую.
  const evilId = db.prepare(
    "INSERT INTO audio_asset (book_id, path, format, status) VALUES (?, '../../secret.wav', 'wav', 'draft')"
  ).run(bookId).lastInsertRowid;
  threw = false;
  try { audio.readAssetBytes(evilId); } catch (e) { threw = /недопустимый путь/i.test(e.message); }
  check('readAsset: путь вне папки ассетов — ошибка', threw);
  audio.deleteAsset(evilId);
  check('deleteAsset: строка с вредоносным путём удалена (без падения)',
    db.prepare('SELECT COUNT(*) c FROM audio_asset WHERE id = ?').get(evilId).c === 0);

  // deleteAsset: файл исчезает с диска.
  audio.deleteAsset(asset4.id);
  check('deleteAsset: файл удалён с диска', !fs.existsSync(path.join(assetsDir, asset4.path)));

  // --- сегменты ---------------------------------------------------------------
  const seg1 = audio.createSegment({ bookId, chapterId: ch1, text: 'Первый сегмент' });
  const seg2 = audio.createSegment({ bookId, chapterId: ch1, text: 'Второй сегмент', kind: 'dialogue', characterId: charId });
  check('createSegment: порядок присваивается автоматически', seg1.sort_order === 0 && seg2.sort_order === 1,
    `${seg1.sort_order}/${seg2.sort_order}`);
  check('createSegment: тип по умолчанию narration, статус draft',
    seg1.kind === 'narration' && seg1.status === 'draft' && seg2.kind === 'dialogue');

  threw = false;
  try { audio.createSegment({ bookId, chapterId: ch1, text: '   ' }); } catch { threw = true; }
  check('createSegment: пустой текст — ошибка', threw);
  threw = false;
  try { audio.createSegment({ bookId, chapterId: ch2, text: 'ок' }); audio.createSegment({ bookId: ch2, chapterId: ch1, text: 'ок' }); } catch { threw = true; }
  check('createSegment: глава чужой книги — ошибка', threw);

  const segList = audio.listSegments({ chapterId: ch1 });
  check('listSegments: порядок sort_order', segList.length === 2 && segList[0].id === seg1.id && segList[1].id === seg2.id);

  const updSeg = audio.updateSegment(seg2.id, { text: 'Новый текст', voiceId: null });
  check('updateSegment: текст обновлён', updSeg.text === 'Новый текст');
  threw = false;
  try { audio.updateSegment(seg2.id, { kind: 'song' }); } catch { threw = true; }
  check('updateSegment: недопустимый тип — ошибка', threw);
  threw = false;
  try { audio.updateSegment(seg2.id, { assetId: 999999 }); } catch { threw = true; }
  check('updateSegment: несуществующий ассет — ошибка', threw);

  const reordered = audio.reorderSegments(ch1, [seg2.id, seg1.id]);
  check('reorderSegments: новый порядок применён',
    reordered[0].id === seg2.id && reordered[0].sort_order === 0 &&
    reordered[1].id === seg1.id && reordered[1].sort_order === 1);

  const attached = audio.attachAssetToSegment(seg1.id, asset1.id);
  check('attachAsset: asset_id привязан, статус ready',
    attached.asset_id === asset1.id && attached.status === 'ready');

  audio.deleteSegment(seg2.id);
  check('deleteSegment: сегмент удалён',
    db.prepare('SELECT COUNT(*) c FROM audio_segment WHERE id = ?').get(seg2.id).c === 0);

  // --- хук onChaptersDeleting (через structure.js) -----------------------------
  // Ассеты для глав 2 и 3 (глава 1 уже имеет asset1..asset3).
  const assetCh2 = audio.createAssetFromBuffer({ bookId, chapterId: ch2, buf: wav1 });
  const assetCh3 = audio.createAssetFromBuffer({ bookId, chapterId: ch3, buf: wav1 });
  structure.configure({ db, onChaptersDeleting: (ids) => audio.cleanupChaptersFiles(ids) });

  structure.deleteChapter(ch1);
  check('deleteChapter: файлы ассетов главы 1 удалены',
    ![asset1, asset2, asset3].some((a) => fs.existsSync(path.join(assetsDir, a.path))));
  check('deleteChapter: файлы других глав не тронуты',
    fs.existsSync(path.join(assetsDir, assetCh2.path)) && fs.existsSync(path.join(assetsDir, assetCh3.path)));
  check('deleteChapter: строки audio_asset/audio_segment главы снесены каскадом',
    db.prepare('SELECT COUNT(*) c FROM audio_asset WHERE chapter_id = ?').get(ch1).c === 0 &&
    db.prepare('SELECT COUNT(*) c FROM audio_segment WHERE chapter_id = ?').get(ch1).c === 0);

  structure.deleteAct(act1);
  check('deleteAct: файлы глав акта удалены', !fs.existsSync(path.join(assetsDir, assetCh2.path)));
  check('deleteAct: файлы другого акта не тронуты', fs.existsSync(path.join(assetsDir, assetCh3.path)));

  structure.deletePlotline(plotId);
  check('deletePlotline: файлы всех глав линии удалены', !fs.existsSync(path.join(assetsDir, assetCh3.path)));

  // --- cleanupBookFiles --------------------------------------------------------
  const book2 = db.prepare('INSERT INTO book (series_id, title) VALUES (?, ?)')
    .run(seriesId, 'Вторая книга').lastInsertRowid;
  const chBook2 = (() => {
    const pl = db.prepare('INSERT INTO plotline (book_id, name) VALUES (?, ?)').run(book2, 'Л').lastInsertRowid;
    const act = db.prepare('INSERT INTO act (book_id, plotline_id, name) VALUES (?, ?, ?)').run(book2, pl, 'А').lastInsertRowid;
    return db.prepare('INSERT INTO chapter (book_id, act_id, title) VALUES (?, ?, ?)').run(book2, act, 'Гл').lastInsertRowid;
  })();
  const assetB2 = audio.createAssetFromBuffer({ bookId: book2, chapterId: chBook2, buf: wav1 });
  const book2Dir = path.join(assetsDir, 'audio', String(book2));
  check('cleanupBookFiles: папка книги существует до очистки', fs.existsSync(book2Dir));
  audio.cleanupBookFiles(book2);
  check('cleanupBookFiles: папка книги удалена целиком', !fs.existsSync(book2Dir));
  check('cleanupBookFiles: файл книги удалён', !fs.existsSync(path.join(assetsDir, assetB2.path)));

  // --- WP16: голоса озвучки ----------------------------------------------------
  voices.configure({ db });
  characters.configure({ db, assets: assetsDir });

  const voice1 = voices.createVoice({ bookId, name: 'Мария', description: 'мягкий альт' });
  check('createVoice: голос книги (is_custom=true, source=cloud)',
    voice1.book_id === bookId && voice1.is_custom === true && voice1.source === 'cloud' &&
    voice1.description === 'мягкий альт', JSON.stringify(voice1));
  const voice2 = voices.createVoice({ bookId: null, name: 'Диктор' });
  check('createVoice: глобальный голос (book_id IS NULL)', voice2.book_id === null);
  const voice3 = voices.createVoice({ bookId: null, name: 'Мария — общий' });
  check('createVoice: то же имя в другой области — допустимо', voice3.book_id === null);

  threw = false;
  try { voices.createVoice({ bookId, name: 'Мария' }); } catch { threw = true; }
  check('createVoice: дубликат имени в пределах книги — ошибка', threw);
  threw = false;
  try { voices.createVoice({ bookId: null, name: 'Диктор' }); } catch { threw = true; }
  check('createVoice: дубликат имени среди глобальных — ошибка', threw);
  threw = false;
  try { voices.createVoice({ bookId, name: '   ' }); } catch { threw = true; }
  check('createVoice: пустое имя — ошибка', threw);
  threw = false;
  try { voices.createVoice({ bookId, name: 'Тест', source: 'magic' }); } catch { threw = true; }
  check('createVoice: недопустимый источник — ошибка', threw);
  threw = false;
  try { voices.createVoice({ bookId: 999999, name: 'Тест' }); } catch { threw = true; }
  check('createVoice: несуществующая книга — ошибка', threw);

  // listVoices: свои + глобальные; свои первыми.
  const vl = voices.listVoices(bookId);
  const firstBookIdx = vl.findIndex((v) => v.book_id === bookId);
  const firstGlobalIdx = vl.findIndex((v) => v.book_id === null);
  check('listVoices: голос книги и глобальные, свои первыми',
    vl.length === 3 && firstBookIdx >= 0 && firstGlobalIdx > firstBookIdx,
    `всего ${vl.length}`);
  const vl2 = voices.listVoices(book2);
  check('listVoices: другой книге видны только глобальные',
    vl2.length === 2 && vl2.every((v) => v.book_id === null), `найдено ${vl2.length}`);

  // updateVoice: описание/источник, смена области, дубликат имени.
  const updV = voices.updateVoice(voice1.id, { description: 'низкий бархатный', source: 'local' });
  check('updateVoice: описание и источник обновлены',
    updV.description === 'низкий бархатный' && updV.source === 'local');
  const updV2 = voices.updateVoice(voice1.id, { bookId: null });
  check('updateVoice: смена области (книга → глобальный)', updV2.book_id === null);
  threw = false;
  try { voices.updateVoice(voice1.id, { name: 'Диктор' }); } catch { threw = true; }
  check('updateVoice: дубликат имени в новой области — ошибка', threw);
  voices.updateVoice(voice1.id, { bookId }); // вернуть голос в книгу

  // Маппинг «персонаж → голос».
  const mapped = voices.setCharacterVoice(charId, voice1.id);
  check('setCharacterVoice: голос персонажа назначен', mapped.voice_id === voice1.id);
  const resolved = voices.resolveCharacterVoice(charId);
  check('resolveCharacterVoice: возвращает голос персонажа',
    resolved !== null && resolved.id === voice1.id && resolved.name === 'Мария');
  const hero = characters.listCharacters(bookId).find((c) => c.id === charId);
  check('listCharacters: voice_id и voice_name подтянуты',
    hero !== undefined && hero.voice_id === voice1.id && hero.voice_name === 'Мария',
    hero ? `voice_name=${hero.voice_name}` : 'персонаж не найден');
  check('character_count: голос учитывает назначенных персонажей',
    voices.getVoice(voice1.id).character_count === 1);

  // Персонаж второй книги: голос чужой книги — ошибка, глобальный — можно.
  const char2 = db.prepare('INSERT INTO character (book_id, name, role) VALUES (?, ?, ?)')
    .run(book2, 'Второстепенный', '').lastInsertRowid;
  threw = false;
  try { voices.setCharacterVoice(char2, voice1.id); } catch (e) { threw = /другой книг/i.test(e.message); }
  check('setCharacterVoice: голос чужой книги — ошибка', threw);
  const gm = voices.setCharacterVoice(char2, voice2.id);
  check('setCharacterVoice: глобальный голос — любому персонажу', gm.voice_id === voice2.id);
  const unassigned = voices.setCharacterVoice(charId, null);
  check('setCharacterVoice: voiceId=null — голос снят', unassigned.voice_id === null);
  voices.setCharacterVoice(charId, voice1.id); // вернуть для теста удаления

  // Удаление голоса: персонаж и сегмент теряют голос (SET NULL), строки живут.
  const voice4 = voices.createVoice({ bookId: book2, name: 'Голос второй книги' });
  voices.setCharacterVoice(char2, voice4.id);
  const segV = audio.createSegment({ bookId: book2, chapterId: chBook2, text: 'Реплика', voiceId: voice4.id });
  voices.deleteVoice(voice4.id);
  check('deleteVoice: персонаж остаётся, voice_id → NULL',
    db.prepare('SELECT voice_id FROM character WHERE id = ?').get(char2).voice_id === null);
  check('deleteVoice: сегмент остаётся, voice_id → NULL',
    db.prepare('SELECT voice_id FROM audio_segment WHERE id = ?').get(segV.id).voice_id === null);
  check('deleteVoice: голос удалён', voices.getVoice(voice4.id) === null);
  threw = false;
  try { voices.deleteVoice(voice4.id); } catch { threw = true; }
  check('deleteVoice: повторное удаление — ошибка', threw);

  voices.deleteVoice(voice1.id);
  check('deleteVoice: у персонажа, использовавшего голос, voice_id → NULL',
    db.prepare('SELECT voice_id FROM character WHERE id = ?').get(charId).voice_id === null);

  // Каскад: удаление книги уносит её голоса; глобальные остаются.
  const voice5 = voices.createVoice({ bookId: book2, name: 'Второй голос' });
  db.prepare('DELETE FROM book WHERE id = ?').run(book2);
  check('каскад: голоса книги удалены вместе с книгой',
    db.prepare('SELECT COUNT(*) c FROM voice WHERE id = ?').get(voice5.id).c === 0);
  check('каскад: глобальные голоса не тронуты',
    voices.getVoice(voice2.id) !== null && voices.getVoice(voice3.id) !== null);

  // Регрессия: integrity и FK после всех операций.
  check('PRAGMA integrity_check — ok', db.pragma('integrity_check', { simple: true }) === 'ok');
  const fkViolations = db.pragma('foreign_key_check');
  check('foreign_key_check — без нарушений', fkViolations.length === 0, `${fkViolations.length} нарушений`);
} catch (e) {
  check(`исключение: ${e.message}`, false, e.stack ? e.stack.split('\n')[1]?.trim() : '');
} finally {
  if (db) {
    try { db.close(); } catch { /* уже закрыта */ }
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* не страшно */ }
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