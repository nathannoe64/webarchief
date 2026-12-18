// Netwerkbeveiliging: de archiefserver mag nooit interne adressen ophalen (SSRF).
// Zonder deze controle kan iemand de server laten "archiveren" wat op je eigen
// netwerk draait (router, NAS, cloud-metadata). Verplicht zodra de dienst publiek is.
const dns = require('node:dns').promises;
const net = require('node:net');

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1'; // alleen voor tests

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') ||
    v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb');
}

const cache = new Map(); // hostnaam -> { ok, at }
async function hostAllowed(hostname) {
  if (ALLOW_PRIVATE) return true;
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (net.isIP(host)) return !isPrivateIp(host);
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  let ok = false;
  try {
    const addrs = await dns.lookup(host, { all: true });
    ok = addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  } catch { ok = false; }
  cache.set(host, { ok, at: Date.now() });
  return ok;
}

// Maakt van gebruikersinvoer een nette http(s)-URL, of gooit een leesbare fout.
function normalizeUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('Geef een URL op.');
  if (raw.length > 2000) throw new Error('Die URL is te lang.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try { u = new URL(raw); } catch { throw new Error('Dat is geen geldige URL.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Alleen http- en https-adressen kunnen gearchiveerd worden.');
  if (u.username || u.password) throw new Error('URL\'s met een gebruikersnaam of wachtwoord worden niet gearchiveerd.');
  u.hash = '';
  return u.toString();
}

module.exports = { hostAllowed, normalizeUrl, isPrivateIp };
