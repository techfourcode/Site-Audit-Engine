'use strict';

/**
 * report-export.js — CSV and PDF exports of an audit report.
 * =========================================================
 * The JSON report stays the source of truth. Both formats are built from
 * the same object, so a download never disagrees with the dashboard.
 *
 *   reportToCsv(report)        → string  (one row per page)
 *   reportToHtml(report)       → string  (print layout used for the PDF)
 *   reportToPdf(report)        → Buffer  (Chromium print-to-PDF)
 */

const { chromium } = require('playwright');

const fmtMs = (ms) =>
  !ms ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)}s`;

const scoreClass = (n) => (n >= 70 ? 'ok' : n >= 50 ? 'warn' : 'bad');

function whyText(page) {
  return (page.scoreDeductions || []).map((d) => `${d.label} −${d.points}`).join(', ');
}

/* ───────────────────────────── CSV ───────────────────────────── */

function csvCell(value) {
  let s = value == null ? '' : String(value);
  if(typeof value==='string'&&/^[\s]*[=+@-]|^[\t\r\n]/.test(s))s="'"+s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const PAGE_COLUMNS = [
  ['url', (p) => p.url],
  ['status', (p) => p.status || 'ERR'],
  ['classification', (p) => p.classification],
  ['title', (p) => (p.seo && p.seo.title) || p.title || ''],
  ['score', (p) => p.score],
  ['site_score', (_p, r) => (r.summary ? r.summary.score : '')],
  ['site_grade', (_p, r) => (r.summary ? r.summary.grade : '')],
  ['ttfb_ms', (p) => (p.metrics ? p.metrics.ttfbMs : '')],
  ['fcp_ms', (p) => (p.metrics ? p.metrics.fcpMs : '')],
  ['lcp_ms', (p) => (p.metrics ? p.metrics.lcpMs : '')],
  ['cls', (p) => (p.metrics ? p.metrics.cls : '')],
  ['js_errors', (p) => p.pageErrors.length + p.consoleErrors.length],
  ['failed_requests', (p) => p.failedRequests.length],
  ['tools_working', (p) => p.tools.filter((t) => t.outcome === 'working').length],
  ['tools_broken', (p) => p.tools.filter((t) => t.outcome === 'broken').length],
  ['duration_ms', (p) => p.durationMs],
  ['score_why', whyText],
];

function reportToCsv(report) {
  const pages = (report && report.pages) || [];
  const lines = [PAGE_COLUMNS.map(([name]) => name).join(',')];
  for (const page of pages) {
    lines.push(PAGE_COLUMNS.map(([, read]) => csvCell(read(page, report))).join(','));
  }
  // BOM so Excel on Windows reads UTF-8 titles correctly.
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}

/* ─────────────────────────── HTML / PDF ─────────────────────────── */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function collectIssues(report) {
  const pages = report.pages || [];
  const issues = [];

  for (const b of report.brokenLinks || []) {
    issues.push({ group: 'Engineering', where: b.foundOn || '—', what: `Broken link: ${b.status || 'ERR'} ${b.url}` });
  }
  for (const p of pages) {
    for (const e of p.pageErrors || []) issues.push({ group: 'Engineering', where: p.url, what: 'JS Uncaught: ' + e.message });
    for (const e of p.consoleErrors || []) issues.push({ group: 'Engineering', where: p.url, what: 'JS console.error: ' + e.text });
    for (const r of p.failedRequests || []) issues.push({ group: 'Engineering', where: p.url, what: `Request: ${r.status} ${r.method} ${r.url}` });
    for (const r of p.requestFailures || []) issues.push({ group: 'Engineering', where: p.url, what: `Request failed: ${r.error} ${r.url}` });
  }
  for (const p of pages) {
    const s = p.seo;
    if (!s) continue;
    const gaps = [];
    if (s.missingTitle) gaps.push('missing title');
    if (s.missingDescription) gaps.push('missing meta description');
    if (s.missingViewport) gaps.push('missing viewport');
    if (s.missingCanonical) gaps.push('missing canonical');
    if (s.missingH1) gaps.push('missing h1');
    if (s.missingLang) gaps.push('missing lang');
    if (s.imagesMissingAlt) gaps.push(`${s.imagesMissingAlt} image(s) without alt`);
    (s.brokenImages || []).forEach((u) => gaps.push('broken image: ' + u));
    if (gaps.length) issues.push({ group: 'SEO / Content', where: p.url, what: 'SEO: ' + gaps.join(', ') });
  }
  for (const p of pages) {
    const a = p.accessibility;
    if (!a) continue;
    const gaps = [];
    if (a.inputsWithoutLabel) gaps.push(`${a.inputsWithoutLabel} input(s) without label`);
    if (a.buttonsWithoutName) gaps.push(`${a.buttonsWithoutName} button(s) without name`);
    if (a.imagesMissingAlt) gaps.push(`${a.imagesMissingAlt} image(s) without alt`);
    if (gaps.length) issues.push({ group: 'SEO / Content', where: p.url, what: 'A11y: ' + gaps.join(', ') });
  }
  for (const p of pages) {
    const m = p.metrics;
    if (!m) continue;
    const gaps = [];
    if (m.ttfbMs > 800) gaps.push(`slow TTFB ${fmtMs(m.ttfbMs)}`);
    if (m.lcpMs > 2500) gaps.push(`slow LCP ${fmtMs(m.lcpMs)}`);
    if (m.cls > 0.1) gaps.push(`layout shift ${m.cls}`);
    if (gaps.length) issues.push({ group: 'Performance', where: p.url, what: gaps.join(', ') });
  }
  if (report.robots) {
    if (!report.robots.exists) issues.push({ group: 'Engineering', where: report.robots.url, what: 'robots.txt missing' });
    else if (report.robots.blocksAll) issues.push({ group: 'Engineering', where: report.robots.url, what: 'robots.txt blocks the whole site (Disallow: /)' });
  }
  if (report.sitemap) {
    if (!report.sitemap.exists) {
      issues.push({ group: 'Engineering', where: report.sitemap.url, what: 'sitemap missing' });
    } else {
      for (const u of report.sitemap.notCrawled || []) issues.push({ group: 'Engineering', where: 'sitemap', what: `not reached by crawl: ${u}` });
      for (const u of report.sitemap.notInSitemap || []) issues.push({ group: 'Engineering', where: 'crawl', what: `not listed in sitemap: ${u}` });
    }
  }
  return issues;
}

const STYLE = `
  * { box-sizing: border-box; }
  body { font-family: "Segoe UI", system-ui, -apple-system, Arial, sans-serif; color: #0a0a0a;
         font-size: 10.5pt; line-height: 1.45; margin: 0; }
  h1 { font-size: 19pt; letter-spacing: -.02em; margin: 0 0 2px; font-weight: 600; }
  .brand { display: flex; align-items: center; gap: 9px; margin-bottom: 16px; }
  .brand svg { display: block; }
  .brand span { font-size: 11pt; font-weight: 600; letter-spacing: -.01em; }
  h2 { font-size: 9pt; text-transform: uppercase; letter-spacing: .09em; color: #737373;
       font-weight: 600; margin: 20px 0 7px; }
  .muted { color: #737373; }
  .target { font-family: Consolas, monospace; font-size: 10pt; word-break: break-all; }
  .head { border-bottom: 1px solid #e5e5e5; padding-bottom: 10px; }
  .score-row { display: flex; align-items: center; gap: 16px; margin: 14px 0 4px; }
  .score { font-size: 34pt; font-weight: 500; line-height: 1; letter-spacing: -.03em; }
  .score.ok { color: #15803d; } .score.warn { color: #b45309; } .score.bad { color: #dc2626; }
  .stats { display: flex; flex-wrap: wrap; gap: 6px 26px; margin-top: 6px; }
  .stat { min-width: 108px; }
  .stat span { display: block; font-size: 7.5pt; text-transform: uppercase; letter-spacing: .07em; color: #737373; }
  .stat b { font-weight: 600; font-size: 11pt; }
  table { width: 100%; border-collapse: collapse; font-size: 8.6pt; }
  th { text-align: left; background: #fafafa; color: #737373; font-size: 7.5pt;
       text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid #e5e5e5;
       padding: 5px 6px; font-weight: 600; }
  td { border-bottom: 1px solid #eeeeee; padding: 5px 6px; vertical-align: top; }
  tr { page-break-inside: avoid; }
  td.url, td.mono { font-family: Consolas, monospace; font-size: 8.2pt; word-break: break-all; }
  td.why { color: #737373; font-size: 8pt; }
  .gap { height: 14px; }
  .group { margin-bottom: 8px; }
  .group h3 { font-size: 9pt; margin: 0 0 3px; font-weight: 600; }
  .group .count { color: #737373; font-weight: 400; }
  .group li { font-size: 8.6pt; margin: 0 0 2px; }
  .group li .w { color: #737373; font-family: Consolas, monospace; font-size: 8pt; }
  .group li .t { font-family: Consolas, monospace; font-size: 8.2pt; color: #b45309; }
  ul { list-style: none; padding: 0; margin: 0; }
  footer { margin-top: 18px; border-top: 1px solid #e5e5e5; padding-top: 7px;
           color: #a3a3a3; font-size: 8pt; }
`;

function reportToHtml(report) {
  const s = report.summary || {};
  const pages = report.pages || [];
  const score = Number(s.score) || 0;

  const pageRows = pages.map((p) => `
    <tr>
      <td class="url">${esc(p.url)}</td>
      <td class="mono">${p.status || 'ERR'}</td>
      <td class="mono">${p.score ?? '—'}</td>
      <td class="mono">${fmtMs(p.metrics && p.metrics.lcpMs)}</td>
      <td class="mono">${p.metrics && p.metrics.cls != null ? p.metrics.cls : '—'}</td>
      <td class="mono">${p.pageErrors.length + p.consoleErrors.length}</td>
      <td class="why">${esc(whyText(p)) || '—'}</td>
    </tr>`).join('');

  const issues = collectIssues(report);
  const groups = [...new Set(issues.map((i) => i.group))];
  const issueHtml = groups.length
    ? groups.map((name) => {
        const items = issues.filter((i) => i.group === name);
        return `<div class="group"><h3>${esc(name)} <span class="count">(${items.length})</span></h3><ul>${
          items.slice(0, 40).map((i) =>
            `<li><span class="w">${esc(i.where)}</span> — <span class="t">${esc(i.what)}</span></li>`).join('')
        }${items.length > 40 ? `<li class="muted">… and ${items.length - 40} more</li>` : ''}</ul></div>`;
      }).join('')
    : '<p class="muted">No issues found.</p>';

  const when = report.finishedAt || report.startedAt || new Date().toISOString();

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>
    <div class="head">
      <div class="brand">
        <svg width="24" height="23" viewBox="38 40 180 176" fill="#0a0a0a" aria-hidden="true">
          <rect x="38" y="144" width="44" height="72" rx="8"/>
          <rect x="106" y="104" width="44" height="112" rx="8"/>
          <rect x="174" y="136" width="44" height="80" rx="8"/>
          <rect x="174" y="40" width="44" height="40" rx="8"/>
        </svg>
        <span>SiteAudit Engine</span>
      </div>
      <h1>Site audit report</h1>
      <div class="target">${esc(report.targetUrl || '')}</div>
      <div class="muted">${esc(new Date(when).toLocaleString())} · ${esc(report.viewport || 'desktop')} · ${pages.length} page(s) · ${((report.durationMs || 0) / 1000).toFixed(1)}s</div>
    </div>

    <div class="score-row">
      <div class="score ${scoreClass(score)}">${score}</div>
      <div>
        <div><b>${esc(s.grade || '—')}</b> site score out of 100</div>
        <div class="muted">average of the page scores, minus 2 per broken link</div>
      </div>
    </div>
    <div class="stats">
      <div class="stat"><span>TTFB</span><b>${fmtMs(s.avgTtfbMs)}</b></div>
      <div class="stat"><span>FCP</span><b>${fmtMs(s.avgFcpMs)}</b></div>
      <div class="stat"><span>LCP</span><b>${fmtMs(s.avgLcpMs)}</b></div>
      <div class="stat"><span>CLS</span><b>${s.avgCls != null ? s.avgCls : '—'}</b></div>
      <div class="stat"><span>Broken links</span><b>${s.brokenLinks || 0}</b></div>
      <div class="stat"><span>JS errors</span><b>${s.jsErrors || 0}</b></div>
      <div class="stat"><span>Tools broken</span><b>${s.brokenTools || 0}</b></div>
      <div class="stat"><span>Accessibility</span><b>${s.accessibilityIssues || 0}</b></div>
      <div class="stat"><span>robots.txt</span><b>${report.robots && report.robots.exists ? 'found' : 'missing'}</b></div>
      <div class="stat"><span>sitemap</span><b>${report.sitemap && report.sitemap.exists ? `${report.sitemap.count} URL(s)` : 'missing'}</b></div>
    </div>

    <h2>Pages</h2>
    <table>
      <thead><tr><th>URL</th><th>HTTP</th><th>Score</th><th>LCP</th><th>CLS</th><th>JS</th><th>Why points were lost</th></tr></thead>
      <tbody>${pageRows || '<tr><td colspan="7" class="muted">No pages crawled.</td></tr>'}</tbody>
    </table>

    <h2>Issues</h2>
    ${issueHtml}

    <footer>site-audit-engine · ${esc(report.engine || '')} · generated ${esc(new Date().toISOString().replace('T', ' ').slice(0, 19))} UTC</footer>
  </body></html>`;
}

async function reportToPdf(report) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{}),
    args: ['--disable-dev-shm-usage','--disable-gpu'],
  });
  try {
    const page=await browser.newPage({serviceWorkers:'block'});await page.route('**/*',route=>route.abort());
    await page.setContent(reportToHtml(report), { waitUntil: 'load' });
    return await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '14mm', right: '12mm', bottom: '14mm', left: '12mm' },
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="width:100%;font-size:7pt;color:#a3a3a3;padding:0 12mm;text-align:right;">' +
        '<span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { reportToCsv, reportToHtml, reportToPdf };
