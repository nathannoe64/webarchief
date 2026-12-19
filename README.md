# Webarchief

Bewaar een webpagina zoals ze nu is. Je plakt een adres, de server opent de pagina in een echte browser, bevriest ze en geeft je een vaste link (`/s/Ab3xYz`). De kopie blijft werken als het origineel verandert of verdwijnt.

## Wat het doet

- **Snapshot**: de pagina na het uitvoeren van JavaScript, met CSS, afbeeldingen en lettertypes lokaal opgeslagen. De kopie bevat geen scripts en laadt niets meer van de oorspronkelijke site.
- **Screenshot** van de volledige pagina naast elke snapshot.
- **Versies**: elke keer dat je hetzelfde adres bewaart, komt er een versie bij.
- **Zoeken** op titel, adres en de volledige tekst van elke pagina.
- **Delen**: kopieert de vaste link van een snapshot met één klik.
- **Pdf downloaden**: een snapshot als pdf buiten de app bewaren.
- **Aanmelden beveiligd**: na 10 foute wachtwoorden is dat IP-adres 15 minuten geblokkeerd.
- **Back-up downloaden**: het hele archief als één `.tar.gz` (knop op de startpagina). Terugzetten: stop de app en pak het bestand uit in een lege datamap (`data/`, of `/data` in Docker).
- **Opschonen**: abonneervragen, inlogpop-ups en advertenties van een aantal nieuwssites worden verborgen.
- **Bladwijzerknop** op de startpagina om de pagina die je bekijkt met één klik klaar te zetten.

## Starten met Docker (aanbevolen)

Je hebt Docker Desktop nodig.

```bash
docker compose up -d --build
```

Open daarna http://localhost:3000. Je snapshots staan in de map `data/` naast dit bestand. Die map is je volledige archief: een kopie ervan is je back-up.

Stoppen: `docker compose down`.

## Starten zonder Docker

Je hebt Node.js 22.13 of nieuwer nodig.

```bash
npm install
npx playwright install chromium
npm start
```

## Instellingen (omgevingsvariabelen)

| Variabele | Standaard | Betekenis |
|---|---|---|
| `PORT` | `3000` | Poort van de webserver |
| `DATA_DIR` | `./data` (`/data` in Docker) | Waar database en snapshots staan |
| `SITE_NAME` | `Webarchief` | Naam in de kopbalk |
| `AUTH_USER`, `AUTH_PASS` | leeg | Beide invullen zet een wachtwoord op de hele site |
| `RATE_PER_MIN` | `10` | Maximaal aantal archiveringen per minuut per IP-adres |
| `MAX_CONCURRENT` | `2` | Aantal pagina's dat tegelijk bewaard wordt |
| `TRUST_PROXY` | leeg | Zet op `1` achter een reverse proxy (Railway, Cloudflare) |
| `TZ` | `Europe/Brussels` | Tijdzone voor datums |

## Later online zetten (Railway)

1. Zet deze map in een GitHub-repository en maak in Railway een nieuw project vanuit die repository. Railway gebruikt de `Dockerfile` vanzelf.
2. Voeg een **volume** toe, gekoppeld aan `/data`. Zonder volume ben je bij elke nieuwe deploy alles kwijt.
3. Zet `AUTH_USER`, `AUTH_PASS` en `TRUST_PROXY=1`.
4. Geef de dienst minstens 1 GB geheugen: Chromium heeft dat nodig.

Met een wachtwoord erop is dit een privé-archief dat je overal kunt gebruiken.

## Voor je het publiek openzet

Dit is gebouwd als persoonlijk archief. De technische basis voor een publieke dienst zit erin (geen toegang tot interne netwerken, snapshots kunnen geen scripts uitvoeren, limiet per IP-adres, wachtrij). Wat nog ontbreekt en eerst moet komen:

- **Verwijderen is nu voor iedereen mogelijk** die de site kan openen. Publiek moet dat achter een beheerdersaccount.
- **Auteursrecht en klachten**: je herpubliceert andermans inhoud. Je hebt een meldpunt en een verwijderprocedure nodig, en best juridisch advies.
- **Privacy (AVG)**: bewaarde pagina's bevatten persoonsgegevens. Je hebt een procedure nodig voor verzoeken tot verwijdering.
- **Misbruik**: zwaardere limieten, een blokkeerlijst voor domeinen en een manier om illegale inhoud snel te verwijderen.
- **Opslag**: een snapshot is gemiddeld 2 tot 10 MB. Bij publiek gebruik hoort objectopslag (bijvoorbeeld Cloudflare R2) in plaats van een schijf.

## Beperkingen

- De tool meldt zich niet aan. Tekst die een site wel meestuurt maar achter een betaalmuur verbergt, wordt zichtbaar gemaakt. Wat de site niet meestuurt, ontbreekt.
- Video en audio worden niet bewaard. Ingesloten frames (zoals YouTube-spelers) blijven leeg.
- Cookiebanners staan mee in de snapshot als de site ze toont.
- Sommige sites blokkeren geautomatiseerde browsers. Die staan als waarschuwing op de startpagina.
- Interactieve onderdelen (menu's, tabs, carrousels) werken niet in de kopie, want alle scripts zijn verwijderd.

## Opbouw

```
src/server.js    webserver en pagina's
src/capture.js   pagina openen, bevriezen, assets opslaan
src/net.js       URL-controle en blokkade van interne adressen
src/db.js        SQLite-opslag en zoekindex
public/style.css vormgeving
public/logo.svg  logo
```
