import fs from 'node:fs';
import path from 'node:path';
import { syncDshClient } from '../src/hosts/install/dsh-client-sync.mjs';
import { syncRepositoryBundle } from '../src/hosts/install/installer.mjs';
import { PACKAGE_ROOT, PACKAGE_VERSION } from '../src/runtime/targets/package-bin.mjs';

const PIXEL_FONT = {
  '.': ['0', '0', '0', '0', '0', '0', '1'],
  '-': ['000', '000', '000', '111', '000', '000', '000'],
  0: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  3: ['01110', '10001', '00001', '00110', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  b: ['10000', '10000', '11110', '10001', '10001', '10001', '11110'],
  c: ['00000', '00000', '01110', '10000', '10000', '10001', '01110'],
  e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
  l: ['01100', '00100', '00100', '00100', '00100', '00100', '01110'],
  p: ['00000', '00000', '11110', '10001', '11110', '10000', '10000'],
  r: ['00000', '00000', '10110', '11001', '10000', '10000', '10000'],
  t: ['00100', '00100', '01110', '00100', '00100', '00101', '00010'],
  v: ['00000', '00000', '10001', '10001', '10001', '01010', '00100'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
};

function appendGlyphRowRects(row, cursorX, y, rects) {
  let col = 0;
  while (col < row.length) {
    if (row[col] !== '1') {
      col += 1;
      continue;
    }
    let run = 1;
    while (col + run < row.length && row[col + run] === '1') run += 1;
    rects.push(`<rect x="${cursorX + col * 2}" y="${y}" width="${run * 2}" height="2"/>`);
    col += run;
  }
}

function renderPixelTextRects(text, startX, startY) {
  let cursorX = startX;
  const rects = [];
  for (let idx = 0; idx < text.length; idx += 1) {
    const rows = PIXEL_FONT[text[idx]] || PIXEL_FONT['-'];
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
      appendGlyphRowRects(rows[rowIdx], cursorX, startY + rowIdx * 2, rects);
    }
    cursorX += rows[0].length * 2 + (idx + 1 < text.length ? 2 : 0);
  }
  return { rects: rects.join(''), width: cursorX - startX };
}

function renderNpmVersionBadgeSvg(version) {
  const verText = `v${version}`;
  const label = renderPixelTextRects('NPM', 32, 4).rects;
  const fg = renderPixelTextRects(verText, 81, 4);
  const shadow = renderPixelTextRects(verText, 81, 5).rects;
  const redW = fg.width + 14;
  const W = 74 + redW + 6;
  const aria = `npm: ${verText}`;
  const outer =
    `M6,2 H${W - 4} V4 H${W - 2} V6 H${W} V20 H${W - 2} V22 H${W - 4} ` +
    `V24 H6 V22 H4 V20 H2 V6 H4 V4 H6 Z`;
  const rim =
    `M4,0 H${W - 6} V2 H${W - 4} V4 H${W - 2} V18 H${W - 4} V20 H${W - 6} ` +
    `V22 H4 V20 H2 V18 H0 V4 H2 V2 H4 Z`;
  const inner =
    `M5,1 H${W - 7} V3 H${W - 5} V5 H${W - 3} V17 H${W - 5} V19 H${W - 7} ` +
    `V21 H5 V19 H3 V17 H1 V5 H3 V3 H5 Z`;
  const icon =
    '<g transform="translate(10,4)" shape-rendering="crispEdges">' +
    '<rect x="0" y="0" width="16" height="14" fill="#CB3837"/>' +
    '<rect x="3" y="3" width="10" height="8" fill="#FFFFFF"/>' +
    '<rect x="8" y="5" width="3" height="6" fill="#CB3837"/></g>';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="24" ` +
    `viewBox="0 0 ${W} 24" role="img" aria-label="${aria}">` +
    `<title>${aria}</title><g shape-rendering="crispEdges">` +
    `<path fill="#202124" d="${outer}"/>` +
    `<path fill="#BDC1C6" d="${rim}"/>` +
    `<path fill="#202124" d="${inner}"/>` +
    `<rect fill="#CB3837" x="74" y="3" width="${redW}" height="16"/>` +
    `${icon}<g fill="#F8F9FA">${label}</g>` +
    `<g fill="#202124" fill-opacity=".3">${shadow}</g>` +
    `<g fill="#F8F9FA">${fg.rects}</g></g></svg>\n`
  );
}

const packageRoot = process.env.COSPAN_SYNC_ROOT || process.argv[2];
const targetRoot = packageRoot || PACKAGE_ROOT;
const dshOutputPath = packageRoot ? path.join(packageRoot, 'dsh', 'client.js') : undefined;

syncRepositoryBundle({ packageRoot });
if (dshOutputPath) {
  fs.mkdirSync(path.dirname(dshOutputPath), { recursive: true });
}
syncDshClient({ outputPath: dshOutputPath });

const pkgJsonPath = path.join(targetRoot, 'package.json');
const badgeVersion = fs.existsSync(pkgJsonPath)
  ? JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).version || PACKAGE_VERSION
  : PACKAGE_VERSION;
const badgeOutPath = path.join(targetRoot, 'assets', 'badges', 'npm-cospan.svg');
fs.mkdirSync(path.dirname(badgeOutPath), { recursive: true });
fs.writeFileSync(badgeOutPath, renderNpmVersionBadgeSvg(badgeVersion));
