#!/usr/bin/env node
'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');

const { auditWebsite } = require('../auditor');
const { reportToCsv, reportToPdf } = require('../report-export');

const PORT = 18099;
const BASE_URL = `http://127.0.0.1:${PORT}/`;

function waitForServer(url, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      http
        .get(url, (res) => {
          res.resume();
          resolve();
        })
        .on('error', () => {
          if (Date.now() - start > timeoutMs) {
            reject(new Error(`Fixture server did not start within ${timeoutMs}ms`));
          } else {
            setTimeout(check, 150);
          }
        });
    };
    check();
  });
}

async function main() {
  const serverPath = path.join(__dirname, 'site-server.js');
  const child = spawn(process.execPath, [serverPath, String(PORT)], {
    stdio: 'ignore',
  });

  try {
    await waitForServer(BASE_URL);
    console.log(`Fixture server ready on ${BASE_URL}`);

    const report = await auditWebsite(BASE_URL, {
      maxPages: 20,
      headless: true,
    });

    // 1. Summary & site score
    assert(report && report.summary, 'report.summary missing');
    assert.strictEqual(typeof report.summary.score, 'number', 'site score must be a number');
    assert(
      ['excellent', 'good', 'needs work', 'poor'].includes(report.summary.grade),
      `unexpected grade: ${report.summary.grade}`
    );
    assert(report.pages.length >= 8, `expected at least 8 pages, got ${report.pages.length}`);

    // 2. Per-page scores and deduction reasons
    for (const page of report.pages) {
      assert.strictEqual(typeof page.score, 'number', `page.score missing for ${page.url}`);
      assert(Array.isArray(page.scoreDeductions), `scoreDeductions missing for ${page.url}`);
      const lost = page.scoreDeductions.reduce((sum, d) => sum + d.points, 0);
      const expected = Math.max(0, Math.min(100, 100 - lost));
      assert.strictEqual(
        page.score,
        expected,
        `score mismatch on ${page.url}: got ${page.score}, expected ${expected}`
      );
    }

    const slowPage = report.pages.find((p) => p.url.endsWith('/slow.html'));
    assert(slowPage, 'slow.html not found in report.pages');
    const slowLabels = slowPage.scoreDeductions.map((d) => d.label).join(', ');
    assert(/TTFB/i.test(slowLabels), `slow.html missing TTFB deduction: ${slowLabels}`);
    assert(/LCP/i.test(slowLabels), `slow.html missing LCP deduction: ${slowLabels}`);
    assert(/CLS/i.test(slowLabels), `slow.html missing CLS deduction: ${slowLabels}`);

    const missingPage = report.pages.find((p) => p.url.endsWith('/missing-page.html'));
    assert(missingPage, 'missing-page.html not found in report.pages');
    assert(
      missingPage.scoreDeductions.some((d) => /HTTP 404/i.test(d.label)),
      'missing-page.html missing HTTP 404 deduction'
    );

    // 3. JSON export
    const jsonText = JSON.stringify(report);
    const parsed = JSON.parse(jsonText);
    assert.strictEqual(parsed.pages.length, report.pages.length, 'JSON round-trip failed');

    // 4. CSV export
    const csv = reportToCsv(report);
    assert(csv.startsWith('\ufeffurl,status,'), 'CSV missing UTF-8 BOM or header');
    const csvLines = csv.trim().split(/\r?\n/);
    assert.strictEqual(
      csvLines.length,
      report.pages.length + 1,
      `CSV line count mismatch: ${csvLines.length} vs ${report.pages.length + 1}`
    );
    assert(/TTFB/.test(csv), 'CSV missing score_why deduction reasons');

    // 5. PDF export
    const pdf = await reportToPdf(report);
    assert(Buffer.isBuffer(pdf), 'PDF output is not a Buffer');
    assert(pdf.subarray(0, 8).toString('ascii').startsWith('%PDF-1.4'), 'PDF header invalid');
    assert(pdf.length > 10000, `PDF unexpectedly small: ${pdf.length} bytes`);

    console.log(
      `PASS: site=${report.summary.score} (${report.summary.grade}), pages=${report.pages.length}, csv=${csv.length} chars, pdf=${pdf.length} bytes`
    );
  } finally {
    child.kill();
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
