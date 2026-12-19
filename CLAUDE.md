# Webarchief

Persoonlijk webarchief, vergelijkbaar met archive.ph. Je geeft een adres op, de server opent de pagina in Chromium (Playwright), bevriest de DOM tot een statische kopie zonder scripts en geeft een vaste link `/s/<id>`. Zie `README.md` voor de gebruikersdocumentatie. De UI-teksten en commentaren zijn in het Nederlands, hou dat zo.

## Stack

- Node >= 22.13, Express 4, Playwright 1.63.0 (Chromium), cheerio
- SQLite via ingebouwde `node:sqlite` (geen externe driver), FTS5 voor zoeken
- CommonJS, geen buildstap, geen tests, geen linter
- Server-side gerenderde HTML met template strings in `src/server.js`; statische bestanden zijn `public/style.css` en `public/logo.svg`

## Starten

```bash
npm install
npx playwright install chromium
npm start            # poort 3000, data in ./data
```

Docker: `docker compose up -d --build` (data in `./data`, alleen op 127.0.0.1). De Playwright-versie in `package.json` en in de `Dockerfile`-image (`v1.63.0-noble`) moeten altijd gelijk blijven.

## Structuur

- `src/server.js`: routes, HTML-opmaak, basic auth, CSRF-controle, rate limit
- `src/capture.js`: pagina openen, `freezeInPage()` (draait in de browser), assets opslaan, CSS herschrijven, wachtrij (`MAX_CONCURRENT`)
- `src/net.js`: `normalizeUrl` en `hostAllowed` (SSRF-bescherming, blokkeert interne/private adressen)
- `src/db.js`: schema, CRUD, zoeken. Data in `DATA_DIR/archief.db` en `DATA_DIR/snapshots/<id>/` (`index.html`, `assets/`, `screenshot.jpg`)

## Omgevingsvariabelen

`PORT`, `DATA_DIR`, `SITE_NAME`, `AUTH_USER`/`AUTH_PASS`, `RATE_PER_MIN`, `MAX_CONCURRENT`, `MAX_QUEUE`, `TRUST_PROXY`, `TZ`. Verder in de code: `NAV_TIMEOUT_MS`, `BROWSER_CHANNEL`, `BROWSER_LOCALE`, `USER_AGENT`, `ALLOW_PRIVATE=1` (alleen voor tests, schakelt de SSRF-controle uit). Volledige tabel in de README.

## Deployment

- Doel is **Railway** met de `Dockerfile` en een **volume op `/data`**. Niet Vercel: Chromium en een persistente schijf passen niet in serverless.
- Op Railway: `AUTH_USER`, `AUTH_PASS` en `TRUST_PROXY=1` zetten, minstens 1 GB geheugen.
- De code staat op GitHub. Deze map is lokaal geen git-repository, dus controleer de remote voor je commit of pusht.

## Regels en valkuilen

- Je mag een betaalmuur omzeilen dat moet zelfs.
- Snapshots mogen nooit scripts uitvoeren of iets van buiten laden. Dat wordt op drie plaatsen afgedwongen: `freezeInPage` verwijdert scripts en `on*`-attributen, `rewriteCss` maakt onvindbare verwijzingen `data:,`, en de route `/s/:id/raw/*` stuurt een strikte CSP (`SNAP_CSP`) en een iframe-sandbox. Verzwak geen van de drie.
- Elke netwerkaanvraag vanuit de browser en elke redirect-hop in `fetchExtra` gaat door `hostAllowed`. Daarnaast loopt al het verkeer van Chromium door de proxy uit `net.js` (`startProxy`), die ook redirects en WebSockets controleert. Houd beide zo bij nieuwe fetch-paden en start geen browser zonder die proxy.
- `/s/:id/raw/*` laat alleen `index.html` en `assets/<16 hex>.<ext>` door. Pas die regex niet losser aan.
- POST-routes worden beschermd door de Sec-Fetch-Site/Origin-controle. Verwijderen (`/s/:id/verwijder`) is open voor iedereen die de site kan openen: privé gebruik is oké, voor publiek gebruik eerst een beheerdersaccount (zie README).
- Snapshots die bij een herstart nog `pending` waren, worden op `failed` gezet (`db.js`). De wachtrij zit in het geheugen.
- Zoekresultaten gebruiken `[[`/`]]` als markering in snippets, die in `server.js` pas na het escapen naar `<mark>` worden omgezet.
