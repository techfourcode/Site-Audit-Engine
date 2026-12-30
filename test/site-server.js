#!/usr/bin/env node
'use strict';

/**
 * test/site-server.js — zero-dependency demo site used to exercise the
 * audit engine end-to-end. It intentionally contains:
 *   - missing SEO tags, images without alt, broken images
 *   - a broken internal link (404) and an internal asset link (404)
 *   - a JS console error + an uncaught error
 *   - a 500 API call (failed network request)
 *   - robots.txt + sitemap.xml, with an orphan page the crawl cannot reach
 *     and two pages that are missing from the sitemap
 *   - a SLOW page (4.2 s response, large layout shift) for the vitals checks
 *   - a WORKING file-upload tool      (/upload.html)
 *   - a WORKING form tool             (/form.html)
 *   - a WORKING calculator            (/calc.html)
 *   - a BROKEN tool (throws on click) (/broken-tool.html)
 *
 * Usage: node test/site-server.js [port]   (default 8099)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.argv[2]) || 8099;

const layout = (title, body, extraHead = '') => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
${title.includes('No SEO') ? '' : `<title>${title}</title>`}
${extraHead}
</head>
<body>
${body}
</body>
</html>`;

const pages = {
  '/': layout('Demo Site — Audit Fixture', `
<h1>Audit Fixture Site</h1>
<p>This local site exists to exercise every branch of the audit engine.</p>
<nav>
  <a href="/upload.html">File converter tool</a> ·
  <a href="/form.html">Generator form</a> ·
  <a href="/calc.html">Calculator</a> ·
  <a href="/broken-tool.html">Broken tool</a> ·
  <a href="/slow.html">Slow page</a> ·
  <a href="/about.html">About (no SEO)</a> ·
  <a href="/missing-page.html">Dead link</a> ·
  <a href="/no-such-image.png">Dead image</a> ·
  <a href="https://example.com">External</a>
</nav>
<p><img src="/no-such-image.png" width="40" height="40" />
   <img src="/logo.png" width="40" height="40" /></p>
<script>console.error('boot: simulated console error from third-party script');</script>
<script>fetch('/api/fail').catch(() => {});</script>
`),

  '/upload.html': layout('PDF Converter — Demo', `
<h1>PDF to text converter</h1>
<p>Select a PDF and press Convert.</p>
<form onsubmit="return false">
  <input type="file" accept=".pdf,application/pdf" name="document" />
  <button type="button" id="go">Convert</button>
</form>
<div id="result" style="margin-top:14px"></div>
<script>
document.getElementById('go').addEventListener('click', () => {
  const f = document.querySelector('input[type=file]').files[0];
  if (!f) { document.getElementById('result').textContent = 'Please choose a file'; return; }
  document.getElementById('result').textContent = 'Converted ' + f.name + ' (' + f.size + ' bytes) — 3 pages extracted.';
});
</script>
`),

  '/form.html': layout('Headline Generator', `
<h1>Headline generator</h1>
<form onsubmit="return false">
  <input type="text" name="topic" placeholder="Topic" /><br/><br/>
  <input type="number" name="count" placeholder="Count" /><br/><br/>
  <button type="submit">Generate</button>
</form>
<div id="output" style="margin-top:14px"></div>
<script>
document.querySelector('button[type=submit]').addEventListener('click', () => {
  const topic = document.querySelector('input[name=topic]').value || 'untitled';
  const count = document.querySelector('input[name=count]').value || 1;
  document.getElementById('output').textContent =
    'Generated ' + count + ' headline(s) about: ' + topic;
});
</script>
`),

  '/calc.html': layout('Calculator', `
<h1>Calculator</h1>
<div id="display" class="result" style="font-size:24px;min-height:34px">0</div>
<div style="margin-top:10px">
  <button>7</button><button>8</button><button>9</button>
  <button>+</button><button>-</button><button>=</button>
</div>
<script>
let acc = null, op = null;
const disp = document.getElementById('display');
document.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
  const t = b.textContent.trim();
  if (/^\\d$/.test(t)) { disp.textContent = (disp.textContent === '0' ? '' : disp.textContent) + t; }
  else if (t === '=') {
    const cur = parseInt(disp.textContent, 10);
    let out = cur;
    if (op === '+') out = acc + cur;
    if (op === '-') out = acc - cur;
    disp.textContent = 'result: ' + out;
    acc = null; op = null;
  } else { acc = parseInt(disp.textContent, 10); op = t; disp.textContent = '0'; }
}));
</script>
`),

  '/broken-tool.html': layout('Image Compressor (broken)', `
<h1>Image compressor</h1>
<input type="text" name="quality" placeholder="Quality" />
<button id="run">Compress</button>
<div id="result"></div>
<script>
document.getElementById('run').addEventListener('click', () => {
  throw new Error('compressor crashed: wasm module failed to initialise');
});
</script>
`),

  '/slow.html': layout('Slow page — late paint', `
<div id="banner"></div>
<h1>Slow page</h1>
<p>This page answers after 4.2 s and pushes its content down after load.</p>
<script>
setTimeout(() => {
  document.getElementById('banner').innerHTML = '<div style="height:600px;background:#eee">Late promo block</div>';
}, 200);
</script>
`),

  '/orphan-page.html': layout('Orphan page — only in the sitemap', `
<h1>Orphan page</h1>
<p>Nothing links here. Only the sitemap lists it.</p>
`),

  '/about.html': layout('No SEO', `
<h2>About this site</h2>
<p>Deliberately missing title, meta description, viewport and h1 (uses h2).</p>
<input type="text" placeholder="unlabelled field" />
<button>Unnamed ✓</button>
`),

  '/logo.png': null, // served as bytes below
};

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const origin = `http://${req.headers.host}`;

  if (url === '/api/fail') {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end('{"error":"simulated server failure"}');
  }
  if (url === '/logo.png') {
    // reuse the engine's generated sample.png as a real image
    const png = path.join(__dirname, '..', 'assets', 'sample.png');
    if (fs.existsSync(png)) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return fs.createReadStream(png).pipe(res);
    }
    res.writeHead(404); return res.end();
  }
  if (url === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`User-agent: *\nDisallow: /private\nSitemap: ${origin}/sitemap.xml\n`);
  }
  if (url === '/sitemap.xml') {
    const listed = ['/', '/upload.html', '/calc.html', '/broken-tool.html', '/slow.html', '/orphan-page.html'];
    const body = listed.map((p) => `  <url><loc>${origin}${p}</loc></url>`).join('\n');
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`);
  }
  if (url === '/style.css') {
    res.writeHead(200, { 'Content-Type': 'text/css' });
    return res.end('body{font-family:sans-serif;margin:24px}');
  }
  if (url === '/slow.html') {
    // slow server response: pushes TTFB and LCP past 2.5 s
    return setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pages[url]);
    }, 4200);
  }
  if (pages[url]) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(pages[url]);
  }
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html><html><head><title>404 Not Found</title></head>
<body><h1>404</h1><p>No page at <code>${url}</code></p><a href="/">home</a></body></html>`);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[test-site] demo fixture listening on http://localhost:${PORT}`);
});
