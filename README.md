<p align="center">
  <img src="logo/icons/mark-512-ink.png" alt="SiteAudit" width="80">
</p>

# SiteAudit Engine

[![Test](https://github.com/techfourcode/Site-Audit-Engine/actions/workflows/test.yml/badge.svg)](https://github.com/techfourcode/Site-Audit-Engine/actions/workflows/test.yml)

## Screenshots

| Dashboard | Live log |
| --- | --- |
| ![Dashboard](screenshots/dash-idle.png) | ![Live log](screenshots/dash-log.png) |

| Pages & scores | Issues by owner |
| --- | --- |
| ![Pages](screenshots/dash-pages.png) | ![Issues](screenshots/dash-issues.png) |

| Compare reports |
| --- |
| ![Compare](screenshots/dash-compare.png) |

A **universal, dynamic Website Audit & Functional Tool-Testing Engine** built with
**Node.js + Express + Playwright**. Point it at *any* URL — via CLI, the web
dashboard, or (optionally) a Telegram bot — and it will:

- 🕷️ **Crawl** the site same-origin (BFS) up to a configurable page budget
- 🔗 **Detect broken links** (internal 4xx/5xx, including unvisited/asset links)
- ⚠️ **Capture JavaScript runtime errors** — uncaught exceptions + `console.error`
- 🌐 **Log failed network requests** (4xx/5xx assets & API calls)
- ⚡ **Measure speed / Core Web Vitals per page** — TTFB, FCP, LCP and CLS,
  collected from the first frame of every load
- 🎯 **Score every page and the whole site out of 100**, with a grade
  (`excellent · good · needs work · poor`)
- 🤖 **Check `robots.txt` and `sitemap.xml`** — missing file, `Disallow: /`,
  sitemap pages the crawl never reached, crawled pages missing from the sitemap
- 📈 **Audit SEO / structure** — title, meta description, viewport, canonical, `h1`,
  broken `<img>` (`naturalWidth === 0`), images missing `alt`, `html[lang]`
- ♿ **Light accessibility checks** — inputs without labels, buttons without names
- 🧰 **Auto-detect & test interactive tools** with **no site-specific selectors**:
  - file uploads (matches `accept` → uploads `assets/sample.{pdf,png,txt}`)
  - text / number / url / email / textarea forms (fills safe dummy values)
  - calculators (keypad heuristic)
  - clicks the primary action button (`convert | generate | calculate | submit | …`)
  - verifies the outcome within 5 s: **download · new DOM result · navigation · popup**
- 🏷️ Classifies every page: **`workingTools` · `brokenTools` · `staticPages`**
- 📝 Saves a structured JSON report to `reports/<domain>-<timestamp>.json`
- ⬇️ Downloads the same report as **JSON, CSV or PDF** — one click each
- 📮 Sends an optional **Telegram Markdown alert** when issues are found

---

## Score

Every page starts at **100**. Fixed deductions apply, so the number is stable
between runs:

| Problem | Points off |
|---|---|
| HTTP error or page crash | −40 |
| Each JS error (max 3) | −5 |
| Each failed request (max 3) | −3 |
| Each missing SEO item (max 6) | −3 |
| Each broken image (max 2) | −5 |
| Each accessibility problem (max 5) | −2 |
| Each broken tool (max 2) | −15 |
| TTFB over 0.8 s / 1.8 s | −5 / −10 |
| LCP over 2.5 s / 4 s | −5 / −10 |
| CLS over 0.1 / 0.25 | −5 / −10 |

The **site score** is the average page score, minus 2 per broken link (max 10).

## Quick start

```bash
npm install
npx playwright install chromium     # one-time browser download
npm start                           # → http://localhost:3000  (web dashboard)
```

### CLI mode

```bash
npm run audit -- https://any-site.com
node auditor.js https://any-site.com --max-pages=50
node auditor.js example.com --max-pages=all --json > report.json
```

| Flag | Meaning |
|---|---|
| `--url=<url>` | target URL (positional arg also works) |
| `--max-pages=<n\|all>` / `--depth=` | crawl budget: `10` (default), `50`, `all` |
| `--headed` | run with a visible browser |
| `--no-save` | don't write the JSON report |
| `--json` | print the full report to stdout |
| `--quiet` | suppress live progress lines |

Exit codes: `0` clean · `1` invalid input/fatal · `2` issues found.

### Web UI mode

```bash
npm start          # http://localhost:3000
```

Paste any URL → pick a depth (**10 / 50 / All**) → **Start Audit** → watch the
live log, then inspect **Pages · Issues · Tools** tabs and download the report as
JSON, CSV or PDF. Each saved report in **Saved reports** has the same three links.
A ready-made fixture site ships with the repo:

```bash
npm run test:site               # http://localhost:8099 (intentionally broken)
# then audit it:  node auditor.js http://localhost:8099 --max-pages=50
```

### Telegram alerts

Set these in `.env` (copy from `.env.example`):

```
TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_CHAT_ID=-1001234567
```

After every audit that found **broken links, broken tools, or JS errors**, a
Markdown summary is sent to the chat.

---

## Architecture

```
├── package.json          deps + scripts (start / audit / test:site)
├── auditor.js            core module — exports auditWebsite(targetUrl, options)
│                         + CLI mode when run directly
├── server.js             Express API + SSE live progress + static dashboard
├── report-export.js      report → CSV text, print layout, Chromium PDF
├── public/index.html     single-page dashboard (no external assets)
├── assets.js             generates assets/sample.{txt,png,pdf} on startup
├── assets/               dummy upload files (auto-created, safe to delete)
├── reports/              <domain>-<timestamp>.json audit reports
├── logo/                 logo kit — marks, lockups, icons, USAGE.md
├── screenshots/          dashboard screenshots used in README.md
├── test/site-server.js   zero-dep fixture site with every audit branch
└── .env                  PORT, MAX_PAGES_DEFAULT, HEADLESS, TELEGRAM_*
```

### API

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/audit` | `{ url, maxPages }` → `{ id }` (jobs queue, one browser at a time) |
| `GET` | `/api/audit/:id/events` | Server-Sent Events live stream |
| `GET` | `/api/audit/:id?from=N` | status + progress + events (polling fallback) |
| `GET` | `/api/audit/:id/report` | final structured report |
| `GET` | `/api/audit/:id/download` | report file — `?format=json` (default) · `csv` · `pdf` |
| `POST` | `/api/audit/:id/cancel` | graceful abort between pages |
| `GET` | `/api/reports` · `/api/reports/:file` | list / fetch saved reports (also `?format=csv|pdf`) |

### Using it as a library

```js
const { auditWebsite } = require('./auditor');

const report = await auditWebsite('https://example.com', {
  maxPages: 25,
  onEvent: (ev) => console.log(ev.type, ev),   // live progress
  shouldAbort: () => false,                     // cooperative cancellation
});
console.log(report.summary);
```

## Reliability notes

- Every page is wrapped in `try/catch` with strict navigation / interaction /
  outcome timeouts — slow third-party scripts can't hang the scanner.
- Dialogs are auto-dismissed, renderer crashes are recorded, `net::ERR_ABORTED`
  noise is filtered, per-page error lists are capped.
- “All” depth is hard-capped at **1000 pages**; unvisited internal links are
  probed with lightweight HTTP requests instead of being loaded.
- Audits run **server-side** in headless Chromium — the dashboard machine never
  needs to reach the target directly from the browser.

## Tests & CI

Run the end-to-end test suite:

```bash
npm test
```

`test/run-test.js` starts the fixture site, runs `auditWebsite`, checks page scores and deduction reasons, verifies JSON/CSV/PDF exports, and tests `server.js` routes (`/api/health`, icons, and report downloads). GitHub Actions runs `npm test` automatically on every push and pull request to `master` (`.github/workflows/test.yml`).

For CI gates, `auditor.js` also supports `--fail-under <score>` (or `--fail-under=<score>`), exiting with code `3` if the site score is below the threshold and `1` if the value is missing or invalid. Use `--mobile` (or the **Mobile** toggle in the dashboard) to audit with a `390×844` touch viewport, `--concurrency <1-8>` (default `3`) to control parallel page workers, and the **Compare** tab in the dashboard to diff two saved reports.

## Docker

Build and run the dashboard in a container with Node 20 and Playwright Chromium:

```bash
docker build -t site-audit-engine .
docker run --rm -p 3000:3000 -v $(pwd)/reports:/app/reports site-audit-engine
```

Or pull the prebuilt image from GitHub Container Registry:

```bash
docker pull ghcr.io/techfourcode/site-audit-engine:latest
docker run --rm -p 3000:3000 -v $(pwd)/reports:/app/reports ghcr.io/techfourcode/site-audit-engine:latest
```

Or run with Docker Compose:

```bash
docker compose up -d
```

Set `AUDIT_TOKEN=<secret>` to require bearer/header auth on `/api/*` (except `/api/health`). Private and cloud-metadata IP targets are blocked by default; set `ALLOW_PRIVATE_TARGETS=true` to allow them.
