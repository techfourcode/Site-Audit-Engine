'use strict';

/**
 * assets.js — creates the dummy test files used by the universal
 * file-upload tester on first run (and any time a file is missing).
 *
 *   assets/sample.txt   – plain text / csv-style uploads
 *   assets/sample.png   – 64x64 RGBA PNG (real, valid image data)
 *   assets/sample.pdf   – minimal but valid one-page PDF
 *
 * Everything is generated with pure Node.js (zlib for the PNG
 * deflate stream) so no binary fixtures need to be committed.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ASSETS_DIR = path.join(__dirname, 'assets');

/* ─────────────────────────── PNG ─────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Build a real 64x64 RGBA PNG with a colourful gradient. */
function buildPng(size = 64) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // raw scanlines: 1 filter byte + RGBA pixels
  const raw = Buffer.alloc(size * (1 + size * 4));
  let off = 0;
  for (let y = 0; y < size; y++) {
    raw[off++] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      raw[off++] = Math.round((x / (size - 1)) * 255); // R
      raw[off++] = Math.round((y / (size - 1)) * 255); // G
      raw[off++] = 128;                                 // B
      raw[off++] = 255;                                 // A
    }
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ─────────────────────────── PDF ─────────────────────────── */

/** Build a minimal, spec-valid one-page PDF with correct xref offsets. */
function buildPdf() {
  const stream = 'BT /F1 18 Tf 24 100 Td (Sample PDF file - audit test asset) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 144] ' +
      '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];

  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });

  const xrefStart = Buffer.byteLength(body, 'latin1');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += xref;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  body += `startxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/* ─────────────────────────── TXT ─────────────────────────── */

const SAMPLE_TXT = [
  'Sample test text file',
  '=====================',
  '',
  'This is a dummy .txt asset used by the universal file-upload tester.',
  'It is safe to upload: it contains no scripts, macros or executable code.',
  '',
  'Line 5 of the sample text.',
  'Line 6 of the sample text.',
  'Line 7 of the sample text.',
  '',
].join('\n');

/* ───────────────────── ensureAssets() ─────────────────────── */

/**
 * Create any missing sample assets. Safe to call as often as you like
 * (server startup, CLI startup, tests). Returns absolute file paths.
 */
function ensureAssets(dir = ASSETS_DIR) {
  fs.mkdirSync(dir, { recursive: true });

  const txt = path.join(dir, 'sample.txt');
  const png = path.join(dir, 'sample.png');
  const pdf = path.join(dir, 'sample.pdf');

  if (!fs.existsSync(txt) || fs.statSync(txt).size === 0) {
    fs.writeFileSync(txt, SAMPLE_TXT, 'utf8');
  }
  if (!fs.existsSync(png) || fs.statSync(png).size === 0) {
    fs.writeFileSync(png, buildPng(64));
  }
  if (!fs.existsSync(pdf) || fs.statSync(pdf).size === 0) {
    fs.writeFileSync(pdf, buildPdf());
  }

  return { dir, txt, png, pdf };
}

module.exports = { ensureAssets, ASSETS_DIR };
