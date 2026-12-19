// Capture: opent een pagina in een echte browser, bevriest de DOM en slaat alles
// (HTML, CSS, afbeeldingen, lettertypes, screenshot) lokaal op. De snapshot bevat
// geen scripts en laadt niets meer van het oorspronkelijke adres.
const { chromium } = require('playwright');
const cheerio = require('cheerio');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { hostAllowed, startProxy } = require('./net');
const store = require('./db');
const { enhance } = require('./enhance');

const NAV_TIMEOUT = Number(process.env.NAV_TIMEOUT_MS || 45_000);
const MAX_ASSET = 15 * 1024 * 1024;      // per bestand
const MAX_TOTAL = 200 * 1024 * 1024;     // per snapshot
const MAX_ASSETS = 800;
const MAX_SHOT_HEIGHT = 16_000;          // px, langere pagina's worden afgekapt in de screenshot
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);

// Fouten met een boodschap die aan de gebruiker getoond mag worden.
class UserError extends Error {}
const BLOCKED_ERROR = 'Deze site blokkeert automatische browsers, dus de pagina kon niet bewaard worden.';

const EXT = {
  'text/css': '.css', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'image/avif': '.avif', 'image/svg+xml': '.svg', 'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico', 'font/woff2': '.woff2', 'font/woff': '.woff',
  'font/ttf': '.ttf', 'font/otf': '.otf', 'application/font-woff2': '.woff2',
  'application/font-woff': '.woff', 'application/vnd.ms-fontobject': '.eot',
};

// Abonneervragen van DPG-sites (o.a. de Volkskrant) en Roularta (o.a. Knack). Als CSS, zodat ook popups die pas
// later verschijnen verborgen blijven, zowel in de screenshot als in de snapshot.
const HIDE_PROMPTS_CSS = `
#spb-block-apachepopupblock, .simple-popup-blocks-global, .klaro .cookie-notice { display: none !important; }
#bc-below-intro, .bc-paywall, .bcContentDialogue[id*="Paywall"] { display: none !important; }
.paywalled > :is(p, h2, h3, ul, ol, figure, blockquote, .c-quote) { display: block !important; }
.bc-before-fade-out { -webkit-mask-image: none !important; mask-image: none !important; color: inherit !important; -webkit-text-fill-color: currentColor !important; background-image: none !important; }
.bc-before-fade-out::after { content: none !important; }
aside[data-test-id^="temptation-PAGE_"],
aside[data-temptation-position="ARTICLE_INLINE_NO_INTRO"],
.tm--top-cover-paywall,
.tm-overflow-scroll:has(.tm--top-cover-paywall),
body:has(.tm--top-cover-paywall) .tm-backdrop { display: none !important; }
.paywall:not(aside):not(.tm) { display: block !important; opacity: 1 !important; visibility: visible !important; max-height: none !important; filter: none !important; }
html:has(.tm--top-cover-paywall), body:has(.tm--top-cover-paywall) { overflow: visible !important; }
`;

// Advertentievakken en reclamebanners. Alleen namen die duidelijk reclame aanduiden,
// zodat er geen artikelinhoud verdwijnt.
const HIDE_ADS_CSS = `
ins.adsbygoogle, [id^="div-gpt-ad"], [id^="gpt-ad-"], [id^="google_ads_"],
.ad, .rmgAd, .c-ad, .js-ad, .c-header__ad, .c-ad-sticky-container,
.dfp, .dfp-space, .dfp-space-hpto, [class*="_dfp-"], .advertisement-slot-hpto,
.advertising-container-top, .advertising-container-left, .pe__container__ads,
.advert-multi-position, [data-advert-slot-state], [data-advert-placeholder-size],
div[data-advert-slot-empty][data-advert-slot-empty], div[data-advert-slot-state][data-advert-slot-state],
article.advertisement, .ankeiler--advertisement, .sixpack__advertisement-tile,
.index-new__advertisement, .banner--filled, [class*="banner--index-"], aside.banner:has(.banner__slot),
aside.marketing-banner,
#bc-article-abovearticle, [id^="bcAboveContent"], .js-partner-content,
.l-module--with-header:has(> .l-module__content [id^="gpt-ad-"]) { display: none !important; }
`;

// Advertentie- en meetdiensten. Die worden toch verborgen en houden het laden alleen op.
const SKIP_HOSTS = /(^|\.)(doubleclick\.net|googlesyndication\.com|googletagservices\.com|google-analytics\.com|adnxs\.com|rubiconproject\.com|pubmatic\.com|criteo\.(com|net)|taboola\.com|outbrain\.com|amazon-adsystem\.com|scorecardresearch\.com|chartbeat\.(com|net)|hotjar\.com)$/i;

let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = startProxy().then((proxy) => chromium.launch({
      channel: process.env.BROWSER_CHANNEL || undefined,
      // Alles loopt via het controlepunt in net.js. WebRTC mag daar niet langs glippen.
      proxy: { server: proxy },
      args: ['--disable-dev-shm-usage', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    })).then((b) => {
      b.on('disconnected', () => { browserPromise = null; });
      return b;
    }).catch((e) => { browserPromise = null; throw e; });
  }
  return browserPromise;
}

// ---- Dit draait IN de pagina: maakt van de levende DOM een statisch document ----
/* eslint-disable no-undef */
async function freezeInPage() {
  const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch { return null; } };
  const title = document.title || '';

  // 1b. Zichtbare overlays met sluitknoppen en verborgen betaalmuur-inhoud markeren.
  const isVisible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const closeAttrRe = /\b(sluit|sluiten|close|dismiss|verberg|kruisje)\b/i;
  const closeTokenRe = /(^|[-_/])(close|sluit|dismiss)([-_]|$)/i;
  const findCloseTriggers = (root) => Array.from(root.querySelectorAll('button, a, [role="button"]')).filter((b) => {
    if (!isVisible(b)) return false;
    const cls = typeof b.className === 'string' ? b.className : '';
    const label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '');
    const gtm = b.getAttribute('data-gtm') || '';
    const tid = (b.getAttribute('data-testid') || '') + ' ' + (b.getAttribute('data-test-id') || '');
    const txt = (b.textContent || '').trim();
    const r = b.getBoundingClientRect();
    return (
      b.classList.contains('tm-close') ||
      b.classList.contains('fjs-tm-close') ||
      b.hasAttribute('data-dismiss') ||
      b.hasAttribute('data-close') ||
      closeAttrRe.test(label) ||
      closeTokenRe.test(cls) ||
      closeTokenRe.test(gtm) ||
      closeTokenRe.test(tid) ||
      /^[×✕✖✗]$/.test(txt) ||
      (/^[xX]$/.test(txt) && r.width <= 64 && r.height <= 64)
    );
  });

  const rawOverlays = [];
  for (const el of document.querySelectorAll('aside[data-test-id^="temptation-PAGE_"], aside[data-module="temptation-module"], [role="dialog"], [aria-modal="true"], dialog[open], .tm--overlay')) {
    if (el.querySelector('main, #article-content, [role="main"]')) continue;
    const hasVisibleChild = isVisible(el) || Array.from(el.children).some((c) => isVisible(c));
    if (!hasVisibleChild) continue;
    if (findCloseTriggers(el).length) rawOverlays.push(el);
  }
  for (const el of document.querySelectorAll('body *')) {
    if (el.tagName === 'HEADER' || el.tagName === 'NAV' || el.closest('header, nav')) continue;
    if (el.querySelector('main, #article-content, [role="main"]')) continue;
    const st = getComputedStyle(el);
    if (st.position !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 200 || r.height < 80 || !isVisible(el)) continue;
    if (findCloseTriggers(el).length) rawOverlays.push(el);
  }
  // Alleen de buitenste overlay-containers overhouden (bijv. temptation-PAGE_BOTTOM boven temptation-module).
  const overlays = [...new Set(rawOverlays)].filter((el, _, all) => !all.some((other) => other !== el && other.contains(el)));
  for (const ov of overlays) {
    ov.setAttribute('data-wa-overlay', '1');
    for (const btn of findCloseTriggers(ov)) btn.setAttribute('data-wa-close', '1');
  }
  if (overlays.length) {
    for (const el of document.querySelectorAll('body *')) {
      if (overlays.some((ov) => ov.contains(el) || el.contains(ov))) continue;
      if (el.querySelector('main, #article-content, [role="main"]')) continue;
      const st = getComputedStyle(el);
      if (st.position !== 'fixed' || !isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= window.innerWidth * 0.8 && r.height >= window.innerHeight * 0.8 && !el.innerText.trim()) {
        el.setAttribute('data-wa-backdrop', '1');
      }
    }
  }

  let hasPaywallBody = false;
  for (const el of document.querySelectorAll('.paywall')) {
    if (el.tagName === 'ASIDE' || el.classList.contains('tm') || Array.from(el.classList).some((c) => c.startsWith('tm--'))) continue;
    if (el.closest('[data-wa-overlay="1"]')) continue;
    el.setAttribute('data-wa-unhide', '1');
    hasPaywallBody = true;
  }
  if (hasPaywallBody) {
    for (const el of document.querySelectorAll('aside[data-test-id="temptation-ARTICLE_INLINE_NO_INTRO"], aside[data-temptation-position="ARTICLE_INLINE_NO_INTRO"]')) {
      el.setAttribute('data-wa-hide', '1');
    }
  }

  const tempStyle = document.createElement('style');
  tempStyle.textContent = '[data-wa-overlay="1"],[data-wa-hide="1"]{display:none!important}[data-wa-unhide="1"]{display:block!important;opacity:1!important;visibility:visible!important}';
  document.head.appendChild(tempStyle);
  const text = (document.body ? document.body.innerText : '').slice(0, 500000);
  tempStyle.remove();

  // 2. Stijlen die via JavaScript zijn ingevoegd (CSS-in-JS) staan niet in de HTML: uitschrijven.
  for (const el of document.querySelectorAll('style')) {
    try {
      const rules = el.sheet ? Array.from(el.sheet.cssRules) : [];
      if (rules.length && el.textContent.trim().length < 20) el.textContent = rules.map((r) => r.cssText).join('\n');
    } catch { /* niet leesbaar, laten staan */ }
  }
  for (const sheet of document.adoptedStyleSheets || []) {
    try {
      const st = document.createElement('style');
      st.textContent = Array.from(sheet.cssRules).map((r) => r.cssText).join('\n');
      document.head.appendChild(st);
    } catch { /* overslaan */ }
  }

  // 3. Canvas bevriezen tot een afbeelding.
  for (const c of document.querySelectorAll('canvas')) {
    try {
      const img = document.createElement('img');
      img.src = c.toDataURL('image/png');
      img.width = c.width; img.height = c.height;
      img.className = c.className; img.style.cssText = c.style.cssText;
      c.replaceWith(img);
    } catch { /* cross-origin canvas: laten staan */ }
  }

  // 4. Alles wat uitvoerbaar is of opnieuw zou laden, verwijderen.
  document.querySelectorAll('script, noscript, base, meta[http-equiv], meta[charset], link:not([rel~="stylesheet"])')
    .forEach((el) => el.remove());

  for (const el of document.querySelectorAll('*')) {
    for (const a of Array.from(el.attributes)) {
      if (a.name.startsWith('on')) el.removeAttribute(a.name);
    }
  }

  // 5. Verwijzingen absoluut maken en formulierstatus vastleggen.
  for (const img of document.querySelectorAll('img')) {
    const src = img.currentSrc || img.getAttribute('src');
    const a = src && abs(src);
    if (a) img.setAttribute('src', a);
    img.removeAttribute('srcset'); img.removeAttribute('sizes'); img.removeAttribute('loading');
  }
  document.querySelectorAll('picture source').forEach((s) => s.remove());
  for (const l of document.querySelectorAll('link[rel~="stylesheet"]')) {
    const a = abs(l.getAttribute('href') || '');
    if (a) l.setAttribute('href', a);
    l.removeAttribute('integrity'); l.removeAttribute('crossorigin');
  }
  for (const a of document.querySelectorAll('a[href], area[href]')) {
    const h = a.getAttribute('href') || '';
    if (/^\s*javascript:/i.test(h)) a.removeAttribute('href');
    else if (!h.startsWith('#')) { const u = abs(h); if (u) a.setAttribute('href', u); }
  }
  for (const v of document.querySelectorAll('video[poster]')) {
    const a = abs(v.getAttribute('poster')); if (a) v.setAttribute('poster', a);
  }
  for (const f of document.querySelectorAll('iframe, frame, embed, object')) {
    const src = f.getAttribute('src') || f.getAttribute('data');
    if (src) f.setAttribute('data-original-src', abs(src) || src);
    f.removeAttribute('src'); f.removeAttribute('srcdoc'); f.removeAttribute('data');
  }
  for (const f of document.querySelectorAll('form')) { f.removeAttribute('action'); }
  for (const i of document.querySelectorAll('input, textarea, select')) {
    if (i.type === 'password') continue;
    if (i.tagName === 'TEXTAREA') i.textContent = i.value;
    else if (i.type === 'checkbox' || i.type === 'radio') { i.checked ? i.setAttribute('checked', '') : i.removeAttribute('checked'); }
    else if (i.tagName === 'INPUT') i.setAttribute('value', i.value);
  }

  const dt = document.doctype ? `<!DOCTYPE ${document.doctype.name}>` : '<!DOCTYPE html>';
  return { html: dt + '\n' + document.documentElement.outerHTML, title, text, baseUrl: document.baseURI };
}
/* eslint-enable no-undef */

// ---- Eén snapshot maken ----
async function capture(id, url) {
  if (!(await hostAllowed(new URL(url).hostname))) {
    throw new UserError('Dit adres is niet bereikbaar of verwijst naar een intern netwerk.');
  }
  const dir = store.snapDir(id);
  const assetDir = path.join(dir, 'assets');
  fs.mkdirSync(assetDir, { recursive: true });

  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: process.env.BROWSER_LOCALE || 'nl-BE',
    userAgent: process.env.USER_AGENT || undefined,
    serviceWorkers: 'block',
    acceptDownloads: false,
  });

  const bodies = new Map();   // url -> { buf, type }
  const pending = [];
  let total = 0;
  const saved = new Map();    // url -> bestandsnaam (of null als het niet lukte)

  try {
    await context.route('**/*', async (route) => {
      try {
        const u = new URL(route.request().url());
        // Video en geluid komen niet in de snapshot.
        if (route.request().resourceType() === 'media' || SKIP_HOSTS.test(u.hostname)) return route.abort('blockedbyclient');
        if ((u.protocol === 'http:' || u.protocol === 'https:') && !(await hostAllowed(u.hostname))) return route.abort('blockedbyclient');
      } catch { /* data:, blob: enz. gewoon doorlaten */ }
      return route.continue();
    });

    const page = await context.newPage();
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    page.on('response', (res) => {
      const kind = res.request().resourceType();
      if (!['image', 'stylesheet', 'font'].includes(kind) || !res.ok()) return;
      pending.push(res.body().then((buf) => {
        if (buf.length > MAX_ASSET) return;
        bodies.set(res.url(), { buf, type: (res.headers()['content-type'] || '').split(';')[0].trim().toLowerCase() });
      }).catch(() => {}));
    });

    let response;
    try {
      response = await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT });
    } catch (e) {
      // Trage pagina's laden soms nooit "volledig": als er al inhoud staat, werken we daarmee verder.
      const hasContent = await page.evaluate(() => !!document.body && document.body.innerText.length > 200).catch(() => false);
      if (!hasContent) throw new UserError(friendlyNavError(e));
    }
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});

    const httpStatus = response ? response.status() : null;
    const finalUrl = page.url();

    // Een blokkade- of controlepagina is geen kopie van het artikel.
    if ([403, 429, 503].includes(httpStatus) && /^(Attention Required!.*Cloudflare|Just a moment|403 Blocked|Access Denied)/i.test(await page.title().catch(() => ''))) {
      throw new UserError(BLOCKED_ERROR);
    }

    // Abonneervragen en advertenties direct verbergen, nog vóór de screenshot.
    await page.evaluate((css) => {
      const style = document.createElement('style');
      style.textContent = css;
      document.head.appendChild(style);
    }, HIDE_PROMPTS_CSS + HIDE_ADS_CSS).catch(() => {});

    // Screenshot eerst (voor de DOM bevroren wordt), na een scroll-ronde voor lazy content.
    await page.evaluate(async () => {
      const h = Math.min(document.documentElement.scrollHeight, 40000);
      for (let y = 0; y < h; y += window.innerHeight * 0.8) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 100)); }
      window.scrollTo(0, 0);
    }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
    const height = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 900);
    await page.screenshot({
      path: path.join(dir, 'screenshot.jpg'), type: 'jpeg', quality: 80,
      ...(height > MAX_SHOT_HEIGHT ? { clip: { x: 0, y: 0, width: 1280, height: MAX_SHOT_HEIGHT } } : { fullPage: true }),
    }).catch(() => {});

    const frozen = await page.evaluate(freezeInPage);
    await Promise.allSettled(pending);

    // ---- Assets opslaan en verwijzingen herschrijven ----
    async function fetchExtra(u) {
      // Niet tijdens het laden onderschept: alsnog ophalen, redirects handmatig volgen
      // zodat elke hop door de netwerkcontrole gaat.
      let cur = u;
      for (let hop = 0; hop < 4; hop++) {
        if (!(await hostAllowed(new URL(cur).hostname))) return null;
        const r = await context.request.get(cur, { timeout: 15000, maxRedirects: 0, failOnStatusCode: false });
        if (r.status() >= 300 && r.status() < 400 && r.headers().location) { cur = new URL(r.headers().location, cur).href; continue; }
        if (!r.ok()) return null;
        const buf = await r.body();
        return buf.length > MAX_ASSET ? null : { buf, type: (r.headers()['content-type'] || '').split(';')[0].trim().toLowerCase() };
      }
      return null;
    }

    // Wat niet tijdens het laden onderschept is, met meerdere tegelijk ophalen.
    const fetches = new Map();   // url -> belofte van { buf, type } of null
    const waiting = [];
    let active = 0, fetched = 0;
    function prefetch(absUrl) {
      const key = absUrl.split('#')[0];
      if (!/^https?:/i.test(key) || bodies.has(key)) return null;
      if (!fetches.has(key)) {
        if (fetches.size >= MAX_ASSETS) return null;
        fetches.set(key, (async () => {
          if (active >= 8) await new Promise((r) => waiting.push(r));
          else active++;
          try {
            if (fetched > MAX_TOTAL) return null;
            const item = await fetchExtra(key);
            if (item) fetched += item.buf.length;
            return item;
          } catch { return null; }
          finally { if (waiting.length) waiting.shift()(); else active--; }
        })());
      }
      return fetches.get(key);
    }

    async function assetFor(absUrl, depth = 0) {
      if (!/^https?:/i.test(absUrl)) return null;
      const key = absUrl.split('#')[0];
      if (saved.has(key)) return saved.get(key);
      saved.set(key, null); // voorkomt lussen bij @import-cirkels
      if (saved.size > MAX_ASSETS || total > MAX_TOTAL) return null;
      let item = bodies.get(key) || bodies.get(absUrl);
      if (!item) item = await prefetch(key);
      if (!item) return null;

      let ext = EXT[item.type];
      if (!ext) {
        const m = new URL(key).pathname.match(/\.(css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot)$/i);
        ext = m ? '.' + m[1].toLowerCase() : '.bin';
      }
      let buf = item.buf;
      if (ext === '.css' && depth < 5) {
        buf = Buffer.from(await rewriteCss(buf.toString('utf8'), key, '', depth + 1), 'utf8');
      }
      const name = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16) + ext;
      fs.writeFileSync(path.join(assetDir, name), buf);
      total += buf.length;
      saved.set(key, name);
      return name;
    }

    // Vervangt url(...) en @import in CSS door lokale bestandsnamen.
    async function rewriteCss(css, baseUrl, prefix, depth = 0) {
      const re = /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi;
      const jobs = [];
      css.replace(re, (m, imp, d, s, bare) => { jobs.push({ m, ref: imp || d || s || bare || '', isImport: !!imp }); return m; });
      const results = new Map();
      for (const j of jobs) { try { prefetch(new URL(j.ref.trim(), baseUrl).href); } catch { /* ongeldig adres */ } }
      for (const j of jobs) {
        if (results.has(j.m)) continue;
        const ref = j.ref.trim();
        if (!ref || ref.startsWith('data:') || ref.startsWith('#')) { results.set(j.m, j.m); continue; }
        let absUrl; try { absUrl = new URL(ref, baseUrl).href; } catch { results.set(j.m, j.m); continue; }
        const name = await assetFor(absUrl, depth);
        const frag = absUrl.includes('#') ? '#' + absUrl.split('#')[1] : '';
        // Niet gevonden: verwijzing leegmaken zodat de snapshot nooit naar buiten belt.
        const local = name ? prefix + name + frag : 'data:,';
        results.set(j.m, j.isImport ? `@import url("${local}")` : `url("${local}")`);
      }
      return css.replace(re, (m) => results.get(m) ?? m);
    }

    const $ = cheerio.load(frozen.html, { decodeEntities: false });
    const base = frozen.baseUrl || finalUrl;

    for (const el of $('link[rel~="stylesheet"], img[src], input[type="image"][src], video[poster]').toArray()) {
      prefetch($(el).attr('href') || $(el).attr('src') || $(el).attr('poster') || '');
    }

    for (const el of $('link[rel~="stylesheet"]').toArray()) {
      const name = await assetFor($(el).attr('href') || '');
      if (name) $(el).attr('href', 'assets/' + name); else $(el).remove();
    }
    for (const el of $('style').toArray()) {
      $(el).text(await rewriteCss($(el).text(), base, 'assets/'));
    }
    for (const el of $('[style]').toArray()) {
      const v = $(el).attr('style');
      if (v && /url\(/i.test(v)) $(el).attr('style', await rewriteCss(v, base, 'assets/'));
    }
    for (const el of $('img[src], input[type="image"][src]').toArray()) {
      const src = $(el).attr('src');
      if (src.startsWith('data:')) continue;
      const name = await assetFor(src);
      if (name) $(el).attr('src', 'assets/' + name);
      else { $(el).attr('data-original-src', src); $(el).removeAttr('src'); }
    }
    for (const el of $('video[poster]').toArray()) {
      const name = await assetFor($(el).attr('poster'));
      if (name) $(el).attr('poster', 'assets/' + name); else $(el).removeAttr('poster');
    }
    $('video, audio').each((_, el) => { $(el).removeAttr('src').removeAttr('autoplay'); $(el).find('source, track').remove(); });
    $('svg image, svg use').each((_, el) => {
      for (const attr of ['href', 'xlink:href']) {
        const v = $(el).attr(attr);
        if (v && /^https?:/i.test(v)) $(el).removeAttr(attr);
      }
    });

    $('head').prepend('<meta charset="utf-8"><base target="_blank">');
    enhance($);
    const html = $.html();
    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
    total += Buffer.byteLength(html);

    return {
      finalUrl, httpStatus, title: (frozen.title || finalUrl).slice(0, 300), text: frozen.text,
      bytes: total, assets: [...saved.values()].filter(Boolean).length,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

// ---- Pdf van een bewaarde snapshot ----
// Wordt bij de eerste aanvraag gemaakt en daarna hergebruikt.
const pdfJobs = new Map();   // id -> belofte, zodat dubbel klikken niet twee keer rendert
function makePdf(id) {
  const dir = store.snapDir(id);
  const file = path.join(dir, 'pagina.pdf');
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (!pdfJobs.has(id)) pdfJobs.set(id, renderPdf(dir, file).finally(() => pdfJobs.delete(id)));
  return pdfJobs.get(id);
}

async function renderPdf(dir, file) {
  const browser = await getBrowser();
  // Zelfde regels als bij het bekijken: geen scripts en niets van buiten.
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1280, height: 900 } });
  try {
    const root = pathToFileURL(dir + path.sep).href;
    await context.route('**/*', (route) => route.request().url().startsWith(root) ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(root + 'index.html', { waitUntil: 'load', timeout: NAV_TIMEOUT });
    // Vaste balken zouden anders op elke bladzijde terugkomen.
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('body *')) {
        const pos = getComputedStyle(el).position;
        if (pos === 'fixed') el.style.setProperty('position', 'absolute', 'important');
        else if (pos === 'sticky') el.style.setProperty('position', 'static', 'important');
      }
    });
    await page.emulateMedia({ media: 'screen' });
    // Eerst onder een tijdelijke naam, zodat er nooit een half bestand blijft staan.
    await page.pdf({ path: file + '.tmp', format: 'A4', scale: 0.62, printBackground: true, margin: { top: '10mm', bottom: '10mm' } });
    fs.renameSync(file + '.tmp', file);
    return file;
  } finally {
    await context.close().catch(() => {});
  }
}

function friendlyNavError(e) {
  const m = String(e && e.message || e);
  if (/Timeout/i.test(m)) return 'De pagina reageerde niet binnen de tijdslimiet.';
  if (/ERR_NAME_NOT_RESOLVED/.test(m)) return 'Dit domein bestaat niet of is onbereikbaar.';
  if (/ERR_BLOCKED_BY_CLIENT/.test(m)) return 'Dit adres verwijst naar een intern netwerk en wordt niet gearchiveerd.';
  if (/ERR_CERT|SSL/.test(m)) return 'Het beveiligingscertificaat van deze site is ongeldig.';
  if (/ERR_CONNECTION|ERR_ADDRESS|ERR_TUNNEL|ERR_PROXY/.test(m)) return 'Er kon geen verbinding gemaakt worden met deze site.';
  return 'De pagina kon niet geladen worden.';
}

// ---- Eenvoudige wachtrij: maximaal MAX_CONCURRENT captures tegelijk ----
const queue = [];
let running = 0;
function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const { id, url } = queue.shift();
    running++;
    capture(id, url)
      .then((r) => store.finish(id, r))
      .catch((e) => {
        console.error(`[capture ${id}]`, e.message);
        store.fail(id, e instanceof UserError ? e.message : 'Er ging iets mis bij het archiveren van deze pagina.');
        fs.rmSync(store.snapDir(id), { recursive: true, force: true });
      })
      .finally(() => { running--; pump(); });
  }
}
function enqueue(id, url) { queue.push({ id, url }); pump(); }
const queueLength = () => queue.length + running;

async function shutdown() { if (browserPromise) await (await browserPromise).close().catch(() => {}); }

module.exports = { makePdf, enqueue, queueLength, shutdown, BLOCKED_ERROR };
