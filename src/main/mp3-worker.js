'use strict';
// ============================================================================
// MP3-кодер в отдельном потоке (WP18, решение О7): WAV PCM 16-bit → MP3 через
// @breezystack/lamejs. Пакет @breezystack/lamejs — ESM-сборка с именованными
// экспортами (Mp3Encoder), поэтому используется динамический import() (CJS
// worker не поддерживает top-level await, но import внутри async-функции — да).
//
// Протокол: workerData { wav: Uint8Array (трансфер), bitrateKbps } →
// message { ok: true, buf } либо { ok: false, error } (ошибки на русском).
// ============================================================================

const { parentPort, workerData } = require('node:worker_threads');

/** Разбор WAV в PCM (локальная копия; worker не зависит от audio.js). */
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
    off = body + size + (size % 2);
  }
  if (!fmt) throw new Error('В WAV нет блока fmt — файл повреждён');
  if (!pcm || !pcm.length) throw new Error('В WAV нет данных (chunk data) — файл повреждён');
  return { ...fmt, pcm };
}

(async () => {
  try {
    const { wav, bitrateKbps } = workerData || {};
    if (!wav || !wav.byteLength) throw new Error('Пустой WAV-буфер для кодирования');
    const parsed = parseWav(Buffer.from(wav));
    if (parsed.audioFormat !== 1 || parsed.bitsPerSample !== 16) {
      throw new Error('MP3-кодер поддерживает только WAV PCM 16-bit');
    }
    const channels = parsed.channels === 2 ? 2 : 1;
    // Динамический import ESM-сборки lamejs (в CJS require даёт пустой объект).
    const lame = await import('@breezystack/lamejs');
    const Mp3Encoder = lame.Mp3Encoder || (lame.default && lame.default.Mp3Encoder);
    if (typeof Mp3Encoder !== 'function') throw new Error('lamejs: Mp3Encoder не найден в сборке пакета');

    const kbps = Math.min(320, Math.max(64, Math.round(Number(bitrateKbps) || 192)));
    const enc = new Mp3Encoder(channels, parsed.sampleRate, kbps);
    const samples = new Int16Array(parsed.pcm.buffer, parsed.pcm.byteOffset, Math.floor(parsed.pcm.length / 2));
    // lamejs принимает кадры по 1152 сэмпла на канал ( interleaved для стерео).
    const frameSamples = 1152 * channels;
    const out = [];
    for (let i = 0; i < samples.length; i += frameSamples) {
      const chunk = samples.subarray(i, Math.min(i + frameSamples, samples.length));
      const mp3buf = enc.encodeBuffer(chunk);
      if (mp3buf && mp3buf.length) out.push(Buffer.from(mp3buf));
    }
    const flush = enc.flush();
    if (flush && flush.length) out.push(Buffer.from(flush));
    if (!out.length) throw new Error('MP3-кодер не вернул данных');
    parentPort.postMessage({ ok: true, buf: Buffer.concat(out) });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
})();