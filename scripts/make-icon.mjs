// ============================================================================
// Генерация иконки приложения (S0.6): build/icon.ico — 256×256, 32 бита.
// Фиолетовый скруглённый квадрат + белая «раскрытая книга» (цвета ТЗ 7.1).
// Чистый Node.js (без графических библиотек): ICO с 32-битной BMP-записью.
// Запуск: npm run icon
// ============================================================================

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 256;
const SS = 4; // суперсэмплинг: рисуем 1024², уменьшаем до 256² (гладкие края)
const W = SIZE * SS;

// --- Геометрия (координаты в системе 256×256) ---

// Скруглённый квадрат: центр, полустороны, радиус скругления.
const RECT = { cx: 128, cy: 128, hw: 124, hh: 124, r: 52 };

// Раскрытая книга: две «страницы» с зазором по центру (корешок).
const LEFT_PAGE = [
  [54, 92],
  [122, 104],
  [122, 184],
  [54, 172]
];
const RIGHT_PAGE = [
  [202, 92],
  [134, 104],
  [134, 184],
  [202, 172]
];

function inRoundedRect(x, y) {
  const { cx, cy, hw, hh, r } = RECT;
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r <= 0;
}

function inPolygon(x, y, poly) {
  // Тест «точка в многоугольнике» (ray casting).
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

// --- Цвета (ТЗ 7.1: акценты #7C3AED / #8B5CF6) ---

const TOP = [139, 92, 246]; // #8B5CF6
const BOTTOM = [124, 58, 237]; // #7C3AED
const PAGE = [255, 255, 255];

// Цвет пикселя в координатах 256²; null — прозрачный фон.
function sample(x, y) {
  if (!inRoundedRect(x, y)) return null;
  if (inPolygon(x, y, LEFT_PAGE) || inPolygon(x, y, RIGHT_PAGE)) {
    return [PAGE[0], PAGE[1], PAGE[2], 255];
  }
  const t = y / SIZE; // лёгкий вертикальный градиент
  return [
    Math.round(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
    Math.round(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
    Math.round(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
    255
  ];
}

// --- Рендер с суперсэмплингом → RGBA-буфер (сверху вниз) ---

const rgba = Buffer.alloc(SIZE * SIZE * 4);
for (let py = 0; py < SIZE; py++) {
  for (let px = 0; px < SIZE; px++) {
    let pr = 0;
    let pg = 0;
    let pb = 0;
    let pa = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const c = sample((px * SS + sx + 0.5) / SS, (py * SS + sy + 0.5) / SS);
        if (c) {
          pr += c[0] * c[3];
          pg += c[1] * c[3];
          pb += c[2] * c[3];
          pa += c[3];
        }
      }
    }
    const o = (py * SIZE + px) * 4;
    const alpha = Math.round(pa / (SS * SS));
    if (alpha > 0) {
      // pr/pa — средневзвешенный цвет (0..255); умножать ещё раз на 255 нельзя.
      rgba[o] = Math.round(pr / pa);
      rgba[o + 1] = Math.round(pg / pa);
      rgba[o + 2] = Math.round(pb / pa);
    }
    rgba[o + 3] = alpha;
  }
}

// --- Сборка ICO (32-битная BMP-запись, формат Windows Vista+) ---

function buildIco(pixels) {
  const HEADER = 40; // BITMAPINFOHEADER
  const XOR = SIZE * SIZE * 4; // пиксели BGRA
  const AND_ROW = Math.ceil(SIZE / 32) * 4; // 32 байта на строку маски
  const AND = AND_ROW * SIZE; // маска прозрачности (нули — всё непрозрачно)

  const dib = Buffer.alloc(HEADER);
  dib.writeUInt32LE(HEADER, 0);
  dib.writeInt32LE(SIZE, 4);
  dib.writeInt32LE(SIZE * 2, 8); // высота ×2: изображение + маска
  dib.writeUInt16LE(1, 12); // planes
  dib.writeUInt16LE(32, 14); // bitCount
  dib.writeUInt32LE(0, 16); // BI_RGB
  dib.writeUInt32LE(XOR + AND, 20);

  const xor = Buffer.alloc(XOR);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const src = ((SIZE - 1 - y) * SIZE + x) * 4; // BMP: строки снизу вверх
      const dst = (y * SIZE + x) * 4;
      xor[dst] = pixels[src + 2]; // B
      xor[dst + 1] = pixels[src + 1]; // G
      xor[dst + 2] = pixels[src]; // R
      xor[dst + 3] = pixels[src + 3]; // A
    }
  }
  const and = Buffer.alloc(AND); // нули: непрозрачность определяет альфа-канал

  const image = Buffer.concat([dib, xor, and]);
  const ico = Buffer.alloc(22 + image.length);
  ico.writeUInt16LE(0, 0); // reserved
  ico.writeUInt16LE(1, 2); // тип: иконка
  ico.writeUInt16LE(1, 4); // одна запись
  ico[6] = 0; // ширина 256 → 0
  ico[7] = 0; // высота 256 → 0
  ico.writeUInt16LE(1, 10); // planes
  ico.writeUInt16LE(32, 12); // bitCount
  ico.writeUInt32LE(image.length, 14); // размер данных
  ico.writeUInt32LE(22, 18); // смещение
  image.copy(ico, 22);
  return ico;
}

const outDir = path.join(root, 'build');
mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'icon.ico');
writeFileSync(outFile, buildIco(rgba));

// --- Предпросмотр PNG (для проверки вида иконки) ---

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function buildPng(pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  for (let y = 0; y < SIZE; y++) {
    raw[y * (SIZE * 4 + 1)] = 0; // фильтр: None
    pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}
writeFileSync(path.join(outDir, 'icon-preview.png'), buildPng(rgba));
console.log(`Иконка собрана: ${outFile} (${SIZE}×${SIZE}); предпросмотр: build/icon-preview.png`);