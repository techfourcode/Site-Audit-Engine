#!/usr/bin/env node
'use strict';

/**
 * server.js — lightweight Express server + Web Dashboard
 * ======================================================
 *   npm start        →  http://localhost:3000
 *
 * Endpoints
 *   GET  /                        single-page dashboard (public/index.html)
 *   GET  /api/health              liveness
 *   POST /api/audit               { url, maxPages } → { id, … } (queued)
 *   GET  /api/audit/:id?from=N    job status + progress + new events (poll)
 *   GET  /api/audit/:id/events    Server-Sent Events live stream
 *   GET  /api/audit/:id/report    final structured report (JSON)
 *   GET  /api/audit/:id/download  report as JSON, CSV or PDF (?format=json|csv|pdf)
 *   POST /api/audit/:id/cancel    request a graceful abort
 *   GET  /api/reports             previously saved report files
 *   GET  /api/reports/:file       fetch any saved report file (?format=json|csv|pdf)
 *
 * Audits run sequentially (one Chromium at a time) so the dashboard can
 * never melt the box. Dummy upload assets are generated on startup.
 */

require('dotenv').config();
const dns = require('dns').promises;

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { auditWebsite, normalizeTarget, HARD_PAGE_CAP } = require('./auditor');
const { ensureAssets } = require('./assets');
const { reportToCsv, reportToPdf } = require('./report-export');

const PORT = Number(process.env.PORT) || 3000;
const REPORTS_DIR = path.join(__dirname, 'reports');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_MAX_PAGES = clampMaxPages(process.env.MAX_PAGES_DEFAULT) || 10;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const AUDIT_TOKEN = (process.env.AUDIT_TOKEN || '').trim();
if (AUDIT_TOKEN) {
  app.use('/api', (req, res, next) => {
    if (req.path === '/health') return next();
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ')
      ? auth.slice(7).trim()
      : (req.headers['x-audit-token'] || req.query.token || '').toString().trim();
    if (token !== AUDIT_TOKEN) return res.status(401).json({ error: 'Unauthorized' });
    next();
  });
}

function isBlockedPrivateHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h.startsWith('::ffff:')) h = h.slice(7);
  if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1') return false;
  if (h === '0.0.0.0' || h.startsWith('169.254.') || h.startsWith('10.') || h.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h.includes(':') && (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd'))) return true;
  return false;
}

/* ── boot: assets + reports dir ── */
const assets = ensureAssets();
fs.mkdirSync(REPORTS_DIR, { recursive: true });
console.log(`[boot] sample assets ready → ${assets.dir}`);
console.log(`[boot] reports dir       → ${REPORTS_DIR}`);

/* ───────────────────────── job registry ───────────────────────── */

const jobs = new Map();
const pending = [];
let running = null;
const MAX_EVENTS_PER_JOB = 5000;

function clampMaxPages(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).toLowerCase();
  if (s === 'all' || s === '0') return HARD_PAGE_CAP;
  const n = parseInt(s, 10);
  if (Number.isNaN(n)) return null;
  return Math.max(1, Math.min(n, HARD_PAGE_CAP));
}

function pushEvent(job, ev) {
  const seq = job.events.length;
  const event = { seq, ...ev };
  if (job.events.length < MAX_EVENTS_PER_JOB) job.events.push(event);
  for (const send of job.clients) {
    try { send(event); } catch (_) { /* client vanished */ }
  }
}

async function pump() {
  if (running || pending.length === 0) return;
  const job = pending.shift();
  running = job;
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  pushEvent(job, { type: 'log', level: 'info', message: `Job accepted — auditing ${job.url}` });

  try {
    const report = await auditWebsite(job.url, {
      maxPages: job.maxPages,
      mobile: job.mobile,
      headless: process.env.HEADLESS !== 'false',
      saveReport: true,
      notify: true,
      onEvent: (ev) => pushEvent(job, ev),
      shouldAbort: () => job.abort,
    });
    job.report = report;
    job.reportPath = report.reportPath || null;
    job.status = report.aborted ? 'cancelled' : 'done';
  } catch (err) {
    job.error = String(err && err.message ? err.message : err);
    job.status = 'error';
    pushEvent(job, { type: 'log', level: 'error', message: `Audit failed: ${job.error}` });
  } finally {
    job.finishedAt = new Date().toISOString();
    pushEvent(job, {
      type: 'status',
      status: job.status,
      summary: job.report ? job.report.summary : null,
      reportPath: job.reportPath,
      error: job.error,
    });
    for (const send of [...job.clients]) { try { send(null); } catch (_) {} }
    job.clients.clear();
    running = null;
    setImmediate(pump);
  }
}

/* ───────────────────────── API routes ───────────────────────── */

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime(), jobs: jobs.size, running: running ? running.id : null });
});

app.post('/api/audit', async (req, res) => {
  const body = req.body || {};
  let url;
  try {
    url = normalizeTarget(body.url);
    if (process.env.ALLOW_PRIVATE_TARGETS !== 'true') {
      const host = new URL(url).hostname;
      if (isBlockedPrivateHost(host)) {
        return res.status(400).json({ error: 'Target host is a private or metadata IP address' });
      }
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
        const addrs = await dns.lookup(host, { all: true }).catch(() => []);
        if (addrs.some((a) => isBlockedPrivateHost(a.address))) {
          return res.status(400).json({ error: 'Target host resolves to a private or metadata IP address' });
        }
      }
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const maxPages = clampMaxPages(body.maxPages) || DEFAULT_MAX_PAGES;

  const job = {
    id: crypto.randomUUID(),
    url,
    maxPages,
    mobile: Boolean(body.mobile),
    status: 'queued',
    abort: false,
    events: [],
    clients: new Set(),
    progress: { crawled: 0, max: maxPages, queued: 0 },
    report: null,
    reportPath: null,
    error: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
  };
  jobs.set(job.id, job);
  pending.push(job);
  pushEvent(job, { type: 'log', level: 'info', message: `Queued audit of ${url} (max ${maxPages} pages)` });
  pump();

  res.status(202).json({
    id: job.id,
    url: job.url,
    maxPages: job.maxPages,
    status: job.status,
    position: pending.indexOf(job) + (running ? 1 : 0),
  });
});

function getJob(req, res) {
  const job = jobs.get(req.params.id);
  if (!job) { res.status(404).json({ error: 'Unknown audit id' }); return null; }
  return job;
}

app.get('/api/audit/:id', (req, res) => {
  const job = getJob(req, res);
  if (!job) return;
  const from = Number(req.query.from || 0);
  res.json({
    id: job.id,
    url: job.url,
    maxPages: job.maxPages,
    status: job.status,
    progress: job.progress,
    error: job.error,
    reportPath: job.reportPath,
    summary: job.report ? job.report.summary : null,
    events: job.events.slice(Number.isFinite(from) && from > 0 ? from : 0),
    eventCount: job.events.length,
  });
});

app.get('/api/audit/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();

  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const send = (ev) => {
    try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch (_) {}
  };

  const from = Number(req.query.from || 0);
  if (Number.isFinite(from) && from > 0) job.events.slice(from).forEach(send);
  else job.events.forEach(send);

  const heartbeat = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 15000);
  job.clients.add(send);
  req.on('close', () => {
    clearInterval(heartbeat);
    job.clients.delete(send);
  });
});

app.get('/api/audit/:id/report', (req, res) => {
  const job = getJob(req, res);
  if (!job) return;
  if (!job.report) return res.status(409).json({ error: `Audit is ${job.status}`, status: job.status });
  res.json(job.report);
});

/* one place that writes a report to the browser in the asked format */
async function sendReport(res, report, baseName, format) {
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.csv"`);
    return res.send(reportToCsv(report));
  }
  if (format === 'pdf') {
    try {
      const buf = await reportToPdf(report);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.pdf"`);
      res.setHeader('Content-Length', buf.length);
      return res.end(buf);
    } catch (err) {
      console.error('[export] PDF failed:', err.message);
      return res.status(500).json({ error: 'Could not build the PDF: ' + err.message });
    }
  }
  res.setHeader('Content-Disposition', `attachment; filename="${baseName}.json"`);
  res.type('json');
  return res.send(JSON.stringify(report, null, 2));
}

const formatOf = (req) => String(req.query.format || 'json').toLowerCase();

app.get('/api/audit/:id/download', async (req, res) => {
  const job = getJob(req, res);
  if (!job) return;
  if (!job.report) return res.status(409).json({ error: `Audit is ${job.status}` });
  const host = (() => { try { return new URL(job.url).hostname.replace(/^www\./, ''); } catch (_) { return 'site'; } })();
  await sendReport(res, job.report, `${host}-audit`, formatOf(req));
});

app.post('/api/audit/:id/cancel', (req, res) => {
  const job = getJob(req, res);
  if (!job) return;
  if (job.status === 'queued') {
    const i = pending.indexOf(job);
    if (i >= 0) pending.splice(i, 1);
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    pushEvent(job, { type: 'status', status: 'cancelled' });
  } else if (job.status === 'running') {
    job.abort = true;
    pushEvent(job, { type: 'log', level: 'warn', message: 'Cancellation requested — stopping after current page…' });
  }
  res.json({ ok: true, status: job.status });
});

app.get('/api/reports', (_req, res) => {
  try {
    const files = fs.readdirSync(REPORTS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const st = fs.statSync(path.join(REPORTS_DIR, f));
        return { file: f, size: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime))
      .slice(0, 50);
    res.json({ reports: files });
  } catch (_) {
    res.json({ reports: [] });
  }
});

app.get('/api/reports/:file', async (req, res) => {
  const name = path.basename(req.params.file);
  if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) return res.status(400).json({ error: 'Bad file name' });
  const file = path.join(REPORTS_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Report not found' });
  const format = formatOf(req);
  if (format === 'json') {
    res.type('json');
    return fs.createReadStream(file).pipe(res);
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return res.status(422).json({ error: 'Report file is not valid JSON' });
  }
  await sendReport(res, report, name.replace(/\.json$/, ''), format);
});

/* ── static dashboard ── */
app.use(express.static(PUBLIC_DIR));
app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.use((req, res) => res.status(404).json({ error: `No route: ${req.method} ${req.path}` }));

/* ───────────────────────── start ───────────────────────── */

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[boot] Site Audit Engine → http://localhost:${PORT}`);
  console.log(`[boot] dashboard: paste any URL, pick a depth, hit "Start Audit"`);
});

// keep SSE connections alive through proxies
server.keepAliveTimeout = 70000;
server.headersTimeout = 75000;

function shutdown(signal) {
  console.log(`\n[shutdown] ${signal} received`);
  if (running) running.abort = true;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
