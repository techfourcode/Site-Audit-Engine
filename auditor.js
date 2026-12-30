#!/usr/bin/env node
'use strict';

/**
 * auditor.js — Universal Website Audit & Functional Tool-Testing Engine
 * ============================================================
 * Reusable core module. Exports:
 *
 *   auditWebsite(targetUrl, options)  → Promise<report>
 *   normalizeTarget(input)            → normalized URL string (throws)
 *
 * Can be driven from:
 *   - CLI        : node auditor.js https://any-site.com [--max-pages=50] ...
 *   - Web UI     : server.js calls auditWebsite() with an onEvent() hook
 *   - Telegram   : optional Markdown summary after the run
 *
 * What it does for ANY arbitrary site:
 *   1. Normalizes / validates the URL, crawls same-origin pages (BFS, maxPages).
 *   2. Passive listeners: console errors, uncaught page errors, 4xx/5xx
 *      responses and failed requests on every page.
 *   3. Universal SEO / structural checks (title, description, viewport,
 *      canonical, h1, broken <img>, images without alt) + light a11y checks.
 *   4. Heuristic interactive-tool tester: detects file uploads, text/number/
 *      url inputs, calculators and action buttons — fills them with safe
 *      dummy values, clicks, then verifies the outcome (download, new DOM
 *      result, navigation, popup) within a bounded window.
 *   5. Categorises every visited page: workingTools | brokenTools | staticPages.
 *   6. Saves reports/<domain>-<timestamp>.json and optionally notifies
 *      Telegram when broken links / broken tools / JS errors are found.
 *
 * Every page is wrapped in strict try/catch + timeouts so slow or broken
 * third-party scripts can never hang or crash the scanner.
 */

const fs = require('fs');
const { isBlockedPrivateHost, parseTarget, resolveTarget, createGuardedProxy, guardedGet, authorizedActiveOrigin } = require('./network-guard');
const path = require('path');
const { ensureAssets } = require('./assets');

/* ─────────────────────────── constants ─────────────────────────── */

const HARD_PAGE_CAP = 1000;          // hard safety cap for "All"
const DEFAULT_TIMEOUT_MS = 25000;    // per-navigation timeout
const DEFAULT_OUTCOME_MS = 5000;     // outcome verification window
const MAX_LIST_PER_PAGE = 50;        // cap stored errors per page
const MAX_STATUS_CHECKS = 60;        // cap for off-queue link status probes

// Primary action verbs we are willing to click on a tool/form page.
const ACTION_VERBS = [
  'convert', 'generate', 'create', 'process', 'compress', 'merge', 'split',
  'resize', 'crop', 'extract', 'calculate', 'analyze', 'analyse', 'download',
  'start', 'check', 'run', 'upload', 'encode', 'decode', 'parse',
  'preview', 'verify', 'compare', 'optimize', 'scan', 'test', 'execute',
  'open', 'read', 'render', 'export', 'import',
];

// Never click these (they reset, close, navigate away or have side effects
// we must avoid: auth, newsletter signups).
const ACTION_EXCLUDES = [
  'log in', 'login', 'sign in', 'signin', 'sign up', 'signup', 'register',
  'subscribe', 'newsletter', 'search', 'reset', 'clear', 'remove', 'delete',
  'send', 'submit', 'contact', 'book', 'order', 'pay', 'purchase', 'checkout', 'donate', 'publish', 'confirm', 'save', 'invite', 'apply',
  'cancel', 'close', 'back', 'previous', 'prev', 'browse', 'choose',
  'select file', 'remove file', 'share', 'learn more', 'read more',
  'show more', 'cookie', 'accept all', 'reject',
];

// Internal links ending in these extensions are probed with a lightweight
// HTTP request instead of being loaded as pages.
const ASSET_LINK_RE = /\.(png|jpe?g|gif|svg|webp|ico|css|m?js|woff2?|ttf|otf|eot|pdf|zip|gz|tar|rar|7z|mp[34]|webm|wav|ogg|mov|xlsx?|docx?|pptx?|csv|xml|rss|json|txt)(\?|#|$)/i;

const NON_PAGE_SCHEME_RE = /^(mailto|tel|javascript|data|blob|sms|ftp):/i;

const OUTCOME_OK = new Set(['download', 'dom-output']);

/* ─────────────────────────── helpers ─────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function emit(onEvent, event) {
  if (typeof onEvent !== 'function') return;
  try { onEvent({ ts: Date.now(), ...event }); } catch (_) { /* never break the audit */ }
}

function clip(arr, max = MAX_LIST_PER_PAGE) {
  if (!Array.isArray(arr)) return arr;
  return arr.length > max ? arr.slice(0, max) : arr;
}

/** Accept any http(s) URL, normalize trailing slash / hash, return string. */
function normalizeTarget(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('A target URL is required (e.g. https://example.com)');
  }
  let raw = input.trim();
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    throw new Error(`Invalid URL: "${input}"`);
  }
  if (!u.hostname) {
    throw new Error(`Invalid URL host: "${input}"`);
  }
  parseTarget(u);
  u.hash = '';
  // normalize: keep "/" root, drop duplicate trailing slash on paths
  return u.toString();
}

function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch (_) { return false; }
}

function hostOf(u) {
  try { return new URL(u).hostname; } catch (_) { return String(u); }
}

function escapeMd(text) {
  return String(text).replace(/([_*`\[\]()>~|])/g, '\\$1');
}

/* ───────────────────── page-side scripts ───────────────────── */

/** Runs inside the page: detect interactive tool elements. */
function toolDetectScript() {
  const isVisible = (el) => {
    if (!el || el.disabled || el.hidden) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const s = window.getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    return true;
  };
  const formIndexOf = (el) => {
    const f = el.form || (el.closest ? el.closest('form') : null);
    if (!f) return -1;
    return Array.prototype.indexOf.call(document.forms, f);
  };

  const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'))
    .filter(isVisible)
    .map((el) => ({
      accept: (el.accept || '').toLowerCase(),
      id: el.id || '',
      name: el.name || '',
      formIndex: formIndexOf(el),
    }));

  const fieldSelector =
    'input[type="text"], input[type="url"], input[type="number"], ' +
    'input[type="email"], input[type="search"], input[type="tel"], ' +
    'input:not([type]), textarea';
  const textInputs = Array.from(document.querySelectorAll(fieldSelector))
    .filter((el) => isVisible(el) && !el.value && !el.readOnly)
    .map((el) => ({
      type: (el.type || 'text').toLowerCase(),
      id: el.id || '',
      name: el.name || '',
      placeholder: el.placeholder || '',
      formIndex: formIndexOf(el),
    }));

  const buttonSelector = 'button, input[type="submit"], input[type="button"], a[role="button"], [role="button"]';
  const buttons = Array.from(document.querySelectorAll(buttonSelector))
    .filter(isVisible)
    .map((el) => ({
      text: String(el.textContent || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 80),
      type: String(el.type || '').toLowerCase(),
      formIndex: formIndexOf(el),
      disabled: !!el.disabled,
    }));

  const hasPassword = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);
  const headings = Array.from(document.querySelectorAll('h1, h2, .title'))
    .slice(0, 6)
    .map((h) => String(h.textContent || '').trim().slice(0, 60));

  return { fileInputs, textInputs, buttons, hasPassword, headings };
}

/**
 * Runs inside the page: mark the elements we decided to interact with
 * (stable attribute selectors for Playwright) and report what was marked.
 */
function toolMarkScript(policy) {
  const isVisible = (el) => {
    if (!el || el.disabled || el.hidden) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const s = window.getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    return true;
  };
  const formIndexOf = (el) => {
    const f = el.form || (el.closest ? el.closest('form') : null);
    if (!f) return -1;
    return Array.prototype.indexOf.call(document.forms, f);
  };

  document.querySelectorAll('[data-aud]').forEach((el) => el.removeAttribute('data-aud'));

  const out = { file: null, fields: [], action: null, calc: [] };

  /* file upload */
  const unsafeForm = (el) => { const f = el.form || el.closest?.('form'); return !!f && (/contact|checkout|payment|order|register|subscribe|booking|newsletter|login/i.test([f.id,f.name,f.action,f.textContent].join(' ')) || f.querySelector('input[type=password], input[autocomplete*=cc-], input[autocomplete*=one-time-code]')); };
  const fileEl = Array.from(document.querySelectorAll('input[type="file"]')).find(el=>isVisible(el)&&!unsafeForm(el));
  if (fileEl) {
    fileEl.setAttribute('data-aud', 'file');
    out.file = { accept: (fileEl.accept || '').toLowerCase(), name: fileEl.name || fileEl.id || '' };
  }

  /* text-ish empty fields */
  const fieldSelector =
    'input[type="text"], input[type="url"], input[type="number"], ' +
    'input[type="email"], input[type="search"], input[type="tel"], ' +
    'input:not([type]), textarea';
  const fields = Array.from(document.querySelectorAll(fieldSelector))
    .filter((el) => isVisible(el) && !el.value && !el.readOnly && !unsafeForm(el));
  const chosen = fileEl
    ? fields.filter((el) => formIndexOf(el) === formIndexOf(fileEl)).slice(0, 3)
    : fields.filter((el) => formIndexOf(el) === formIndexOf(fields[0] || {})).slice(0, 3);
  chosen.forEach((el, i) => {
    el.setAttribute('data-aud', `field-${i}`);
    out.fields.push({
      key: `field-${i}`,
      type: String(el.type || 'text').toLowerCase(),
      name: el.name || el.id || '',
    });
  });

  /* action button */
  const vRe = new RegExp(policy.verbs.join('|'), 'i');
  const xRe = new RegExp(policy.excludes.join('|'), 'i');
  const buttons = Array.from(
    document.querySelectorAll('button, input[type="submit"], input[type="button"], a[role="button"], [role="button"]')
  )
    .filter(isVisible)
    .map((el) => ({
      el,
      text: String(el.textContent || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 80),
      type: String(el.type || '').toLowerCase(),
      formIndex: formIndexOf(el),
      disabled: !!el.disabled,
    }));

  const preferForm = fileEl
    ? formIndexOf(fileEl)
    : chosen.length
      ? formIndexOf(chosen[0])
      : -1;

  const candidates = buttons.filter(
    (b) =>
      !b.disabled && !unsafeForm(b.el) && (preferForm===-1 || b.formIndex===preferForm) &&
      vRe.test(b.text) &&
      !xRe.test(b.text) &&
      !/password|captcha|otp/i.test(b.text)
  );
  const score = (b) =>
    (b.formIndex !== -1 && b.formIndex === preferForm ? 4 : 0) +
    (b.type === 'submit' ? 2 : 0) +
    (b.formIndex !== -1 ? 1 : 0);
  candidates.sort((a, b) => score(b) - score(a));
  let pick = candidates[0] || null;

  if (!pick && preferForm !== -1) {
    // same-form submit button even without a verb match (e.g. "Go")
    pick = buttons.find((b) => !b.disabled && b.formIndex === preferForm && !xRe.test(b.text) && /^(go|calculate|convert|generate|run|preview|test|process)$/i.test(b.text)) || null;
  }
  // NOTE: never fall back to arbitrary page-level buttons — clicking an
  // unrelated control would misclassify informational pages as tools.
  if (pick) {
    pick.el.setAttribute('data-aud', 'action');
    out.action = { text: pick.text, type: pick.type };
  }

  /* calculator keypad heuristic */
  const digits = buttons.filter((b) => /^[\d.,]+$/.test(b.text));
  const ops = buttons.filter((b) => /^[+\-×x*/÷=%]$/.test(b.text));
  if (!fileEl && !chosen.length && digits.length >= 3 && ops.length >= 1) {
    const want = ['7', '+', '9', '='];
    const seq = [];
    for (const w of want) {
      const b = buttons.find((x) => x.text === w && !seq.includes(x));
      if (b) seq.push(b);
    }
    if (seq.length >= 3) {
      seq.forEach((b, i) => {
        b.el.setAttribute('data-aud', `calc-${i}`);
        out.calc.push(b.text);
      });
    }
  }

  return out;
}

/** Runs inside the page: snapshot of "tool outcome" indicators. */
function outcomeSnapshotScript(selectors) {
  const vis = (n) => {
    const r = n.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = window.getComputedStyle(n);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    return true;
  };
  let nodes = [];
  try { nodes = Array.from(document.querySelectorAll(selectors)); } catch (_) { nodes = []; }
  const active = nodes.filter((n) => {
    if (!vis(n)) return false;
    if (n.tagName === 'CANVAS' || n.tagName === 'IMG') return true;
    const t = (n.textContent || '').trim();
    if (t.length > 0) return true;
    if (n.tagName === 'A' && n.getAttribute('download') !== null) return true;
    return false;
  });
  const texts = active.map((n) => (n.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160));
  const blobLinks = document.querySelectorAll(
    'a[href^="blob:"], a[href^="data:application"], video[src^="blob:"], source[src^="blob:"], iframe[src^="blob:"], embed[src^="blob:"]'
  ).length;
  const canvases = document.querySelectorAll('canvas').length;
  return { count: active.length, blobLinks, canvases, texts: texts.slice(0, 25) };
}

/** Runs inside the page: SEO + structural + accessibility checks. */
function seoAuditScript() {
  const q = (s) => document.querySelector(s);
  const imgs = Array.from(document.images);
  const missingAlt = imgs.filter((i) => !i.hasAttribute('alt'));
  const broken = imgs.filter((i) => i.complete && i.naturalWidth === 0 && i.src);

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 && r.height < 1) return false;
    const s = window.getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const named = (el) => {
    if ((el.textContent || '').trim()) return true;
    if (el.getAttribute('aria-label')) return true;
    if (el.getAttribute('title')) return true;
    const id = el.id;
    if (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) return true;
    if (el.closest('label')) return true;
    if (el.getAttribute('aria-labelledby')) return true;
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return true;
    return false;
  };
  const fields = Array.from(document.querySelectorAll('input, select, textarea')).filter(
    (el) => visible(el) && el.type !== 'hidden' && !named(el)
  );
  const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
    (el) => visible(el) && !named(el)
  );

  return {
    title: (document.title || '').trim(),
    metaDescription: !!(q('meta[name="description" i]')?.content || '').trim(),
    descriptionContent: (q('meta[name="description" i]') || {}).content || '',
    viewport: !!q('meta[name="viewport" i]'),
    canonical: !!(q('link[rel="canonical" i]')?.getAttribute('href')||'').trim(),
    canonicalUrl:q('link[rel="canonical" i]')?.href||'',noindex:/(?:^|[,\s])noindex(?:$|[,\s])/i.test(q('meta[name="robots" i]')?.content||''),titleLength:(document.title||'').trim().length,descriptionLength:(q('meta[name="description" i]')?.content||'').trim().length,horizontalOverflow:document.documentElement.scrollWidth>innerWidth+2,
    h1Count: document.querySelectorAll('h1').length,
    h1Text: (q('h1') || {}).textContent ? q('h1').textContent.trim().slice(0, 120) : '',
    lang: (document.documentElement.getAttribute('lang') || '').trim(),
    imageCount: imgs.length,
    imagesMissingAlt: missingAlt.length,
    missingAltSamples: missingAlt.slice(0, 5).map((i) => i.currentSrc || i.src || '').filter(Boolean),
    brokenImages: broken.slice(0, 10).map((i) => i.currentSrc || i.src || ''),
    inputsWithoutLabel: fields.length,
    buttonsWithoutName: btns.length,
  };
}

/* Runs before any page script so LCP and layout shift are measured from
   the first frame. addInitScript() installs it in every page of a context. */
const CWV_INIT_SCRIPT = `(() => {
  window.__cwv = { lcp: null, cls: 0, session: 0, first: 0, last: 0 };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.startTime > window.__cwv.lcp) window.__cwv.lcp = e.startTime;
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch (_) {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) { const c=window.__cwv;if(c.last&&e.startTime-c.last<1000&&e.startTime-c.first<5000)c.session+=e.value;else{c.session=e.value;c.first=e.startTime;}c.last=e.startTime;c.cls=Math.max(c.cls,c.session); }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch (_) {}
})();`;

/** Runs inside the page: speed and Core Web Vitals of the current load. */
function metricsScript() {
  const nav = (performance.getEntriesByType('navigation') || [])[0] || {};
  const cwv = window.__cwv || {};
  let fcp = null;
  for (const p of performance.getEntriesByType('paint') || []) {
    if (p.name === 'first-contentful-paint') fcp = Math.round(p.startTime);
  }
  return {
    ttfbMs: nav.responseStart == null ? null : Math.round(nav.responseStart),
    fcpMs: fcp,
    lcpMs: cwv.lcp == null ? null : Math.round(cwv.lcp),
    cls: cwv.cls == null ? null : Number(cwv.cls.toFixed(3)),
  };
}

async function collectMetrics(page) {
  try {
    return await page.evaluate(metricsScript);
  } catch (_) {
    return null; // page crashed or navigated away
  }
}

/** Runs inside the page: collect anchor hrefs. */
function linkCollectScript() {
  return Array.from(document.querySelectorAll('a[href]'))
    .map((a) => ({
      href: a.href,
      text: String(a.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
    }))
    .filter((l) => l.href && !/^(#|javascript:|mailto:|tel:|data:|blob:)/i.test(l.href));
}

/* ───────────────────── tool outcome verification ───────────────────── */

const OUTCOME_SELECTORS =
  '[class*="result" i], [id*="result" i], [class*="output" i], [id*="output" i], ' +
  '[class*="response" i], [id*="response" i], [class*="generated" i], ' +
  '[class*="converted" i], [class*="preview" i], a[download], canvas';

function snapChanged(before, after) {
  if (!before || !after) return false;
  if (after.count > before.count) return true;
  if (after.blobLinks > before.blobLinks) return true;
  if (after.canvases > before.canvases) return true;
  const a = JSON.stringify(before.texts || []);
  const b = JSON.stringify(after.texts || []);
  return a !== b;
}

async function safeSnapshot(page) {
  try {
    return await page.evaluate(outcomeSnapshotScript, OUTCOME_SELECTORS);
  } catch (_) {
    return null; // navigation in progress or page gone
  }
}

/**
 * Capture the pre-interaction reference point: DOM outcome snapshot plus
 * current error counters. MUST be taken before the click/upload so both
 * synchronously produced output and freshly thrown JS errors are detected.
 */
async function capturePre(page,buffers) {
 const pre={baseline:await safeSnapshot(page),errs:{page:buffers.pageErrors.length,console:buffers.consoleErrors.length},url:page.url(),download:null,popup:null};
 pre.onDownload=d=>{pre.download=d.suggestedFilename()||'file';};pre.onPopup=p=>{pre.popup=p.url();p.close().catch(()=>{});};
 page.on('download',pre.onDownload);page.on('popup',pre.onPopup);return pre;
}
function clearPre(page,pre){if(pre){page.off('download',pre.onDownload);page.off('popup',pre.onPopup);}}
async function watchOutcome(page,buffers,waitMs,pre){
 const start=Date.now();pre=pre||await capturePre(page,buffers);
 try {
  while(Date.now()-start<waitMs){
   if(buffers.pageErrors.length>pre.errs.page)return {kind:'js-error',detail:buffers.pageErrors.at(-1).message};
   if(buffers.consoleErrors.length>pre.errs.console)return {kind:'js-error',detail:buffers.consoleErrors.at(-1).text};
   if(pre.download)return {kind:'download',detail:pre.download};
   if(pre.popup)return {kind:'unverified',detail:'Popup opened; result not verified'};
   if(page.url()!==pre.url)return {kind:'unverified',detail:'Navigation occurred; result not verified'};
   const snap=await safeSnapshot(page);
   if(snap&&pre.baseline&&snapChanged(pre.baseline,snap)){
    const delta=(snap.texts||[]).find(t=>t&&!(pre.baseline.texts||[]).includes(t));
    if(delta&&/error|failed|invalid|try again|not supported|required/i.test(delta))return {kind:'unverified',detail:'Result requires review: '+delta};
    return {kind:'dom-output',detail:delta||'New visible result (heuristic)'};
   }await sleep(150);
  }return {kind:'no-output',detail:'No visible result within '+waitMs+'ms'};
 }finally{clearPre(page,pre);}
}
function outcomeStatus(r){return OUTCOME_OK.has(r.kind)?'working':r.kind==='unverified'?'unknown':'broken';}

function pickAssetForAccept(accept, assets) {
  const a = String(accept || '').toLowerCase();
  if (!a) return assets.png; // safest generic upload
  if (a.includes('pdf')) return assets.pdf;
  if (/image\/|\.(png|jpe?g|gif|webp|svg|bmp|ico)/.test(a)) return assets.png;
  if (/text\/plain|\.txt|\.csv|csv|text/.test(a)) return assets.txt;
  if (/\.pdf|pdf/.test(a)) return assets.pdf;
  return assets.png;
}

function fillValueFor(type) {
  switch (type) {
    case 'url': return 'https://example.com';
    case 'number': return '100';
    case 'email': return 'test@example.com';
    case 'tel': return '+15550123456';
    case 'search': return 'sample query';
    case 'textarea': return 'Sample test text';
    default: return 'Sample test text';
  }
}

/**
 * Detect + exercise any interactive tool/form on the current page.
 * Populates `tools` (in place) and returns classification hints.
 */
async function runToolTests(page, buffers, opts, assets) {
  const tools = [];
  const outWait = opts.outcomeWaitMs;

  let info = null;
  try {
    info = await page.evaluate(toolDetectScript);
  } catch (_) {
    return tools;
  }
  if (!info) return tools;

  // Never auto-fill/click through login screens.
  if (info.hasPassword) return tools;

  const hasFile = info.fileInputs.length > 0;
  const hasFields = info.textInputs.length > 0;
  const keypadCount = (info.buttons || []).filter((b) => /^[\d.,+\-*/=%]$/.test(b.text)).length;
  const looksLikeCalc =
    !hasFile &&
    !hasFields &&
    (/calculat/i.test((info.headings || []).join(' ')) || keypadCount >= 4);

  if (!hasFile && !hasFields && !looksLikeCalc) return tools;

  let marked = null;
  try {
    marked = await page.evaluate(toolMarkScript, {
      verbs: ACTION_VERBS,
      excludes: ACTION_EXCLUDES,
    });
  } catch (_) {
    return tools;
  }
  if (!marked) return tools;

  const errBase = { page: buffers.pageErrors.length, console: buffers.consoleErrors.length };
  const urlStart = page.url();

  /* ── 1. file upload path ── */
  if (marked.file) {
    const asset = pickAssetForAccept(marked.file.accept, assets);
    const rec = {
      type: 'fileUpload',
      target: marked.file.name || 'input[type=file]',
      accept: marked.file.accept || '(any)',
      asset: path.basename(asset),
      action: null,
      outcome: 'broken',
      detail: '',
      durationMs: 0,
    };
    const t0 = Date.now();
    try {
      const preUpload = await capturePre(page, buffers);
      await page.setInputFiles('[data-aud="file"]', asset, { timeout: 8000 });
      rec.detail = `uploaded ${path.basename(asset)}`;
      await sleep(700); // let the UI register the file

      if (marked.action) {
        rec.action = marked.action.text;
        clearPre(page, preUpload);
        const pre = await capturePre(page, buffers); // after upload, before click
        await page.click('[data-aud="action"]', { timeout: 5000, force: false });
        const res = await watchOutcome(page, buffers, outWait, pre);
        rec.outcome = outcomeStatus(res);
        rec.detail += ` → ${res.kind}: ${res.detail}`;
      } else {
        // some tools auto-process on select — still verify an outcome
        const res = await watchOutcome(page, buffers, Math.min(outWait, 3000), preUpload);
        rec.outcome = outcomeStatus(res);
        rec.detail += res.kind === 'no-output'
          ? ' → no action button found and no auto-processing output'
          : ` → ${res.kind}: ${res.detail}`;
      }
    } catch (err) {
      rec.outcome = 'broken';
      rec.detail += ` → interaction failed: ${String(err.message).split('\n')[0]}`;
    }
    rec.durationMs = Date.now() - t0;
    tools.push(rec);
  }

  /* ── 2. text/number/url form path ── */
  if (marked.fields.length > 0 && page.url() === urlStart) {
    const rec = {
      type: 'form',
      target: marked.fields.map((f) => f.name || f.type).join(', '),
      action: marked.action ? marked.action.text : null,
      outcome: 'broken',
      detail: '',
      durationMs: 0,
    };
    const t0 = Date.now();
    try {
      const pre = await capturePre(page, buffers);
      for (const f of marked.fields) {
        const value = fillValueFor(f.type === 'textarea' ? 'textarea' : f.type);
        await page.fill(`[data-aud="${f.key}"]`, value, { timeout: 5000 });
      }
      rec.detail = `filled ${marked.fields.length} field(s)`;
      if (marked.action) {
        await page.click('[data-aud="action"]', { timeout: 5000 });
        const res = await watchOutcome(page, buffers, outWait, pre);
        rec.outcome = outcomeStatus(res);
        rec.detail += ` → ${res.kind}: ${res.detail}`;
      } else {
        // nothing to trigger: per spec only clicked/uploaded tests count
        rec.outcome = 'skipped';
        rec.detail += ' → no action button found; fields filled but nothing to trigger';
      }
    } catch (err) {
      rec.outcome = marked.action ? 'broken' : 'skipped';
      rec.detail += ` → interaction failed: ${String(err.message).split('\n')[0]}`;
    }
    rec.durationMs = Date.now() - t0;
    tools.push(rec);
  }

  /* ── 3. calculator keypad path ── */
  if (marked.calc.length >= 3 && page.url() === urlStart) {
    const rec = {
      type: 'calculator',
      target: marked.calc.join(' '),
      action: 'keypad sequence',
      outcome: 'broken',
      detail: '',
      durationMs: 0,
    };
    const t0 = Date.now();
    try {
      const pre = await capturePre(page, buffers);
      for (let i = 0; i < marked.calc.length; i++) {
        await page.click(`[data-aud="calc-${i}"]`, { timeout: 4000 });
        await sleep(120);
      }
      const res = await watchOutcome(page, buffers, outWait, pre);
      rec.outcome = outcomeStatus(res);
      rec.detail = `pressed ${marked.calc.join(' ')} → ${res.kind}: ${res.detail}`;
    } catch (err) {
      rec.outcome = 'broken';
      rec.detail = `keypad interaction failed: ${String(err.message).split('\n')[0]}`;
    }
    rec.durationMs = Date.now() - t0;
    tools.push(rec);
  }

  // surface any errors thrown by the interactions themselves
  const newPageErrs = buffers.pageErrors.slice(errBase.page);
  if (newPageErrs.length && tools.length && tools[tools.length - 1].outcome === 'working') {
    // an error after success still deserves to be visible in the report
    tools[tools.length - 1].detail += ` (post-action JS error: ${newPageErrs[0].message})`;
  }

  return tools;
}

/* ───────────────────── score, robots.txt, sitemap ───────────────────── */

const clampScore = (n) => Math.max(0, Math.min(100, Math.round(n)));

function gradeFor(score) {
  if (score >= 90) return 'excellent';
  if (score >= 70) return 'good';
  if (score >= 50) return 'needs work';
  return 'poor';
}

/**
 * 0-100 for one page. Every rule is a fixed deduction, so the number is stable.
 * Returns the score and the list of deductions that explain it.
 */
function scorePage(p) {
  const deductions = [];
  const add = (points, label) => { if (points > 0) deductions.push({ points: Math.round(points), label }); };
  const secs = (ms) => `${(ms / 1000).toFixed(2)}s`;

  if (!p.httpOk) add(40, `HTTP ${p.status || 'error'}`);
  if (p.crashed) add(40, 'page crashed');
  const jsErrors = p.pageErrors.length + p.consoleErrors.length;
  if (jsErrors) add(Math.min(15, 5 * jsErrors), `${jsErrors} JS error(s)`);
  if (p.failedRequests.length) add(Math.min(9, 3 * p.failedRequests.length), `${p.failedRequests.length} failed request(s)`);
  if (p.seo) {
    if(p.seo.horizontalOverflow)add(3,'horizontal viewport overflow');
    for (const [on, label] of [
      [p.seo.missingTitle, 'no title'],
      [p.seo.missingDescription, 'no meta description'],
      [p.seo.missingViewport, 'no viewport'],
      [p.seo.missingCanonical, 'no canonical'],
      [p.seo.missingH1, 'no h1'],
      [p.seo.missingLang, 'no lang'],
    ]) if (on) add(3, label);
    const brokenImages = (p.seo.brokenImages || []).length;
    if (brokenImages) add(Math.min(10, 5 * brokenImages), `${brokenImages} broken image(s)`);
  }
  if (p.accessibility) {
    const a = p.accessibility;
    const gaps = a.inputsWithoutLabel + a.buttonsWithoutName + a.imagesMissingAlt;
    if (gaps) add(Math.min(10, 2 * gaps), `${gaps} accessibility gap(s)`);
  }
  const brokenTools = p.tools.filter((t) => t.outcome === 'broken').length;
  if (brokenTools) add(Math.min(30, 15 * brokenTools), `${brokenTools} broken tool(s)`);

  const m = p.metrics || {};
  if (m.ttfbMs > 800) add(m.ttfbMs > 1800 ? 10 : 5, `TTFB ${secs(m.ttfbMs)}`);
  if (m.lcpMs > 2500) add(m.lcpMs > 4000 ? 10 : 5, `LCP ${secs(m.lcpMs)}`);
  if (m.cls > 0.1) add(m.cls > 0.25 ? 10 : 5, `CLS ${m.cls}`);

  const lost = deductions.reduce((sum, d) => sum + d.points, 0);
  return { score: clampScore(100 - lost), deductions };
}

const normUrl = (u) => {
  try {
    const x = new URL(u);
    x.hash = '';
    if (x.pathname !== '/' && x.pathname.endsWith('/')) x.pathname = x.pathname.slice(0, -1);
    return x.toString();
  } catch (_) {
    return null;
  }
};

function robotsDecision(body,url){
  let rank=-1,allowed=true,agents=[],group=[],groups=[];
  const flush=()=>{if(agents.length)groups.push({agents,group});agents=[];group=[];};
  for(const line of body.split(/\r?\n/)){const m=line.replace(/#.*$/,'').match(/^\s*(user-agent|allow|disallow)\s*:\s*(.*?)\s*$/i);if(!m)continue;
    const key=m[1].toLowerCase(),value=m[2];if(key==='user-agent'){if(group.length)flush();agents.push(value.toLowerCase());}else if(agents.length&&value)group.push({key,value});
  }flush();
  const exact=groups.filter(g=>g.agents.some(a=>a!=='*'&&'site-audit-engine'.includes(a)));const selected=exact.length?exact:groups.filter(g=>g.agents.includes('*'));
  const target=new URL(url),path=target.pathname+target.search;
  for(const g of selected)for(const r of g.group){
    const tail=r.value.endsWith('$'),pattern=(tail?r.value.slice(0,-1):r.value).split('*').map(x=>x.replace(/[.*+?^$${}()|[\]\\]/g,'\\$&')).join('.*');
    let matches=false;try{matches=new RegExp('^'+pattern+(tail?'$':'')).test(path);}catch(_){}
    const score=r.value.replace(/[*$]/g,'').length;if(matches&&(score>rank||(score===rank&&r.key==='allow'))){rank=score;allowed=r.key==='allow';}
  }return allowed;
}
async function fetchText(context,url){return guardedGet(url,{maxRedirects:5,maxBytes:2*1024*1024});}

/** Fetch robots.txt and the sitemap(s), then compare the sitemap with the crawl. */
async function checkRobotsAndSitemap(context, origin, pages) {
  const robots = {
    url: `${origin}/robots.txt`, status: 0, exists: false, blocksAll: false, sitemaps: [],
  };
  const sitemap = {
    url: `${origin}/sitemap.xml`, status: 0, exists: false,
    count: 0, notCrawled: [], notInSitemap: [],
  };

  try {
    const r = await fetchText(context, robots.url);
    robots.status = r.status;
    robots.exists = r.status === 200 && !/<html/i.test(r.body.slice(0, 300));
    if (robots.exists) {
      robots.blocksAll = /^\s*disallow:\s*\/\s*$/im.test(r.body);
      const sitemaps = [...r.body.matchAll(/^\s*sitemap:\s*(\S+)\s*$/gim)].map((m) => m[1]);
      robots.sitemaps = [...new Set(sitemaps)].slice(0, 10);
    }
  } catch (_) { /* unreachable robots.txt counts as missing */ }

  const queue = robots.sitemaps.length ? robots.sitemaps.slice(0, 3) : [`${origin}/sitemap.xml`];
  const locs = new Set(); const seenMaps=new Set();
  let first = true;
  for (const sm of queue) {
    if(seenMaps.size>=12||locs.size>=2000)break;if(seenMaps.has(sm)||!sameOrigin(sm,origin))continue;seenMaps.add(sm);
    try {
      const r = await fetchText(context, sm);
      if (first) { sitemap.url = sm; sitemap.status = r.status; first = false; }
      if (r.status !== 200 || !/<(?:urlset|sitemapindex)(?:\s|>)/i.test(r.body)) continue;
      sitemap.exists = true;const isIndex=/<sitemapindex(?:\s|>)/i.test(r.body);
      for (const m of r.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
        const u=normUrl(m[1].replace(/&amp;/g,'&'));if(u&&sameOrigin(u,origin)){if(isIndex){if(queue.length<12)queue.push(u);}else locs.add(u);}
        if (locs.size >= 2000) break;
      }
    } catch (_) { /* one bad sitemap must not stop the audit */ }
  }

  sitemap.count = locs.size;
  if (locs.size) {
    const visited = new Set(pages.map((p) => normUrl(p.url)).filter(Boolean));
    // a 404 page has no place in a sitemap, so only healthy pages are compared
    const okPages = new Set(pages.filter((p) => p.httpOk).map((p) => normUrl(p.url)).filter(Boolean));
    const listed = new Set([...locs].filter((u) => sameOrigin(u, origin)));
    sitemap.notCrawled = clip([...listed].filter((u) => !visited.has(u)), 50);
    sitemap.notInSitemap = clip([...okPages].filter((u) => !listed.has(u)), 50);
  }
  return { robots, sitemap };
}

/* ───────────────────── single-page audit ───────────────────── */

async function auditSinglePage(context, url, referrer, opts, assets) {
  const t0 = Date.now();
  const page = await context.newPage();
  page.setDefaultTimeout(opts.timeoutMs);
  page.setDefaultNavigationTimeout(opts.timeoutMs);

  const buffers = { consoleErrors: [], pageErrors: [], failedRequests: [], requestFailures: [] };
  let status = 0;
  let finalUrl = url;
  let crashed = false;

  const pushCapped = (arr, item) => { if (arr.length < MAX_LIST_PER_PAGE) arr.push(item); };

  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  page.on('crash', () => { crashed = true; });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // resource load failures are already captured via response listeners
    if (/failed to load resource/i.test(text)) return;
    pushCapped(buffers.consoleErrors, { text: text.slice(0, 300), url: page.url() });
  });
  page.on('pageerror', (err) => {
    pushCapped(buffers.pageErrors, {
      message: String(err.message || err).slice(0, 300),
      url: page.url(),
    });
  });
  page.on('response', (res) => {
    const s = res.status();
    if (s >= 400) {
      pushCapped(buffers.failedRequests, {
        url: res.url(),
        status: s,
        method: res.request().method(),
        resourceType: res.request().resourceType(),
        pageUrl: page.url(),
      });
    }
  });
  page.on('requestfailed', (req) => {
    const failure = req.failure();
    const errorText = failure ? failure.errorText : 'unknown';
    if (/ERR_ABORTED|net::ERR_ABORTED/i.test(errorText)) return; // cancelled nav/download
    pushCapped(buffers.requestFailures, {
      url: req.url(),
      error: errorText,
      resourceType: req.resourceType(),
      pageUrl: page.url(),
    });
  });

  const result = {
    url,
    referrer: referrer || null,
    status: 0,
    finalUrl: url,
    title: '',
    httpOk: false,
    cleanLoad: false,
    crashed: false,
    classification: 'staticPages',
    durationMs: 0,
    seo: null,
    accessibility: null,
    metrics: null,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    requestFailures: [],
    links: { internal: [], external: 0 },
    tools: [],
    note: null,
  };

  try {
    /* navigate */
    let resp = null;
    try {
      resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs });
      status = resp ? resp.status() : 0;
    } catch (navErr) {
      result.note = `navigation failed: ${String(navErr.message).split('\n')[0]}`;
    }
    result.status = status;
    finalUrl = page.url();
    result.finalUrl = finalUrl;
    if(!referrer&&status>=200&&status<400){const initial=new URL(url),final=new URL(finalUrl);if(initial.hostname.replace(/^www\./,'')===final.hostname.replace(/^www\./,'')&&['http:','https:'].includes(final.protocol))context._auditOrigin=final.origin;}

    // give 'load' + late JS a bounded chance to settle
    if (!crashed && status < 400) {
      await page.waitForLoadState('load', { timeout: 6000 }).catch(() => {});
      await sleep(opts.settleMs);
    }

    if (crashed) {
      result.crashed = true;
      result.note = result.note || 'page crashed (renderer)';
    } else {
      /* speed + Core Web Vitals (before any tool interaction) */
      result.metrics = await collectMetrics(page);

      /* SEO / a11y */
      try {
        const seo = await page.evaluate(seoAuditScript);
        result.seo = {
          missingTitle: !seo.title,
          title: seo.title,
          missingDescription: !seo.metaDescription,
          description: seo.descriptionContent,
          missingViewport: !seo.viewport,
          missingCanonical: !seo.canonical,
          canonicalUrl:seo.canonicalUrl,noindex:seo.noindex,titleLength:seo.titleLength,descriptionLength:seo.descriptionLength,horizontalOverflow:seo.horizontalOverflow,
          missingH1: seo.h1Count === 0,
          h1Count: seo.h1Count,
          h1Text: seo.h1Text,
          missingLang: !seo.lang,
          imageCount: seo.imageCount,
          brokenImages: clip(seo.brokenImages, 10),
          imagesMissingAlt: seo.imagesMissingAlt,
          missingAltSamples: seo.missingAltSamples,
        };
        result.accessibility = {
          inputsWithoutLabel: seo.inputsWithoutLabel,
          buttonsWithoutName: seo.buttonsWithoutName,
          imagesMissingAlt: seo.imagesMissingAlt,
        };
      } catch (e) {
        result.note = (result.note ? `${result.note}; ` : '') + `seo check failed: ${String(e.message).split('\n')[0]}`;
      }

      /* links */
      try {
        const links = await page.evaluate(linkCollectScript);
        const seen = new Set();
        for (const l of links) {
          let norm;
          try { norm = new URL(l.href); } catch (_) { continue; }
          norm.hash = '';
          const href = norm.toString();
          if (seen.has(href)) continue;
          seen.add(href);
          if (sameOrigin(href, url) || sameOrigin(href, context._auditOrigin || url)) {
            result.links.internal.push({ href, text: l.text });
          } else {
            result.links.external += 1;
          }
        }
      } catch (_) { /* links are best-effort */ }

      /* interactive tool testing */
      if (opts.testTools === true && sameOrigin(page.url(),context._auditOrigin) && authorizedActiveOrigin(page.url())) {
        try {
          result.tools = await runToolTests(page, buffers, opts, assets);
        } catch (e) {
          result.note = (result.note ? `${result.note}; ` : '') + `tool test failed: ${String(e.message).split('\n')[0]}`;
        }
      }
    }

    /* classification */
    const tested = result.tools.filter((t) => t.outcome === 'working' || t.outcome === 'broken');
    const anyWorking = tested.some((t) => t.outcome === 'working');
    if (tested.length > 0) {
      result.classification = anyWorking && tested.some(t=>t.outcome==='broken') ? 'mixedTools' : anyWorking ? 'workingTools' : 'brokenTools';
    } else {
      result.classification = result.tools.some(t=>t.outcome==='unknown') ? 'unknownTools' : 'staticPages';
    }
    result.httpOk = status >= 200 && status < 400;
    result.cleanLoad = !crashed && buffers.pageErrors.length === 0 && !result.note;
  } finally {
    result.consoleErrors = clip(buffers.consoleErrors);
    result.pageErrors = clip(buffers.pageErrors);
    result.failedRequests = clip(buffers.failedRequests);
    result.requestFailures = clip(buffers.requestFailures);
    result.durationMs = Date.now() - t0;
    await page.close().catch(() => {});
  }

  return result;
}

/* ───────────────────── Telegram notification ───────────────────── */

async function notifyTelegram(report) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { sent: false, reason: 'not-configured' };

  const s = report.summary;
  const hasIssues = s.brokenLinks > 0 || s.brokenTools > 0 || s.jsErrors > 0;
  if (!hasIssues) return { sent: false, reason: 'no-issues' };

  const host = hostOf(report.targetUrl);
  const lines = [
    `*⚠ Site audit issues: ${escapeMd(host)}*`,
    `*URL:* ${escapeMd(report.targetUrl)}`,
    `*Pages crawled:* ${s.pagesCrawled}`,
    `*Broken links:* ${s.brokenLinks}`,
    `*Broken tools:* ${s.brokenTools} / ${s.workingTools + s.brokenTools} tested`,
    `*JS errors:* ${s.jsErrors}`,
    `*Failed requests:* ${s.failedRequests}`,
    `*SEO issues:* ${s.seoIssues}`,
    report.reportPath ? `*Report:* \`${escapeMd(path.basename(report.reportPath))}\`` : '',
  ].filter(Boolean);

  const text = lines.join('\n');
  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;

  const send = async (payload) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      return res.ok;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  let ok = await send({ chat_id: chatId, text, parse_mode: 'Markdown' });
  if (!ok) ok = await send({ chat_id: chatId, text }); // plain-text fallback
  return { sent: ok, reason: ok ? 'sent' : 'api-error' };
}

/* ───────────────────── main entry: auditWebsite ───────────────────── */

/**
 * Audit ANY website.
 *
 * @param {string} targetUrl  absolute http(s) URL (normalized internally)
 * @param {object} [options]
 * @param {number}   [options.maxPages=10]      crawl budget (use 1000 for "All")
 * @param {boolean}  [options.headless=true]
 * @param {number}   [options.timeoutMs=25000]  per-navigation timeout
 * @param {number}   [options.outcomeMs=5000]   tool-outcome window
 * @param {boolean}  [options.testTools=false]
 * @param {boolean}  [options.saveReport=true]  write reports/<domain>-<ts>.json
 * @param {boolean}  [options.notify=true]      send Telegram alert if configured
 * @param {Function} [options.onEvent]          live progress callback
 * @param {Function} [options.shouldAbort]      return true to stop early
 * @param {string}   [options.reportsDir]
 * @returns {Promise<object>} full structured report
 */
async function auditWebsite(targetUrl, options = {}) {
  const opts = {
    maxPages: Number(options.maxPages) > 0 ? Math.min(Number(options.maxPages), HARD_PAGE_CAP) : 10,
    headless: options.headless !== false,
    timeoutMs: Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS,
    outcomeWaitMs: Number(options.outcomeMs) || DEFAULT_OUTCOME_MS,
    settleMs: Number(options.settleMs) || 400,
    testTools: options.testTools === true,
    saveReport: options.saveReport !== false,
    notify: options.notify !== false,
    onEvent: options.onEvent,
    mobile: Boolean(options.mobile),
    concurrency: Math.max(1, Math.min(8, parseInt(options.concurrency, 10) || 3)),
    shouldAbort: typeof options.shouldAbort === 'function' ? options.shouldAbort : () => false,
    reportsDir: options.reportsDir || path.join(__dirname, 'reports'),
  };

  const startedAt = new Date();
  const t0 = Date.now();

  let normalized;
  try {
    normalized = normalizeTarget(targetUrl);
  } catch (err) {
    emit(opts.onEvent, { type: 'log', level: 'error', message: err.message });
    throw err;
  }

  const assets = ensureAssets();
  let origin = new URL(normalized).origin;
  await resolveTarget(normalized);
  if(opts.testTools&&!authorizedActiveOrigin(normalized))throw new Error('Active tests require this exact origin in ACTIVE_TEST_ORIGINS');

  emit(opts.onEvent, { type: 'log', level: 'info', message: `Starting audit of ${normalized}` });
  emit(opts.onEvent, { type: 'log', level: 'info', message: `Origin locked to ${origin} · max ${opts.maxPages} page(s)` });

  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (err) {
    throw new Error('Playwright is not installed. Run: npm install && npx playwright install chromium');
  }

  const proxy=await createGuardedProxy({passive:!opts.testTools,activeOrigin:opts.testTools?origin:null});
  let browser;try{browser=await chromium.launch({headless:opts.headless,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{}),proxy:{server:proxy.server},args:['--proxy-bypass-list=<-loopback>','--disable-dev-shm-usage','--disable-gpu','--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],timeout:60000});}catch(e){await proxy.close();throw e;}

  const report = {
    engine: 'site-audit-engine/1.0',
    targetUrl: normalized,
    origin,
    viewport: opts.mobile ? 'mobile' : 'desktop', metricSource:'lab',
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    durationMs: 0,
    options: {
      maxPages: opts.maxPages,
      headless: opts.headless,
      timeoutMs: opts.timeoutMs,
      outcomeWaitMs: opts.outcomeWaitMs,
      testTools: opts.testTools,
      concurrency: opts.concurrency,
    },
    pages: [],
    brokenLinks: [],
    statusChecks: [],
    robots: null,
    sitemap: null,
    score: null,
    grade: null,
    summary: null,
    reportPath: null,
    aborted: false,
    telegram: null,
  };

  try {
    const isMobile = Boolean(opts.mobile);
    const context = await browser.newContext({
      ignoreHTTPSErrors: false, serviceWorkers:'block',
      viewport: isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile,
      hasTouch: isMobile,
      locale: 'en-US',
      acceptDownloads: true,
      userAgent: isMobile
        ? 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    });
    context._auditOrigin = origin;
    await context.route('**/*',async route=>{
      const request=route.request();
      try{const u=new URL(request.url());if(!['http:','https:'].includes(u.protocol))return route.continue();await resolveTarget(u);
      if(!['GET','HEAD','OPTIONS'].includes(request.method())&&(!opts.testTools||u.origin!==origin))return route.abort('blockedbyclient');
      return route.continue();}catch(_){return route.abort('blockedbyclient');}
    });
    if(context.routeWebSocket)await context.routeWebSocket('**/*',ws=>ws.close());
    await context.addInitScript(CWV_INIT_SCRIPT);
    let rules='';try{const r=await fetchText(context,origin+'/robots.txt');if(r.status===200)rules=r.body;}catch(_){}
    if(!robotsDecision(rules,normalized))throw new Error('Crawl disallowed by robots.txt');
    report.robotsExcluded=[];

    const queue = [{ url: normalized, referrer: null }];
    const queued = new Set([normalized]);
    const visited = new Set();
    const statusQueue = []; // internal links probed via HTTP instead of crawling
    const statusSeen = new Set();

    let aborted = false;
    let reserved = 0;

    const nextItem = () => {
      while (queue.length && reserved < opts.maxPages) {
        if (opts.shouldAbort()) { aborted = true; return null; }
        const item = queue.shift();
        if (visited.has(item.url)) continue;
        visited.add(item.url);
        reserved++;
        return item;
      }
      return null;
    };

    const runOne = async ({ url, referrer }) => {
      emit(opts.onEvent, {
        type: 'page:start',
        url,
        index: reserved,
        max: opts.maxPages,
        queued: queue.length,
      });

      let pageResult;
      try {
        pageResult = await auditSinglePage(context, url, referrer, opts, assets);
      } catch (err) {
        pageResult = {
          url,
          referrer,
          status: 0,
          finalUrl: url,
          title: '',
          httpOk: false,
          cleanLoad: false,
          crashed: false,
          classification: 'staticPages',
          durationMs: 0,
          seo: null,
          accessibility: null,
          metrics: null,
          consoleErrors: [],
          pageErrors: [{ message: `page audit crashed: ${String(err.message).split('\n')[0]}`, url }],
          failedRequests: [],
          requestFailures: [],
          links: { internal: [], external: 0 },
          tools: [],
          note: `page audit crashed: ${String(err.message).split('\n')[0]}`,
        };
      }
      const scored = scorePage(pageResult);
      pageResult.score = scored.score;
      pageResult.scoreDeductions = scored.deductions;
      report.pages.push(pageResult);

      if (pageResult.status >= 400) {
        report.brokenLinks.push({
          url: pageResult.finalUrl || url,
          status: pageResult.status,
          foundOn: referrer || '(entry point)',
        });
      }

      emit(opts.onEvent, {
        type: 'page:done',
        index: report.pages.length,
        max: opts.maxPages,
        page: {
          url: pageResult.url,
          status: pageResult.status,
          classification: pageResult.classification,
          title: pageResult.title || (pageResult.seo && pageResult.seo.title) || '',
          jsErrors: pageResult.pageErrors.length + pageResult.consoleErrors.length,
          failedRequests: pageResult.failedRequests.length,
          tools: pageResult.tools.map((t) => ({ type: t.type, outcome: t.outcome, action: t.action })),
          durationMs: pageResult.durationMs,
          score: pageResult.score,
          scoreWhy: scored.deductions.map((d) => `${d.label} −${d.points}`).join(', '),
          lcpMs: pageResult.metrics ? pageResult.metrics.lcpMs : 0,
        },
      });

      /* expand the frontier */
      if(!referrer&&context._auditOrigin!==origin){origin=context._auditOrigin;report.origin=origin;}
      for (const link of pageResult.links.internal) {
        const href=link.href;
        if(!robotsDecision(rules,href)){if(report.robotsExcluded.length<200)report.robotsExcluded.push(href);continue;}
        if (visited.has(href) || queued.has(href) || statusSeen.has(href)) continue;
        if(queued.size+statusSeen.size>=10000)break;
        if (ASSET_LINK_RE.test(href)) {
          if (!statusSeen.has(href)) { statusSeen.add(href); statusQueue.push({ url: href, foundOn: url }); }
          continue;
        }
        if (queue.length + reserved >= opts.maxPages) {
          // out of crawl budget — probe it over HTTP instead
          if (!statusSeen.has(href)) { statusSeen.add(href); statusQueue.push({ url: href, foundOn: url }); }
          continue;
        }
        queued.add(href);
        queue.push({ url: href, referrer: url });
      }

      emit(opts.onEvent, {
        type: 'progress',
        crawled: report.pages.length,
        max: opts.maxPages,
        queued: queue.length,
      });
    };

    // Crawl with up to opts.concurrency workers; wait when queue is temporarily empty while another worker is still running.
    let active = 0;
    const wakeups = [];
    const notifyWorkers = () => { while (wakeups.length) wakeups.shift()(); };
    const worker = async () => {
      while (!aborted && !opts.shouldAbort()) {
        const item = nextItem();
        if (item) {
          active++;
          try {
            await runOne(item);
          } finally {
            active--;
            notifyWorkers();
          }
        } else if (active > 0 && reserved < opts.maxPages) {
          await new Promise((r) => wakeups.push(r));
        } else {
          break;
        }
      }
      notifyWorkers();
    };
    await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
    for (const { url, referrer } of queue) {
      if (!visited.has(url) && !statusSeen.has(url)) {
        statusSeen.add(url);
        statusQueue.push({ url, foundOn: referrer || '(entry point)' });
      }
    }

    if (opts.shouldAbort()) aborted = true;
    report.aborted = aborted;

    /* probe internal links we did not crawl (asset links + budget overflow) */
    const toCheck = statusQueue.slice(0, MAX_STATUS_CHECKS);
    if (toCheck.length) {
      emit(opts.onEvent, { type: 'log', level: 'info', message: `Checking ${toCheck.length} unvisited internal link(s)…` });
    }
    for (const item of toCheck) {
      if (opts.shouldAbort()) break;
      try {
        const resp=await guardedGet(item.url,{timeout:15000,maxRedirects:5,readBody:false});
        const st=resp.status;
        report.statusChecks.push({ url: item.url, status: st, foundOn: item.foundOn });
        if (st >= 400) {
          report.brokenLinks.push({ url: item.url, status: st, foundOn: item.foundOn });
        }
      } catch (err) {
        report.statusChecks.push({ url: item.url, status: 0, foundOn: item.foundOn, error: String(err.message).split('\n')[0] });
        report.brokenLinks.push({ url: item.url, status: 0, foundOn: item.foundOn, error: 'request failed' });
      }
    }

    /* robots.txt + sitemap.xml, then the site score */
    emit(opts.onEvent, { type: 'log', level: 'info', message: 'Checking robots.txt and sitemap…' });
    const rs = await checkRobotsAndSitemap(context, origin, report.pages);
    report.robots = rs.robots;
    report.sitemap = rs.sitemap;
    emit(opts.onEvent, {
      type: 'log',
      level: rs.robots.exists ? 'info' : 'warn',
      message: `robots.txt ${rs.robots.exists ? rs.robots.status : 'missing'} · sitemap ${rs.sitemap.exists ? `${rs.sitemap.count} URL(s)` : 'missing'}`,
    });

    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
    await proxy.close().catch(()=>{});
  }

  /* ── aggregate summary ── */
  const sum = (fn) => report.pages.reduce((acc, p) => acc + fn(p), 0);
  const pageScores = report.pages.map((p) => p.score);
  const avgMetric = (key, digits = 0) => {
    const vals=report.pages.map(p=>p.metrics?.[key]).filter(v=>typeof v==='number'&&Number.isFinite(v));
    return vals.length ? Number((vals.reduce((a,v)=>a+v,0)/vals.length).toFixed(digits)) : null;
  };
  const avgPageScore = pageScores.length
    ? pageScores.reduce((a, s) => a + s, 0) / pageScores.length
    : 0;
  const siteScore = clampScore(avgPageScore - Math.min(10, 2 * report.brokenLinks.length));
  report.score = siteScore;
  report.grade = gradeFor(siteScore);

  const summary = {
    pagesCrawled: report.pages.length,
    workingTools: report.pages.filter((p) => p.classification === 'workingTools').length,
    brokenTools: report.pages.filter((p) => p.classification === 'brokenTools').length,
    staticPages: report.pages.filter((p) => p.classification === 'staticPages').length,
    mixedTools:report.pages.filter(p=>p.classification==='mixedTools').length,unknownTools:report.pages.filter(p=>p.classification==='unknownTools').length,toolsUnknown:sum(p=>p.tools.filter(t=>t.outcome==='unknown').length),
    toolsTested: sum((p) => p.tools.filter((t) => t.outcome === 'working' || t.outcome === 'broken').length),
    toolsWorking: sum((p) => p.tools.filter((t) => t.outcome === 'working').length),
    toolsBroken: sum((p) => p.tools.filter((t) => t.outcome === 'broken').length),
    jsErrors: sum((p) => p.pageErrors.length + p.consoleErrors.length),
    uncaughtExceptions: sum((p) => p.pageErrors.length),
    consoleErrors: sum((p) => p.consoleErrors.length),
    failedRequests: sum((p) => p.failedRequests.length),
    failedNetwork: sum((p) => p.requestFailures.length),
    brokenLinks: report.brokenLinks.length,
    seoIssues: sum((p) => {
      if (!p.seo) return 0;
      let n = 0;
      if (p.seo.missingTitle) n++;
      if (p.seo.missingDescription) n++;
      if (p.seo.missingViewport) n++;
      if (p.seo.missingCanonical) n++;
      if (p.seo.missingH1) n++;
      n += p.seo.brokenImages.length;
      return n;
    }),
    imagesMissingAlt: sum((p) => (p.seo ? p.seo.imagesMissingAlt : 0)),
    accessibilityIssues: sum((p) => {
      if (!p.accessibility) return 0;
      return p.accessibility.inputsWithoutLabel + p.accessibility.buttonsWithoutName + p.accessibility.imagesMissingAlt;
    }),
    internalLinksDiscovered: sum((p) => p.links.internal.length),
    externalLinks: sum((p) => p.links.external),
    httpErrors: sum((p) => (p.httpOk ? 0 : 1)),
    score: siteScore,
    grade: report.grade,
    avgTtfbMs: avgMetric('ttfbMs'),
    avgFcpMs: avgMetric('fcpMs'),
    avgLcpMs: avgMetric('lcpMs'),
    avgCls: avgMetric('cls', 3),
    slowPages: report.pages.filter((p) => p.metrics && p.metrics.lcpMs > 2500).length,
    robotsExists: !!(report.robots && report.robots.exists),
    sitemapExists: !!(report.sitemap && report.sitemap.exists),
    sitemapUrls: report.sitemap ? report.sitemap.count : 0,
    sitemapNotCrawled: report.sitemap ? report.sitemap.notCrawled.length : 0,
  };
  report.summary = summary;
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - t0;
  report.aborted = abortedFlag(report, opts);

  emit(opts.onEvent, { type: 'log', level: 'info', message: `Crawl finished: ${summary.pagesCrawled} page(s) in ${(report.durationMs / 1000).toFixed(1)}s` });

  /* ── save report ── */
  if (opts.saveReport) {
    try {
      fs.mkdirSync(opts.reportsDir, { recursive: true });
      const stamp = report.startedAt.replace(/[:.]/g, '-');
      const file = path.join(opts.reportsDir, `${hostOf(normalized)}-${stamp}.json`);
      const serialized=JSON.stringify(report,null,2);if(Buffer.byteLength(serialized)>25*1024*1024)throw new Error('Report exceeds 25 MB file budget');
      fs.writeFileSync(file,serialized,'utf8');
      report.reportPath = file;
      emit(opts.onEvent, { type: 'log', level: 'success', message: `Report saved → ${path.relative(__dirname, file)}` });
    } catch (err) {
      emit(opts.onEvent, { type: 'log', level: 'warn', message: `Could not save report: ${err.message}` });
    }
  }

  /* ── telegram ── */
  if (opts.notify) {
    try {
      report.telegram = await notifyTelegram(report);
      if (report.telegram && report.telegram.sent) {
        emit(opts.onEvent, { type: 'log', level: 'success', message: 'Telegram alert sent' });
      }
    } catch (err) {
      emit(opts.onEvent, { type: 'log', level: 'warn', message: `Telegram notify failed: ${err.message}` });
    }
  }

  emit(opts.onEvent, { type: 'done', summary, reportPath: report.reportPath, aborted: report.aborted });
  return report;
}

function abortedFlag(report, opts) {
  try { return !!opts.shouldAbort() || report.aborted === true; } catch (_) { return !!report.aborted; }
}

/* ───────────────────── CLI mode ───────────────────── */

function parseCliArgs(argv) {
  const args = { url: null, maxPages: 10, headless: true, save: true, quiet: false, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--headed') args.headless = false;
    else if (raw === '--mobile') args.mobile = true;
    else if(raw==='--active')args.active=true;
    else if(raw==='--no-notify')args.noNotify=true;
    else if (raw === '--no-save') args.save = false;
    else if (raw === '--quiet' || raw === '-q') args.quiet = true;
    else if (raw === '--json') args.json = true;
    else if (raw === '--help' || raw === '-h') args.help = true;
    else if (raw.startsWith('--url=')) args.url = raw.slice(6);
    else if (raw.startsWith('--max-pages=')) args.maxPages = raw.slice(12);
    else if (raw.startsWith('--depth=')) args.maxPages = raw.slice(8);
    else if (raw.startsWith('--concurrency=')) {
      const val = raw.slice(14).trim();
      const n = Number(val);
      if (!val || !Number.isInteger(n) || n < 1 || n > 8) {
        args.concurrencyError = `Invalid --concurrency value "${val}" (expected 1-8)`;
      } else {
        args.concurrency = n;
      }
    } else if (raw === '--concurrency') {
      const val = i + 1 < argv.length ? argv[++i].trim() : '';
      const n = Number(val);
      if (!val || !Number.isInteger(n) || n < 1 || n > 8) {
        args.concurrencyError = `Invalid --concurrency value "${val}" (expected 1-8)`;
      } else {
        args.concurrency = n;
      }
    }
    else if (raw.startsWith('--fail-under=')) {
      const val = raw.slice(13).trim();
      const n = Number(val);
      if (!val || !Number.isFinite(n) || n < 0 || n > 100) {
        args.failUnderError = `Invalid --fail-under value "${val}" (expected 0-100)`;
      } else {
        args.failUnder = n;
      }
    } else if (raw === '--fail-under') {
      const val = i + 1 < argv.length ? argv[++i].trim() : '';
      const n = Number(val);
      if (!val || !Number.isFinite(n) || n < 0 || n > 100) {
        args.failUnderError = `Invalid --fail-under value "${val}" (expected 0-100)`;
      } else {
        args.failUnder = n;
      }
    } else if (raw.startsWith('-')) { /* unknown flag: ignore */ }
    else positional.push(raw);
  }
  if (!args.url && positional.length) args.url = positional[0];
  const mp = String(args.maxPages).toLowerCase();
  args.maxPages = mp === 'all' || mp === '0' ? HARD_PAGE_CAP : Math.min(parseInt(mp, 10) || 10, HARD_PAGE_CAP);
  return args;
}

function printHelp() {
  console.log(`
Site Audit Engine — universal website auditor & tool tester

Usage:
  node auditor.js <url> [options]
  node auditor.js --url=https://example.com [options]

Options:
  --url=<url>          Target URL (https://… or example.com)
  --max-pages=<n|all>  Crawl budget: 10 (default), 50, or all
  --depth=<n|all>      Alias of --max-pages
  --concurrency=<n>    Parallel page workers: 1..8 (default 3)
  --headed             Run with a visible browser window
  --mobile             Emulate a mobile viewport (390x844, touch)
  --active             Opt-in active tests on configured authorized origin
  --no-notify          Disable optional alerts
  --no-save            Do not write reports/<domain>-<ts>.json
  --fail-under=<score> Exit non-zero (3) if site score is below <score>
  --json               Print the full JSON report to stdout
  --quiet, -q          Suppress live progress lines
  --help, -h           Show this help

Examples:
  npm run audit -- https://any-site.com
  node auditor.js https://any-site.com --max-pages=50
  node auditor.js example.com --max-pages=all --json > report.json
`);
}

async function cliMain() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.failUnderError || args.concurrencyError) {
    console.error(args.failUnderError || args.concurrencyError);
    process.exit(1);
  }
  if (args.help || !args.url) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  const c = {
    g: (s) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
    r: (s) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
    y: (s) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
    b: (s) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
    d: (s) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  };

  const onEvent = (ev) => {
    if (args.quiet || args.json) return;
    if (ev.type === 'log') {
      const tag = { info: '·', warn: '!', error: '✗', success: '✓' }[ev.level] || '·';
      console.log(`${c.d(`[${new Date(ev.ts).toLocaleTimeString()}]`)} ${tag} ${ev.message}`);
    } else if (ev.type === 'page:start') {
      console.log(c.d(`  → [${ev.index}/${ev.max}] ${ev.url}`));
    } else if (ev.type === 'page:done') {
      const cls = { workingTools: c.g('working tool'), brokenTools: c.r('BROKEN tool'), staticPages: 'static' }[ev.page.classification] || '';
      const errs = ev.page.jsErrors > 0 ? c.y(` ${ev.page.jsErrors} JS err`) : '';
      console.log(c.d(`     ${ev.page.status || '—'} · ${cls}${errs} · ${ev.page.durationMs}ms`));
    }
  };

  if(!args.json) console.log(c.b('\n═══ Site Audit Engine ═══\n'));
  try {
    const report = await auditWebsite(args.url, {
      maxPages: args.maxPages,
      headless: args.headless,
      mobile: args.mobile,
      concurrency: args.concurrency,
      saveReport: args.save,testTools:args.active===true,notify:!args.noNotify,
      onEvent,
    });

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
      process.exitCode=args.failUnder!=null&&report.summary.score<args.failUnder?3:report.summary.toolsBroken>0||report.summary.brokenLinks>0?2:0;
      return;
    }

    const s = report.summary;
    const line = (label, value, colorFn) => `  ${label.padEnd(26)} ${colorFn ? colorFn(String(value)) : value}`;
    console.log(`\n${c.b('── SUMMARY ──────────────────────────────────────')}`);
    console.log(line('Target', report.targetUrl));
    console.log(line('Pages crawled', s.pagesCrawled));
    console.log(line('Working tools', s.workingTools, c.g));
    console.log(line('Broken tools', s.brokenTools, s.brokenTools ? c.r : c.g));
    console.log(line('Static pages', s.staticPages));
    console.log(line('JS errors (uncaught + console)', s.jsErrors, s.jsErrors ? c.y : c.g));
    console.log(line('Failed requests (4xx/5xx)', s.failedRequests, s.failedRequests ? c.y : c.g));
    console.log(line('Broken links', s.brokenLinks, s.brokenLinks ? c.r : c.g));
    console.log(line('Missing SEO items', s.seoIssues, s.seoIssues ? c.y : c.g));
    console.log(line('Accessibility issues', s.accessibilityIssues, s.accessibilityIssues ? c.y : c.g));
    console.log(line('Site score', `${s.score}/100 (${s.grade})`, s.score >= 70 ? c.g : s.score >= 50 ? c.y : c.r));
    console.log(line('Avg TTFB / FCP / LCP', `${s.avgTtfbMs}ms / ${s.avgFcpMs}ms / ${s.avgLcpMs}ms`));
    console.log(line('Avg CLS', s.avgCls));
    console.log(line('Slow pages (LCP > 2.5s)', s.slowPages, s.slowPages ? c.y : c.g));
    console.log(line('robots.txt / sitemap', `${s.robotsExists ? 'found' : 'missing'} / ${s.sitemapExists ? `${s.sitemapUrls} URL(s)` : 'missing'}`));
    console.log(c.b('──────────────────────────────────────────────────'));

    if (report.brokenLinks.length) {
      console.log(c.r('\nBroken links:'));
      for (const b of report.brokenLinks.slice(0, 15)) {
        console.log(c.r(`  ✗ ${b.status || 'ERR'} ${b.url}`) + c.d(`  (found on ${b.foundOn})`));
      }
    }
    const brokenToolPages = report.pages.filter((p) => p.classification === 'brokenTools');
    if (brokenToolPages.length) {
      console.log(c.r('\nBroken tools:'));
      for (const p of brokenToolPages) {
        for (const t of p.tools.filter((t) => t.outcome === 'broken')) {
          console.log(c.r(`  ✗ [${t.type}] ${p.url}`) + c.d(` — ${t.detail}`));
        }
      }
    }
    if (report.reportPath) {
      console.log(`\n${c.g('✓')} Report saved: ${report.reportPath}\n`);
    }
    if (report.telegram && report.telegram.sent) console.log(c.g('✓ Telegram alert sent\n'));

    if (args.failUnder != null && s.score < args.failUnder) {
      console.error(`Score ${s.score} is below --fail-under ${args.failUnder}`);
      process.exitCode = 3;
    } else {
      process.exitCode = s.toolsBroken > 0 || s.brokenLinks > 0 ? 2 : 0;
    }
  } catch (err) {
    console.error(`\n${c.r('Audit failed:')} ${err.message}\n`);
    process.exitCode = 1;
  }
}

/* ───────────────────── exports ───────────────────── */


module.exports={auditWebsite,normalizeTarget,HARD_PAGE_CAP,isBlockedPrivateHost,robotsDecision,notifyTelegram};

if (require.main === module) {
  cliMain();
}
