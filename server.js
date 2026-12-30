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
const {resolveTarget,authorizedActiveOrigin}=require('./network-guard');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { auditWebsite, normalizeTarget, HARD_PAGE_CAP, notifyTelegram } = require('./auditor');
const { ensureAssets } = require('./assets');
const { reportToCsv, reportToPdf } = require('./report-export');

const PORT=Number(process.env.PORT)||3000;
const BIND=process.env.AUDIT_BIND||'127.0.0.1';
const REPORTS_DIR = path.join(__dirname, 'reports');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_MAX_PAGES = clampMaxPages(process.env.MAX_PAGES_DEFAULT) || 10;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const AUDIT_TOKEN=(process.env.AUDIT_TOKEN||'').trim();
if(!['127.0.0.1','::1','localhost'].includes(BIND)&&!AUDIT_TOKEN){throw new Error('AUDIT_TOKEN is required when exposing server outside loopback');}
app.use((_req,res,next)=>{res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Cache-Control','no-store');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");next();});
if (AUDIT_TOKEN) {
  app.use('/api', (req, res, next) => {
    if (req.path === '/health') return next();
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ')
      ? auth.slice(7).trim()
      : (req.headers['x-audit-token'] || '').toString().trim();
    const a=Buffer.from(token),b=Buffer.from(AUDIT_TOKEN);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b)) return res.status(401).json({ error: 'Unauthorized' });
    next();
  });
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
const MAX_EVENTS_PER_JOB=5000;const MAX_PENDING=10;const MAX_JOBS=100;const MAX_REPORT_FILES=500;const MAX_REPORT_BYTES=250*1024*1024;
const RATE=new Map();function tooMany(req){const now=Date.now();for(const [k,v] of RATE)if(now-v.since>60000)RATE.delete(k);const k=req.ip;const v=RATE.get(k)||{since:now,count:0};v.count++;RATE.set(k,v);return v.count>10;}
function pruneJobs(){for(const [id,j]of jobs)if(j.finishedAt&&((Date.now()-Date.parse(j.finishedAt)>24*3600*1000)||jobs.size>=MAX_JOBS))jobs.delete(id);}
function reportStorageFull(){try{const files=fs.readdirSync(REPORTS_DIR).filter(f=>f.endsWith('.json'));return files.length>=MAX_REPORT_FILES||files.reduce((sum,f)=>sum+fs.statSync(path.join(REPORTS_DIR,f)).size,0)>=MAX_REPORT_BYTES;}catch(_){return true;}}

function clampMaxPages(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).toLowerCase();
  if (s === 'all' || s === '0') return HARD_PAGE_CAP;
  const n = parseInt(s, 10);
  if (Number.isNaN(n)) return null;
  return Math.max(1, Math.min(n, HARD_PAGE_CAP));
}

function pushEvent(job, ev) {
  if(ev.type==='progress')job.progress={crawled:ev.crawled,max:ev.max,queued:ev.queued};
  const seq = job.nextSeq++;
  const event = { seq, ...ev };
  if(job.events.length>=MAX_EVENTS_PER_JOB)job.events.shift();job.events.push(event);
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
      saveReport: !reportStorageFull(),
      notify: job.notify === true && !job.scheduled, testTools:job.active===true,
      onEvent: (ev) => pushEvent(job, ev),
      shouldAbort: () => job.abort,
    });
    job.report = report;
    job.reportPath = report.reportPath || null;
    job.status = report.aborted ? 'cancelled' : 'done';
    if(job.scheduled&&!report.aborted){const key=job.url+'|'+job.mobile;const before=previousScheduled.get(key);const current={score:report.summary.score,links:new Set(report.brokenLinks.map(x=>x.url)),tools:report.summary.toolsBroken,js:report.summary.jsErrors};previousScheduled.set(key,current);const regressed=before&&(current.score<before.score-4||[...current.links].some(x=>!before.links.has(x))||current.tools>before.tools||current.js>before.js);job.regression=!!regressed;if(regressed&&job.notify)report.telegram=await notifyTelegram(report);}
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

async function enqueueAudit(body){
  const url=normalizeTarget(body.url);await resolveTarget(url);
  if(body.active===true&&!authorizedActiveOrigin(url))throw new Error('Active test origin not allowlisted');
  pruneJobs();if(pending.length>=MAX_PENDING||jobs.size>=MAX_JOBS)throw new Error('Audit queue full; retry later');
  const maxPages=clampMaxPages(body.maxPages)||DEFAULT_MAX_PAGES;
  const job={id:crypto.randomUUID(),url,maxPages,mobile:body.mobile===true,active:body.active===true,notify:body.notify===true,scheduled:body.scheduled===true,status:'queued',abort:false,events:[],nextSeq:0,clients:new Set(),progress:{crawled:0,max:maxPages,queued:0},report:null,reportPath:null,error:null,createdAt:new Date().toISOString(),startedAt:null,finishedAt:null};
  jobs.set(job.id,job);pending.push(job);pushEvent(job,{type:'log',level:'info',message:'Queued audit of '+url+' (max '+maxPages+' pages)'});pump();return job;
}
app.post('/api/audit',async(req,res)=>{
  if(tooMany(req))return res.status(429).json({error:'Audit rate limit reached'});
  try{const job=await enqueueAudit({...req.body,scheduled:false});return res.status(202).json({id:job.id,url:job.url,maxPages:job.maxPages,status:job.status,position:Math.max(0,pending.indexOf(job)+(running?1:0))});}
  catch(err){return res.status(/queue full/i.test(err.message)?429:400).json({error:err.message});}
});
const schedules=[];const previousScheduled=new Map();
try{
 const cfg=JSON.parse(process.env.AUDIT_SCHEDULES_JSON||'[]');
 if(Array.isArray(cfg))for(const row of cfg.slice(0,20)){
  if(!row||typeof row.url!=='string')continue;
  const every=Math.max(15,Math.min(10080,Number(row.intervalMinutes)||1440))*60000;
  schedules.push({url:row.url,intervalMs:every,maxPages:clampMaxPages(row.maxPages)||10,mobile:row.mobile===true,notify:row.notify===true,nextAt:Date.now()+every,lastStatus:'waiting'});
 }
}catch(e){console.warn('[schedule] Invalid AUDIT_SCHEDULES_JSON:',e.message);}
const scheduleTimer=setInterval(async()=>{
 for(const row of schedules){if(Date.now()<row.nextAt)continue;row.nextAt=Date.now()+row.intervalMs;
   try{const job=await enqueueAudit({...row,active:false,scheduled:true});row.lastStatus='queued: '+job.id;}
   catch(e){row.lastStatus='deferred: '+e.message;}
 }
},60000);scheduleTimer.unref();
app.get('/api/schedules',(_req,res)=>res.json({schedules:schedules.map(({url,intervalMs,maxPages,mobile,nextAt,lastStatus})=>({url,intervalMinutes:intervalMs/60000,maxPages,mobile,nextAt:new Date(nextAt).toISOString(),lastStatus}))}));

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
    events: job.events.filter(ev=>ev.seq>=(Number.isFinite(from)&&from>0?from:0)),
    eventCount: job.nextSeq,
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
    try{if(ev===null){res.end();return;}res.write(`data: ${JSON.stringify(ev)}\n\n`);}catch(_){}
  };

  const from = Number(req.query.from || 0);
  job.events.filter(ev=>ev.seq>=(Number.isFinite(from)&&from>0?from:0)).forEach(send);
  if(job.finishedAt){res.end();return;}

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
    for(const send of job.clients)send(null);job.clients.clear();
  } else if (job.status === 'running') {
    job.abort = true;
    pushEvent(job, { type: 'log', level: 'warn', message: 'Cancellation requested — stopping after current page…' });
  }
  res.json({ ok: true, status: job.status });
});

app.get('/api/reports', (req, res) => {
  const search=String(req.query.q||'').toLowerCase().slice(0,200);
  try {
    const files = fs.readdirSync(REPORTS_DIR)
      .filter((f) => f.endsWith('.json')&&(!search||f.toLowerCase().includes(search)))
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

const server = app.listen(PORT, BIND, () => {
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
