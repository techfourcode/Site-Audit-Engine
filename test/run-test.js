#!/usr/bin/env node
'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const { auditWebsite, isBlockedPrivateHost } = require('../auditor');
const { reportToCsv, reportToHtml, reportToPdf } = require('../report-export');

const PORT = 18099;
const BASE_URL = `http://127.0.0.1:${PORT}/`;
const SERVER_PORT = 13000;
process.env.ALLOW_PRIVATE_TARGETS='true';
process.env.ACTIVE_TEST_ORIGINS='http://127.0.0.1:18099';
process.env.TELEGRAM_BOT_TOKEN='';process.env.TELEGRAM_CHAT_ID='';
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;

function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
      })
      .on('error', reject);
  });
}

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
      maxPages:20,headless:true,testTools:true,notify:false,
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
    const pdfHtml = reportToHtml(report);
    for (const owner of ['Engineering', 'Performance', 'SEO / Content']) {
      assert(pdfHtml.includes(owner), `PDF HTML missing owner group: ${owner}`);
    }
    const pdf = await reportToPdf(report);
    assert(Buffer.isBuffer(pdf), 'PDF output is not a Buffer');
    assert(pdf.subarray(0, 8).toString('ascii').startsWith('%PDF-1.4'), 'PDF header invalid');
    assert(pdf.length > 10000, `PDF unexpectedly small: ${pdf.length} bytes`);

    // 6. Dashboard server routes (health, icons, report downloads)
    const serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(SERVER_PORT) },
      stdio: 'ignore',
    });
    const reportsDir = path.join(__dirname, '..', 'reports');
    const tempReportName = '__test-report.json';
    const tempReportPath = path.join(reportsDir, tempReportName);
    const baseName = '__test-base.json';
    const headName = '__test-head.json';
    const basePath = path.join(reportsDir, baseName);
    const headPath = path.join(reportsDir, headName);
    const beforeReports = new Set(fs.existsSync(reportsDir) ? fs.readdirSync(reportsDir) : []);

    try {
      await waitForServer(`${SERVER_URL}/api/health`);

      const health = await fetchBuffer(`${SERVER_URL}/api/health`);
      assert.strictEqual(health.status, 200, '/api/health status');
      assert.strictEqual(JSON.parse(health.body.toString('utf8')).ok, true, '/api/health ok');

      for (const [route, typePart] of [
        ['/', 'text/html'],
        ['/favicon.ico', 'icon'],
        ['/favicon-16.png', 'image/png'],
        ['/favicon-32.png', 'image/png'],
        ['/site.webmanifest', 'manifest'],
      ]) {
        const res = await fetchBuffer(`${SERVER_URL}${route}`);
        assert.strictEqual(res.status, 200, `${route} status ${res.status}`);
        assert(
          String(res.headers['content-type'] || '').includes(typePart),
          `${route} content-type: ${res.headers['content-type']}`
        );
      }

      fs.mkdirSync(reportsDir, { recursive: true });
      fs.writeFileSync(tempReportPath, jsonText, 'utf8');

      const dlJson = await fetchBuffer(`${SERVER_URL}/api/reports/${tempReportName}`);
      assert.strictEqual(dlJson.status, 200, 'report JSON download status');
      assert.strictEqual(
        JSON.parse(dlJson.body.toString('utf8')).pages.length,
        report.pages.length,
        'report JSON download pages'
      );

      const dlCsv = await fetchBuffer(`${SERVER_URL}/api/reports/${tempReportName}?format=csv`);
      assert.strictEqual(dlCsv.status, 200, 'report CSV download status');
      assert(String(dlCsv.headers['content-type'] || '').includes('text/csv'), 'CSV content-type');
      assert(dlCsv.body.toString('utf8').startsWith('\ufeffurl,status,'), 'CSV download header');

      const dlPdf = await fetchBuffer(`${SERVER_URL}/api/reports/${tempReportName}?format=pdf`);
      assert.strictEqual(dlPdf.status, 200, 'report PDF download status');
      assert(
        String(dlPdf.headers['content-type'] || '').includes('application/pdf'),
        'PDF content-type'
      );
      assert(
        dlPdf.body.subarray(0, 8).toString('ascii').startsWith('%PDF-1.4'),
        'PDF download header'
      );

      // Compare view in dashboard
      const baseReport = JSON.parse(jsonText);
      const headReport = JSON.parse(jsonText);
      baseReport.targetUrl = 'http://127.0.0.1:18099/';
      headReport.targetUrl = 'http://127.0.0.1:18099/v2';
      baseReport.viewport = 'desktop';
      headReport.viewport = 'mobile';
      baseReport.summary.score = 70;
      headReport.summary.score = 75;
      baseReport.pages[0].score = 70;
      baseReport.pages[0].scoreDeductions = [{ label: 'no meta description', points: 3 }];
      headReport.pages[0].score = 75;
      headReport.pages[0].scoreDeductions = [{ label: 'CLS 0.300', points: 10 }];
      baseReport.brokenLinks = [{ url: 'http://127.0.0.1:18099/old-dead' }];
      headReport.brokenLinks = [{ url: 'http://127.0.0.1:18099/new-dead' }];
      baseReport.pages.push({
        url: 'http://127.0.0.1:18099/removed.html',
        score: 85,
        scoreDeductions: [{ label: 'no title', points: 3 }],
      });
      headReport.pages.push({
        url: 'http://127.0.0.1:18099/added.html',
        score: 90,
        scoreDeductions: [{ label: 'no viewport', points: 3 }],
      });
      fs.writeFileSync(basePath, JSON.stringify(baseReport), 'utf8');
      fs.writeFileSync(headPath, JSON.stringify(headReport), 'utf8');

      const browser = await chromium.launch({
        ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{}),
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      try {
        const page = await browser.newPage();
        await page.goto(SERVER_URL, { waitUntil: 'networkidle' });
        await page.click('.tab[data-tab="compare"]');
        await page.waitForFunction(
          (name) => [...document.querySelectorAll('#cmpBase option')].some((o) => o.value === name),
          baseName
        );
        await page.selectOption('#cmpBase', baseName);
        await page.selectOption('#cmpHead', headName);
        await page.click('#cmpBtn');
        await page.waitForSelector('#compareResult .cmp-cards');
        const cmpText = await page.textContent('#compareResult');
        assert(cmpText.includes('Different target URLs:'), 'missing target URL mismatch warning');
        assert(cmpText.includes('desktop → mobile'), 'missing viewport label in compare view');
        assert(cmpText.includes('70 → 75 (+5)'), `unexpected site delta: ${cmpText}`);
        assert(cmpText.includes('no meta description'), 'missing fixed issue in compare view');
        assert(cmpText.includes('CLS 0.300'), 'missing regression in compare view');
        assert(cmpText.includes('broken link: /old-dead'), 'missing fixed broken link');
        assert(cmpText.includes('broken link: /new-dead'), 'missing new broken link');
        assert(cmpText.includes('/removed.html (removed): no title'), 'missing removed page issue');
        assert(cmpText.includes('/added.html (new): no viewport'), 'missing new page issue');

        const [mdDownload] = await Promise.all([
          page.waitForEvent('download'),
          page.click('#cmpMdBtn'),
        ]);
        assert.strictEqual(mdDownload.suggestedFilename(), 'siteaudit-compare.md');
        const mdText = fs.readFileSync(await mdDownload.path(), 'utf8');
        assert(mdText.includes('+5'), 'Compare Markdown missing score delta');
        assert(mdText.includes('no meta description'), 'Compare Markdown missing fixed issue');
        assert(mdText.includes('CLS 0.300'), 'Compare Markdown missing regression');

        const [csvDownload] = await Promise.all([
          page.waitForEvent('download'),
          page.click('#cmpCsvBtn'),
        ]);
        assert.strictEqual(csvDownload.suggestedFilename(), 'siteaudit-compare.csv');
        const cmpCsvText = fs.readFileSync(await csvDownload.path(), 'utf8');
        assert(cmpCsvText.includes('+5'), 'Compare CSV missing score delta');
        assert(cmpCsvText.includes('no meta description'), 'Compare CSV missing fixed issue');
        assert(cmpCsvText.includes('CLS 0.300'), 'Compare CSV missing regression');

        // Dashboard Issues tab (run a quick audit in UI)
        await page.fill('#urlInput', BASE_URL);
        await page.check('#activeToggle');
        await page.click('#startBtn');
        await page.waitForSelector('#scoreCard:not([hidden])', { timeout: 90000 });
        await page.click('.tab[data-tab="issues"]');
        const issuesText = await page.textContent('#issuesBox');
        for (const owner of ['Engineering', 'Performance', 'SEO / Content']) {
          assert(issuesText.includes(owner), `dashboard Issues tab missing owner group: ${owner}`);
        }
        assert(issuesText.includes('slow TTFB'), 'dashboard Issues tab missing slow TTFB');
        const brokenRowText = await page.evaluate(() => {
          const rows = [...document.querySelectorAll('#issuesBox li, #issuesBox .issue, #issuesBox tr')];
          const match = rows.find((r) => r.textContent.includes('Broken link: 404'));
          return match ? match.textContent : '';
        });
        assert(brokenRowText.includes('Broken link: 404'), 'dashboard Issues tab missing broken link row');
        assert(brokenRowText.includes('127.0.0.1:18099/'), `broken link row missing source URL: ${brokenRowText}`);
      } finally {
        await browser.close();
      }

      // POST /api/audit with mobile: true
      const postRes = await new Promise((resolve, reject) => {
        const payload = JSON.stringify({ url: BASE_URL, maxPages: 2, mobile: true });
        const req = http.request(
          `${SERVER_URL}/api/audit`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
            );
          }
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });
      assert.strictEqual(postRes.status, 202, 'POST /api/audit status');
      let jobData;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 90000) {
        const poll = await fetchBuffer(`${SERVER_URL}/api/audit/${postRes.body.id}`);
        jobData = JSON.parse(poll.body.toString('utf8'));
        if (jobData.status === 'done' || jobData.status === 'error') break;
        await new Promise((r) => setTimeout(r, 300));
      }
      assert.strictEqual(jobData.status, 'done', `POST /api/audit job status: ${jobData.status}`);
      const savedMobile = JSON.parse(fs.readFileSync(jobData.reportPath, 'utf8'));
      assert.strictEqual(savedMobile.viewport, 'mobile', 'POST /api/audit mobile viewport');
      if (jobData.reportPath && fs.existsSync(jobData.reportPath)) {
        fs.unlinkSync(jobData.reportPath);
      }

      // Domain names starting with fc/fd must NOT be blocked; hex IPv6-mapped metadata IP must be blocked
      assert.strictEqual(isBlockedPrivateHost('fdic.gov'), false, 'fdic.gov should not be blocked');
      assert.strictEqual(isBlockedPrivateHost('fc-news.example.com'), false, 'fc-news.example.com should not be blocked');
      assert.strictEqual(isBlockedPrivateHost('::ffff:a9fe:a9fe'), true, 'hex IPv6-mapped metadata IP should be blocked');
      assert.strictEqual(isBlockedPrivateHost('::'), true, 'IPv6 :: should be blocked');

      // Private-IP redirect inside auditor.js (both page navigation and probed asset link) must be aborted
      const redirServer = http.createServer((req, res) => {
        if (req.url === '/probe.png') {
          res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
          res.end();
          return;
        }
        if (req.url === '/page-with-probe') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body><a href="/probe.png">img</a></body></html>');
          return;
        }
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      });
      await new Promise((r) => redirServer.listen(18100, '127.0.0.1', r));
      try {
        const redirReport = await auditWebsite('http://127.0.0.1:18100/', { maxPages: 1, headless: true });
        assert([0,403].includes(redirReport.pages[0].status),'redirect to metadata IP should be blocked');
        const probeReport = await auditWebsite('http://127.0.0.1:18100/page-with-probe', { maxPages: 1, headless: true });
        const probeCheck = probeReport.statusChecks.find((c) => c.url.endsWith('/probe.png'));
        assert(probeCheck && probeCheck.status === 0, 'probed link redirect to metadata IP should be blocked');
      } finally {
        redirServer.close();
      }

      // Blocked private/metadata IP target (including IPv6-mapped IPv4)
      for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'http://[::ffff:169.254.169.254]/']) {
        const blockedRes = await new Promise((resolve, reject) => {
          const payload = JSON.stringify({ url: badUrl });
          const req = http.request(
            `${SERVER_URL}/api/audit`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode));
            }
          );
          req.on('error', reject);
          req.write(payload);
          req.end();
        });
        assert.strictEqual(blockedRes, 400, `${badUrl} should be rejected with 400`);
      }

      // Optional AUDIT_TOKEN auth (401 without token, 200 with Bearer token, /api/health always 200)
      const authPort = 13001;
      const authUrl = `http://127.0.0.1:${authPort}`;
      const authProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(authPort), AUDIT_TOKEN: 'secret-test-token' },
        stdio: 'ignore',
      });
      try {
        await waitForServer(`${authUrl}/api/health`);
        const unauth = await fetchBuffer(`${authUrl}/api/reports`);
        assert.strictEqual(unauth.status, 401, 'expected 401 without AUDIT_TOKEN');
        const authed = await new Promise((resolve, reject) => {
          http
            .get(`${authUrl}/api/reports`, { headers: { Authorization: 'Bearer secret-test-token' } }, (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode));
            })
            .on('error', reject);
        });
        assert.strictEqual(authed, 200, 'expected 200 with valid Bearer AUDIT_TOKEN');
        const tokDl = await fetchBuffer(`${authUrl}/api/reports/${tempReportName}?token=secret-test-token`);
        assert.strictEqual(tokDl.status, 401, 'query-token credentials must not be accepted');
      } finally {
        authProc.kill();
      }
    } finally {
      serverProc.kill();
      for (const p of [tempReportPath, basePath, headPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      if (fs.existsSync(reportsDir)) {
        for (const f of fs.readdirSync(reportsDir)) {
          if (!beforeReports.has(f) && f.endsWith('.json')) {
            fs.unlinkSync(path.join(reportsDir, f));
          }
        }
      }
    }

    // 7. CLI --fail-under flag: failing threshold, passing threshold, and bad value
    const runCli = (extraArgs) =>
      new Promise((resolve, reject) => {
        const cli = spawn(
          process.execPath,
          [path.join(__dirname, '..', 'auditor.js'), BASE_URL, '--max-pages=3', '--no-save', '--quiet', ...extraArgs],
          { stdio: 'ignore' }
        );
        cli.on('error', reject);
        cli.on('close', resolve);
      });

    const failCode = await runCli(['--fail-under', '95']);
    assert.strictEqual(failCode, 3, `expected CLI --fail-under 95 to exit 3, got ${failCode}`);

    const passCode = await runCli(['--fail-under=50']);
    assert.strictEqual(passCode, 2, `expected CLI --fail-under=50 to exit 2 (broken links, not threshold 3), got ${passCode}`);

    const badCode = await runCli(['--fail-under=abc']);
    assert.strictEqual(badCode, 1, `expected CLI --fail-under=abc to exit 1, got ${badCode}`);

    const badConcCode = await runCli(['--concurrency=0']);
    assert.strictEqual(badConcCode, 1, `expected CLI --concurrency=0 to exit 1, got ${badConcCode}`);

    const badConcAlpha = await runCli(['--concurrency', 'abc']);
    assert.strictEqual(badConcAlpha, 1, `expected CLI --concurrency abc to exit 1, got ${badConcAlpha}`);

    // 8. Mobile viewport option & parallel concurrency + budget drain
    assert.strictEqual(report.viewport, 'desktop', 'default report viewport should be desktop');
    assert.strictEqual(report.options.concurrency, 3, 'default concurrency should be 3');
    const mobileReport = await auditWebsite(BASE_URL, { maxPages: 2, headless: true, mobile: true, concurrency: 2 });
    assert.strictEqual(mobileReport.pages.length, 2, `expected 2 pages under maxPages=2, got ${mobileReport.pages.length}`);
    assert(mobileReport.brokenLinks.length >= 1, 'expected leftover queue URLs to be probed for broken links');
    assert.strictEqual(mobileReport.viewport, 'mobile', 'mobile report viewport should be mobile');
    assert.strictEqual(mobileReport.options.concurrency, 2, 'custom concurrency should be 2');
    assert(reportToHtml(mobileReport).includes('· mobile ·'), 'PDF HTML missing mobile viewport label');

    console.log(
      `PASS: site=${report.summary.score} (${report.summary.grade}), pages=${report.pages.length}, csv=${csv.length} chars, pdf=${pdf.length} bytes, server=ok, cli=ok`
    );
  } finally {
    child.kill();
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
