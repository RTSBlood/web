// Génère les icônes PNG de l'extension et de l'interface à partir de la géométrie du logo
// (identique à apps/web/public/favicon.svg). Aucune dépendance : rastérisation et PNG maison.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VIEWBOX = 64;
const RADIUS = 14;
const BACKGROUND = [0x4f, 0x46, 0xe5];
const FACES = [
  { color: [0xff, 0xff, 0xff], points: [[32, 14], [49, 23], [32, 32], [15, 23]] },
  { color: [0xe0, 0xe7, 0xff], points: [[15, 23], [32, 32], [32, 51], [15, 42]] },
  { color: [0xc7, 0xd2, 0xfe], points: [[32, 32], [49, 23], [49, 42], [32, 51]] },
];
const OUTPUTS = [
  ...[16, 32, 48, 128].map((size) => ({ size, path: `apps/extension/src/icons/icon-${size}.png` })),
  { size: 192, path: 'apps/web/public/icon-192.png' },
  { size: 512, path: 'apps/web/public/icon-512.png' },
];

function insideRoundedSquare(x, y) {
  if (x < 0 || y < 0 || x > VIEWBOX || y > VIEWBOX) {
    return false;
  }
  const cx = Math.min(Math.max(x, RADIUS), VIEWBOX - RADIUS);
  const cy = Math.min(Math.max(y, RADIUS), VIEWBOX - RADIUS);
  return (x - cx) ** 2 + (y - cy) ** 2 <= RADIUS ** 2;
}

function insidePolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function colorAt(x, y) {
  if (!insideRoundedSquare(x, y)) {
    return null;
  }
  return FACES.find((face) => insidePolygon(x, y, face.points))?.color ?? BACKGROUND;
}

/** Suréchantillonnage 4×4 pour des bords lissés. */
function render(size) {
  const samples = 4;
  const scale = VIEWBOX / size;
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const color = colorAt((px + (sx + 0.5) / samples) * scale, (py + (sy + 0.5) / samples) * scale);
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            covered += 1;
          }
        }
      }
      const offset = (py * size + px) * 4;
      if (covered > 0) {
        pixels[offset] = Math.round(r / covered);
        pixels[offset + 1] = Math.round(g / covered);
        pixels[offset + 2] = Math.round(b / covered);
        pixels[offset + 3] = Math.round((covered / samples ** 2) * 255);
      }
    }
  }
  return pixels;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA, compression, filtre, sans entrelacement
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    rows[y * (size * 4 + 1)] = 0;
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const { size, path } of OUTPUTS) {
  const target = join(ROOT, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, encodePng(size, render(size)));
  console.log(`${path} (${size}×${size})`);
}
