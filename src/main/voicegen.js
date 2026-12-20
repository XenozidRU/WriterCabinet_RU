'use strict';
// ============================================================================
// Конвейер озвучки (WP18, план фазы 3 §3): сегменты → TTS (WP15) → WAV-фрагменты
// → монтаж главы в мастер → прослушивание → экспорт MP3/WAV.
//
// Решения:
//   • О7 — WAV как рабочий мастер; MP3 только при экспорте, кодирование в
//     отдельном worker_threads-процессе (@breezystack/lamejs, mp3-worker.js).
//   • О8 — «Музыка» (WP19, отложенный бэклог фазы 3): фоновые WAV-дорожки
//     главы сводятся в мастер при «Монтаж» (music.js — репозиторий дорожек;
//     короткие дорожки зацикливаются, длинные обрезаются по длине мастера;
//     громкость 0–200 %; повреждённая дорожка не блокирует монтаж — причина
//     попадает в music.errors результата).
//   • Кэш генерации: хэш SHA1 от (текст + имя голоса + модель) в meta
//     `voicegen.hash.<bid>`; повторная генерация главы пересинтезирует только
//     изменившиеся сегменты (остальные помечаются «пропущено»).
//   • Голос в запрос TTS = voice.name (О5: промпт-модели получают описание
//     тембра; у авторов описание обычно уже вшито в имя голоса — см. журнал).
//   • Удаление сегмента — в корзину (meta `voicegen.trash.<bid>`): строка
//     segment сохраняется целиком, файл ассета остаётся на диске до опустошения
//     корзины; восстановление возвращает сегмент с исходным id.
//   • Нормализация при монтаже — опциональная, глобальная по всему мастеру
//     (относительная громкость фрагментов сохраняется).
//
// Ошибки — на русском. Прогресс/завершение/остановка — события окна
// voicegen:progress / voicegen:done / voicegen:error (фильтруются по requestId).
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const settings = require('./ai/settings');
const tts = require('./ai/tts');
const audio = require('./audio');
const music = require('./music'); // WP19: дорожки фоновой музыки (сведение в мастер)

// --- состояние модуля ---------------------------------------------------------------------

let dbh = null;
/** () => BrowserWindow | null */
let getWindow = null;
/** Активные генерации: requestId -> { controller, stopped, bookId, chapterId }. */
const activeRuns = new Map();
/** Идёт генерация главы: `${bookId}:${chapterId}` -> requestId (одна на главу). */
const chapterActive = new Map();
let reqCounter = 0;

// Пауза между сегментами в мастере, мс (настраивается; 0 — без пауз).
const PAUSE_DEFAULT_MS = 700;
const PAUSE_MIN_MS = 0;
const PAUSE_MAX_MS = 5000;
// Битрейт MP3-экспорта, кбит/с (план: 128–192; клампим 64–320).
const BITRATE_DEFAULT = 192;
const BITRATE_MIN = 64;
const BITRATE_MAX = 320;
// Пик нормализации: -1 дБFS ≈ 0.891 * 32767.
const NORMALIZE_TARGET = 29200;

function configure({ db, windowGetter }) {
  dbh = db;
  getWindow = windowGetter || null;
}

function requireReady() {
  if (!dbh) throw new Error('Конвейер озвучки ещё не настроен (voicegen.configure)');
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
  return `voicegen-${Date.now()}-${reqCounter}`;
}

// --- meta: кэш, настройки, корзина --------------------------------------------------------

const hashKey = (bid) => `voicegen.hash.${bid}`;
const narratorKey = (bid) => `voicegen.narrator.${bid}`;
const montageKey = (bid) => `voicegen.montage.${bid}`;
const trashKey = (bid) => `voicegen.trash.${bid}`;
const errKey = (bid) => `voicegen.err.${bid}`;

function metaGet(key) {
  const row = dbh.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function metaSet(key, value) {
  dbh
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function readJson(key, fallback) {
  const raw = metaGet(key);
  if (raw == null) return fallback;
  try {
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

function requireBook(bookId) {
  const bid = Number(bookId);
  if (!Number.isFinite(bid) || !dbh.prepare('SELECT id FROM book WHERE id = ?').get(bid)) {
    throw new Error('Книга не найдена');
  }
  return bid;
}

function requireChapter(bid, chapterId) {
  const cid = Number(chapterId);
  const ch = dbh
    .prepare('SELECT c.id, c.title, c.book_id, a.name AS act_name FROM chapter c JOIN act a ON a.id = c.act_id WHERE c.id = ?')
    .get(cid);
  if (!ch) throw new Error('Глава не найдена');
  if (ch.book_id !== bid) throw new Error('Глава не принадлежит книге');
  return ch;
}

// --- WAV: разбор/сборка PCM 16-bit ----------------------------------------------------------

/**
 * Разбор WAV в PCM. Поддерживаются RIFF-чанки любого порядка (fmt/data/LIST…).
 * Бросает понятную ошибку, если файл не WAV.
 * @returns {{audioFormat:number, channels:number, sampleRate:number, bitsPerSample:number, pcm:Buffer}}
 */
function parseWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 12 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Файл не является WAV (ожидался заголовок RIFF/WAVE)');
  }
  let off = 12;
  let fmt = null;
  let pcm = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        audioFormat: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bitsPerSample: b.readUInt16LE(body + 14)
      };
    } else if (id === 'data') {
      pcm = b.subarray(body, Math.min(body + size, b.length));
    }
    off = body + size + (size % 2); // чанки выравниваются по 2 байтам
  }
  if (!fmt) throw new Error('В WAV нет блока fmt — файл повреждён');
  if (!pcm || !pcm.length) throw new Error('В WAV нет данных (chunk data) — файл повреждён');
  return { ...fmt, pcm };
}

/** Сборка WAV из PCM (RIFF/PCM 16-bit). */
function writeWav({ channels, sampleRate, bitsPerSample, pcm }) {
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44 + pcm.length);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  header.set(pcm, 44);
  return header;
}

/** Тишина заданной длительности в формате фрагмента. */
function silencePcm(durationMs, fmt) {
  const samples = Math.max(0, Math.round((fmt.sampleRate * durationMs) / 1000));
  return Buffer.alloc(samples * fmt.channels * 2);
}

/** Пиковая нормализация PCM 16-bit до целевого пика (без усиления тишины). */
function normalizePcm(pcm) {
  const arr = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  let peak = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = Math.abs(arr[i]);
    if (v > peak) peak = v;
  }
  if (peak === 0 || peak >= NORMALIZE_TARGET) return pcm; // уже достаточно громко
  const scale = NORMALIZE_TARGET / peak;
  for (let i = 0; i < arr.length; i++) {
    const v = Math.round(arr[i] * scale);
    arr[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return pcm;
}

/** Ключ формата для сравнения фрагментов перед склейкой. */
function fmtKey(fmt) {
  return `${fmt.audioFormat}|${fmt.channels}|${fmt.sampleRate}|${fmt.bitsPerSample}`;
}

// --- WP19: музыка — преобразование дорожек и сведение в мастер -------------------------------

/**
 * Преобразование музыкальной дорожки в формат мастера (PCM 16-bit, fmt.channels,
 * fmt.sampleRate): разрядность 8/16/24/32-int → float → 16-bit; каналы
 * моно↔стерео; линейный ресемплинг. Float-/compressed-форматы и более 2 каналов
 * — ошибка (дорожка уходит в music.errors монтажа, мастер всё равно собирается).
 * @returns {Buffer} PCM 16-bit в формате мастера
 */
function convertMusicToMasterFmt(parsed, fmt) {
  if (parsed.audioFormat !== 1) {
    throw new Error('дорожка не в PCM (ожидается обычный WAV)');
  }
  if (parsed.channels > 2) {
    throw new Error('дорожка многоканальная (поддерживаются моно и стерео)');
  }
  if (fmt.channels > 2) {
    throw new Error('мастер многоканальный (поддерживаются моно и стерео)');
  }
  const bytesPerSample = parsed.bitsPerSample / 8;
  if (!Number.isInteger(bytesPerSample) || parsed.pcm.length < bytesPerSample * parsed.channels) {
    throw new Error('данных дорожки недостаточно');
  }
  const srcFrames = Math.floor(parsed.pcm.length / (bytesPerSample * parsed.channels));
  if (!srcFrames) throw new Error('дорожка пустая');
  const b = parsed.pcm;

  // 1. Отсчёты → float [-1..1] (interleaved, пока в каналах исходника).
  const floats = new Float32Array(srcFrames * parsed.channels);
  const bits = parsed.bitsPerSample;
  if (bits === 8) {
    for (let i = 0; i < floats.length; i++) floats[i] = (b[i] - 128) / 128;
  } else if (bits === 16) {
    for (let i = 0; i < floats.length; i++) floats[i] = b.readInt16LE(i * 2) / 32768;
  } else if (bits === 24) {
    for (let i = 0; i < floats.length; i++) {
      const o = i * 3;
      const v = b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
      floats[i] = (v >= 0x800000 ? v - 0x1000000 : v) / 8388608;
    }
  } else if (bits === 32) {
    for (let i = 0; i < floats.length; i++) floats[i] = b.readInt32LE(i * 4) / 2147483648;
  } else {
    throw new Error(`разрядность дорожки ${bits} бит не поддерживается`);
  }

  // 2. Каналы: моно↔стерео (1↔2; остальные комбинации не допускаются выше).
  let chData = floats;
  if (parsed.channels === 1 && fmt.channels === 2) {
    chData = new Float32Array(srcFrames * 2);
    for (let i = 0; i < srcFrames; i++) {
      chData[i * 2] = floats[i];
      chData[i * 2 + 1] = floats[i];
    }
  } else if (parsed.channels === 2 && fmt.channels === 1) {
    chData = new Float32Array(srcFrames);
    for (let i = 0; i < srcFrames; i++) {
      chData[i] = (floats[i * 2] + floats[i * 2 + 1]) / 2;
    }
  }

  // 3. Линейный ресемплинг к частоте мастера.
  let rsData = chData;
  let rsFrames = srcFrames;
  if (parsed.sampleRate > 0 && fmt.sampleRate > 0 && parsed.sampleRate !== fmt.sampleRate) {
    rsFrames = Math.max(1, Math.round((srcFrames * fmt.sampleRate) / parsed.sampleRate));
    rsData = new Float32Array(rsFrames * fmt.channels);
    const ratio = parsed.sampleRate / fmt.sampleRate; // кадров источника на кадр мастера
    for (let i = 0; i < rsFrames; i++) {
      const pos = i * ratio;
      const i0 = Math.min(Math.floor(pos), srcFrames - 1);
      const i1 = Math.min(i0 + 1, srcFrames - 1);
      const w = pos - i0;
      for (let c = 0; c < fmt.channels; c++) {
        rsData[i * fmt.channels + c] =
          chData[i0 * fmt.channels + c] * (1 - w) + chData[i1 * fmt.channels + c] * w;
      }
    }
  }

  // 4. → PCM 16-bit в формате мастера.
  const out = Buffer.alloc(rsFrames * fmt.channels * 2);
  for (let i = 0; i < rsData.length; i++) {
    const v = Math.round(rsData[i] * 32767);
    out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i * 2);
  }
  return out;
}

/**
 * WP19: сведение музыки главы в PCM мастера (после нормализации).
 * Дорожки: привязанные к главе + дорожки всей книги (music.listForChapter).
 * Короткие дорожки зацикливаются на длину мастера, длинные — обрезаются.
 * Повреждённая дорожка не блокирует монтаж — причина уходит в errors.
 * @returns {{pcm: Buffer, tracks: Array<{id:number,name:string,volume:number}>,
 *   errors: Array<{name:string,reason:string}>}|null}
 *   null — музыка не сведена (отключена opts.music === false либо модуль не настроен).
 */
function mixMusicIntoMaster(bid, chapterId, pcm, fmt, enabled) {
  if (!enabled || !music.isConfigured()) return null;
  const result = { tracks: [], errors: [] };
  let tracks;
  try {
    tracks = music.listForChapter(bid, chapterId);
  } catch (e) {
    result.errors.push({ name: '—', reason: String((e && e.message) || e) });
    return { pcm, tracks: result.tracks, errors: result.errors };
  }
  if (!tracks.length) return null; // дорожек нет — музыка не применяется (music === null)

  const frameBytes = 2 * fmt.channels;
  const targetFrames = Math.floor(pcm.length / frameBytes);
  const mixed = Buffer.from(pcm); // копия: исходный PCM не портим
  const mixedArr = new Int16Array(mixed.buffer, mixed.byteOffset, Math.floor(mixed.length / 2));
  for (const t of tracks) {
    try {
      const parsed = parseWav(Buffer.from(music.readTrackBytes(t.id).data));
      const conv = convertMusicToMasterFmt(parsed, fmt);
      const vol = Math.min(2, Math.max(0, Number(t.volume)));
      const srcFrames = Math.floor(conv.length / frameBytes);
      if (!srcFrames) {
        result.errors.push({ name: t.name, reason: 'дорожка пуста после преобразования' });
        continue;
      }
      const convArr = new Int16Array(conv.buffer, conv.byteOffset, Math.floor(conv.length / 2));
      const loop = srcFrames * fmt.channels;
      for (let i = 0; i < targetFrames * fmt.channels; i++) {
        const v = mixedArr[i] + convArr[i % loop] * vol;
        mixedArr[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
      }
      result.tracks.push({ id: t.id, name: t.name, volume: vol });
    } catch (e) {
      result.errors.push({ name: t.name, reason: String((e && e.message) || e) });
    }
  }
  return { pcm: mixed, tracks: result.tracks, errors: result.errors };
}

// --- голоса -------------------------------------------------------------------------------

function voiceRow(voiceId) {
  if (voiceId == null) return null;
  return dbh.prepare('SELECT id, name FROM voice WHERE id = ?').get(Number(voiceId)) || null;
}

function getNarratorVoice(bid) {
  const v = readJson(narratorKey(bid), null);
  return v != null && Number.isFinite(Number(v)) ? Number(v) : null;
}

function setNarratorVoice(bid, voiceId) {
  requireBook(bid);
  if (voiceId == null || voiceId === '') {
    dbh.prepare('DELETE FROM meta WHERE key = ?').run(narratorKey(bid));
    return { narratorVoiceId: null };
  }
  const v = voiceRow(voiceId);
  if (!v) throw new Error('Голос не найден');
  metaSet(narratorKey(bid), String(Number(voiceId)));
  return { narratorVoiceId: Number(voiceId), voiceName: v.name };
}

/**
 * Голос сегмента: явно назначенный (seg.voice_id), а для закадрового текста без
 * голоса — голос повествования книги. Иначе сегмент не может быть синтезирован.
 */
function effectiveVoiceId(seg, narratorVoiceId) {
  if (seg.voice_id != null) return Number(seg.voice_id);
  if (seg.kind === 'narration' && narratorVoiceId != null) return narratorVoiceId;
  return null;
}

// --- кэш генерации (хэш текст+голос+модель) --------------------------------------------------

function segmentHash(text, voiceName, model) {
  return crypto.createHash('sha1').update(`${text}\u0000${voiceName}\u0000${model}`, 'utf8').digest('hex');
}

// --- ядро синтеза одного сегмента --------------------------------------------------------------

/**
 * Синтез одного сегмента: кэш-проверка → TTS → файл → запись asset/segment → хэш.
 * Возвращает { status: 'ok'|'skipped', asset?, hash? }; бросает при ошибке синтеза.
 * side effects: аудио-ассет, сегмент, meta-хэш — применяются сразу (устойчивость
 * к остановке посреди главы: готовое остаётся готовым).
 */
async function synthesizeSegment(seg, ctx) {
  const { bookId, chapterId, model, narratorVoiceId, hashes, errs, signal } = ctx;
  const voiceId = effectiveVoiceId(seg, narratorVoiceId);
  if (voiceId == null) {
    const why =
      seg.kind === 'narration'
        ? 'голос повествования не задан — выберите его в настройках экрана «Озвучка»'
        : 'голос персонажу не назначен — назначьте голос на вкладке «Персонажи» или в редакторе сегмента';
    throw new Error(`Голос не назначен: ${why}`);
  }
  const voice = voiceRow(voiceId);
  if (!voice) throw new Error('Голос удалён — назначьте сегменту другой голос');
  const text = String(seg.text ?? '');
  if (!text.trim()) throw new Error('Текст сегмента пуст — заполните текст перед озвучкой');

  const hash = segmentHash(text, voice.name, model);
  // Кэш: сегмент уже озвучен именно этими текстом/голосом/моделью и файл на месте.
  if (hashes[String(seg.id)] === hash && seg.asset_id != null) {
    const old = audio.getAsset(seg.asset_id);
    if (old && old.status === 'ready') {
      delete errs[String(seg.id)];
      return { status: 'skipped', asset: old, hash };
    }
  }

  const res = await tts.synthesize({
    model,
    voice: voice.name,
    input: text,
    format: 'wav',
    bookId,
    signal
  });

  // Старый файл заменяемого сегмента удаляем (сироты не копятся; segment.asset_id
  // обнулится каскадом FK SET NULL, сразу перепривяжем новый ассет).
  if (seg.asset_id != null) {
    try {
      audio.deleteAsset(seg.asset_id);
    } catch {
      /* файла уже может не быть — не критично */
    }
  }
  const format = res.format === 'mp3' ? 'mp3' : 'wav';
  const asset = audio.createAssetFromBuffer({
    bookId,
    chapterId,
    voiceId,
    provider: 'cloud',
    model,
    voice: voice.name,
    format,
    status: 'ready',
    inputChars: res.inputChars,
    fileName: `seg_${seg.id}_${voiceId}.${format}`,
    buf: Buffer.from(res.data)
  });
  audio.updateSegment(seg.id, { assetId: asset.id, status: 'ready' });
  hashes[String(seg.id)] = hash;
  delete errs[String(seg.id)];
  return { status: 'ok', asset, hash };
}

// --- генерация главы (очередь, прогресс, остановка) ------------------------------------------

function startGeneration(bookId, chapterId) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  const model = String(settings.get().tts_model || '').trim();
  if (!model) {
    throw new Error('Модель озвучки не выбрана — откройте «Модели» и выберите её в секции «Модель озвучки»');
  }
  const key = `${bid}:${ch.id}`;
  if (chapterActive.has(key)) {
    throw new Error('Глава уже озвучивается — дождитесь завершения или остановите генерацию');
  }
  const segments = audio.listSegments({ bookId: bid, chapterId: ch.id });
  if (!segments.length) {
    throw new Error('Глава не разбита на сегменты — сначала выполните нарезку на вкладке «Озвучка» книги');
  }
  const requestId = nextRequestId();
  const controller = new AbortController();
  activeRuns.set(requestId, { controller, stopped: false, bookId: bid, chapterId: ch.id });
  chapterActive.set(key, requestId);
  // Очередь выполняется в фоне; ошибки до отправки событий — в voicegen:error.
  runGeneration(requestId, bid, ch.id, model, controller.signal).catch((e) => {
    sendToWindow('voicegen:error', { bookId: bid, requestId, chapterId: ch.id, message: String((e && e.message) || e) });
  });
  return { requestId, total: segments.length };
}

function stopGeneration(requestId) {
  const run = activeRuns.get(requestId);
  if (!run) return { stopping: false };
  run.stopped = true;
  run.controller.abort();
  return { stopping: true };
}

async function runGeneration(requestId, bid, cid, model, signal) {
  const run = activeRuns.get(requestId);
  const startedAt = Date.now();
  const hashes = readJson(hashKey(bid), {});
  const errs = readJson(errKey(bid), {});
  const narratorVoiceId = getNarratorVoice(bid);
  const segments = audio.listSegments({ bookId: bid, chapterId: cid });
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  let stopped = false;

  for (let i = 0; i < segments.length; i++) {
    if (!run || run.stopped || signal.aborted) {
      stopped = true;
      break;
    }
    const seg = segments[i];
    sendToWindow('voicegen:progress', {
      bookId: bid,
      requestId,
      chapterId: cid,
      index: i + 1,
      total: segments.length,
      segmentId: seg.id,
      phase: 'start'
    });
    try {
      const res = await synthesizeSegment(seg, {
        bookId: bid,
        chapterId: cid,
        model,
        narratorVoiceId,
        hashes,
        errs,
        signal
      });
      if (res.status === 'skipped') skipped += 1;
      else ok += 1;
      sendToWindow('voicegen:progress', {
        bookId: bid,
        requestId,
        chapterId: cid,
        index: i + 1,
        total: segments.length,
        segmentId: seg.id,
        phase: res.status === 'skipped' ? 'skip' : 'ok',
        durationMs: res.asset ? res.asset.duration_ms : 0
      });
    } catch (e) {
      const message = String((e && e.message) || e);
      // Остановка автором — не ошибка сегмента: выходим из очереди.
      if (signal.aborted || (run && run.stopped) || /отмен/i.test(message)) {
        stopped = true;
        break;
      }
      failed += 1;
      errs[String(seg.id)] = message;
      try {
        audio.updateSegment(seg.id, { status: 'failed' });
      } catch {
        /* сегмент мог быть удалён — не критично */
      }
      sendToWindow('voicegen:progress', {
        bookId: bid,
        requestId,
        chapterId: cid,
        index: i + 1,
        total: segments.length,
        segmentId: seg.id,
        phase: 'fail',
        error: message
      });
    }
    // Промежуточная фиксация кэша/ошибок: остановка не должна съедать результат.
    metaSet(hashKey(bid), JSON.stringify(hashes));
    metaSet(errKey(bid), JSON.stringify(errs));
  }

  chapterActive.delete(`${bid}:${cid}`);
  activeRuns.delete(requestId);
  sendToWindow('voicegen:done', {
    bookId: bid,
    requestId,
    chapterId: cid,
    ok,
    failed,
    skipped,
    total: segments.length,
    stopped,
    elapsedMs: Date.now() - startedAt
  });
}

/** Перегенерация одного сегмента (кнопка в редакторе). Не бросает на ошибке синтеза. */
async function regenerateSegment(segmentId) {
  requireReady();
  const seg = audio.getSegment(segmentId);
  if (!seg) throw new Error('Сегмент не найден');
  const bid = requireBook(seg.book_id);
  const model = String(settings.get().tts_model || '').trim();
  if (!model) {
    throw new Error('Модель озвучки не выбрана — откройте «Модели» и выберите её в секции «Модель озвучки»');
  }
  const hashes = readJson(hashKey(bid), {});
  const errs = readJson(errKey(bid), {});
  try {
    const res = await synthesizeSegment(seg, {
      bookId: bid,
      chapterId: seg.chapter_id,
      model,
      narratorVoiceId: getNarratorVoice(bid),
      hashes,
      errs,
      signal: new AbortController().signal
    });
    metaSet(hashKey(bid), JSON.stringify(hashes));
    metaSet(errKey(bid), JSON.stringify(errs));
    return { ok: true, skipped: res.status === 'skipped', segment: audio.getSegment(seg.id), asset: res.asset };
  } catch (e) {
    const message = String((e && e.message) || e);
    errs[String(seg.id)] = message;
    metaSet(errKey(bid), JSON.stringify(errs));
    try {
      audio.updateSegment(seg.id, { status: 'failed' });
    } catch {
      /* не критично */
    }
    return { ok: false, error: message, segment: audio.getSegment(seg.id) };
  }
}

// --- монтаж главы ---------------------------------------------------------------------------

function getMontageSettings(bid) {
  const s = readJson(montageKey(bid), {});
  const pauseMs = Number.isFinite(Number(s.pauseMs))
    ? Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, Math.round(Number(s.pauseMs))))
    : PAUSE_DEFAULT_MS;
  const bitrateKbps = Number.isFinite(Number(s.bitrateKbps))
    ? Math.min(BITRATE_MAX, Math.max(BITRATE_MIN, Math.round(Number(s.bitrateKbps))))
    : BITRATE_DEFAULT;
  return { pauseMs, normalize: !!s.normalize, bitrateKbps };
}

function saveMontageSettings(bid, patch = {}) {
  requireBook(bid);
  const cur = getMontageSettings(bid);
  const next = {
    pauseMs: patch.pauseMs !== undefined ? patch.pauseMs : cur.pauseMs,
    normalize: patch.normalize !== undefined ? !!patch.normalize : cur.normalize,
    bitrateKbps: patch.bitrateKbps !== undefined ? patch.bitrateKbps : cur.bitrateKbps
  };
  // клампы
  next.pauseMs = Number.isFinite(Number(next.pauseMs))
    ? Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, Math.round(Number(next.pauseMs))))
    : cur.pauseMs;
  next.bitrateKbps = Number.isFinite(Number(next.bitrateKbps))
    ? Math.min(BITRATE_MAX, Math.max(BITRATE_MIN, Math.round(Number(next.bitrateKbps))))
    : cur.bitrateKbps;
  metaSet(montageKey(bid), JSON.stringify(next));
  return next;
}

/** Мастер главы: готовый WAV-ассет главы с именем …_master.wav (или null). */
function findMasterAsset(bookId, chapterId) {
  const list = audio.listAssets({ bookId: Number(bookId), chapterId: Number(chapterId) });
  return list.find((a) => a.path.endsWith('_master.wav') && a.status === 'ready') || null;
}

/**
 * Монтаж: склейка WAV-фрагментов главы в мастер с паузами между сегментами.
 * Все фрагменты должны быть PCM 16-bit с одинаковыми каналами/частотой — иначе
 * понятная ошибка (перегенерируйте расходящиеся сегменты).
 * WP19: после склейки (и нормализации) в мастер сводится музыка главы —
 * дорожки, привязанные к главе, и дорожки всей книги; результат сведения —
 * в поле music ({tracks, errors} или null, если музыка не применялась).
 * opts.music === false — пропустить сведение музыки.
 */
function buildMaster(bookId, chapterId, opts = {}) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  // Настройки монтажа фиксируются в meta (клампы внутри saveMontageSettings).
  const cfg = saveMontageSettings(bid, pickOpts(opts));

  const segments = audio.listSegments({ bookId: bid, chapterId: ch.id });
  if (!segments.length) throw new Error('Глава не разбита на сегменты — сначала выполните нарезку');

  const fragments = [];
  const missing = [];
  for (const seg of segments) {
    if (seg.asset_id == null) {
      missing.push({ segmentId: seg.id, reason: 'сегмент не озвучен' });
      continue;
    }
    const asset = audio.getAsset(seg.asset_id);
    if (!asset || asset.status !== 'ready') {
      missing.push({ segmentId: seg.id, reason: 'файл сегмента отсутствует' });
      continue;
    }
    if (asset.format !== 'wav') {
      missing.push({ segmentId: seg.id, reason: 'формат сегмента не WAV — перегенерируйте' });
      continue;
    }
    let parsed;
    try {
      parsed = parseWav(audio.readAssetBytes(asset.id).data);
    } catch (e) {
      missing.push({ segmentId: seg.id, reason: `файл повреждён (${String((e && e.message) || e)})` });
      continue;
    }
    if (parsed.audioFormat !== 1 || parsed.bitsPerSample !== 16) {
      missing.push({ segmentId: seg.id, reason: 'сегмент не в PCM 16-bit — перегенерируйте' });
      continue;
    }
    fragments.push({ segmentId: seg.id, parsed });
  }

  if (!fragments.length) {
    throw new Error('Нет готовых WAV-фрагментов — сначала озвучьте главу');
  }
  // Форматы должны совпадать: склейка PCM возможна только в одном формате.
  const first = fmtKey(fragments[0].parsed);
  const diverged = fragments.find((f) => fmtKey(f.parsed) !== first);
  if (diverged) {
    const a = fragments[0].parsed;
    const b = diverged.parsed;
    throw new Error(
      `Фрагменты главы имеют разные форматы звука (сегмент ${fragments[0].segmentId}: ${a.channels}-канал ${a.sampleRate} Гц; ` +
        `сегмент ${diverged.segmentId}: ${b.channels}-канал ${b.sampleRate} Гц) — перегенерируйте расходящиеся сегменты`
    );
  }

  const fmt = fragments[0].parsed;
  const parts = [];
  fragments.forEach((f, i) => {
    parts.push(f.parsed.pcm);
    if (i < fragments.length - 1 && cfg.pauseMs > 0) {
      parts.push(silencePcm(cfg.pauseMs, fmt));
    }
  });
  let pcm = Buffer.concat(parts);
  if (cfg.normalize) pcm = normalizePcm(pcm);
  // WP19: сведение музыки главы в мастер (после нормализации — на дорожку
  // действует её собственная громкость 0–200 %).
  const musicInfo = mixMusicIntoMaster(bid, ch.id, pcm, fmt, opts.music !== false);
  if (musicInfo) pcm = musicInfo.pcm;
  const master = writeWav({ channels: fmt.channels, sampleRate: fmt.sampleRate, bitsPerSample: fmt.bitsPerSample, pcm });

  // Старый мастер заменяется (файл + запись); новый — chapter_<id>_master.wav.
  for (const old of audio.listAssets({ bookId: bid, chapterId: ch.id })) {
    if (old.path.endsWith('_master.wav')) {
      try {
        audio.deleteAsset(old.id);
      } catch {
        /* уже удалён — не критично */
      }
    }
  }
  const asset = audio.createAssetFromBuffer({
    bookId: bid,
    chapterId: ch.id,
    provider: 'local',
    model: '',
    voice: '',
    format: 'wav',
    status: 'ready',
    fileName: `chapter_${ch.id}_master.wav`,
    buf: master
  });
  return {
    asset,
    durationMs: audio.wavDurationMs(master),
    fragments: fragments.length,
    missing,
    pauseMs: cfg.pauseMs,
    normalize: cfg.normalize,
    music: musicInfo ? { tracks: musicInfo.tracks, errors: musicInfo.errors } : null
  };
}

function pickOpts(opts) {
  const out = {};
  if (opts && opts.pauseMs !== undefined) out.pauseMs = opts.pauseMs;
  if (opts && opts.normalize !== undefined) out.normalize = opts.normalize;
  if (opts && opts.bitrateKbps !== undefined) out.bitrateKbps = opts.bitrateKbps;
  return out;
}

// --- MP3: кодирование в worker_threads (О7) ----------------------------------------------------

/** WAV (PCM 16-bit) → MP3 через mp3-worker.js (@breezystack/lamejs). */
function encodeMp3(wavBuffer, bitrateKbps) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const u8 = new Uint8Array(wavBuffer.byteLength);
    u8.set(wavBuffer);
    // Воркер читает workerData (не первое сообщение parentPort).
    const worker = new Worker(path.join(__dirname, 'mp3-worker.js'), {
      workerData: { wav: u8, bitrateKbps: Number(bitrateKbps) || BITRATE_DEFAULT }
    });
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      fn(value);
    };
    worker.once('message', (msg) => {
      if (msg && msg.ok && msg.buf) resolve(Buffer.from(msg.buf));
      else reject(new Error((msg && msg.error) || 'MP3-кодирование не удалось'));
    });
    worker.once('error', (e) => finish(reject, new Error(`Ошибка MP3-кодера: ${String((e && e.message) || e)}`)));
    worker.once('exit', (code) => {
      if (!settled && code !== 0) finish(reject, new Error(`MP3-кодер завершился с кодом ${code}`));
    });
  });
}

function sanitizeFileName(name) {
  const t = String(name ?? '').trim();
  return t.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'аудио';
}

/**
 * Экспорт мастера главы: WAV — копия файла; MP3 — кодирование lamejs в воркере.
 * req: { format: 'wav'|'mp3', bitrateKbps?, targetPath? } — targetPath без
 * диалога (тесты). Диалог сохранения — в main (по образцу exporter.js).
 */
async function exportMaster(bookId, chapterId, req = {}) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  const format = req.format === 'wav' ? 'wav' : 'mp3';
  const master = findMasterAsset(bid, ch.id);
  if (!master) throw new Error('Мастер главы не найден — сначала выполните «Монтаж»');

  let data = Buffer.from(audio.readAssetBytes(master.id).data);
  if (format === 'mp3') {
    const cfg = getMontageSettings(bid);
    const bitrate = Number.isFinite(Number(req.bitrateKbps)) ? Number(req.bitrateKbps) : cfg.bitrateKbps;
    data = await encodeMp3(data, bitrate);
  }

  const book = dbh.prepare('SELECT title FROM book WHERE id = ?').get(bid);
  const baseName = sanitizeFileName(`${book ? book.title : 'книга'} — ${ch.title}`);
  const fileName = `${baseName}_мастер.${format}`;

  let targetPath = req.targetPath;
  if (!targetPath) {
    // Диалог сохранения — только в main-процессе (ТЗ 4.1).
    const { dialog, BrowserWindow } = require('electron');
    const win = getWindow ? getWindow() : BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null;
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Экспорт аудио главы',
      defaultPath: fileName,
      filters: [
        { name: format.toUpperCase(), extensions: [format] },
        { name: 'Все файлы', extensions: ['*'] }
      ]
    });
    if (canceled || !filePath) return { saved: false, cancelled: true };
    targetPath = filePath;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, data);
  return {
    saved: true,
    path: targetPath,
    bytes: data.length,
    format,
    durationMs: master.duration_ms
  };
}

// --- корзина сегментов ----------------------------------------------------------------------

function trashList(bookId) {
  requireReady();
  const bid = requireBook(bookId);
  return readJson(trashKey(bid), []);
}

/** Удаление сегмента в корзину: строка segment удаляется, файл ассета остаётся. */
function trashSegment(segmentId) {
  requireReady();
  const seg = audio.getSegment(segmentId);
  if (!seg) throw new Error('Сегмент не найден');
  const bid = requireBook(seg.book_id);
  const entries = readJson(trashKey(bid), []).filter((x) => x && Number(x.segmentId) !== seg.id);
  entries.unshift({
    segmentId: seg.id,
    chapterId: seg.chapter_id,
    deletedAt: new Date().toISOString(),
    assetId: seg.asset_id,
    row: seg
  });
  metaSet(trashKey(bid), JSON.stringify(entries));
  audio.deleteSegment(seg.id);
  return { trashed: true, id: seg.id };
}

/** Восстановление из корзины: сегмент возвращается с исходным id и привязками. */
function trashRestore(bookId, segmentId) {
  requireReady();
  const bid = requireBook(bookId);
  const entries = readJson(trashKey(bid), []);
  const entry = entries.find((x) => x && Number(x.segmentId) === Number(segmentId));
  if (!entry || !entry.row) throw new Error('Запись в корзине не найдена');
  const ch = dbh.prepare('SELECT id FROM chapter WHERE id = ? AND book_id = ?').get(entry.chapterId, bid);
  if (!ch) throw new Error('Глава удалена — восстановить сегмент невозможно');
  const row = entry.row;
  // Привязки могли «осиротеть» за время удаления: проверяем существование.
  const voiceId = row.voice_id != null && dbh.prepare('SELECT id FROM voice WHERE id = ?').get(row.voice_id) ? row.voice_id : null;
  const characterId =
    row.character_id != null && dbh.prepare('SELECT id FROM character WHERE id = ?').get(row.character_id)
      ? row.character_id
      : null;
  const assetId =
    entry.assetId != null && dbh.prepare('SELECT id FROM audio_asset WHERE id = ?').get(entry.assetId)
      ? entry.assetId
      : null;
  const status = assetId != null && row.status === 'ready' ? 'ready' : assetId != null ? row.status : 'draft';
  dbh
    .prepare(
      `INSERT INTO audio_segment
         (id, book_id, chapter_id, sort_order, kind, character_id, text, voice_id, asset_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(row.id),
      bid,
      Number(row.chapter_id),
      Number(row.sort_order) || 0,
      row.kind === 'dialogue' ? 'dialogue' : 'narration',
      characterId,
      String(row.text ?? ''),
      voiceId,
      assetId,
      status
    );
  metaSet(
    trashKey(bid),
    JSON.stringify(entries.filter((x) => !(x && Number(x.segmentId) === Number(segmentId))))
  );
  return { restored: true, segment: audio.getSegment(row.id) };
}

/** Безвозвратное удаление одной записи корзины (файл ассета удаляется). */
function trashRemove(bookId, segmentId) {
  requireReady();
  const bid = requireBook(bookId);
  const entries = readJson(trashKey(bid), []);
  const entry = entries.find((x) => x && Number(x.segmentId) === Number(segmentId));
  if (!entry) throw new Error('Запись в корзине не найдена');
  if (entry.assetId != null && dbh.prepare('SELECT id FROM audio_asset WHERE id = ?').get(entry.assetId)) {
    try {
      audio.deleteAsset(entry.assetId);
    } catch {
      /* файл уже удалён — не критично */
    }
  }
  metaSet(trashKey(bid), JSON.stringify(entries.filter((x) => !(x && Number(x.segmentId) === Number(segmentId)))));
  return { removed: true, id: Number(segmentId) };
}

/** Опустошение корзины книги: все файлы ассетов из корзины удаляются. */
function trashClear(bookId) {
  requireReady();
  const bid = requireBook(bookId);
  const entries = readJson(trashKey(bid), []);
  let removed = 0;
  for (const entry of entries) {
    if (entry && entry.assetId != null && dbh.prepare('SELECT id FROM audio_asset WHERE id = ?').get(entry.assetId)) {
      try {
        audio.deleteAsset(entry.assetId);
        removed += 1;
      } catch {
        /* файл уже удалён */
      }
    }
  }
  metaSet(trashKey(bid), JSON.stringify([]));
  return { cleared: true, removed };
}

// --- состояние для экрана --------------------------------------------------------------------

/** Сводка по книге: модель TTS, голос повествования, настройки монтажа, главы. */
function getState(bookId) {
  requireReady();
  const bid = requireBook(bookId);
  const chapters = dbh
    .prepare(
      `SELECT c.id, c.title, a.name AS act_name
         FROM chapter c JOIN act a ON a.id = c.act_id
        WHERE c.book_id = ?
        ORDER BY c.sort_order, c.id`
    )
    .all(bid);
  const segRows = dbh
    .prepare('SELECT chapter_id, status, asset_id FROM audio_segment WHERE book_id = ?')
    .all(bid);
  const byChapter = new Map();
  for (const r of segRows) {
    if (!byChapter.has(r.chapter_id)) byChapter.set(r.chapter_id, { total: 0, ready: 0, failed: 0, draft: 0 });
    const acc = byChapter.get(r.chapter_id);
    acc.total += 1;
    if (r.status === 'ready' && r.asset_id != null) acc.ready += 1;
    else if (r.status === 'failed') acc.failed += 1;
    else acc.draft += 1;
  }
  const masters = new Map();
  for (const a of audio.listAssets({ bookId: bid })) {
    if (a.path.endsWith('_master.wav') && a.chapter_id != null && !masters.has(a.chapter_id)) {
      masters.set(a.chapter_id, a.id);
    }
  }
  return {
    bookId: bid,
    ttsModel: String(settings.get().tts_model || '').trim() || null,
    narratorVoiceId: getNarratorVoice(bid),
    montage: getMontageSettings(bid),
    trashCount: readJson(trashKey(bid), []).length,
    chapters: chapters.map((c) => {
      const acc = byChapter.get(c.id) || { total: 0, ready: 0, failed: 0, draft: 0 };
      return { id: c.id, title: c.title, actName: c.act_name, ...acc, masterAssetId: masters.get(c.id) ?? null };
    })
  };
}

/**
 * Сегменты главы для редактора: с именами голоса/персонажа, ассетом, состоянием
 * (ready|stale|empty|failed) и последней ошибкой.
 */
function getSegments(bookId, chapterId) {
  requireReady();
  const bid = requireBook(bookId);
  const ch = requireChapter(bid, chapterId);
  const model = String(settings.get().tts_model || '').trim();
  const narratorVoiceId = getNarratorVoice(bid);
  const hashes = readJson(hashKey(bid), {});
  const errs = readJson(errKey(bid), {});
  const rows = dbh
    .prepare(
      `SELECT s.*, v.name AS voice_name, c.name AS character_name
         FROM audio_segment s
         LEFT JOIN voice v ON v.id = s.voice_id
         LEFT JOIN character c ON c.id = s.character_id
        WHERE s.chapter_id = ?
        ORDER BY s.sort_order, s.id`
    )
    .all(ch.id);
  const segments = rows.map((r) => {
    const asset = r.asset_id != null ? audio.getAsset(r.asset_id) : null;
    const voiceId = effectiveVoiceId(r, narratorVoiceId);
    const voice = voiceId != null ? voiceRow(voiceId) : null;
    const hash = segmentHash(String(r.text ?? ''), voice ? voice.name : '', model);
    let state;
    if (r.status === 'failed') state = 'failed';
    else if (asset && asset.status === 'ready' && hashes[String(r.id)] === hash) state = 'ready';
    else if (asset) state = 'stale';
    else state = 'empty';
    return {
      ...r,
      voiceId,
      voiceName: voice ? voice.name : null,
      asset,
      state,
      error: errs[String(r.id)] ?? null
    };
  });
  const narrator = narratorVoiceId != null ? voiceRow(narratorVoiceId) : null;
  const master = findMasterAsset(bid, ch.id);
  return {
    bookId: bid,
    chapterId: ch.id,
    ttsModel: model || null,
    narratorVoiceId,
    narratorVoiceName: narrator ? narrator.name : null,
    montage: getMontageSettings(bid),
    masterAssetId: master ? master.id : null,
    masterDurationMs: master ? master.duration_ms : 0,
    segments
  };
}

/** Очистка meta-записей конвейера при удалении книги (файлы — audio.cleanupBookFiles). */
function cleanupBook(bookId) {
  requireReady();
  const bid = Number(bookId);
  for (const key of [hashKey, narratorKey, montageKey, trashKey, errKey]) {
    dbh.prepare('DELETE FROM meta WHERE key = ?').run(key(bid));
  }
}

// --- IPC -------------------------------------------------------------------------------------

function registerIpc(ipcMain) {
  ipcMain.handle('voicegen:state', (_e, bookId) => getState(bookId));
  ipcMain.handle('voicegen:segments', (_e, bookId, chapterId) => getSegments(bookId, chapterId));
  ipcMain.handle('voicegen:generate', (_e, bookId, chapterId) => startGeneration(bookId, chapterId));
  ipcMain.handle('voicegen:stop', (_e, requestId) => stopGeneration(requestId));
  ipcMain.handle('voicegen:generate-segment', (_e, segmentId) => regenerateSegment(segmentId));
  ipcMain.handle('voicegen:set-narrator', (_e, bookId, voiceId) => setNarratorVoice(bookId, voiceId));
  ipcMain.handle('voicegen:montage', (_e, bookId, chapterId, opts) => buildMaster(bookId, chapterId, opts || {}));
  ipcMain.handle('voicegen:export', (_e, bookId, chapterId, req) => exportMaster(bookId, chapterId, req || {}));
  ipcMain.handle('voicegen:trash-list', (_e, bookId) => trashList(bookId));
  ipcMain.handle('voicegen:trash-segment', (_e, segmentId) => trashSegment(segmentId));
  ipcMain.handle('voicegen:trash-restore', (_e, bookId, segmentId) => trashRestore(bookId, segmentId));
  ipcMain.handle('voicegen:trash-remove', (_e, bookId, segmentId) => trashRemove(bookId, segmentId));
  ipcMain.handle('voicegen:trash-clear', (_e, bookId) => trashClear(bookId));
}

module.exports = {
  configure,
  registerIpc,
  // генерация
  startGeneration,
  stopGeneration,
  regenerateSegment,
  // монтаж/экспорт
  buildMaster,
  exportMaster,
  findMasterAsset,
  getMontageSettings,
  saveMontageSettings,
  encodeMp3,
  // WAV-утилиты
  parseWav,
  writeWav,
  normalizePcm,
  // голоса/кэш
  getNarratorVoice,
  setNarratorVoice,
  segmentHash,
  // корзина
  trashList,
  trashSegment,
  trashRestore,
  trashRemove,
  trashClear,
  // состояние
  getState,
  getSegments,
  cleanupBook
};