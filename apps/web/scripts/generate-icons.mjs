// 홈 화면 아이콘 만들기 (단계 13) — 의존성 없이 PNG 를 직접 쓴다.
//   node apps/web/scripts/generate-icons.mjs
// 결과(apps/web/public/icons/*.png, icon.svg)는 저장소에 넣어 두므로 빌드 때마다 돌릴 필요는 없다.
// 그림: 강조색(#5252e0) 둥근 사각형 위에 흰 막대 세 개(쌓인 층 = "stack").
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const ACCENT = [0x52, 0x52, 0xe0];
const WHITE = [0xff, 0xff, 0xff];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 비트 깊이
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 둥근 사각형 안인지 (좌표는 0~1) */
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/**
 * maskable: 배경을 끝까지 채우고(둥근 모서리 없음) 그림을 가운데 안전 영역(지름 80%) 안에 둔다.
 * 일반: 둥근 사각형 배경, 바깥은 투명.
 */
function draw(size, { maskable }) {
  const SS = 4; // 가장자리 부드럽게 (한 픽셀을 4×4로 나눠 봄)
  const buf = Buffer.alloc(size * size * 4);
  const scale = maskable ? 0.72 : 1;
  const off = (1 - scale) / 2;
  const bars = [
    // x0, y0, x1, y1 (그림 좌표 0~1)
    [0.22, 0.25, 0.78, 0.37],
    [0.3, 0.44, 0.86, 0.56],
    [0.14, 0.63, 0.7, 0.75],
  ];
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0;
      let fg = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          const inBg = maskable ? true : inRoundRect(x, y, 0.02, 0.02, 0.98, 0.98, 0.2);
          if (!inBg) continue;
          bg += 1;
          const gx = (x - off) / scale;
          const gy = (y - off) / scale;
          if (bars.some(([a, b, c, d]) => inRoundRect(gx, gy, a, b, c, d, 0.06))) fg += 1;
        }
      }
      const n = SS * SS;
      const i = (py * size + px) * 4;
      const t = bg === 0 ? 0 : fg / bg;
      for (let k = 0; k < 3; k++) buf[i + k] = Math.round(ACCENT[k] * (1 - t) + WHITE[k] * t);
      buf[i + 3] = Math.round((bg / n) * 255);
    }
  }
  return png(size, buf);
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <rect x="2" y="2" width="96" height="96" rx="20" fill="#5252e0"/>
  <g fill="#fff">
    <rect x="22" y="25" width="56" height="12" rx="6"/>
    <rect x="30" y="44" width="56" height="12" rx="6"/>
    <rect x="14" y="63" width="56" height="12" rx="6"/>
  </g>
</svg>
`;

fs.mkdirSync(OUT, { recursive: true });
const files = [
  ['icon-192.png', draw(192, { maskable: false })],
  ['icon-512.png', draw(512, { maskable: false })],
  ['icon-maskable-512.png', draw(512, { maskable: true })],
  ['apple-touch-icon-180.png', draw(180, { maskable: true })],
  ['icon.svg', Buffer.from(SVG)],
];
for (const [name, data] of files) {
  fs.writeFileSync(path.join(OUT, name), data);
  console.log(`${name} ${data.length} bytes`);
}
