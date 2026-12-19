// Webarchief: webserver en pagina's.
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');
const store = require('./db');
const { normalizeUrl } = require('./net');
const capture = require('./capture');

const PORT = Number(process.env.PORT || 3000);
const SITE_NAME = process.env.SITE_NAME || 'Webarchief';
const TZ = process.env.TZ || 'Europe/Brussels';
const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASS = process.env.AUTH_PASS || '';
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN || 10);
const MAX_QUEUE = Number(process.env.MAX_QUEUE || 20);

// Verandert mee met het stijlblad, zodat browsers niet de oude versie uit hun cache houden.
const CSS_VERSION = Math.round(fs.statSync(path.join(__dirname, '..', 'public', 'style.css')).mtimeMs);

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false, limit: '10kb' }));

// ---------- hulpfuncties ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => new Intl.DateTimeFormat('nl-BE', { dateStyle: 'long', timeStyle: 'short', timeZone: TZ }).format(new Date(iso));
const fmtDay = (iso) => new Intl.DateTimeFormat('nl-BE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: TZ }).format(new Date(iso));
const fmtBytes = (n) => n > 1e9 ? (n / 1e9).toFixed(1).replace('.', ',') + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' kB';
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };

function layout({ title, body, wide = false, head = '' }) {
  return `<!doctype html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title ? `${title} · ${SITE_NAME}` : SITE_NAME)}</title>
<link rel="stylesheet" href="/static/style.css?v=${CSS_VERSION}">
<link rel="icon" href="/static/logo.svg" type="image/svg+xml">
${head}
</head>
<body class="${wide ? 'viewer' : ''}">
${body}
</body>
</html>`;
}

const topbar = (q = '', home = false) => `
<header class="top">
  <a class="brand" href="/">${esc(SITE_NAME)}</a>
  <form class="search" action="/zoek" method="get" role="search">
    <input type="search" name="q" value="${esc(q)}" placeholder="Zoek in je archief" aria-label="Zoek in je archief">
  </form>
  ${home ? '' : '<a class="home-link" href="/">← Startpagina</a>'}
</header>`;

function row(s, extra = '') {
  const label = s.status === 'done' ? esc(s.title || s.url)
    : s.status === 'pending' ? `<em>Bezig met archiveren…</em>` : `<em>Mislukt</em>`;
  return `<li class="row ${s.status}">
    <a class="row-main" href="/s/${s.id}">
      <span class="row-title">${label}</span>
      <span class="row-url">${esc(host(s.final_url || s.url))}</span>
      ${extra}
    </a>
    <time datetime="${esc(s.created_at)}">${fmtDay(s.created_at)}</time>
  </li>`;
}

// Sites die bij de test van 18 december 2026 de app weigerden. Sites die later
// geweigerd worden, komen er vanzelf bij.
const BLOCKED_SITES = ['nieuwsblad.be', 'standaard.be', 'hbvl.be', 'gva.be', 'tijd.be', 'telegraaf.nl'];
const blockedSites = () => [...new Set([...BLOCKED_SITES, ...store.failedUrls(capture.BLOCKED_ERROR).map(host)])].sort();

// ---------- beveiliging ----------
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

if (AUTH_USER && AUTH_PASS) {
  const expected = Buffer.from(`${AUTH_USER}:${AUTH_PASS}`);
  // Na te veel foute pogingen wordt een IP-adres even geblokkeerd, ook voor het juiste wachtwoord.
  const MAX_FAILS = 10;
  const BLOCK_MS = 15 * 60_000;
  const fails = new Map();   // ip -> { n, until }
  setInterval(() => { const now = Date.now(); for (const [ip, f] of fails) if (f.until < now) fails.delete(ip); }, 60_000).unref();

  app.use((req, res, next) => {
    if (req.path === '/healthz') return next();
    let f = fails.get(req.ip);
    if (f && f.until < Date.now()) { fails.delete(req.ip); f = undefined; }
    if (f && f.n >= MAX_FAILS) {
      res.set('Retry-After', String(Math.ceil((f.until - Date.now()) / 1000)));
      return res.status(429).send('Te veel foute pogingen. Probeer het over een kwartier opnieuw.');
    }
    const got = Buffer.from((req.headers.authorization || '').replace(/^Basic\s+/i, ''), 'base64');
    if (got.length === expected.length && crypto.timingSafeEqual(got, expected)) { fails.delete(req.ip); return next(); }
    // Een eerste bezoek zonder wachtwoord telt niet als poging.
    if (req.headers.authorization) fails.set(req.ip, { n: (f ? f.n : 0) + 1, until: Date.now() + BLOCK_MS });
    res.set('WWW-Authenticate', `Basic realm="${SITE_NAME}"`).status(401).send('Aanmelden vereist.');
  });
}

// POST-verzoeken alleen vanaf de eigen site (tegen CSRF).
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none' ? next() : res.status(403).send('Verzoek geweigerd.');
  // Oudere browsers zonder Sec-Fetch-Site: vergelijk de Origin-header met het eigen adres.
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try { if (new URL(origin).host !== req.headers.host) return res.status(403).send('Verzoek geweigerd.'); }
    catch { return res.status(403).send('Verzoek geweigerd.'); }
  }
  next();
});

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  if (list.length >= RATE_PER_MIN) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k); }, 60_000).unref();

// ---------- routes ----------
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/', (req, res) => {
  const prefill = typeof req.query.url === 'string' ? req.query.url : '';
  const err = typeof req.query.fout === 'string' ? req.query.fout : '';
  const recent = store.recent(30);
  const st = store.stats();
  const origin = `${req.protocol}://${req.headers.host}`;
  const bookmarklet = `javascript:void(open('${origin}/?url='+encodeURIComponent(location.href)))`;
  res.send(layout({
    body: `${topbar('', true)}
<main class="home">
  <section class="hero">
    <h1>Bewaar een webpagina zoals ze nu is.</h1>
    <p class="lede">Plak een adres. Je krijgt een bevroren kopie met een vaste link, die blijft werken als het origineel verandert of verdwijnt.</p>
    <form class="archive" action="/archiveer" method="post">
      <input type="text" name="url" value="${esc(prefill)}" placeholder="https://voorbeeld.be/artikel" aria-label="Adres van de pagina" required ${prefill ? '' : 'autofocus'} autocomplete="off" spellcheck="false">
      <button type="submit">Archiveer</button>
    </form>
    ${err ? `<p class="error" role="alert">${esc(err)}</p>` : ''}
    <p class="warning"><strong>Let op:</strong> deze sites blokkeren het archiveren: ${esc(blockedSites().join(', '))}. Bewaar zo'n artikel als pdf vanuit je eigen browser.</p>
  </section>

  <section>
    <div class="section-head">
      <h2>Recent bewaard</h2>
      <span class="muted">${st.n} ${st.n === 1 ? 'snapshot' : 'snapshots'}${st.n ? ' · ' + fmtBytes(st.bytes) : ''}</span>
    </div>
    ${recent.length ? `<ul class="rows">${recent.map((s) => row(s)).join('')}</ul>`
      : `<p class="empty">Nog niets bewaard. Je eerste snapshot verschijnt hier.</p>`}
  </section>

  <section class="tool">
    <h2>Back-up</h2>
    <p>Download je hele archief als één bestand en bewaar het op een veilige plaats.</p>
    <a class="bookmarklet backup" href="/backup" download>Back-up downloaden</a>
  </section>

  <details class="tool">
    <summary><h2>Archiveren met één klik</h2></summary>
    <p>Sleep deze knop naar je bladwijzerbalk. Klik erop op eender welke pagina om ze hier klaar te zetten.</p>
    <a class="bookmarklet" href="${esc(bookmarklet)}" onclick="return false">Bewaar in ${esc(SITE_NAME)}</a>
  </details>
</main>`,
  }));
});

// Het hele archief als .tar.gz: een kopie van de database plus de map snapshots.
app.get('/backup', (req, res, next) => {
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webarchief-backup-'));
    store.copyDatabase(path.join(tmp, 'archief.db'));
  } catch (e) {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    return next(e);
  }
  res.attachment(`webarchief-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`);
  res.set('Cache-Control', 'no-store');
  // COPYFILE_DISABLE: anders voegt macOS verborgen ._-bestanden toe.
  const tar = spawn('tar', ['-czf', '-', '-C', tmp, 'archief.db', '-C', store.DATA_DIR, 'snapshots'],
    { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  tar.stdout.pipe(res, { end: false });
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  // Code 1 betekent enkel dat een bestand tijdens het lezen veranderde. Bij een echte
  // fout breken we de verbinding af, zodat een halve back-up niet geslaagd lijkt.
  tar.on('error', (e) => { console.error(e); cleanup(); res.destroy(); });
  tar.on('close', (code) => { cleanup(); if (code === 0 || code === 1) res.end(); else res.destroy(); });
  res.on('close', () => tar.kill());
});

app.post('/archiveer', (req, res) => {
  let url;
  try { url = normalizeUrl(req.body.url); }
  catch (e) { return res.redirect('/?fout=' + encodeURIComponent(e.message) + '&url=' + encodeURIComponent(String(req.body.url || '').slice(0, 500))); }
  if (rateLimited(req.ip)) return res.redirect('/?fout=' + encodeURIComponent('Te veel aanvragen. Probeer het over een minuut opnieuw.'));
  if (capture.queueLength() >= MAX_QUEUE) return res.redirect('/?fout=' + encodeURIComponent('De wachtrij zit vol. Probeer het zo meteen opnieuw.'));
  // Al bewaard (of nog bezig)? Dan tonen we die versie in plaats van opnieuw te archiveren.
  // Alleen de knoppen "Opnieuw bewaren" en "Nieuwe versie bewaren" forceren een nieuwe versie.
  if (req.body.opnieuw !== '1') {
    const bestaand = store.versions(url).find((v) => v.status === 'done' || v.status === 'pending');
    if (bestaand) return res.redirect(303, '/s/' + bestaand.id + (bestaand.status === 'done' ? '?bestaand=1' : ''));
  }
  const id = store.create(url);
  capture.enqueue(id, url);
  res.redirect(303, '/s/' + id);
});

app.get('/zoek', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  const results = q ? store.search(q) : [];
  const snip = (s) => esc(s || '').replace(/\[\[/g, '<mark>').replace(/\]\]/g, '</mark>');
  res.send(layout({
    title: q ? `Zoeken: ${q}` : 'Zoeken',
    body: `${topbar(q)}
<main class="home">
  <div class="section-head"><h2>${q ? `Resultaten voor “${esc(q)}”` : 'Zoeken'}</h2><span class="muted">${results.length} gevonden</span></div>
  ${results.length ? `<ul class="rows">${results.map((s) => row(s, `<span class="row-snippet">${snip(s.snippet)}</span>`)).join('')}</ul>`
    : `<p class="empty">${q ? 'Niets gevonden. Probeer een ander woord of een deel van het adres.' : 'Typ een zoekterm in het veld bovenaan.'}</p>`}
</main>`,
  }));
});

app.get('/versies', (req, res) => {
  const url = String(req.query.url || '');
  const list = url ? store.versions(url) : [];
  res.send(layout({
    title: 'Versies',
    body: `${topbar()}
<main class="home">
  <div class="section-head"><h2>Alle versies</h2><span class="muted">${list.length}</span></div>
  <p class="versions-url">${esc(url)}</p>
  ${list.length ? `<ul class="rows">${list.map((s) => `<li class="row ${s.status}">
      <a class="row-main" href="/s/${s.id}"><span class="row-title">${fmtDate(s.created_at)}</span>
      <span class="row-url">${s.status === 'done' ? esc(s.title || '') : s.status === 'pending' ? 'Bezig…' : 'Mislukt'}</span></a>
      <time>${s.status === 'done' ? fmtBytes(s.bytes) : ''}</time></li>`).join('')}</ul>`
    : `<p class="empty">Van dit adres is nog niets bewaard.</p>`}
  ${url ? `<form action="/archiveer" method="post" class="inline"><input type="hidden" name="url" value="${esc(url)}"><input type="hidden" name="opnieuw" value="1"><button type="submit">Nieuwe versie bewaren</button></form>` : ''}
</main>`,
  }));
});

const ID_RE = /^[A-Za-z0-9]{6}$/;
app.param('id', (req, res, next, id) => {
  if (!ID_RE.test(id)) return notFound(res);
  req.snap = store.get(id);
  if (!req.snap) return notFound(res);
  next();
});

function notFound(res) {
  res.status(404).send(layout({ title: 'Niet gevonden', body: `${topbar()}<main class="home"><section class="state"><h1>Deze snapshot bestaat niet.</h1><p>De link klopt niet of de snapshot is verwijderd.</p><a class="btn" href="/">Naar het archief</a></section></main>` }));
}

app.get('/s/:id', (req, res) => {
  const s = req.snap;
  if (s.status === 'pending') {
    return res.send(layout({
      title: 'Bezig met archiveren',
      head: '<meta http-equiv="refresh" content="2">',
      body: `${topbar()}<main class="home"><section class="state">
        <div class="spinner" aria-hidden="true"></div>
        <h1>Pagina wordt bewaard…</h1>
        <p class="versions-url">${esc(s.url)}</p>
        <p class="muted">Dit duurt meestal 10 tot 30 seconden. Deze pagina ververst vanzelf.</p>
      </section></main>`,
    }));
  }
  if (s.status === 'failed') {
    return res.send(layout({
      title: 'Archiveren mislukt',
      body: `${topbar()}<main class="home"><section class="state">
        <h1>Archiveren is niet gelukt.</h1>
        <p>${esc(s.error || 'Onbekende fout.')}</p>
        <p class="versions-url">${esc(s.url)}</p>
        <form action="/archiveer" method="post" class="inline"><input type="hidden" name="url" value="${esc(s.url)}"><input type="hidden" name="opnieuw" value="1"><button type="submit">Opnieuw proberen</button></form>
        <form action="/s/${s.id}/verwijder" method="post" class="inline"><button type="submit" class="ghost">Verwijderen</button></form>
      </section></main>`,
    }));
  }
  const view = req.query.weergave === 'screenshot' ? 'screenshot' : 'pagina';
  const n = store.versionCount(s.url);
  const hasShot = fs.existsSync(path.join(store.snapDir(s.id), 'screenshot.jpg'));
  res.send(layout({
    title: s.title, wide: true,
    // Zonder https (of localhost) is het klembord niet beschikbaar: dan tonen we de link om zelf te kopiëren.
    head: `<script>
function deel(knop) {
  const link = location.origin + location.pathname;
  const zelf = () => prompt('Kopieer deze link:', link);
  if (!navigator.clipboard) return zelf();
  navigator.clipboard.writeText(link).then(() => {
    knop.textContent = 'Link gekopieerd';
    setTimeout(() => { knop.textContent = 'Delen'; }, 2000);
  }, zelf);
}
</script>`,
    body: `
<header class="bar">
  <a class="brand" href="/">${esc(SITE_NAME)}</a>
  <div class="bar-meta">
    <span class="bar-title">${esc(s.title)}</span>
    <span class="bar-sub">${req.query.bestaand === '1' ? 'Al eerder bewaard, op' : 'Bewaard op'} ${fmtDate(s.created_at)} van <a href="${esc(s.final_url || s.url)}" target="_blank" rel="noopener noreferrer">${esc(host(s.final_url || s.url))}</a>${s.http_status && s.http_status >= 400 ? ` · de site antwoordde met fout ${s.http_status}` : ''}</span>
  </div>
  <nav class="bar-actions">
    <a class="tab" href="/">← Startpagina</a>
    <a class="tab ${view === 'pagina' ? 'on' : ''}" href="/s/${s.id}">Pagina</a>
    ${hasShot ? `<a class="tab ${view === 'screenshot' ? 'on' : ''}" href="/s/${s.id}?weergave=screenshot">Screenshot</a>` : ''}
    <a class="tab" href="/versies?url=${encodeURIComponent(s.url)}">Versies (${n})</a>
    <button type="button" class="tab" onclick="deel(this)">Delen</button>
    <a class="tab" href="/s/${s.id}/pdf">Pdf downloaden</a>
    <form action="/archiveer" method="post"><input type="hidden" name="url" value="${esc(s.url)}"><input type="hidden" name="opnieuw" value="1"><button type="submit" class="tab">Opnieuw bewaren</button></form>
    <form action="/s/${s.id}/verwijder" method="post" onsubmit="return confirm('Deze snapshot definitief verwijderen?')"><button type="submit" class="tab danger">Verwijderen</button></form>
  </nav>
</header>
${view === 'screenshot'
    ? `<div class="shot"><img src="/s/${s.id}/screenshot.jpg" alt="Screenshot van ${esc(s.title)}"></div>`
    : `<iframe class="frame" src="/s/${s.id}/raw/index.html" title="Bewaarde pagina: ${esc(s.title)}" sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe>`}`,
  }));
});

app.get('/s/:id/screenshot.jpg', (req, res) => {
  const f = path.join(store.snapDir(req.snap.id), 'screenshot.jpg');
  if (!fs.existsSync(f)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=86400').sendFile(f);
});

app.get('/s/:id/pdf', async (req, res, next) => {
  const s = req.snap;
  if (s.status !== 'done') return res.status(404).end();
  try {
    const file = await capture.makePdf(s.id);
    const name = String(s.title || '').replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || s.id;
    res.download(file, name + '.pdf');
  } catch (e) { next(e); }
});

// De bewaarde pagina zelf. De CSP garandeert dat een snapshot nooit scripts uitvoert
// en nooit iets van buiten laadt, ook als er iets door de opschoning geglipt is.
const SNAP_CSP = "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; form-action 'none'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox";
app.get('/s/:id/raw/*', (req, res) => {
  if (req.snap.status !== 'done') return res.status(404).end();
  const root = store.snapDir(req.snap.id);
  const rel = req.params[0] || 'index.html';
  if (rel !== 'index.html' && !/^assets\/[a-f0-9]{16}\.[a-z0-9]{2,5}$/.test(rel)) return res.status(404).end();
  const f = path.join(root, rel);
  if (!fs.existsSync(f)) return res.status(404).end();
  res.set('Content-Security-Policy', SNAP_CSP);
  res.set('Cache-Control', 'private, max-age=86400');
  if (rel.endsWith('.bin')) res.type('application/octet-stream');
  res.sendFile(f);
});

app.post('/s/:id/verwijder', (req, res) => {
  if (req.snap.status === 'pending') return res.redirect('/s/' + req.snap.id);
  store.remove(req.snap.id);
  res.redirect(303, '/');
});

app.use((req, res) => notFound(res));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  res.status(500).send(layout({ title: 'Fout', body: `${topbar()}<main class="home"><section class="state"><h1>Er ging iets mis.</h1><p>Probeer het opnieuw.</p><a class="btn" href="/">Naar het archief</a></section></main>` }));
});

const server = app.listen(PORT, () => console.log(`${SITE_NAME} draait op http://localhost:${PORT}  (data: ${store.DATA_DIR})`));
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { server.close(); await capture.shutdown(); process.exit(0); });
}
